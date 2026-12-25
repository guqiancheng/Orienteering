"""WEB-UPGRADE-W3 backend coverage: per_run_splits, analysis time filter, leaderboard."""

from __future__ import annotations

import gzip
import hashlib
import json
import uuid
from typing import Any
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.api import event_admin
from app.api.admin_auth import issue_admin_token
from app.api.admin_events import _hash_admin_pin
from app.db import get_engine
from app.domain.geo import gcj02_to_wgs84
from app.models import Athlete, Checkpoint, Event, Run, RunTrack, TrainingRun
from app.services.athlete_auth import hash_pin

API = "/api/v1"


@pytest.fixture
def app_client(test_settings, db_engine):
    from app.main import create_app

    with TestClient(create_app(test_settings)) as client:
        yield client


@pytest.fixture(autouse=True)
def pause_verifier(monkeypatch):
    monkeypatch.setattr("app.main.player.start_background_verifier", lambda settings: None)
    monkeypatch.setattr("app.main.player.run_startup_recovery", lambda: None)


def web_headers(settings) -> dict[str, str]:
    return {"Authorization": f"Bearer {issue_admin_token(settings)[0]}"}


def _event(
    db: Session,
    *,
    name: str,
    ended_at: int | None = 9000,
    total_distance_m: float | None = 1000.0,
    status: str = "ENDED",
) -> Event:
    event = Event(
        name=name,
        status=status,
        admin_pin_hash=_hash_admin_pin("0246"),
        ended_at=ended_at,
        total_distance_m=total_distance_m,
    )
    db.add(event)
    db.flush()
    return event


def _course(db: Session, event: Event) -> None:
    db.add_all(
        [
            Checkpoint(event_id=event.id, kind="START", seq=0, lng_gcj02=116.3960, lat_gcj02=39.9070),
            Checkpoint(
                event_id=event.id,
                kind="CONTROL",
                seq=1,
                code="31",
                lng_gcj02=116.3970,
                lat_gcj02=39.9070,
            ),
            Checkpoint(
                event_id=event.id,
                kind="CONTROL",
                seq=2,
                code="32",
                lng_gcj02=116.3980,
                lat_gcj02=39.9070,
            ),
            Checkpoint(event_id=event.id, kind="FINISH", seq=3, lng_gcj02=116.3990, lat_gcj02=39.9070),
        ]
    )
    db.flush()


def _athlete(db: Session, code: str, name: str, group_name: str | None) -> Athlete:
    athlete = Athlete(
        member_code=code,
        name=name,
        group_name=group_name,
        pin_hash=hash_pin("2468"),
        token_version=1,
        is_active=True,
    )
    db.add(athlete)
    db.flush()
    return athlete


def _controls_detail(
    control_times: dict[int, int],
    *,
    boot_id: str = "boot-1",
    passed: dict[int, bool] | None = None,
) -> dict[str, Any]:
    passed = passed or {}
    return {
        "controls": [
            {
                "seq": seq,
                "passed": passed.get(seq, True),
                "adopted_attempt": {
                    "captured_boot_id": boot_id,
                    "captured_elapsed_ms": elapsed_ms,
                },
            }
            for seq, elapsed_ms in sorted(control_times.items())
        ]
    }


def _run(
    db: Session,
    event: Event,
    bib: str,
    *,
    athlete: Athlete | None = None,
    outcome: str | None = "VALID",
    duration_ms: int | None = 40000,
    approved_duration_ms: int | None = None,
    clock_review_state: str = "NONE",
    started_elapsed_ms: int = 2000,
    finished_elapsed_ms: int = 42000,
    control_times: dict[int, int] | None = None,
    passed: dict[int, bool] | None = None,
    started_at_device: int | None = 1000,
    finished_at_device: int | None = 42000,
    phase: str = "CLOSED",
) -> Run:
    control_times = control_times or {1: 12000, 2: 27000}
    run = Run(
        event_id=event.id,
        bib=bib,
        player_name=f"Runner {bib}",
        device_id=f"device-{event.id}-{bib}",
        join_request_id=f"join-{event.id}-{bib}",
        token_hash="token-hash",
        entry_mode="MEMBER" if athlete is not None else "LIGHTWEIGHT",
        athlete_id=athlete.id if athlete is not None else None,
        phase=phase,
        outcome=outcome,
        finish_type="FINISHED" if outcome else None,
        upload_state="READY",
        clock_review_state=clock_review_state,
        clock_anomaly=False,
        duration_ms=duration_ms,
        approved_duration_ms=approved_duration_ms,
        started_boot_id="boot-1",
        started_elapsed_ms=started_elapsed_ms,
        finished_boot_id="boot-1",
        finished_elapsed_ms=finished_elapsed_ms,
        started_at_device=started_at_device,
        server_started_at=started_at_device,
        finished_at_device=finished_at_device,
        result_detail=_controls_detail(control_times, passed=passed),
    )
    db.add(run)
    db.flush()
    return run


