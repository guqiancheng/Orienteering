"""G01/G02 verification for the v2.3 0008 contracts/member-mode migration.

G01 covers the legacy 0007 -> 0008 backfill, schema objects, CHECK/UNIQUE
constraints, the downgrade/re-upgrade cycle and the member-mode/training-run
guards. G02 covers ``run_tracks`` ownership, the partial unique indexes,
CASCADE/RESTRICT behaviour and the ``server_instance_id`` identity exposed by
both health endpoints.
"""

from __future__ import annotations

import subprocess
import sys
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Connection, Engine, text
from sqlalchemy.exc import IntegrityError

from app.config import Settings
from app.db import create_db_engine
from app.main import create_app
from app.services.server_identity import get_server_instance_id
from tests.conftest import run_alembic_downgrade, run_alembic_upgrade

REVISION_0007 = "0007_map_library_point_binding"
REVISION_0008 = "0008_v2_contracts_and_member_mode"
REVISION_0009 = "0009_event_soft_delete_format_clone"

RUN_V2_COLUMNS = (
    "athlete_id",
    "entry_mode",
    "track_status",
    "expected_track_segments",
    "group_name_snapshot",
)
EVENT_V2_COLUMNS = ("photo_purged_at", "allow_post_event_training")

# Pre-0008 constraints/indexes that the SQLite batch rebuilds must not drop.
RUN_LEGACY_CONSTRAINTS = (
    "fk_runs_event_id_events",
    "uq_runs_id_event",
    "uq_runs_event_bib",
    "uq_runs_event_join_request",
    "ck_runs_phase",
    "ck_runs_outcome",
    "ck_runs_appeal_state",
    "ck_runs_finish_type",
    "ck_runs_upload_state",
    "ck_runs_clock_review_state",
    "ck_runs_token_version",
)
EVENT_LEGACY_CONSTRAINTS = (
    "ck_events_status",
    "ck_events_map_mode",
    "ck_events_max_runners",
    "ck_events_gps_radius_m",
    "ck_events_course_revision",
    "ck_events_state_version",
    "ck_events_rule_version",
)
RUN_LEGACY_INDEXES = (
    "ix_runs_event_id",
    "ix_runs_event_phase",
    "ix_runs_event_device",
    "ix_runs_upload_state",
)

LEGACY_TABLES = (
    "events",
    "runs",
    "checkpoints",
    "punch_attempts",
    "takeover_codes",
    "base_images",
    "survey_collections",
    "survey_points",
    "map_library_assets",
)

HEAD_TABLES = frozenset(
    {
        "alembic_version",
        "events",
        "checkpoints",
        "punch_attempts",
        "takeover_codes",
        "base_images",
        "survey_collections",
        "survey_points",
        "map_library_assets",
        "runs",
        "athletes",
        "training_runs",
        "run_tracks",
    }
)
REVISION_0007_TABLES = HEAD_TABLES - {"athletes", "training_runs", "run_tracks"}


# ---------------------------------------------------------------------------
# Generic SQLite / engine helpers
# ---------------------------------------------------------------------------


def _database_url(tmp_path: Path, filename: str) -> str:
    return f"sqlite:///{(tmp_path / filename).as_posix()}"


@contextmanager
def _engine_for(database_url: str) -> Iterator[Engine]:
    engine = create_db_engine(database_url)
    try:
        yield engine
    finally:
        engine.dispose()


def _insert_statement(table: str, values: dict[str, Any]) -> str:
    columns = ", ".join(values)
    placeholders = ", ".join(f":{key}" for key in values)
    return f"INSERT INTO {table} ({columns}) VALUES ({placeholders})"


def _insert(conn: Connection, table: str, values: dict[str, Any]) -> None:
    conn.execute(text(_insert_statement(table, values)), values)


def _execute_expecting_integrity_error(
    engine: Engine,
    statement: str,
    params: dict[str, Any] | None = None,
    *,
    match: str | None = None,
) -> None:
    """Run a statement that must fail with ``IntegrityError`` and roll back.

    The transaction is always rolled back so the same engine/connection pool
    stays usable for the valid writes that follow a rejected constraint check.
    """
    with engine.connect() as conn:
        transaction = conn.begin()
        try:
            conn.execute(text(statement), params or {})
        except IntegrityError as exc:
            if transaction.is_active:
                transaction.rollback()
            message = str(exc.orig)
            if match is not None:
                assert match in message, f"expected {match!r} in {message!r}"
            return
        if transaction.is_active:
            transaction.rollback()
        pytest.fail(f"expected IntegrityError for statement: {statement}")


def _insert_expecting_integrity_error(
    engine: Engine,
    table: str,
    values: dict[str, Any],
    *,
    match: str | None = None,
) -> None:
    _execute_expecting_integrity_error(engine, _insert_statement(table, values), values, match=match)


def _count(engine: Engine, table: str) -> int:
    with engine.connect() as conn:
        return int(conn.execute(text(f"SELECT COUNT(*) FROM {table}")).scalar_one())


