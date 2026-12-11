"""Contract & scaffold verification for M1-1:
- All frozen /api/v1 paths registered once with typed OpenAPI schemas and no duplicates
- Placeholder 501 and validation 422 unified ErrorResponse format
- SQLite PRAGMAs, Alembic upgrade/downgrade cycle, and table constraints
- Bundled font loadability via Pillow
- Stable object keys, atomic temp commit, and orphan/unreferenced file cleanup
"""

from __future__ import annotations

import hashlib
import os
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import ImageFont
from sqlalchemy import Engine, inspect, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import BUNDLED_FONT_BOLD_PATH, Settings
from app.main import create_app
from app.models import Checkpoint, Event, PunchAttempt, Run, TakeoverCode
from app.services.storage import (
    InvalidObjectKeyError,
    LocalDiskStorage,
    artifact_object_key,
    attempt_photo_object_key,
    join_qr_object_key,
    validate_object_key,
)
from tests.conftest import run_alembic_downgrade, run_alembic_upgrade

EXPECTED_V1_OPERATIONS: set[tuple[str, str]] = {
    # 5.1 Web Admin
    ("POST", "/api/v1/admin/login"),
    ("GET", "/api/v1/admin/events"),
    ("POST", "/api/v1/admin/events"),
    ("GET", "/api/v1/admin/events/{id}"),
    ("PATCH", "/api/v1/admin/events/{id}"),
    ("DELETE", "/api/v1/admin/events/{id}"),
    ("PUT", "/api/v1/admin/events/{id}/course"),
    ("POST", "/api/v1/admin/events/{id}/render"),
    ("POST", "/api/v1/admin/events/{id}/publish"),
    ("POST", "/api/v1/admin/events/{id}/unpublish"),
    ("GET", "/api/v1/admin/events/{id}/artifacts/{name}"),
    ("GET", "/api/v1/admin/events/{id}/history"),
    # 5.2 App Player
    ("GET", "/api/v1/events/by-code/{join_code}"),
    ("POST", "/api/v1/events/{id}/runs"),
    ("POST", "/api/v1/runs/{id}/start"),
    ("POST", "/api/v1/runs/{id}/finish-intent"),
    ("PUT", "/api/v1/runs/{id}/attempts/{client_attempt_id}"),
    ("GET", "/api/v1/runs/{id}/result"),
    ("POST", "/api/v1/runs/{id}/confirm"),
    ("POST", "/api/v1/runs/{id}/appeal"),
    ("GET", "/api/v1/runs/{id}/attempts/{attempt_id}/photo"),
    ("POST", "/api/v1/takeover/redeem"),
    # 5.3 App Event Admin
    ("POST", "/api/v1/events/{id}/admin-session"),
    ("GET", "/api/v1/events/{id}/monitor"),
    ("GET", "/api/v1/events/{id}/appeals"),
    ("GET", "/api/v1/runs/{id}/review"),
    ("POST", "/api/v1/runs/{id}/appeal/resolve"),
    ("POST", "/api/v1/runs/{id}/attempts/{attempt_id}/run-ocr"),
    ("GET", "/api/v1/events/{id}/clock-reviews"),
    ("POST", "/api/v1/runs/{id}/clock-review"),
    ("POST", "/api/v1/events/{id}/runs/{run_id}/takeover-code"),
    ("GET", "/api/v1/events/{id}/end-preview"),
    ("POST", "/api/v1/events/{id}/end"),
    ("GET", "/api/v1/events/{id}/leaderboard"),
}


def _iter_api_v1_routes(app) -> list[tuple[str, str]]:
    found: list[tuple[str, str]] = []
    for route in app.routes:
        candidates = (
            list(route.effective_route_contexts())
            if hasattr(route, "effective_route_contexts")
            else [route]
        )
        for item in candidates:
            path = getattr(item, "path", None)
            methods = getattr(item, "methods", None)
            if isinstance(path, str) and path.startswith("/api/v1/") and methods:
                for method in methods:
                    if method in {"HEAD", "OPTIONS"}:
                        continue
                    found.append((method, path))
    return found