def _track_points(elapsed_ms: int, *, base_ms: int = 1_700_000_000_000) -> list[dict[str, Any]]:
    gcj = [(116.3960, 39.9070), (116.3970, 39.9070)]
    points = []
    for index, coord in enumerate(gcj):
        lng_wgs84, lat_wgs84 = gcj02_to_wgs84(coord[0], coord[1])
        points.append(
            {
                "lng_wgs84": lng_wgs84,
                "lat_wgs84": lat_wgs84,
                "accuracy_m": 5.0,
                "elapsed_ms": elapsed_ms + index * 1000,
                "captured_at_device": base_ms + elapsed_ms + index * 1000,
            }
        )
    return points


def _add_track(
    db: Session,
    run: Run,
    *,
    segment_key: str,
    uploaded_at: int,
    elapsed_ms: int = 0,
) -> RunTrack:
    points = _track_points(elapsed_ms)
    raw = "\n".join(json.dumps(point) for point in points).encode("utf-8")
    track = RunTrack(
        owner_type="RACE",
        run_id=run.id,
        event_id=run.event_id,
        segment_key=segment_key,
        segment_seq=1,
        start_boot_id="boot-1",
        start_elapsed_ms=elapsed_ms,
        content_sha256=hashlib.sha256(raw + segment_key.encode("utf-8")).hexdigest(),
        point_count=len(points),
        cleaned_point_count=len(points),
        total_distance_m=10.0,
        points_blob=gzip.compress(raw),
        uploaded_at=uploaded_at,
    )
    db.add(track)
    db.flush()
    return track


def _training(
    db: Session,
    event: Event,
    athlete: Athlete,
    *,
    finished_at_device: int = 1500,
    duration_ms: int = 200000,
) -> TrainingRun:
    training = TrainingRun(
        event_id=event.id,
        athlete_id=athlete.id,
        client_training_id=f"cid-{uuid.uuid4().hex}",
        status="SUBMITTED",
        rule_version="RETAKE_V2",
        payload_sha256="b" * 64,
        started_at_device=finished_at_device - 1000,
        started_boot_id="boot-1",
        started_elapsed_ms=0,
        server_started_at=finished_at_device - 999,
        finished_at_device=finished_at_device,
        finished_boot_id="boot-1",
        finished_elapsed_ms=duration_ms,
        duration_ms=duration_ms,
        outcome="VALID",
        prepared_at=finished_at_device - 1000,
        expires_at=finished_at_device + 1_000_000_000,
    )
    db.add(training)
    db.flush()
    return training