def _table_names(engine: Engine) -> set[str]:
    with engine.connect() as conn:
        rows = conn.execute(
            text("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        ).scalars()
        return set(rows)


def _column_names(engine: Engine, table: str) -> list[str]:
    with engine.connect() as conn:
        rows = conn.execute(text(f'PRAGMA table_info("{table}")')).mappings().all()
    return [str(row["name"]) for row in rows]


def _sqlite_master_sql(engine: Engine, object_type: str, name: str) -> str:
    with engine.connect() as conn:
        sql = conn.execute(
            text("SELECT sql FROM sqlite_master WHERE type = :object_type AND name = :name"),
            {"object_type": object_type, "name": name},
        ).scalar_one()
    return str(sql)


def _foreign_keys(engine: Engine, table: str) -> list[dict[str, Any]]:
    with engine.connect() as conn:
        rows = conn.execute(text(f'PRAGMA foreign_key_list("{table}")')).mappings().all()
    return [dict(row) for row in rows]


def _index_names(engine: Engine) -> set[str]:
    with engine.connect() as conn:
        rows = conn.execute(text("SELECT name FROM sqlite_master WHERE type = 'index'")).scalars()
        return set(rows)


def _index_columns(engine: Engine, index_name: str) -> list[str]:
    with engine.connect() as conn:
        rows = conn.execute(text(f'PRAGMA index_info("{index_name}")')).mappings().all()
    return [str(row["name"]) for row in sorted(rows, key=lambda row: row["seqno"])]


def _index_list(engine: Engine, table: str) -> dict[str, dict[str, Any]]:
    with engine.connect() as conn:
        rows = conn.execute(text(f'PRAGMA index_list("{table}")')).mappings().all()
    return {str(row["name"]): dict(row) for row in rows}


def _alembic_version(engine: Engine) -> str:
    with engine.connect() as conn:
        return str(conn.execute(text("SELECT version_num FROM alembic_version")).scalar_one())


def _foreign_key_violations(engine: Engine) -> list[tuple[Any, ...]]:
    with engine.connect() as conn:
        return [tuple(row) for row in conn.execute(text("PRAGMA foreign_key_check")).all()]


def _fetch_rows(engine: Engine, table: str, columns: list[str]) -> list[dict[str, Any]]:
    with engine.connect() as conn:
        rows = conn.execute(text(f'SELECT {", ".join(columns)} FROM "{table}" ORDER BY id')).mappings().all()
    return [dict(row) for row in rows]


def _snapshot(engine: Engine, tables: tuple[str, ...]) -> dict[str, dict[str, Any]]:
    snapshot: dict[str, dict[str, Any]] = {}
    for table in tables:
        columns = _column_names(engine, table)
        snapshot[table] = {"columns": columns, "rows": _fetch_rows(engine, table, columns)}
    return snapshot


# ---------------------------------------------------------------------------
# Value builders and seed data
# ---------------------------------------------------------------------------


def _event_values(event_id: int, name: str = "测试赛") -> dict[str, Any]:
    return {
        "id": event_id,
        "name": name,
        "admin_pin_hash": "pin-hash",
        "created_at": 1_700_000_000_000,
    }


def _athlete_values(athlete_id: int, member_code: str, *, name: str = "队员") -> dict[str, Any]:
    return {
        "id": athlete_id,
        "member_code": member_code,
        "name": name,
        "pin_hash": "pin-hash",
        "created_at": 1_700_000_000_000,
        "updated_at": 1_700_000_000_000,
    }


def _run_values(
    run_id: int,
    event_id: int,
    *,
    entry_mode: str = "LIGHTWEIGHT",
    athlete_id: int | None = None,
    track_status: str | None = None,
    bib: str | None = None,
) -> dict[str, Any]:
    values: dict[str, Any] = {
        "id": run_id,
        "event_id": event_id,
        "player_name": f"选手{run_id}",
        "bib": bib if bib is not None else f"B{run_id:03d}",
        "join_request_id": f"jr-{run_id}",
        "device_id": f"dev-{run_id}",
        "token_hash": f"th-{run_id}",
        "entry_mode": entry_mode,
        "athlete_id": athlete_id,
    }
    if track_status is not None:
        values["track_status"] = track_status
    return values


def _training_run_values(
    training_run_id: int,
    event_id: int,
    athlete_id: int,
    *,
    client_training_id: str | None = None,
) -> dict[str, Any]:
    return {
        "id": training_run_id,
        "event_id": event_id,
        "athlete_id": athlete_id,
        "client_training_id": client_training_id or f"ct-{training_run_id}",
        "prepared_at": 1_700_000_000_000,
        "expires_at": 1_700_000_300_000,
    }


def _track_values(
    *,
    owner_type: str = "RACE",
    run_id: int | None = None,
    event_id: int | None = None,
    training_run_id: int | None = None,
    segment_key: str = "seg-1",
    segment_seq: int = 1,
    point_count: int = 5,
    cleaned_point_count: int = 4,
    total_distance_m: float = 12.5,
) -> dict[str, Any]:
    return {
        "owner_type": owner_type,
        "run_id": run_id,
        "event_id": event_id,
        "training_run_id": training_run_id,
        "segment_key": segment_key,
        "segment_seq": segment_seq,
        "start_boot_id": "boot-1",
        "start_elapsed_ms": 1_000,
        "content_sha256": "a" * 64,
        "point_count": point_count,
        "cleaned_point_count": cleaned_point_count,
        "total_distance_m": total_distance_m,
        "points_blob": b"track-points",
        "uploaded_at": 1_700_000_000_000,
    }


LEGACY_EVENTS = [
    {
        "id": 1,
        "name": "草稿赛",
        "status": "DRAFT",
        "admin_pin_hash": "pin-hash-1",
        "map_mode": "ONLINE",
        "gps_radius_m": 25,
        "total_distance_m": 3.5,
        "distance_style": '{"mode": "ROUTE"}',
        "created_at": 1_700_000_000_000,
        "rule_version": "LEGACY",
    },
    {
        "id": 2,
        "name": "进行中比赛",
        "status": "PUBLISHED",
        "join_code": "JOIN02",
        "admin_pin_hash": "pin-hash-2",
        "map_mode": "IMAGE",
        "basemap_meta": '{"render_mode": "BASE_MAP"}',
        "course_revision": 2,
        "artifact_revision": 3,
        "artifacts_meta": '{"map": "map.png"}',
        "state_version": 7,
        "max_runners": 80,
        "created_at": 1_700_000_100_000,
        "published_at": 1_700_000_200_000,
        "rule_version": "RETAKE_V2",
    },
    {
        "id": 3,
        "name": "已结束比赛",
        "status": "ENDED",
        "join_code": "JOIN03",
        "admin_pin_hash": "pin-hash-3",
        "map_mode": "ONLINE",
        "created_at": 1_700_000_300_000,
        "published_at": 1_700_000_400_000,
        "ended_at": 1_700_009_000_000,
        "rule_version": "RETAKE_V2",
    },
]

LEGACY_RUNS = [
    {
        "id": 1,
        "event_id": 1,
        "player_name": "张三",
        "bib": "A001",
        "join_request_id": "jr-0001",
        "device_id": "device-1",
        "token_hash": "token-hash-1",
        "token_version": 2,
        "phase": "CLOSED",
        "outcome": "VALID",
        "appeal_state": "NONE",
        "started_at_device": 1_700_000_010_000,
        "finished_at_device": 1_700_000_610_000,
        "started_boot_id": "boot-1",
        "finished_boot_id": "boot-1",
        "started_elapsed_ms": 1_000,
        "finished_elapsed_ms": 601_000,
        "duration_ms": 600_000,
        "server_started_at": 1_700_000_010_100,
        "last_contact_at": 1_700_000_700_000,
        "clock_anomaly": 0,
        "clock_review_state": "NONE",
        "approved_duration_ms": 600_000,
        "upload_state": "READY",
        "finish_type": "FINISHED",
        "expected_attempt_ids": '["att-1", "att-2"]',
        "finish_received_at": 1_700_000_700_100,
        "result_ready_at": 1_700_000_700_200,
        "result_detail": '{"duration_ms": 600000, "outcome": "VALID", "controls": [{"code": "31", "passed": true}]}',
    },
    {
        "id": 2,
        "event_id": 2,
        "player_name": "李四",
        "bib": "B001",
        "join_request_id": "jr-0002",
        "device_id": "device-2",
        "token_hash": "token-hash-2",
        "token_version": 1,
        "phase": "CLOSED",
        "outcome": "ABANDONED",
        "appeal_state": "NONE",
        "started_at_device": 1_700_000_020_000,
        "finished_at_device": 1_700_000_120_000,
        "started_boot_id": "boot-2",
        "finished_boot_id": "boot-2",
        "started_elapsed_ms": 2_000,
        "finished_elapsed_ms": 102_000,
        "duration_ms": 100_000,
        "upload_state": "READY",
        "finish_type": "ABANDONED",
        "expected_attempt_ids": '["att-3"]',
        "finish_received_at": 1_700_000_130_000,
        "result_ready_at": 1_700_000_130_100,
        "result_detail": '{"outcome": "ABANDONED", "reason": "VOLUNTARY"}',
    },
    {
        "id": 3,
        "event_id": 3,
        "player_name": "王五",
        "bib": "C001",
        "join_request_id": "jr-0003",
        "device_id": "device-3",
        "token_hash": "token-hash-3",
        "token_version": 1,
        "phase": "CLOSED",
        "appeal_state": "NONE",
        "registration_cancelled_at": 1_700_000_500_000,
    },
    {
        "id": 4,
        "event_id": 1,
        "player_name": "赵六",
        "bib": "A002",
        "join_request_id": "jr-0004",
        "device_id": "device-4",
        "token_hash": "token-hash-4",
        "token_version": 1,
        "phase": "CLOSED",
        "outcome": "DNF",
        "appeal_state": "CONFIRMED",
        "finish_type": "FINISHED",
        "upload_state": "READY",
        "expected_attempt_ids": '["att-4"]',
        "result_detail": '{"outcome": "DNF", "missing": ["32"]}',
    },
]

LEGACY_SURVEY_COLLECTIONS = [
    {
        "id": 1,
        "event_id": 1,
        "batch_id": "batch-000001",
        "name": "现场采集",
        "content_sha256": "c" * 64,
        "point_count": 2,
        "device_id": "device-1",
        "created_at": 1_700_000_800_000,
    },
    {
        "id": 2,
        "event_id": 2,
        "batch_id": "batch-000002",
        "name": "第二场采集",
        "content_sha256": "d" * 64,
        "point_count": 1,
        "device_id": "device-2",
        "created_at": 1_700_000_810_000,
    },
]

LEGACY_SURVEY_POINTS = [
    {
        "id": 1,
        "collection_id": 1,
        "client_point_id": "pt-0001",
        "seq": 0,
        "lng_wgs84": 116.3000,
        "lat_wgs84": 40.0000,
        "accuracy_m": 3.0,
        "captured_at_device": 1_700_000_801_000,
        "note": "起点",
    },
    {
        "id": 2,
        "collection_id": 1,
        "client_point_id": "pt-0002",
        "seq": 1,
        "lng_wgs84": 116.3020,
        "lat_wgs84": 40.0010,
        "accuracy_m": 4.5,
        "captured_at_device": 1_700_000_802_000,
    },
    {
        "id": 3,
        "collection_id": 2,
        "client_point_id": "pt-0001",
        "seq": 0,
        "lng_wgs84": 116.4000,
        "lat_wgs84": 40.1000,
        "captured_at_device": 1_700_000_811_000,
    },
]

LEGACY_CHECKPOINTS = [
    {
        "id": 1,
        "event_id": 1,
        "kind": "START",
        "seq": 1,
        "lng_gcj02": 116.3,
        "lat_gcj02": 40.0,
        "code": "S1",
    },
    {
        "id": 2,
        "event_id": 1,
        "kind": "CONTROL",
        "seq": 2,
        "lng_gcj02": 116.301,
        "lat_gcj02": 40.001,
        "code": "31",
        "label_dx_mm": 1.5,
        "label_dy_mm": -2.0,
        "survey_point_id": "pt-0001",
    },
    {
        "id": 3,
        "event_id": 1,
        "kind": "FINISH",
        "seq": 3,
        "lng_gcj02": 116.302,
        "lat_gcj02": 40.002,
        "code": "F1",
    },
    {
        "id": 4,
        "event_id": 2,
        "kind": "CONTROL",
        "seq": 1,
        "code": "41",
        "survey_point_id": "pt-0002",
        "bound_survey_point_id": 2,
    },
]

LEGACY_PUNCH_ATTEMPTS = [
    {
        "id": 1,
        "run_id": 1,
        "client_attempt_id": "att-1",
        "seq": 1,
        "attempt_seq": 1,
        "captured_at_device": 1_700_000_030_000,
        "captured_boot_id": "boot-1",
        "captured_elapsed_ms": 21_000,
        "lng_wgs84": 116.3001,
        "lat_wgs84": 40.0001,
        "accuracy_m": 5.0,
        "gps_fix_age_ms": 120,
        "gps_provider": "gps",
        "lng_gcj02": 116.3005,
        "lat_gcj02": 40.0005,
        "distance_m": 3.2,
        "gps_pass": 1,
        "photo_path": "attempts/att-1.jpg",
        "content_sha256": "a" * 64,
        "ocr_status": "DONE",
        "ocr_raw": '{"code": "31"}',
        "ocr_code": "31",
        "ocr_pass": 1,
    },
    {
        "id": 2,
        "run_id": 1,
        "client_attempt_id": "att-2",
        "seq": 2,
        "attempt_seq": 2,
        "captured_at_device": 1_700_000_040_000,
        "captured_boot_id": "boot-1",
        "captured_elapsed_ms": 41_000,
        "photo_path": "attempts/att-2.jpg",
        "content_sha256": "b" * 64,
        "ocr_status": "PENDING",
    },
    {
        "id": 3,
        "run_id": 2,
        "client_attempt_id": "att-3",
        "seq": 1,
        "attempt_seq": 1,
        "captured_at_device": 1_700_000_050_000,
        "captured_boot_id": "boot-2",
        "captured_elapsed_ms": 11_000,
        "photo_path": "attempts/att-3.jpg",
        "content_sha256": "c" * 64,
        "ocr_status": "SKIPPED_GPS_PASS",
        "gps_pass": 1,
    },
]

LEGACY_TAKEOVER_CODES = [
    {
        "id": 1,
        "event_id": 1,
        "run_id": 1,
        "request_id": "req-0001",
        "code_hash": "code-hash-1",
        "expires_at": 1_700_001_000_000,
        "created_at": 1_700_000_050_000,
    },
    {
        "id": 2,
        "event_id": 2,
        "run_id": 2,
        "request_id": "req-0002",
        "code_hash": "code-hash-2",
        "expires_at": 1_700_001_000_000,
        "consumed_at": 1_700_000_060_000,
        "created_at": 1_700_000_055_000,
    },
]

LEGACY_BASE_IMAGES = [
    {
        "id": 1,
        "event_id": 2,
        "storage_key": "events/2/base-image.png",
        "original_filename": "map.png",
        "mime_type": "image/png",
        "size_bytes": 2048,
        "content_sha256": "b" * 64,
        "width_px": 800,
        "height_px": 600,
        "exif_orientation": 1,
        "created_at": 1_700_000_600_000,
        "render_mode": "BASE_MAP",
    },
]

LEGACY_MAP_LIBRARY_ASSETS = [
    {
        "id": 1,
        "name": "校园底图",
        "storage_key": "map-library/asset-1.png",
        "original_filename": "campus.png",
        "mime_type": "image/png",
        "render_mode": "BASE_MAP",
        "size_bytes": 4096,
        "content_sha256": "e" * 64,
        "width_px": 1024,
        "height_px": 768,
        "exif_orientation": 1,
        "created_at": 1_700_000_650_000,
    },
]


def _seed_legacy_data(database_url: str) -> None:
    """Populate every pre-0008 table with representative historical data."""
    rows_by_table = (
        ("events", LEGACY_EVENTS),
        ("runs", LEGACY_RUNS),
        ("survey_collections", LEGACY_SURVEY_COLLECTIONS),
        ("survey_points", LEGACY_SURVEY_POINTS),
        ("checkpoints", LEGACY_CHECKPOINTS),
        ("punch_attempts", LEGACY_PUNCH_ATTEMPTS),
        ("takeover_codes", LEGACY_TAKEOVER_CODES),
        ("base_images", LEGACY_BASE_IMAGES),
        ("map_library_assets", LEGACY_MAP_LIBRARY_ASSETS),
    )
    with _engine_for(database_url) as engine, engine.begin() as conn:
        for table, rows in rows_by_table:
            for row in rows:
                _insert(conn, table, row)


def _seed_v2_owners(engine: Engine) -> None:
    """Seed the two events, two athletes, race runs and training runs used by G02."""
    with engine.begin() as conn:
        _insert(conn, "events", _event_values(1, "赛事A"))
        _insert(conn, "events", _event_values(2, "赛事B"))
        _insert(conn, "athletes", _athlete_values(1, "M-001"))
        _insert(conn, "athletes", _athlete_values(2, "M-002"))
        _insert(conn, "runs", _run_values(101, 1, bib="R101"))
        _insert(
            conn,
            "runs",
            _run_values(102, 1, entry_mode="MEMBER", athlete_id=1, bib="R102", track_status="RECORDING"),
        )
        _insert(conn, "runs", _run_values(201, 2, bib="R201"))
        _insert(conn, "training_runs", _training_run_values(301, 1, 1))
        _insert(conn, "training_runs", _training_run_values(302, 1, 2))
        _insert(conn, "training_runs", _training_run_values(303, 2, 2))


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def head_url(tmp_path: Path) -> str:
    url = _database_url(tmp_path, "head.db")
    run_alembic_upgrade(url, "head")
    return url


@pytest.fixture
def head_engine(head_url: str) -> Iterator[Engine]:
    with _engine_for(head_url) as engine:
        yield engine


# ---------------------------------------------------------------------------
# G01: schema / backfill assertions
# ---------------------------------------------------------------------------


def _assert_v2_schema(engine: Engine) -> None:
    assert _table_names(engine) == set(HEAD_TABLES)

    runs_columns = _column_names(engine, "runs")
    for column in RUN_V2_COLUMNS:
        assert column in runs_columns, column
    event_columns = _column_names(engine, "events")
    for column in EVENT_V2_COLUMNS:
        assert column in event_columns, column

    assert _index_columns(engine, "ix_runs_athlete_id") == ["athlete_id"]

    # Partial unique indexes must keep their SQLite WHERE predicates.
    run_index_sql = _sqlite_master_sql(engine, "index", "uq_run_tracks_run_segment")
    training_index_sql = _sqlite_master_sql(engine, "index", "uq_run_tracks_training_segment")
    assert run_index_sql.startswith("CREATE UNIQUE INDEX uq_run_tracks_run_segment")
    assert "WHERE run_id IS NOT NULL" in run_index_sql
    assert "training_run_id" not in run_index_sql
    assert training_index_sql.startswith("CREATE UNIQUE INDEX uq_run_tracks_training_segment")
    assert "WHERE training_run_id IS NOT NULL" in training_index_sql
    assert "run_id IS NOT NULL" not in training_index_sql.replace("training_run_id IS NOT NULL", "")
    assert _index_columns(engine, "uq_run_tracks_run_segment") == ["run_id", "segment_key"]
    assert _index_columns(engine, "uq_run_tracks_training_segment") == ["training_run_id", "segment_key"]
    run_track_indexes = _index_list(engine, "run_tracks")
    for index_name in ("uq_run_tracks_run_segment", "uq_run_tracks_training_segment"):
        assert run_track_indexes[index_name]["unique"] == 1
        assert run_track_indexes[index_name]["partial"] == 1

    # Named constraints must survive the SQLite batch table rebuild.
    ddl_by_table = {
        table: _sqlite_master_sql(engine, "table", table)
        for table in ("events", "runs", "run_tracks", "athletes", "training_runs")
    }
    required_constraints = {
        "runs": (
            "fk_runs_athlete_id_athletes",
            "fk_runs_event_id_events",
            "uq_runs_id_event",
            "ck_runs_entry_mode_athlete",
            "ck_runs_lightweight_no_track",
            "ck_runs_track_status",
        ),
        "run_tracks": (
            "fk_run_tracks_run_event",
            "fk_run_tracks_training_run_id_training_runs",
            "ck_run_tracks_owner_type",
            "ck_run_tracks_ownership",
            "ck_run_tracks_segment_seq",
            "ck_run_tracks_point_count",
            "ck_run_tracks_cleaned_point_count",
            "ck_run_tracks_total_distance_m",
        ),
        "athletes": (
            "uq_athletes_member_code",
            "ck_athletes_member_code",
            "ck_athletes_token_version",
        ),
        "training_runs": (
            "uq_training_runs_athlete_client_training",
            "ck_training_runs_status",
            "ck_training_runs_rule_version",
            "ck_training_runs_outcome",
            "ck_training_runs_track_status",
            "fk_training_runs_event_id_events",
            "fk_training_runs_athlete_id_athletes",
        ),
    }
    for table, names in required_constraints.items():
        for name in names:
            assert name in ddl_by_table[table], f"{table} is missing constraint {name}"
    for name in RUN_LEGACY_CONSTRAINTS:
        assert name in ddl_by_table["runs"], f"runs lost legacy constraint {name}"
    for name in EVENT_LEGACY_CONSTRAINTS:
        assert name in ddl_by_table["events"], f"events lost legacy constraint {name}"
    head_indexes = _index_names(engine)
    for name in RUN_LEGACY_INDEXES:
        assert name in head_indexes, f"runs lost legacy index {name}"

    # Foreign key actions, checked through SQLite's live foreign-key metadata.
    runs_fks = _foreign_keys(engine, "runs")
    athlete_fks = [fk for fk in runs_fks if fk["table"] == "athletes"]
    assert len(athlete_fks) == 1
    assert athlete_fks[0]["from"] == "athlete_id"
    assert athlete_fks[0]["to"] == "id"
    assert athlete_fks[0]["on_delete"] == "RESTRICT"
    event_fks = [fk for fk in runs_fks if fk["table"] == "events"]
    assert len(event_fks) == 1
    assert event_fks[0]["from"] == "event_id"
    assert event_fks[0]["on_delete"] == "CASCADE"

    track_fks = _foreign_keys(engine, "run_tracks")
    race_fks = [fk for fk in track_fks if fk["table"] == "runs"]
    assert len(race_fks) == 2
    assert {fk["from"] for fk in race_fks} == {"run_id", "event_id"}
    assert {fk["to"] for fk in race_fks} == {"id", "event_id"}
    assert len({fk["id"] for fk in race_fks}) == 1
    assert all(fk["on_delete"] == "CASCADE" for fk in race_fks)
    training_track_fks = [fk for fk in track_fks if fk["table"] == "training_runs"]
    assert len(training_track_fks) == 1
    assert training_track_fks[0]["from"] == "training_run_id"
    assert training_track_fks[0]["to"] == "id"
    assert training_track_fks[0]["on_delete"] == "CASCADE"

    training_run_fks = {fk["table"]: fk for fk in _foreign_keys(engine, "training_runs")}
    assert training_run_fks["events"]["from"] == "event_id"
    assert training_run_fks["events"]["on_delete"] == "CASCADE"
    assert training_run_fks["athletes"]["from"] == "athlete_id"
    assert training_run_fks["athletes"]["on_delete"] == "RESTRICT"


def _assert_upgraded_state(engine: Engine, legacy: dict[str, dict[str, Any]]) -> None:
    assert _alembic_version(engine) == REVISION_0008
    assert _foreign_key_violations(engine) == []
    _assert_v2_schema(engine)

    # Every legacy column and value must survive the batch rebuild untouched.
    for table in LEGACY_TABLES:
        assert _fetch_rows(engine, table, legacy[table]["columns"]) == legacy[table]["rows"], table

    runs = _fetch_rows(
        engine,
        "runs",
        ["id", "entry_mode", "athlete_id", "track_status", "expected_track_segments", "group_name_snapshot"],
    )
    assert len(runs) == len(legacy["runs"]["rows"])
    for row in runs:
        assert row["entry_mode"] == "LIGHTWEIGHT", row
        assert row["athlete_id"] is None, row
        assert row["track_status"] == "NONE", row
        assert row["expected_track_segments"] is None, row
        assert row["group_name_snapshot"] is None, row

    events = _fetch_rows(engine, "events", ["id", "allow_post_event_training", "photo_purged_at"])
    assert len(events) == len(legacy["events"]["rows"])
    for row in events:
        assert row["allow_post_event_training"] == 1, row
        assert row["photo_purged_at"] is None, row

    assert _count(engine, "athletes") == 0
    assert _count(engine, "training_runs") == 0
    assert _count(engine, "run_tracks") == 0


def test_g01_legacy_0007_upgrade_downgrade_reupgrade(tmp_path: Path) -> None:
    url = _database_url(tmp_path, "legacy-cycle.db")
    run_alembic_upgrade(url, REVISION_0007)
    _seed_legacy_data(url)

    with _engine_for(url) as engine:
        assert _alembic_version(engine) == REVISION_0007
        assert _table_names(engine) == set(REVISION_0007_TABLES)
        assert _foreign_key_violations(engine) == []
        legacy = _snapshot(engine, LEGACY_TABLES)

    assert len(legacy["runs"]["rows"]) == 4
    assert {row["status"] for row in legacy["events"]["rows"]} == {"DRAFT", "PUBLISHED", "ENDED"}
    assert any(row["ended_at"] is not None for row in legacy["events"]["rows"])
    runs_by_id = {row["id"]: row for row in legacy["runs"]["rows"]}
    assert runs_by_id[1]["outcome"] == "VALID"
    assert runs_by_id[1]["finish_type"] == "FINISHED"
    assert runs_by_id[1]["result_detail"] == LEGACY_RUNS[0]["result_detail"]
    assert runs_by_id[1]["expected_attempt_ids"] == LEGACY_RUNS[0]["expected_attempt_ids"]
    assert runs_by_id[2]["outcome"] == "ABANDONED"
    assert runs_by_id[2]["result_detail"] == LEGACY_RUNS[1]["result_detail"]
    assert runs_by_id[3]["registration_cancelled_at"] == 1_700_000_500_000
    assert runs_by_id[3]["outcome"] is None
    for table in LEGACY_TABLES:
        assert legacy[table]["rows"], f"seed produced no rows for {table}"

    # 0007 -> 0008: backfill, new tables/columns/constraints and FK integrity.
    run_alembic_upgrade(url, REVISION_0008)
    with _engine_for(url) as engine:
        _assert_upgraded_state(engine, legacy)

    # 0008 -> 0007: new schema objects vanish, legacy rows stay byte-for-byte intact.
    run_alembic_downgrade(url, REVISION_0007)
    with _engine_for(url) as engine:
        assert _alembic_version(engine) == REVISION_0007
        assert _foreign_key_violations(engine) == []
        assert _table_names(engine) == set(REVISION_0007_TABLES)
        for table in LEGACY_TABLES:
            assert _fetch_rows(engine, table, legacy[table]["columns"]) == legacy[table]["rows"], table

        run_columns = _column_names(engine, "runs")
        for column in RUN_V2_COLUMNS:
            assert column not in run_columns
        event_columns = _column_names(engine, "events")
        for column in EVENT_V2_COLUMNS:
            assert column not in event_columns

        index_names = _index_names(engine)
        for name in (
            "ix_runs_athlete_id",
            "ix_run_tracks_event_id",
            "uq_run_tracks_run_segment",
            "uq_run_tracks_training_segment",
            "ix_training_runs_event_id",
            "ix_training_runs_athlete_id",
        ):
            assert name not in index_names
        for name in RUN_LEGACY_INDEXES:
            assert name in index_names

        runs_ddl = _sqlite_master_sql(engine, "table", "runs")
        for name in (
            "ck_runs_entry_mode_athlete",
            "ck_runs_lightweight_no_track",
            "ck_runs_track_status",
            "fk_runs_athlete_id_athletes",
        ):
            assert name not in runs_ddl
        for name in RUN_LEGACY_CONSTRAINTS:
            assert name in runs_ddl, f"downgraded runs lost legacy constraint {name}"
        events_ddl = _sqlite_master_sql(engine, "table", "events")
        for name in ("photo_purged_at", "allow_post_event_training"):
            assert name not in events_ddl
        for name in EVENT_LEGACY_CONSTRAINTS:
            assert name in events_ddl, f"downgraded events lost legacy constraint {name}"
        assert {fk["table"] for fk in _foreign_keys(engine, "runs")} == {"events"}
        takeover_fks = _foreign_keys(engine, "takeover_codes")
        assert any(
            fk["table"] == "runs" and fk["to"] == "event_id" and fk["on_delete"] == "CASCADE" for fk in takeover_fks
        )

    # 0007 -> 0008 again: the re-upgrade must backfill identically.
    run_alembic_upgrade(url, REVISION_0008)
    with _engine_for(url) as engine:
        _assert_upgraded_state(engine, legacy)


def test_0009_event_lifecycle_migration_preserves_0008_data(tmp_path: Path) -> None:
    url = _database_url(tmp_path, "event-lifecycle-cycle.db")
    run_alembic_upgrade(url, REVISION_0008)
    _seed_legacy_data(url)
    with _engine_for(url) as engine:
        before = _snapshot(engine, LEGACY_TABLES)
        assert _alembic_version(engine) == REVISION_0008
        assert _foreign_key_violations(engine) == []

    def assert_preserved(engine: Engine) -> None:
        assert _foreign_key_violations(engine) == []
        for table, snapshot in before.items():
            assert _fetch_rows(engine, table, snapshot["columns"]) == snapshot["rows"], table

    def assert_upgraded(engine: Engine) -> None:
        assert _alembic_version(engine) == REVISION_0009
        assert_preserved(engine)
        assert _fetch_rows(engine, "events", ["id", "format_tag", "deleted_at", "cloned_from_event_id"]) == [
            {"id": row["id"], "format_tag": "STANDARD", "deleted_at": None, "cloned_from_event_id": None}
            for row in before["events"]["rows"]
        ]
        assert "ix_events_deleted_at" in _index_list(engine, "events")
        assert _index_columns(engine, "ix_events_deleted_at") == ["deleted_at"]
        assert any(
            fk["from"] == "cloned_from_event_id"
            and fk["table"] == "events"
            and fk["to"] == "id"
            and fk["on_delete"] == "SET NULL"
            for fk in _foreign_keys(engine, "events")
        )
        _insert_expecting_integrity_error(
            engine, "events", {**_event_values(90), "format_tag": "INVALID"}, match="ck_events_format_tag"
        )
        _insert_expecting_integrity_error(
            engine, "events", {**_event_values(90), "cloned_from_event_id": 999}, match="FOREIGN KEY"
        )

    run_alembic_upgrade(url)
    with _engine_for(url) as engine:
        assert_upgraded(engine)
        with engine.begin() as conn:
            _insert(conn, "events", _event_values(90))
            _insert(conn, "events", {**_event_values(91), "cloned_from_event_id": 90, "format_tag": "NIGHT"})
            conn.execute(text("DELETE FROM events WHERE id = 90"))
            assert conn.execute(
                text("SELECT format_tag, cloned_from_event_id FROM events WHERE id = 91")
            ).one() == ("NIGHT", None)
            conn.execute(text("DELETE FROM events WHERE id = 91"))
        assert _foreign_key_violations(engine) == []

    run_alembic_downgrade(url, REVISION_0008)
    with _engine_for(url) as engine:
        assert _alembic_version(engine) == REVISION_0008
        assert _column_names(engine, "events") == before["events"]["columns"]
        assert "ix_events_deleted_at" not in _index_list(engine, "events")
        assert_preserved(engine)

    run_alembic_upgrade(url)
    with _engine_for(url) as engine:
        assert_upgraded(engine)


def test_g01_upgraded_legacy_db_accepts_member_run_and_tracks(tmp_path: Path) -> None:
    url = _database_url(tmp_path, "legacy-member.db")
    run_alembic_upgrade(url, REVISION_0007)
    _seed_legacy_data(url)
    run_alembic_upgrade(url, "head")

    with _engine_for(url) as engine:
        with engine.begin() as conn:
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
            _insert(conn, "athletes", _athlete_values(1, "M-001", name="队员甲"))
            _insert(
                conn,
                "runs",
                _run_values(101, 1, entry_mode="MEMBER", athlete_id=1, bib="M101", track_status="RECORDING"),
            )
            _insert(
                conn,
                "run_tracks",
                _track_values(owner_type="RACE", run_id=1, event_id=1, segment_key="legacy-race-1"),
            )
            _insert(
                conn,
                "run_tracks",
                _track_values(owner_type="RACE", run_id=101, event_id=1, segment_key="member-race-1"),
            )
            _insert(conn, "training_runs", _training_run_values(201, 1, 1))
            _insert(
                conn,
                "run_tracks",
                _track_values(owner_type="TRAINING", training_run_id=201, segment_key="training-seg-1"),
            )

        assert _foreign_key_violations(engine) == []
        runs = {
            row["id"]: row for row in _fetch_rows(engine, "runs", ["id", "entry_mode", "athlete_id", "track_status"])
        }
        assert runs[1] == {
            "id": 1,
            "entry_mode": "LIGHTWEIGHT",
            "athlete_id": None,
            "track_status": "NONE",
        }
        assert runs[101] == {
            "id": 101,
            "entry_mode": "MEMBER",
            "athlete_id": 1,
            "track_status": "RECORDING",
        }
        assert _fetch_rows(
            engine,
            "run_tracks",
            ["owner_type", "run_id", "event_id", "training_run_id", "segment_key"],
        ) == [
            {
                "owner_type": "RACE",
                "run_id": 1,
                "event_id": 1,
                "training_run_id": None,
                "segment_key": "legacy-race-1",
            },
            {
                "owner_type": "RACE",
                "run_id": 101,
                "event_id": 1,
                "training_run_id": None,
                "segment_key": "member-race-1",
            },
            {
                "owner_type": "TRAINING",
                "run_id": None,
                "event_id": None,
                "training_run_id": 201,
                "segment_key": "training-seg-1",
            },
        ]
        # The upgraded legacy rows stay untouched by the new member-mode writes.
        assert _count(engine, "runs") == 5
        assert _count(engine, "run_tracks") == 3


def test_g01_run_entry_mode_athlete_and_lightweight_track_checks(head_engine: Engine) -> None:
    with head_engine.begin() as conn:
        _insert(conn, "events", _event_values(1))
        _insert(conn, "athletes", _athlete_values(1, "M-001"))

    _insert_expecting_integrity_error(
        head_engine,
        "runs",
        _run_values(1, 1, entry_mode="MEMBER", athlete_id=None, bib="BAD01"),
        match="ck_runs_entry_mode_athlete",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "runs",
        _run_values(2, 1, entry_mode="LIGHTWEIGHT", athlete_id=1, bib="BAD02"),
        match="ck_runs_entry_mode_athlete",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "runs",
        _run_values(3, 1, entry_mode="LIGHTWEIGHT", athlete_id=None, bib="BAD03", track_status="RECORDING"),
        match="ck_runs_lightweight_no_track",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "runs",
        _run_values(4, 1, entry_mode="LIGHTWEIGHT", athlete_id=None, bib="BAD04", track_status="UPLOADED"),
        match="ck_runs_lightweight_no_track",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "runs",
        _run_values(5, 1, entry_mode="MEMBER", athlete_id=1, bib="BAD05", track_status="BOGUS"),
        match="ck_runs_track_status",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "runs",
        _run_values(6, 1, entry_mode="GUEST", athlete_id=1, bib="BAD06"),
        match="ck_runs_entry_mode_athlete",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "runs",
        _run_values(7, 1, entry_mode="MEMBER", athlete_id=999, bib="BAD07"),
        match="FOREIGN KEY constraint failed",
    )

    with head_engine.begin() as conn:
        _insert(
            conn,
            "runs",
            _run_values(10, 1, entry_mode="MEMBER", athlete_id=1, bib="OK01", track_status="RECORDING"),
        )
        _insert(
            conn,
            "runs",
            _run_values(11, 1, entry_mode="MEMBER", athlete_id=1, bib="OK02", track_status="UPLOADED"),
        )
        _insert(
            conn,
            "runs",
            _run_values(12, 1, entry_mode="MEMBER", athlete_id=1, bib="OK03", track_status="FAILED"),
        )
        _insert(conn, "runs", _run_values(13, 1, entry_mode="LIGHTWEIGHT", athlete_id=None, bib="OK04"))

    assert _fetch_rows(head_engine, "runs", ["id", "entry_mode", "athlete_id", "track_status"]) == [
        {"id": 10, "entry_mode": "MEMBER", "athlete_id": 1, "track_status": "RECORDING"},
        {"id": 11, "entry_mode": "MEMBER", "athlete_id": 1, "track_status": "UPLOADED"},
        {"id": 12, "entry_mode": "MEMBER", "athlete_id": 1, "track_status": "FAILED"},
        {"id": 13, "entry_mode": "LIGHTWEIGHT", "athlete_id": None, "track_status": "NONE"},
    ]
    assert _foreign_key_violations(head_engine) == []


def test_g01_athlete_member_code_unique_and_check_constraints(head_engine: Engine) -> None:
    with head_engine.begin() as conn:
        _insert(conn, "athletes", _athlete_values(1, "M-001"))
        _insert(conn, "athletes", _athlete_values(2, "TEAM_A-9"))
        _insert(conn, "athletes", {**_athlete_values(3, "M-003"), "token_version": 4})

    _insert_expecting_integrity_error(
        head_engine,
        "athletes",
        _athlete_values(10, "M-001"),
        match="UNIQUE constraint failed: athletes.member_code",
    )

    invalid_codes = ("m-001", "M 002", "M.003", " M-004", "M-005 ", "M@006", "")
    for index, invalid_code in enumerate(invalid_codes):
        _insert_expecting_integrity_error(
            head_engine,
            "athletes",
            _athlete_values(20 + index, invalid_code),
            match="ck_athletes_member_code",
        )

    _insert_expecting_integrity_error(
        head_engine,
        "athletes",
        {**_athlete_values(40, "M-040"), "token_version": 0},
        match="ck_athletes_token_version",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "athletes",
        {**_athlete_values(41, "M-041"), "token_version": -1},
        match="ck_athletes_token_version",
    )

    with head_engine.connect() as conn:
        rows = [
            dict(row)
            for row in conn.execute(text("SELECT member_code, token_version FROM athletes ORDER BY id")).mappings()
        ]
    assert rows == [
        {"member_code": "M-001", "token_version": 1},
        {"member_code": "TEAM_A-9", "token_version": 1},
        {"member_code": "M-003", "token_version": 4},
    ]


def test_g01_training_run_uniqueness_and_check_constraints(head_engine: Engine) -> None:
    with head_engine.begin() as conn:
        _insert(conn, "events", _event_values(1))
        _insert(conn, "athletes", _athlete_values(1, "M-001"))
        _insert(conn, "athletes", _athlete_values(2, "M-002"))
        _insert(conn, "training_runs", _training_run_values(1, 1, 1, client_training_id="ct-001"))
        _insert(conn, "training_runs", _training_run_values(2, 1, 2, client_training_id="ct-001"))
        _insert(conn, "training_runs", _training_run_values(3, 1, 1, client_training_id="ct-002"))

    _insert_expecting_integrity_error(
        head_engine,
        "training_runs",
        _training_run_values(4, 1, 1, client_training_id="ct-001"),
        match="UNIQUE constraint failed: training_runs.athlete_id, training_runs.client_training_id",
    )

    invalid_checks = (
        ("status", "BOGUS", "ck_training_runs_status"),
        ("rule_version", "V1", "ck_training_runs_rule_version"),
        ("outcome", "BOGUS", "ck_training_runs_outcome"),
        ("track_status", "BOGUS", "ck_training_runs_track_status"),
    )
    for index, (column, value, constraint) in enumerate(invalid_checks):
        values = _training_run_values(10 + index, 1, 1, client_training_id=f"ct-bad-{index}")
        values[column] = value
        _insert_expecting_integrity_error(head_engine, "training_runs", values, match=constraint)

    _insert_expecting_integrity_error(
        head_engine,
        "training_runs",
        _training_run_values(30, 999, 1, client_training_id="ct-no-event"),
        match="FOREIGN KEY constraint failed",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "training_runs",
        _training_run_values(31, 1, 999, client_training_id="ct-no-athlete"),
        match="FOREIGN KEY constraint failed",
    )

    with head_engine.begin() as conn:
        _insert(
            conn,
            "training_runs",
            {
                **_training_run_values(20, 1, 2, client_training_id="ct-valid"),
                "status": "SUBMITTED",
                "rule_version": "LEGACY",
                "outcome": "VALID",
                "track_status": "UPLOADED",
                "punch_detail": '{"controls": []}',
            },
        )
    assert _count(head_engine, "training_runs") == 4
    assert _foreign_key_violations(head_engine) == []


# ---------------------------------------------------------------------------
# G02: run_tracks ownership, uniqueness, CASCADE/RESTRICT
# ---------------------------------------------------------------------------


def test_g02_valid_race_and_training_tracks_insert(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    with head_engine.begin() as conn:
        assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=101, event_id=1, segment_key="race-seg-1"),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=102, event_id=1, segment_key="race-seg-1"),
        )
        # TRAINING carries the empty (run_id, event_id) composite FK tuple and owns via training_run_id.
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=301, segment_key="race-seg-1"),
        )
    assert _fetch_rows(
        head_engine,
        "run_tracks",
        ["owner_type", "run_id", "event_id", "training_run_id", "segment_key"],
    ) == [
        {
            "owner_type": "RACE",
            "run_id": 101,
            "event_id": 1,
            "training_run_id": None,
            "segment_key": "race-seg-1",
        },
        {
            "owner_type": "RACE",
            "run_id": 102,
            "event_id": 1,
            "training_run_id": None,
            "segment_key": "race-seg-1",
        },
        {
            "owner_type": "TRAINING",
            "run_id": None,
            "event_id": None,
            "training_run_id": 301,
            "segment_key": "race-seg-1",
        },
    ]
    assert _foreign_key_violations(head_engine) == []