def test_all_v1_routes_registered_once_with_typed_openapi(test_settings: Settings) -> None:
    app = create_app(test_settings)

    route_counts: Counter[tuple[str, str]] = Counter(_iter_api_v1_routes(app))

    duplicates = {k: v for k, v in route_counts.items() if v > 1}
    assert not duplicates, f"Duplicate /api/v1 route registrations found: {duplicates}"
    assert set(route_counts.keys()) == EXPECTED_V1_OPERATIONS

    spec = app.openapi()
    assert "ErrorResponse" in spec["components"]["schemas"]
    finish_intent_schema = spec["components"]["schemas"]["FinishIntentRequest"]
    assert "expected_attempt_ids" in finish_intent_schema.get("required", [])
    operation_ids: list[str] = []

    for method, path in EXPECTED_V1_OPERATIONS:
        assert path in spec["paths"], f"Missing OpenAPI path {path}"
        op = spec["paths"][path][method.lower()]
        assert "operationId" in op
        operation_ids.append(op["operationId"])

        responses = op["responses"]
        assert any(code in responses for code in ("200", "201", "202")), (
            f"{method} {path} missing typed 2xx response in OpenAPI"
        )
        assert "501" in responses, f"{method} {path} missing 501 ErrorResponse documentation"

    assert len(operation_ids) == len(set(operation_ids)), "Duplicate operationId in OpenAPI"

    schema_dts = Path(__file__).resolve().parents[3] / "client" / "src" / "shared" / "api" / "schema.d.ts"
    assert schema_dts.is_file(), f"Generated OpenAPI TS schema not found: {schema_dts}"
    schema_text = schema_dts.read_text(encoding="utf-8")
    assert "auto-generated by openapi-typescript" in schema_text
    for _, path in EXPECTED_V1_OPERATIONS:
        assert f'"{path}"' in schema_text, f"Path {path} missing from generated schema.d.ts"


def test_placeholder_501_validation_422_health_and_join_landing(client: TestClient) -> None:
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json() == {"status": "ok"}

    join_html = client.get("/join", params={"code": "a73k4c"})
    assert join_html.status_code == 200
    assert "text/html" in join_html.headers["content-type"]
    assert "A73K4C" in join_html.text

    # Placeholder endpoint returns unified 501 ErrorResponse envelope.
    res_501 = client.post("/api/v1/admin/login", json={"password": "secret"})
    assert res_501.status_code == 501
    body_501 = res_501.json()
    assert body_501["code"] == "NOT_IMPLEMENTED"
    assert body_501["details"]["owner_task"] == "M2-1"

    # Invalid payload returns unified 422 ErrorResponse envelope.
    res_422 = client.post("/api/v1/admin/events", json={"name": "", "gps_radius_m": 2})
    assert res_422.status_code == 422
    body_422 = res_422.json()
    assert body_422["code"] == "VALIDATION_ERROR"
    assert isinstance(body_422["details"].get("errors"), list)


def test_finish_intent_dto_contract_validation(client: TestClient) -> None:
    base_payload = {
        "started_at_device": 1_700_000_000_000,
        "started_boot_id": "boot-1",
        "started_elapsed_ms": 1_000,
        "finished_at_device": 1_700_000_060_000,
        "finished_boot_id": "boot-1",
        "finished_elapsed_ms": 61_000,
    }

    # Missing expected_attempt_ids must be rejected even for ABANDONED.
    missing_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED"},
    )
    assert missing_res.status_code == 422
    assert missing_res.json()["code"] == "VALIDATION_ERROR"

    # Explicit null must be rejected.
    null_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED", "expected_attempt_ids": None},
    )
    assert null_res.status_code == 422
    assert null_res.json()["code"] == "VALIDATION_ERROR"

    # Duplicate IDs and blank IDs must be rejected at DTO boundary.
    dup_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "FINISHED", "expected_attempt_ids": ["att-1", "att-1"]},
    )
    assert dup_res.status_code == 422
    assert dup_res.json()["code"] == "VALIDATION_ERROR"

    blank_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED", "expected_attempt_ids": ["   "]},
    )
    assert blank_res.status_code == 422
    assert blank_res.json()["code"] == "VALIDATION_ERROR"

    # FINISHED with empty list must be rejected at DTO boundary.
    finished_empty = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "FINISHED", "expected_attempt_ids": []},
    )
    assert finished_empty.status_code == 422
    assert finished_empty.json()["code"] == "VALIDATION_ERROR"

    # ABANDONED with explicit empty list is valid and reaches the 501 placeholder.
    abandoned_empty = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED", "expected_attempt_ids": []},
    )
    assert abandoned_empty.status_code == 501
    assert abandoned_empty.json()["code"] == "NOT_IMPLEMENTED"

    # FINISHED with non-empty distinct IDs passes DTO check (count < n is M3-1 business logic).
    finished_non_empty = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "FINISHED", "expected_attempt_ids": ["att-1"]},
    )
    assert finished_non_empty.status_code == 501
    assert finished_non_empty.json()["code"] == "NOT_IMPLEMENTED"