def test_history_per_run_splits_reuses_leg_stats_parsing(
    app_client, db_session: Session, test_settings, monkeypatch
) -> None:
    event = _event(db_session, name="分段矩阵赛")
    _course(db_session, event)
    valid_run = _run(db_session, event, "1", outcome="VALID", duration_ms=40000)
    # Second control missing: only leg 1 remains usable.
    partial = _run(
        db_session,
        event,
        "2",
        outcome="INVALID",
        duration_ms=30000,
        control_times={1: 8000},
        finished_elapsed_ms=31000,
        started_elapsed_ms=1000,
    )
    db_session.commit()

    rank = Mock(wraps=event_admin.state.rank_leaderboard)
    parse = event_admin.run_leg_durations
    parsed_ids: list[int] = []

    def record_parse(run: Run, control_count: int) -> dict[int, int] | None:
        parsed_ids.append(run.id)
        return parse(run, control_count)

    monkeypatch.setattr(event_admin.state, "rank_leaderboard", rank)
    monkeypatch.setattr(event_admin, "run_leg_durations", record_parse)

    def read_history(event_id: int, expected_ids: list[int]) -> dict[str, Any]:
        rank.reset_mock()
        parsed_ids.clear()
        response = app_client.get(
            f"{API}/admin/events/{event_id}/history", headers=web_headers(test_settings)
        )
        assert response.status_code == 200
        rank.assert_called_once()
        assert parsed_ids == expected_ids
        return response.json()

    run_ids = [valid_run.id, partial.id]
    history = read_history(event.id, run_ids)
    splits = history["per_run_splits"]
    assert len(splits) == 2
    by_bib = {row["bib"]: row for row in splits}
    valid_row = by_bib["1"]
    assert valid_row["run_id"] == valid_run.id
    assert valid_row["rank"] == 1
    assert valid_row["effective_duration_ms"] == 40000
    assert [(leg["leg_index"], leg["from_seq"], leg["to_seq"], leg["duration_ms"]) for leg in valid_row["legs"]] == [
        (1, 0, 1, 10000),
        (2, 1, 2, 15000),
        (3, 2, 3, 15000),
    ]
    partial_row = by_bib["2"]
    assert partial_row["run_id"] == partial.id
    assert partial_row["rank"] is None
    assert [(leg["leg_index"], leg["duration_ms"]) for leg in partial_row["legs"]] == [(1, 7000)]

    # per_run_splits samples mirror leg_stats.
    legs = {item["leg_index"]: item for item in history["leg_stats"]}
    assert legs[1]["sample_count"] == 2
    assert legs[2]["sample_count"] == 1
    assert legs[3]["sample_count"] == 1

    valid_run.duration_ms = 41000
    db_session.commit()
    updated = read_history(event.id, run_ids)
    for field in ("leaderboard", "all_runs", "per_run_splits"):
        assert updated[field][0]["effective_duration_ms"] == 41000

    no_controls = _event(db_session, name="零控制点")
    _run(db_session, no_controls, "3")
    db_session.commit()
    empty = read_history(no_controls.id, [])
    assert empty["leg_stats"] == empty["per_run_splits"] == []


def test_history_tied_ranks_match_leaderboard_and_run_splits(
    app_client, db_session: Session, test_settings
) -> None:
    event = _event(db_session, name="并列排名赛")
    _course(db_session, event)
    slower = _run(db_session, event, "1", duration_ms=45000, finished_elapsed_ms=47000)
    first = _run(db_session, event, "2", duration_ms=40000)
    tied = _run(
        db_session, event, "3", duration_ms=42000, approved_duration_ms=40000,
        clock_review_state="APPROVED", finished_elapsed_ms=44000,
    )
    db_session.commit()

    response = app_client.get(f"{API}/admin/events/{event.id}/history", headers=web_headers(test_settings))
    assert response.status_code == 200
    history = response.json()
    expected = {first.id: 1, tied.id: 1, slower.id: 3}
    for field in ("leaderboard", "all_runs", "per_run_splits"):
        assert {row["run_id"]: row["rank"] for row in history[field]} == expected, field
    for field in ("leaderboard", "all_runs"):
        assert {row["run_id"] for row in history[field] if row["tied"]} == {first.id, tied.id}
    assert all(len(row["legs"]) == 3 for row in history["per_run_splits"])


def test_history_keeps_read_snapshot_across_concurrent_commit(
    app_client, db_session: Session, db_engine, test_settings
) -> None:
    single = _event(db_session, name="单人对照赛")
    _course(db_session, single)
    _run(db_session, single, "1")
    event = _event(db_session, name="读快照赛")
    _course(db_session, event)
    changed = _run(db_session, event, "1")
    others = [
        _run(db_session, event, str(index), duration_ms=41000 + index)
        for index in range(2, 6)
    ]
    db_session.commit()
    changed_id = changed.id
    headers = web_headers(test_settings)
    read_engine = get_engine()
    selects: list[str] = []
    commit_during_read = False
    committed = False

    def before_cursor_execute(conn, _cursor, statement, _params, _context, _executemany):
        nonlocal committed
        sql = " ".join(statement.lower().split())
        if sql.startswith("select "):
            selects.append(sql)
        if commit_during_read and not committed and " from runs " in sql:
            # The request already read its event. Commit before it reads the runs.
            assert any(" from events " in query for query in selects[:-1])
            with db_engine.begin() as writer:
                assert writer.connection.driver_connection is not conn.connection.driver_connection
                result = writer.execute(update(Run).where(Run.id == changed_id).values(duration_ms=50000))
                assert result.rowcount == 1
            committed = True

    def read_history(event_id: int) -> dict[str, Any]:
        selects.clear()
        response = app_client.get(f"{API}/admin/events/{event_id}/history", headers=headers)
        assert response.status_code == 200
        return response.json()

    sqlalchemy_event.listen(read_engine, "before_cursor_execute", before_cursor_execute)
    try:
        assert len(read_history(single.id)["all_runs"]) == 1
        one_runner_selects = len(selects)
        commit_during_read = True
        old = read_history(event.id)
        assert committed
        assert len(old["all_runs"]) == 1 + len(others)
        assert len(selects) == one_runner_selects
        new = read_history(event.id)
        assert len(selects) == one_runner_selects
    finally:
        sqlalchemy_event.remove(read_engine, "before_cursor_execute", before_cursor_execute)

    for field in ("leaderboard", "all_runs", "per_run_splits"):
        old_row = next(row for row in old[field] if row["run_id"] == changed_id)
        new_row = next(row for row in new[field] if row["run_id"] == changed_id)
        assert (old_row["rank"], old_row["effective_duration_ms"]) == (1, 40000), field
        assert (new_row["rank"], new_row["effective_duration_ms"]) == (5, 50000), field