def test_g02_rejects_cross_event_race_tracks(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    # run 101 belongs to event 1 but claims event 2; run 201 belongs to event 2 but claims event 1.
    _insert_expecting_integrity_error(
        head_engine,
        "run_tracks",
        _track_values(owner_type="RACE", run_id=101, event_id=2, segment_key="cross-a"),
        match="FOREIGN KEY constraint failed",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "run_tracks",
        _track_values(owner_type="RACE", run_id=201, event_id=1, segment_key="cross-b"),
        match="FOREIGN KEY constraint failed",
    )
    assert _count(head_engine, "run_tracks") == 0


def test_g02_rejects_tracks_with_missing_run_event_or_training_run(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    missing_references = (
        _track_values(owner_type="RACE", run_id=999, event_id=1, segment_key="missing-run"),
        _track_values(owner_type="RACE", run_id=101, event_id=999, segment_key="missing-event"),
        _track_values(owner_type="RACE", run_id=999, event_id=999, segment_key="missing-both"),
        _track_values(owner_type="TRAINING", training_run_id=999, segment_key="missing-training"),
    )
    for values in missing_references:
        _insert_expecting_integrity_error(head_engine, "run_tracks", values, match="FOREIGN KEY constraint failed")
    assert _count(head_engine, "run_tracks") == 0


def test_g02_rejects_missing_or_dual_track_ownership(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    invalid_ownership = (
        ("race_missing_run", {"owner_type": "RACE", "event_id": 1}),
        ("race_missing_event", {"owner_type": "RACE", "run_id": 101}),
        ("race_missing_both", {"owner_type": "RACE"}),
        ("training_missing_training_run", {"owner_type": "TRAINING"}),
        (
            "race_with_training_run",
            {"owner_type": "RACE", "run_id": 101, "event_id": 1, "training_run_id": 301},
        ),
        (
            "training_with_race_owner",
            {"owner_type": "TRAINING", "run_id": 101, "event_id": 1, "training_run_id": 301},
        ),
        (
            "training_with_run_only",
            {"owner_type": "TRAINING", "run_id": 101, "training_run_id": 301},
        ),
        (
            "training_with_event_only",
            {"owner_type": "TRAINING", "event_id": 1, "training_run_id": 301},
        ),
    )
    for segment_key, overrides in invalid_ownership:
        values = _track_values(segment_key=segment_key, **overrides)
        _insert_expecting_integrity_error(head_engine, "run_tracks", values, match="ck_run_tracks_ownership")
    assert _count(head_engine, "run_tracks") == 0


def test_g02_rejects_invalid_owner_type(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    invalid_owners = (
        ("guest-race", "GUEST", {"run_id": 101, "event_id": 1}),
        ("lowercase-race", "race", {"run_id": 101, "event_id": 1}),
        ("guest-training", "GUEST", {"training_run_id": 301}),
    )
    for segment_key, owner_type, ownership in invalid_owners:
        values = _track_values(owner_type=owner_type, segment_key=segment_key, **ownership)
        _insert_expecting_integrity_error(head_engine, "run_tracks", values, match="ck_run_tracks_owner_type")
    assert _count(head_engine, "run_tracks") == 0


def test_g02_enforces_partial_unique_segments_per_owner(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    with head_engine.begin() as conn:
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=101, event_id=1, segment_key="seg-1", segment_seq=1),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=301, segment_key="seg-1", segment_seq=1),
        )

    # Same owner + same segment key must be rejected for both ownership kinds.
    _insert_expecting_integrity_error(
        head_engine,
        "run_tracks",
        _track_values(owner_type="RACE", run_id=101, event_id=1, segment_key="seg-1", segment_seq=2),
        match="UNIQUE constraint failed: run_tracks.run_id, run_tracks.segment_key",
    )
    _insert_expecting_integrity_error(
        head_engine,
        "run_tracks",
        _track_values(owner_type="TRAINING", training_run_id=301, segment_key="seg-1", segment_seq=2),
        match="UNIQUE constraint failed: run_tracks.training_run_id, run_tracks.segment_key",
    )

    # Other runs/training runs may reuse the key, and the same owner may add another key.
    with head_engine.begin() as conn:
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=102, event_id=1, segment_key="seg-1", segment_seq=1),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=302, segment_key="seg-1", segment_seq=1),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=101, event_id=1, segment_key="seg-2", segment_seq=2),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=301, segment_key="seg-2", segment_seq=2),
        )
    assert _count(head_engine, "run_tracks") == 6
    assert _foreign_key_violations(head_engine) == []