def test_sqlite_pragmas_alembic_roundtrip_and_constraints(
    test_settings: Settings,
    db_engine: Engine,
    db_session: Session,
) -> None:
    with db_engine.connect() as conn:
        journal_mode = conn.execute(text("PRAGMA journal_mode")).scalar_one()
        busy_timeout = conn.execute(text("PRAGMA busy_timeout")).scalar_one()
        foreign_keys = conn.execute(text("PRAGMA foreign_keys")).scalar_one()

    assert str(journal_mode).lower() == "wal"
    assert int(busy_timeout) == 5000
    assert int(foreign_keys) == 1

    inspector = inspect(db_engine)
    assert {"events", "checkpoints", "runs", "punch_attempts", "takeover_codes"} <= set(
        inspector.get_table_names()
    )

    # Verify core unique constraints & FK cascade behavior via ORM models.
    ev = Event(name="Test Meet", admin_pin_hash="scrypt$dummy", created_at=1_700_000_000_000)
    db_session.add(ev)
    db_session.flush()

    db_session.add(
        Checkpoint(event_id=ev.id, kind="START", seq=0, lng_gcj02=116.3, lat_gcj02=40.0, code=None)
    )
    db_session.add(
        Checkpoint(event_id=ev.id, kind="CONTROL", seq=1, lng_gcj02=116.31, lat_gcj02=40.01, code="A7")
    )
    db_session.add(
        Checkpoint(event_id=ev.id, kind="FINISH", seq=2, lng_gcj02=116.32, lat_gcj02=40.02, code=None)
    )
    run = Run(
        event_id=ev.id,
        player_name="Alice",
        bib="101",
        join_request_id="req-00000001",
        device_id="dev-1",
        token_hash="hash-1",
    )
    db_session.add(run)
    db_session.flush()

    attempt = PunchAttempt(
        run_id=run.id,
        client_attempt_id="att-1",
        seq=1,
        attempt_seq=1,
        captured_at_device=1_700_000_005_000,
        captured_boot_id="boot-1",
        captured_elapsed_ms=5000,
        photo_path=attempt_photo_object_key(ev.id, run.id, "att-1"),
        content_sha256="a" * 64,
    )
    takeover = TakeoverCode(
        event_id=ev.id,
        run_id=run.id,
        request_id="tk-req-1",
        code_hash="code-hash-1",
        expires_at=1_700_000_600_000,
        created_at=1_700_000_010_000,
    )
    db_session.add_all([attempt, takeover])
    db_session.commit()

    # Duplicate attempt_seq for the same run must fail UNIQUE(run_id, attempt_seq).
    db_session.add(
        PunchAttempt(
            run_id=run.id,
            client_attempt_id="att-2",
            seq=1,
            attempt_seq=1,
            captured_at_device=1_700_000_006_000,
            captured_boot_id="boot-1",
            captured_elapsed_ms=6000,
            photo_path=attempt_photo_object_key(ev.id, run.id, "att-2"),
            content_sha256="b" * 64,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    # Cross-event TakeoverCode referencing a run from another event must fail composite FK.
    ev2 = Event(name="Other Meet", admin_pin_hash="scrypt$dummy2", created_at=1_700_000_001_000)
    db_session.add(ev2)
    db_session.flush()
    db_session.add(
        TakeoverCode(
            event_id=ev2.id,
            run_id=run.id,
            request_id="tk-req-cross-event",
            code_hash="code-hash-cross-event",
            expires_at=1_700_000_600_000,
            created_at=1_700_000_020_000,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    # Deleting parent event cascades cleanly across runs and takeover_codes.
    ev_to_delete = db_session.get(Event, ev.id)
    assert ev_to_delete is not None
    db_session.delete(ev_to_delete)
    db_session.commit()
    assert db_session.get(Run, run.id) is None
    assert db_session.get(TakeoverCode, takeover.id) is None

    # Verify Alembic downgrade base -> upgrade head roundtrip on a fresh DB file.
    fresh_url = f"sqlite:///{(test_settings.data_dir / 'alembic_roundtrip.db').as_posix()}"
    run_alembic_upgrade(fresh_url, "head")
    run_alembic_downgrade(fresh_url, "base")
    run_alembic_upgrade(fresh_url, "head")


def test_bundled_font_exists_and_loads_with_pillow() -> None:
    assert BUNDLED_FONT_BOLD_PATH.is_file(), f"Missing bundled font: {BUNDLED_FONT_BOLD_PATH}"
    font = ImageFont.truetype(str(BUNDLED_FONT_BOLD_PATH), size=72)
    bbox = font.getbbox("A7")
    assert bbox[2] > bbox[0] and bbox[3] > bbox[1]


def test_storage_object_keys_atomic_commit_and_orphan_cleanup(storage: LocalDiskStorage) -> None:
    art_key = artifact_object_key(12, 3, "run-abc", "map_player.png")
    assert art_key == "artifacts/events/12/rev-3/run-abc/map_player.png"
    assert join_qr_object_key(12, "a73k4c") == "artifacts/events/12/publish/A73K4C/join_qr.png"
    photo_key = attempt_photo_object_key(12, 5, "att-001", "JPEG")
    assert photo_key == "media/events/12/runs/5/attempts/att-001.jpeg"

    for bad_key in (
        "",
        "/media/a.jpg",
        "media/../secret.txt",
        "media\\a.jpg",
        "other/a.jpg",
        "media/",
    ):
        with pytest.raises(InvalidObjectKeyError):
            validate_object_key(bad_key)

    payload = b"\xff\xd8\xff\xe0orienteering-photo-bytes"
    expected_sha = hashlib.sha256(payload).hexdigest()

    staged = storage.write_temp_bytes(payload, prefix="attempt")
    assert staged.temp_path.is_file()
    assert staged.size_bytes == len(payload)
    assert staged.sha256 == expected_sha

    committed = storage.commit_temp(staged, photo_key, overwrite=False)
    assert committed == photo_key
    assert not staged.temp_path.exists()
    assert storage.read_bytes(photo_key) == payload

    # overwrite=False refuses clobbering existing object and cleans up staged file.
    staged2 = storage.write_temp_bytes(b"different-content", prefix="attempt")
    with pytest.raises(FileExistsError):
        storage.commit_temp(staged2, photo_key, overwrite=False)
    assert not staged2.temp_path.exists()
    assert storage.read_bytes(photo_key) == payload

    # Orphan temp cleanup respects age cutoff and removes stale leftovers.
    orphan_tmp = storage.write_temp_bytes(b"orphan", prefix="crash")
    old_mtime = time.time() - 3600
    os.utime(orphan_tmp.temp_path, (old_mtime, old_mtime))
    fresh_tmp = storage.write_temp_bytes(b"fresh", prefix="inflight")

    removed_old = storage.cleanup_orphan_temps(max_age_seconds=60.0)
    assert orphan_tmp.temp_path.name in removed_old
    assert fresh_tmp.temp_path.exists()
    removed_all = storage.cleanup_orphan_temps(max_age_seconds=0.0)
    assert fresh_tmp.temp_path.name in removed_all

    # Unreferenced object cleanup deletes stale artifacts/media while preserving referenced keys.
    stale_art_key = artifact_object_key(12, 2, "old-render", "cards.pdf")
    storage.put_bytes_atomic(stale_art_key, b"%PDF-1.4 stale")
    storage.put_bytes_atomic(art_key, b"png-current")

    removed_unref = storage.cleanup_unreferenced(referenced_keys={photo_key, art_key})
    assert removed_unref == [stale_art_key]
    assert storage.exists(photo_key)
    assert storage.exists(art_key)
    assert not storage.exists(stale_art_key)


def test_storage_concurrent_overwrite_false_is_atomic(storage: LocalDiskStorage) -> None:
    key = attempt_photo_object_key(99, 7, "att-race")
    workers = 8
    barrier = threading.Barrier(workers)
    payloads = [f"concurrent-photo-payload-{idx}".encode("utf-8") for idx in range(workers)]

    def worker(idx: int) -> tuple[str, int]:
        staged = storage.write_temp_bytes(payloads[idx], prefix=f"race-{idx}")
        barrier.wait()
        try:
            storage.commit_temp(staged, key, overwrite=False)
            return ("ok", idx)
        except FileExistsError:
            return ("exists", idx)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(worker, range(workers)))

    winners = [idx for status, idx in results if status == "ok"]
    losers = [idx for status, idx in results if status == "exists"]
    assert len(winners) == 1
    assert len(losers) == workers - 1
    assert storage.read_bytes(key) == payloads[winners[0]]
    assert list(storage.tmp_dir.iterdir()) == []