def test_analysis_time_filter_and_cache_key(
    app_client, db_session: Session, test_settings
) -> None:
    event = _event(db_session, name="时间筛选分析赛")
    _course(db_session, event)
    early = _run(db_session, event, "1", started_at_device=1000, finished_at_device=2000)
    late = _run(db_session, event, "2", started_at_device=5000, finished_at_device=6000)
    _add_track(db_session, early, segment_key="dev:boot-1:0", uploaded_at=1000, elapsed_ms=1000)
    _add_track(db_session, late, segment_key="dev:boot-1:0", uploaded_at=5000, elapsed_ms=5000)
    db_session.commit()
    headers = web_headers(test_settings)

    unfiltered = app_client.get(
        f"{API}/admin/events/{event.id}/analysis?scope=RACE", headers=headers
    )
    assert unfiltered.status_code == 200
    full = unfiltered.json()
    assert full["track_count"] == 2
    assert len(full["previews"]) == 2
    assert full["cache_key"].split(":")[:2] == ["analysis", "v1"]

    late_only = app_client.get(
        f"{API}/admin/events/{event.id}/analysis?scope=RACE&start_at=5000", headers=headers
    )
    assert late_only.status_code == 200
    late_body = late_only.json()
    assert late_body["track_count"] == 1
    assert len(late_body["previews"]) == 1
    assert late_body["cache_key"] != full["cache_key"]
    assert ":5000:" in late_body["cache_key"]

    early_only = app_client.get(
        f"{API}/admin/events/{event.id}/analysis?scope=RACE&end_at=2000", headers=headers
    )
    assert early_only.status_code == 200
    early_body = early_only.json()
    assert early_body["track_count"] == 1
    assert early_body["cache_key"] != late_body["cache_key"]

    empty = app_client.get(
        f"{API}/admin/events/{event.id}/analysis?scope=RACE&start_at=9000", headers=headers
    )
    assert empty.status_code == 200
    empty_body = empty.json()
    assert empty_body["track_count"] == 0
    assert empty_body["previews"] == []
    assert empty_body["heatmap"] is None

    reversed_range = app_client.get(
        f"{API}/admin/events/{event.id}/analysis?scope=RACE&start_at=5000&end_at=1000",
        headers=headers,
    )
    assert reversed_range.status_code == 422
    negative = app_client.get(
        f"{API}/admin/events/{event.id}/analysis?scope=RACE&start_at=-1", headers=headers
    )
    assert negative.status_code == 422