def test_g02_rejects_invalid_track_measurements(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    invalid_measurements = (
        ("segment_seq must be >= 1", {"segment_seq": 0}, "ck_run_tracks_segment_seq"),
        ("segment_seq must not be negative", {"segment_seq": -1}, "ck_run_tracks_segment_seq"),
        (
            "point_count must not be negative",
            {"point_count": -1, "cleaned_point_count": -1},
            "ck_run_tracks_point_count",
        ),
        ("cleaned_point_count must not be negative", {"cleaned_point_count": -1}, "ck_run_tracks_cleaned_point_count"),
        (
            "cleaned_point_count must not exceed point_count",
            {"point_count": 3, "cleaned_point_count": 4},
            "ck_run_tracks_cleaned_point_count",
        ),
        ("total_distance_m must not be negative", {"total_distance_m": -0.01}, "ck_run_tracks_total_distance_m"),
    )
    for index, (_label, overrides, constraint) in enumerate(invalid_measurements):
        values = _track_values(
            owner_type="RACE", run_id=101, event_id=1, segment_key=f"bad-measure-{index}", segment_seq=1
        )
        values.update(overrides)
        _insert_expecting_integrity_error(head_engine, "run_tracks", values, match=constraint)
    assert _count(head_engine, "run_tracks") == 0

    # Inclusive lower bounds and cleaned == point_count are accepted.
    with head_engine.begin() as conn:
        _insert(
            conn,
            "run_tracks",
            _track_values(
                owner_type="RACE",
                run_id=101,
                event_id=1,
                segment_key="edge-empty",
                segment_seq=1,
                point_count=0,
                cleaned_point_count=0,
                total_distance_m=0.0,
            ),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(
                owner_type="RACE",
                run_id=101,
                event_id=1,
                segment_key="edge-full",
                segment_seq=2,
                point_count=2,
                cleaned_point_count=2,
                total_distance_m=1.5,
            ),
        )
    assert _count(head_engine, "run_tracks") == 2


def test_g02_partial_unique_indexes_in_sqlite_master(head_engine: Engine) -> None:
    with head_engine.connect() as conn:
        rows = {
            str(row["name"]): dict(row)
            for row in conn.execute(
                text(
                    "SELECT name, type, tbl_name, sql FROM sqlite_master "
                    "WHERE type = 'index' AND tbl_name = 'run_tracks'"
                )
            ).mappings()
        }
    assert {"uq_run_tracks_run_segment", "uq_run_tracks_training_segment"} <= set(rows)

    run_index = rows["uq_run_tracks_run_segment"]
    assert run_index["type"] == "index"
    assert run_index["sql"].startswith("CREATE UNIQUE INDEX uq_run_tracks_run_segment ON run_tracks")
    assert "WHERE run_id IS NOT NULL" in run_index["sql"]
    assert "training_run_id" not in run_index["sql"]

    training_index = rows["uq_run_tracks_training_segment"]
    assert training_index["type"] == "index"
    assert training_index["sql"].startswith("CREATE UNIQUE INDEX uq_run_tracks_training_segment ON run_tracks")
    assert "WHERE training_run_id IS NOT NULL" in training_index["sql"]

    index_list = _index_list(head_engine, "run_tracks")
    assert index_list["uq_run_tracks_run_segment"]["unique"] == 1
    assert index_list["uq_run_tracks_run_segment"]["partial"] == 1
    assert index_list["uq_run_tracks_training_segment"]["unique"] == 1
    assert index_list["uq_run_tracks_training_segment"]["partial"] == 1
    assert _index_columns(head_engine, "uq_run_tracks_run_segment") == ["run_id", "segment_key"]
    assert _index_columns(head_engine, "uq_run_tracks_training_segment") == ["training_run_id", "segment_key"]


def test_g02_deleting_run_and_training_run_cascades_tracks(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    with head_engine.begin() as conn:
        for segment_seq, segment_key in enumerate(("seg-1", "seg-2"), start=1):
            _insert(
                conn,
                "run_tracks",
                _track_values(
                    owner_type="RACE",
                    run_id=101,
                    event_id=1,
                    segment_key=segment_key,
                    segment_seq=segment_seq,
                ),
            )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=102, event_id=1, segment_key="seg-1"),
        )
        for segment_seq, segment_key in enumerate(("seg-1", "seg-2"), start=1):
            _insert(
                conn,
                "run_tracks",
                _track_values(
                    owner_type="TRAINING",
                    training_run_id=301,
                    segment_key=segment_key,
                    segment_seq=segment_seq,
                ),
            )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=302, segment_key="seg-1"),
        )
    assert _count(head_engine, "run_tracks") == 6

    with head_engine.begin() as conn:
        assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
        conn.execute(text("DELETE FROM runs WHERE id = :run_id"), {"run_id": 101})
    assert _fetch_rows(
        head_engine,
        "run_tracks",
        ["owner_type", "run_id", "event_id", "training_run_id", "segment_key"],
    ) == [
        {
            "owner_type": "RACE",
            "run_id": 102,
            "event_id": 1,
            "training_run_id": None,
            "segment_key": "seg-1",
        },
        {
            "owner_type": "TRAINING",
            "run_id": None,
            "event_id": None,
            "training_run_id": 301,
            "segment_key": "seg-1",
        },
        {
            "owner_type": "TRAINING",
            "run_id": None,
            "event_id": None,
            "training_run_id": 301,
            "segment_key": "seg-2",
        },
        {
            "owner_type": "TRAINING",
            "run_id": None,
            "event_id": None,
            "training_run_id": 302,
            "segment_key": "seg-1",
        },
    ]
    assert _count(head_engine, "runs") == 2

    with head_engine.begin() as conn:
        conn.execute(text("DELETE FROM training_runs WHERE id = :training_run_id"), {"training_run_id": 301})
    assert _fetch_rows(
        head_engine,
        "run_tracks",
        ["owner_type", "run_id", "event_id", "training_run_id", "segment_key"],
    ) == [
        {
            "owner_type": "RACE",
            "run_id": 102,
            "event_id": 1,
            "training_run_id": None,
            "segment_key": "seg-1",
        },
        {
            "owner_type": "TRAINING",
            "run_id": None,
            "event_id": None,
            "training_run_id": 302,
            "segment_key": "seg-1",
        },
    ]
    assert _count(head_engine, "training_runs") == 2
    assert _foreign_key_violations(head_engine) == []


def test_g02_deleting_event_cascades_runs_training_runs_and_tracks(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    with head_engine.begin() as conn:
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=101, event_id=1, segment_key="e1-run-101"),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=102, event_id=1, segment_key="e1-run-102"),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="RACE", run_id=201, event_id=2, segment_key="e2-run-201"),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=301, segment_key="e1-tr-301"),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=302, segment_key="e1-tr-302"),
        )
        _insert(
            conn,
            "run_tracks",
            _track_values(owner_type="TRAINING", training_run_id=303, segment_key="e2-tr-303"),
        )

    with head_engine.begin() as conn:
        assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
        conn.execute(text("DELETE FROM events WHERE id = :event_id"), {"event_id": 1})

    with head_engine.connect() as conn:
        remaining_runs = list(conn.execute(text("SELECT id FROM runs ORDER BY id")).scalars())
        remaining_training_runs = list(conn.execute(text("SELECT id FROM training_runs ORDER BY id")).scalars())
        remaining_tracks = list(conn.execute(text("SELECT segment_key FROM run_tracks ORDER BY id")).scalars())
        remaining_athletes = list(conn.execute(text("SELECT id FROM athletes ORDER BY id")).scalars())
    assert remaining_runs == [201]
    assert remaining_training_runs == [303]
    assert remaining_tracks == ["e2-run-201", "e2-tr-303"]
    assert remaining_athletes == [1, 2]
    assert _foreign_key_violations(head_engine) == []