def test_leaderboard_aggregation_badges_style_and_filters(
    app_client, db_session: Session, test_settings
) -> None:
    athlete_a = _athlete(db_session, "A001", "队员甲", "A组")
    athlete_b = _athlete(db_session, "B001", "队员乙", "A组")
    athlete_c = _athlete(db_session, "C001", "队员丙", "B组")
    events = [
        _event(db_session, name=f"赛季赛{i + 1}", ended_at=1000 * (i + 1), total_distance_m=1000.0)
        for i in range(5)
    ]
    for event in events:
        _course(db_session, event)
        # A is fastest every time (legs 10000 / 15000 / 15000).
        _run(
            db_session,
            event,
            "A",
            athlete=athlete_a,
            duration_ms=40000,
            control_times={1: 12000, 2: 27000},
            finished_elapsed_ms=42000,
            started_at_device=1000,
            finished_at_device=4000,
        )
    # Event 1 also has B and C (slower); event 2 has B; event 3 has B pending clock review.
    _run(
        db_session,
        events[0],
        "B",
        athlete=athlete_b,
        duration_ms=80000,
        control_times={1: 20000, 2: 50000},
        finished_elapsed_ms=80000,
        started_at_device=1000,
        finished_at_device=5000,
    )
    _run(
        db_session,
        events[0],
        "C",
        athlete=athlete_c,
        duration_ms=100000,
        control_times={1: 25000, 2: 60000},
        finished_elapsed_ms=100000,
        started_at_device=1000,
        finished_at_device=6000,
    )
    _run(
        db_session,
        events[1],
        "B",
        athlete=athlete_b,
        duration_ms=80000,
        control_times={1: 20000, 2: 50000},
        finished_elapsed_ms=80000,
        started_at_device=2000,
        finished_at_device=6000,
    )
    _run(
        db_session,
        events[2],
        "B",
        athlete=athlete_b,
        duration_ms=80000,
        clock_review_state="PENDING",
        control_times={1: 20000, 2: 50000},
        finished_elapsed_ms=80000,
        started_at_device=3000,
        finished_at_device=7000,
    )
    for finished_at in (1500, 2500, 3500):
        _training(db_session, events[0], athlete_a, finished_at_device=finished_at)
    db_session.commit()
    headers = web_headers(test_settings)

    response = app_client.get(f"{API}/admin/athletes/leaderboard", headers=headers)
    assert response.status_code == 200
    body = response.json()
    assert body["start_at"] is None and body["end_at"] is None
    assert [entry["member_code"] for entry in body["entries"]] == ["A001", "B001", "C001"]
    assert [entry["rank"] for entry in body["entries"]] == [1, 2, 3]

    entry_a, entry_b, entry_c = body["entries"]
    assert entry_a["score"] == 50
    assert entry_a["valid_race_count"] == 5
    assert entry_a["training_count"] == 3
    assert entry_a["top3_count"] == 5
    assert entry_a["zero_mistake_streak"] == 5
    assert entry_a["fastest_leg_count"] == 15
    assert entry_a["total_distance_m"] == 8000.0
    assert entry_a["avg_pace_sec_per_km"] == 100.0
    assert entry_a["style_code"] == "SPEEDSTER"
    assert entry_a["style_label"] == "速度爆发型"
    assert {badge["code"] for badge in entry_a["badges"]} == {
        "CHAMPION",
        "PODIUM",
        "SPEEDSTER",
        "ZERO_MISTAKE",
        "IRON",
        "CONSISTENT",
    }
    assert all(badge["label"] for badge in entry_a["badges"])

    # Pending clock review is excluded; fewer than 3 valid races keeps badges empty.
    assert entry_b["score"] == 16
    assert entry_b["valid_race_count"] == 2
    assert entry_b["badges"] == []
    assert entry_b["style_code"] == "ROOKIE"
    assert entry_c["score"] == 6
    assert entry_c["valid_race_count"] == 1
    assert entry_c["badges"] == []

    # Group filter keeps only matching athletes and echoes the filter.
    group_body = app_client.get(
        f"{API}/admin/athletes/leaderboard?group_name=A组", headers=headers
    ).json()
    assert group_body["group_name"] == "A组"
    assert [entry["member_code"] for entry in group_body["entries"]] == ["A001", "B001"]

    # Season time filter applies to event end and training finish timestamps.
    late_body = app_client.get(
        f"{API}/admin/athletes/leaderboard?start_at=4500", headers=headers
    ).json()
    assert late_body["start_at"] == 4500
    late_a = late_body["entries"][0]
    assert late_a["member_code"] == "A001"
    assert late_a["valid_race_count"] == 1
    assert late_a["training_count"] == 0
    assert late_a["score"] == 10
    assert late_a["badges"] == []
    assert late_a["style_code"] == "ROOKIE"

    reversed_range = app_client.get(
        f"{API}/admin/athletes/leaderboard?start_at=5000&end_at=1000", headers=headers
    )
    assert reversed_range.status_code == 422
    assert app_client.get(f"{API}/admin/athletes/leaderboard").status_code == 401