def test_g02_deleting_athlete_with_history_is_restricted(head_engine: Engine) -> None:
    _seed_v2_owners(head_engine)
    delete_athlete = "DELETE FROM athletes WHERE id = :athlete_id"

    # athlete 1 owns MEMBER run 102 and training run 301; athlete 2 owns training runs 302 and 303.
    _execute_expecting_integrity_error(
        head_engine, delete_athlete, {"athlete_id": 1}, match="FOREIGN KEY constraint failed"
    )
    _execute_expecting_integrity_error(
        head_engine, delete_athlete, {"athlete_id": 2}, match="FOREIGN KEY constraint failed"
    )
    with head_engine.begin() as conn:
        assert list(conn.execute(text("SELECT id FROM athletes ORDER BY id")).scalars()) == [1, 2]
        conn.execute(text("DELETE FROM training_runs WHERE id = :training_run_id"), {"training_run_id": 301})

    # The run binding alone still blocks deleting athlete 1.
    _execute_expecting_integrity_error(
        head_engine, delete_athlete, {"athlete_id": 1}, match="FOREIGN KEY constraint failed"
    )
    with head_engine.begin() as conn:
        assert list(conn.execute(text("SELECT id FROM athletes ORDER BY id")).scalars()) == [1, 2]
        conn.execute(text("DELETE FROM runs WHERE id = :run_id"), {"run_id": 102})
        conn.execute(text("DELETE FROM training_runs WHERE id = :training_run_id"), {"training_run_id": 302})
        conn.execute(text("DELETE FROM training_runs WHERE id = :training_run_id"), {"training_run_id": 303})
        conn.execute(text(delete_athlete), {"athlete_id": 1})
        conn.execute(text(delete_athlete), {"athlete_id": 2})
        assert list(conn.execute(text("SELECT id FROM athletes ORDER BY id")).scalars()) == []
    assert _foreign_key_violations(head_engine) == []


# ---------------------------------------------------------------------------
# server_instance_id: persistence, API exposure and health endpoints
# ---------------------------------------------------------------------------


def test_server_instance_id_is_uuid4_stable_persisted_and_dir_scoped(tmp_path: Path) -> None:
    data_dir = tmp_path / "data-a"
    first = get_server_instance_id(data_dir)
    parsed = uuid.UUID(first)
    assert parsed.version == 4
    assert str(parsed) == first
    assert get_server_instance_id(data_dir) == first

    identity_file = data_dir / ".server_instance_id"
    assert identity_file.is_file()
    assert identity_file.read_text(encoding="utf-8").strip() == first

    other_dir = tmp_path / "data-b"
    other = get_server_instance_id(other_dir)
    assert uuid.UUID(other).version == 4
    assert other != first
    assert (other_dir / ".server_instance_id").read_text(encoding="utf-8").strip() == other


def test_server_instance_id_concurrent_first_calls_return_same_uuid(tmp_path: Path) -> None:
    data_dir = tmp_path / "concurrent-data"
    with ThreadPoolExecutor(max_workers=8) as executor:
        instance_ids = list(executor.map(lambda _index: get_server_instance_id(data_dir), range(16)))
    assert len(set(instance_ids)) == 1
    assert uuid.UUID(instance_ids[0]).version == 4
    assert (data_dir / ".server_instance_id").read_text(encoding="utf-8").strip() == instance_ids[0]
    assert get_server_instance_id(data_dir) == instance_ids[0]


@pytest.mark.parametrize("leftover", ["", "not-a-valid-uuid"], ids=["empty", "corrupt"])
def test_server_instance_id_concurrent_invalid_file_recovery(tmp_path: Path, leftover: str) -> None:
    data_dir = tmp_path / "recovery-data"
    data_dir.mkdir()
    identity_file = data_dir / ".server_instance_id"
    identity_file.write_text(leftover, encoding="utf-8")

    with ThreadPoolExecutor(max_workers=8) as executor:
        instance_ids = list(executor.map(lambda _index: get_server_instance_id(data_dir), range(20)))

    assert len(set(instance_ids)) == 1
    recovered = instance_ids[0]
    assert uuid.UUID(recovered).version == 4
    assert str(uuid.UUID(recovered)) == recovered
    assert identity_file.read_text(encoding="utf-8").strip() == recovered
    assert {entry.name for entry in data_dir.iterdir()} == {".server_instance_id"}
    # Later callers keep the recovered value instead of replacing it again.
    assert get_server_instance_id(data_dir) == recovered
    assert get_server_instance_id(data_dir) == recovered


def test_server_instance_id_corrupt_file_recovery_across_processes(tmp_path: Path) -> None:
    data_dir = tmp_path / "process-data"
    data_dir.mkdir()
    identity_file = data_dir / ".server_instance_id"
    identity_file.write_text("corrupted", encoding="utf-8")

    server_dir = Path(__file__).resolve().parents[2]
    script = (
        "import sys\n"
        "from pathlib import Path\n"
        "from app.services.server_identity import get_server_instance_id\n"
        "print(get_server_instance_id(Path(sys.argv[1])))\n"
    )

    def run_worker(_index: int) -> str:
        completed = subprocess.run(
            [sys.executable, "-c", script, str(data_dir)],
            cwd=server_dir,
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        )
        return completed.stdout.strip()

    with ThreadPoolExecutor(max_workers=6) as executor:
        instance_ids = list(executor.map(run_worker, range(6)))

    assert len(set(instance_ids)) == 1
    recovered = instance_ids[0]
    assert uuid.UUID(recovered).version == 4
    assert str(uuid.UUID(recovered)) == recovered
    assert identity_file.read_text(encoding="utf-8").strip() == recovered
    assert {entry.name for entry in data_dir.iterdir()} == {".server_instance_id"}
    assert get_server_instance_id(data_dir) == recovered


def test_health_endpoints_expose_persisted_server_instance_id(client: TestClient, test_settings: Settings) -> None:
    expected = get_server_instance_id(test_settings.data_dir)
    assert uuid.UUID(expected).version == 4
    for path in ("/health", "/api/v1/health"):
        response = client.get(path)
        assert response.status_code == 200, f"{path}: {response.text}"
        body = response.json()
        assert body["status"] == "ok", path
        assert body["server_instance_id"] == expected, path
        assert uuid.UUID(body["server_instance_id"]).version == 4, path


def test_new_app_and_repeated_calls_reuse_same_server_instance_id(test_settings: Settings) -> None:
    run_alembic_upgrade(test_settings.database_url, "head")
    expected = get_server_instance_id(test_settings.data_dir)
    for _attempt in range(2):
        app = create_app(test_settings)
        with TestClient(app) as test_client:
            for path in ("/health", "/api/v1/health"):
                response = test_client.get(path)
                assert response.status_code == 200, f"{path}: {response.text}"
                body = response.json()
                assert body["status"] == "ok", path
                assert body["server_instance_id"] == expected, path
        assert get_server_instance_id(test_settings.data_dir) == expected
    identity_file = test_settings.data_dir / ".server_instance_id"
    assert identity_file.read_text(encoding="utf-8").strip() == expected
