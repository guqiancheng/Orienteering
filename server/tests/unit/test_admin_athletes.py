"""V2-ATHLETE-RECORD-DETAIL-BE: read-only single-record review detail and poster."""

from __future__ import annotations

import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy.orm import Session

from app.api.admin_auth import issue_admin_token
from app.api.admin_events import _hash_admin_pin
from app.db import utc_now_ms
from app.models import Athlete, Checkpoint, Event, PunchAttempt, Run, TrainingRun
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


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def web_headers(settings) -> dict[str, str]:
    return bearer(issue_admin_token(settings)[0])


def new_athlete(
    db: Session,
    code: str = "M001",
    *,
    name: str = "张三",
    group_name: str | None = "A组",
) -> Athlete:
    now = utc_now_ms()
    athlete = Athlete(
        member_code=code,
        name=name,
        group_name=group_name,
        pin_hash=hash_pin("2468"),
        token_version=1,
        is_active=True,
        created_at=now,
        updated_at=now,
    )
    db.add(athlete)
    db.flush()
    return athlete


def new_event(
    db: Session,
    *,
    status: str = "ENDED",
    name: str = "复盘赛事",
    ended_at: int | None = 9000,
    total_distance_m: float | None = 1234.5,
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


def add_checkpoint(
    db: Session,
    event: Event,
    kind: str,
    seq: int,
    *,
    code: str | None = None,
    lng: float | None = None,
    lat: float | None = None,
    image_x: float | None = None,
    image_y: float | None = None,
) -> Checkpoint:
    checkpoint = Checkpoint(
        event_id=event.id,
        kind=kind,
        seq=seq,
        code=code,
        lng_gcj02=lng,
        lat_gcj02=lat,
        image_x=image_x,
        image_y=image_y,
    )
    db.add(checkpoint)
    db.flush()
    return checkpoint


def new_run(db: Session, event: Event, bib: str, **options) -> Run:
    athlete_id = options.get("athlete_id")
    entry_mode = options.pop("entry_mode", "MEMBER" if athlete_id is not None else "LIGHTWEIGHT")
    player_name = options.pop("player_name", f"Runner {bib}")
    run = Run(
        event_id=event.id,
        bib=bib,
        player_name=player_name,
        device_id=f"device-{event.id}-{bib}",
        join_request_id=f"join-{event.id}-{bib}",
        token_hash="token-hash",
        entry_mode=entry_mode,
        **options,
    )
    db.add(run)
    db.flush()
    return run


def new_training(db: Session, event: Event, athlete: Athlete, client_id: str, **options) -> TrainingRun:
    now = utc_now_ms()
    training = TrainingRun(
        event_id=event.id,
        athlete_id=athlete.id,
        client_training_id=client_id,
        status=options.pop("status", "SUBMITTED"),
        rule_version=options.pop("rule_version", "RETAKE_V2"),
        prepared_at=options.pop("prepared_at", now - 10_000),
        expires_at=options.pop("expires_at", now + 72 * 3600 * 1000),
        **options,
    )
    db.add(training)
    db.flush()
    return training


def add_attempt(
    db: Session,
    run: Run,
    *,
    seq: int,
    attempt_seq: int,
    elapsed_ms: int,
    gps_pass: bool = False,
    ocr_pass: bool = False,
    distance_m: float | None = None,
) -> PunchAttempt:
    attempt = PunchAttempt(
        run_id=run.id,
        client_attempt_id=f"c-{run.id}-{seq}-{attempt_seq}",
        seq=seq,
        attempt_seq=attempt_seq,
        captured_at_device=1_000 + elapsed_ms,
        captured_boot_id="boot-1",
        captured_elapsed_ms=elapsed_ms,
        distance_m=distance_m,
        gps_pass=gps_pass,
        photo_path=f"attempts/{run.id}-{seq}-{attempt_seq}.jpg",
        content_sha256="a" * 64,
        ocr_status="SKIPPED_GPS_PASS" if gps_pass else "DONE",
        ocr_pass=ocr_pass,
    )
    db.add(attempt)
    db.flush()
    return attempt


def test_race_record_detail_controls_comparison_review_and_poster(
    app_client, db_session: Session, test_settings
) -> None:
    athlete = new_athlete(db_session, "M100", name="张三", group_name="A组")
    other = new_athlete(db_session, "M200", name="赵六", group_name="B组")
    event = new_event(db_session, name="复盘赛", ended_at=9000, total_distance_m=1234.5)
    add_checkpoint(db_session, event, "START", 0, lng=116.30, lat=39.90)
    add_checkpoint(
        db_session,
        event,
        "CONTROL",
        1,
        code="31",
        lng=116.31,
        lat=39.91,
        image_x=0.25,
        image_y=0.75,
    )
    add_checkpoint(db_session, event, "CONTROL", 2, code="32", lng=116.32, lat=39.92)
    add_checkpoint(db_session, event, "CONTROL", 3, code="33", lng=116.33, lat=39.93)
    add_checkpoint(db_session, event, "FINISH", 4, lng=116.34, lat=39.94)

    detail_controls = [
        {
            "seq": 1,
            "expected_code": "31",
            "passed": True,
            "failure_reason": None,
            "adopted_attempt": {
                "attempt_id": 11,
                "captured_at_device": 1_500,
                "captured_elapsed_ms": 5_000,
                "distance_m": 3.5,
                "gps_pass": True,
                "ocr_pass": False,
            },
            "latest_attempt": None,
        },
        {
            "seq": 2,
            "expected_code": "32",
            "passed": True,
            "failure_reason": None,
            "adopted_attempt": {
                "attempt_id": 12,
                "captured_at_device": 1_600,
                "captured_elapsed_ms": 12_000,
                "distance_m": 12.0,
                "gps_pass": False,
                "ocr_pass": True,
            },
            "latest_attempt": None,
        },
        {
            "seq": 3,
            "expected_code": "33",
            "passed": False,
            "failure_reason": "MISSING",
            "adopted_attempt": None,
            "latest_attempt": {
                "attempt_id": 13,
                "captured_at_device": 1_700,
                "captured_elapsed_ms": 15_000,
                "distance_m": 40.0,
                "gps_pass": False,
                "ocr_pass": False,
            },
        },
    ]
    self_run = new_run(
        db_session,
        event,
        "001",
        athlete_id=athlete.id,
        player_name="张三",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        appeal_state="CONFIRMED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=30_000,
        started_elapsed_ms=1_000,
        started_at_device=100,
        finished_at_device=31_100,
        result_ready_at=2_000,
        result_detail={"controls": detail_controls},
    )
    # Rankable comparison runs: same group (faster/slower) and another group.
    new_run(
        db_session,
        event,
        "002",
        player_name="同组快",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=20_000,
        result_ready_at=1_000,
    )
    new_run(
        db_session,
        event,
        "003",
        player_name="同组慢",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=40_000,
        result_ready_at=1_100,
    )
    new_run(
        db_session,
        event,
        "004",
        player_name="他组",
        group_name_snapshot="B组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=50_000,
        result_ready_at=1_200,
    )
    new_run(
        db_session,
        event,
        "005",
        player_name="无效",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="INVALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=5_000,
        result_ready_at=1_300,
    )
    db_session.commit()

    url = f"{API}/admin/athletes/{athlete.id}/records/RACE/{self_run.id}"
    assert app_client.get(url).status_code == 401
    assert app_client.get(url, headers=bearer("not-an-admin")).status_code == 401
    response = app_client.get(url, headers=web_headers(test_settings))
    assert response.status_code == 200
    body = response.json()

    assert body["athlete"] == {
        "id": athlete.id,
        "member_code": "M100",
        "name": "张三",
        "group_name": "A组",
        "is_active": True,
    }
    assert body["summary"]["kind"] == "RACE"
    assert body["summary"]["id"] == self_run.id
    assert body["summary"]["duration_ms"] == 30_000
    assert body["summary"]["effective_duration_ms"] == 30_000
    assert body["summary"]["rank"] == 2
    assert body["summary"]["outcome"] == "VALID"

    assert body["event"]["id"] == event.id
    assert body["event"]["name"] == "复盘赛"
    assert body["event"]["status"] == "ENDED"
    assert body["event"]["map_mode"] == "ONLINE"
    assert body["event"]["rule_version"] == "LEGACY"
    assert body["event"]["total_distance_m"] == 1234.5
    assert body["event"]["gps_radius_m"] == 25
    checkpoints = body["event"]["checkpoints"]
    assert [item["kind"] for item in checkpoints] == [
        "START",
        "CONTROL",
        "CONTROL",
        "CONTROL",
        "FINISH",
    ]
    first_control = checkpoints[1]
    assert first_control == {
        "kind": "CONTROL",
        "seq": 1,
        "code": "31",
        "lng_gcj02": 116.31,
        "lat_gcj02": 39.91,
        "image_x": 0.25,
        "image_y": 0.75,
    }
    assert checkpoints[0]["code"] is None and checkpoints[0]["image_x"] is None

    controls = body["controls"]
    assert [item["seq"] for item in controls] == [1, 2, 3]
    assert [item["code"] for item in controls] == ["31", "32", "33"]
    assert [item["passed"] for item in controls] == [True, True, False]
    assert [item["verify_method"] for item in controls] == [
        "GPS_PASS",
        "OCR_PASS",
        "MISSED",
    ]
    assert [item["status"] for item in controls] == ["PASSED", "PASSED", "MISSING"]
    assert [item["gps_pass"] for item in controls] == [True, False, False]
    assert [item["ocr_pass"] for item in controls] == [False, True, False]
    assert [item["leg_duration_ms"] for item in controls] == [4_000, 7_000, None]
    assert [item["captured_at_device"] for item in controls] == [1_500, 1_600, 1_700]
    assert [item["distance_m"] for item in controls] == [3.5, 12.0, 40.0]

    comparison = body["comparison"]
    assert comparison == {
        "valid_finisher_count": 4,
        "champion_duration_ms": 20_000,
        "average_duration_ms": 35_000,
        "group_average_duration_ms": 30_000,
        "rank": 2,
        "latest_valid_race_duration_ms": None,
        "delta_ms": None,
    }
    review = body["review"]
    assert review == {
        "clock_anomaly": False,
        "clock_review_state": "NONE",
        "clock_review_note": None,
        "appeal_state": "CONFIRMED",
        "appeal_reason": None,
        "resolve_note": None,
        "poster_available": True,
    }

    # Ownership mismatch, missing records and invalid kinds never expose another athlete's data.
    mismatch = app_client.get(
        f"{API}/admin/athletes/{other.id}/records/RACE/{self_run.id}",
        headers=web_headers(test_settings),
    )
    assert mismatch.status_code == 404
    assert mismatch.json()["code"] == "RECORD_NOT_FOUND"
    missing = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/records/RACE/999999",
        headers=web_headers(test_settings),
    )
    assert missing.status_code == 404
    invalid_kind = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/records/FOO/{self_run.id}",
        headers=web_headers(test_settings),
    )
    assert invalid_kind.status_code == 422

    poster_url = f"{API}/admin/athletes/{athlete.id}/records/RACE/{self_run.id}/poster.png"
    assert app_client.get(poster_url).status_code == 401
    poster = app_client.get(poster_url, headers=web_headers(test_settings))
    assert poster.status_code == 200
    assert poster.headers["content-type"] == "image/png"
    assert poster.content.startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(io.BytesIO(poster.content)) as image:
        assert image.format == "PNG"
        assert image.width == 1080
        assert image.height * image.width <= 12_000_000
    assert (
        app_client.get(
            f"{API}/admin/athletes/{other.id}/records/RACE/{self_run.id}/poster.png",
            headers=web_headers(test_settings),
        ).status_code
        == 404
    )
    assert (
        app_client.get(
            f"{API}/admin/athletes/{athlete.id}/records/RACE/999999/poster.png",
            headers=web_headers(test_settings),
        ).status_code
        == 404
    )


def test_training_record_detail_comparison_and_empty_controls(
    app_client, db_session: Session, test_settings
) -> None:
    athlete = new_athlete(db_session, "M300", name="王五", group_name="A组")
    other = new_athlete(db_session, "M400", name="赵六", group_name="A组")
    event = new_event(db_session, name="训练复用赛", ended_at=9000)
    add_checkpoint(db_session, event, "CONTROL", 1, code="31", lng=116.31, lat=39.91)
    add_checkpoint(db_session, event, "CONTROL", 2, code="32", lng=116.32, lat=39.92)
    add_checkpoint(db_session, event, "CONTROL", 3, code="33", lng=116.33, lat=39.93)

    punch_detail = [
        {
            "seq": 1,
            "expected_code": "31",
            "passed": True,
            "failure_reason": None,
            "adopted_attempt_seq": 1,
            "attempts": [
                {
                    "attempt_seq": 1,
                    "captured_at_device": 3_000,
                    "captured_elapsed_ms": 6_000,
                    "gps_pass": True,
                },
                {
                    "attempt_seq": 2,
                    "captured_at_device": 3_100,
                    "captured_elapsed_ms": 6_500,
                    "gps_pass": False,
                },
            ],
        },
        {
            "seq": 2,
            "expected_code": "32",
            "passed": False,
            "failure_reason": "NOT_PASSED",
            "adopted_attempt_seq": None,
            "attempts": [
                {
                    "attempt_seq": 3,
                    "captured_at_device": 4_000,
                    "captured_elapsed_ms": 9_000,
                    "gps_pass": False,
                }
            ],
        },
        {
            "seq": 3,
            "expected_code": "33",
            "passed": True,
            "failure_reason": None,
            "adopted_attempt_seq": 4,
            "attempts": [
                {
                    "attempt_seq": 4,
                    "captured_at_device": 5_000,
                    "captured_elapsed_ms": 14_000,
                    "gps_pass": True,
                }
            ],
        },
    ]
    training = new_training(
        db_session,
        event,
        athlete,
        "client-training-1",
        status="SUBMITTED",
        outcome="VALID",
        duration_ms=25_000,
        group_name_snapshot="A组",
        started_elapsed_ms=2_000,
        started_at_device=500,
        finished_at_device=25_500,
        punch_detail=punch_detail,
    )
    empty_training = new_training(
        db_session,
        event,
        athlete,
        "client-training-empty",
        status="IN_PROGRESS",
        outcome=None,
        duration_ms=None,
        group_name_snapshot="A组",
        punch_detail=None,
    )
    # Most recent visible valid formal race is the APPROVED run (approved duration wins).
    new_run(
        db_session,
        event,
        "101",
        athlete_id=athlete.id,
        player_name="王五",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=40_000,
        result_ready_at=1_000,
        finished_at_device=1_100,
    )
    new_run(
        db_session,
        event,
        "102",
        athlete_id=athlete.id,
        player_name="王五",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="APPROVED",
        duration_ms=32_000,
        approved_duration_ms=31_000,
        clock_anomaly=True,
        result_ready_at=5_000,
        finished_at_device=5_100,
    )
    new_run(
        db_session,
        event,
        "103",
        athlete_id=athlete.id,
        player_name="王五",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="INVALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=10_000,
        result_ready_at=9_000,
    )
    new_run(
        db_session,
        event,
        "104",
        athlete_id=athlete.id,
        player_name="王五",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="PENDING",
        duration_ms=5_000,
        result_ready_at=9_999,
    )
    db_session.commit()

    url = f"{API}/admin/athletes/{athlete.id}/records/TRAINING/{training.id}"
    assert app_client.get(url).status_code == 401
    response = app_client.get(url, headers=web_headers(test_settings))
    assert response.status_code == 200
    body = response.json()

    assert body["athlete"]["id"] == athlete.id
    assert body["summary"]["kind"] == "TRAINING"
    assert body["summary"]["id"] == training.id
    assert body["summary"]["training_status"] == "SUBMITTED"
    assert body["summary"]["duration_ms"] == 25_000
    assert body["summary"]["effective_duration_ms"] == 25_000
    assert body["summary"]["bib"] is None and body["summary"]["rank"] is None

    assert body["event"]["id"] == event.id
    assert [item["seq"] for item in body["event"]["checkpoints"]] == [1, 2, 3]

    controls = body["controls"]
    assert [item["seq"] for item in controls] == [1, 2, 3]
    assert [item["code"] for item in controls] == ["31", "32", "33"]
    assert [item["passed"] for item in controls] == [True, False, True]
    assert [item["status"] for item in controls] == ["PASSED", "NOT_PASSED", "PASSED"]
    assert [item["verify_method"] for item in controls] == ["GPS_PASS", "MISSED", "GPS_PASS"]
    assert [item["leg_duration_ms"] for item in controls] == [4_000, None, 8_000]
    assert [item["captured_elapsed_ms"] for item in controls] == [6_000, 9_000, 14_000]
    assert [item["captured_at_device"] for item in controls] == [3_000, 4_000, 5_000]
    assert [item["gps_pass"] for item in controls] == [True, False, True]
    assert [item["ocr_pass"] for item in controls] == [False, False, False]

    assert body["comparison"] == {
        "valid_finisher_count": None,
        "champion_duration_ms": None,
        "average_duration_ms": None,
        "group_average_duration_ms": None,
        "rank": None,
        "latest_valid_race_duration_ms": 31_000,
        "delta_ms": -6_000,
    }
    assert body["review"] is None

    empty_url = f"{API}/admin/athletes/{athlete.id}/records/TRAINING/{empty_training.id}"
    empty = app_client.get(empty_url, headers=web_headers(test_settings))
    assert empty.status_code == 200
    empty_body = empty.json()
    assert empty_body["controls"] == []
    assert empty_body["comparison"]["latest_valid_race_duration_ms"] == 31_000
    assert empty_body["comparison"]["delta_ms"] is None
    assert empty_body["review"] is None

    mismatch = app_client.get(
        f"{API}/admin/athletes/{other.id}/records/TRAINING/{training.id}",
        headers=web_headers(test_settings),
    )
    assert mismatch.status_code == 404
    assert mismatch.json()["code"] == "RECORD_NOT_FOUND"


def test_race_record_clock_review_hides_duration_and_blocks_poster(
    app_client, db_session: Session, test_settings
) -> None:
    athlete = new_athlete(db_session, "M500", name="钱七", group_name="A组")
    event = new_event(db_session, name="核时赛", ended_at=9000)
    add_checkpoint(db_session, event, "CONTROL", 1, code="31", lng=116.31, lat=39.91)

    pending = new_run(
        db_session,
        event,
        "201",
        athlete_id=athlete.id,
        player_name="钱七",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_anomaly=True,
        clock_review_state="PENDING",
        clock_review_note="等待核时",
        duration_ms=12_345,
        result_ready_at=2_000,
        result_detail={
            "controls": [
                {
                    "seq": 1,
                    "expected_code": "31",
                    "passed": True,
                    "failure_reason": None,
                    "adopted_attempt": {
                        "captured_at_device": 2_100,
                        "captured_elapsed_ms": 5_000,
                        "distance_m": 2.0,
                        "gps_pass": True,
                        "ocr_pass": False,
                    },
                }
            ]
        },
    )
    rejected = new_run(
        db_session,
        event,
        "202",
        athlete_id=athlete.id,
        player_name="钱七",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="INVALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_anomaly=True,
        clock_review_state="REJECTED",
        clock_review_note="时钟异常驳回",
        duration_ms=7_777,
        result_ready_at=2_100,
    )
    new_run(
        db_session,
        event,
        "203",
        player_name="有效选手",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=20_000,
        result_ready_at=1_000,
    )
    new_run(
        db_session,
        event,
        "204",
        player_name="无效选手",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="INVALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=15_000,
        result_ready_at=1_100,
    )
    db_session.commit()
    headers = web_headers(test_settings)

    pending_response = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/records/RACE/{pending.id}", headers=headers
    )
    assert pending_response.status_code == 200
    # The raw clock-anomaly duration never leaks while the review is pending.
    assert "12345" not in pending_response.text
    pending_body = pending_response.json()
    assert pending_body["summary"]["duration_ms"] is None
    assert pending_body["summary"]["effective_duration_ms"] is None
    assert pending_body["summary"]["rank"] is None
    assert pending_body["comparison"]["valid_finisher_count"] == 1
    assert pending_body["comparison"]["champion_duration_ms"] == 20_000
    assert pending_body["comparison"]["average_duration_ms"] == 20_000
    assert pending_body["comparison"]["group_average_duration_ms"] == 20_000
    assert pending_body["comparison"]["rank"] is None
    assert pending_body["review"]["clock_anomaly"] is True
    assert pending_body["review"]["clock_review_state"] == "PENDING"
    assert pending_body["review"]["clock_review_note"] == "等待核时"
    assert pending_body["review"]["poster_available"] is False

    pending_poster = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/records/RACE/{pending.id}/poster.png",
        headers=headers,
    )
    assert pending_poster.status_code == 409
    assert pending_poster.json()["code"] == "POSTER_UNAVAILABLE"

    rejected_response = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/records/RACE/{rejected.id}", headers=headers
    )
    assert rejected_response.status_code == 200
    assert "7777" not in rejected_response.text
    rejected_body = rejected_response.json()
    assert rejected_body["summary"]["duration_ms"] is None
    assert rejected_body["summary"]["effective_duration_ms"] is None
    assert rejected_body["summary"]["rank"] is None
    assert rejected_body["controls"] == []
    assert rejected_body["review"]["clock_review_state"] == "REJECTED"
    assert rejected_body["review"]["poster_available"] is False

    rejected_poster = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/records/RACE/{rejected.id}/poster.png",
        headers=headers,
    )
    assert rejected_poster.status_code == 409
    assert rejected_poster.json()["code"] == "POSTER_UNAVAILABLE"


def test_race_controls_fall_back_to_attempts_without_result_detail(
    app_client, db_session: Session, test_settings
) -> None:
    athlete = new_athlete(db_session, "M600", name="孙八", group_name="A组")
    event = new_event(db_session, name="补录赛", ended_at=9000)
    add_checkpoint(db_session, event, "CONTROL", 1, code="31", lng=116.31, lat=39.91)
    add_checkpoint(db_session, event, "CONTROL", 2, code="32", lng=116.32, lat=39.92)
    run = new_run(
        db_session,
        event,
        "301",
        athlete_id=athlete.id,
        player_name="孙八",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=30_000,
        started_elapsed_ms=1_000,
        result_detail=None,
    )
    add_attempt(
        db_session,
        run,
        seq=1,
        attempt_seq=1,
        elapsed_ms=5_000,
        gps_pass=True,
        distance_m=2.5,
    )
    add_attempt(
        db_session,
        run,
        seq=2,
        attempt_seq=2,
        elapsed_ms=9_000,
        ocr_pass=True,
        distance_m=18.0,
    )
    db_session.commit()

    response = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/records/RACE/{run.id}",
        headers=web_headers(test_settings),
    )
    assert response.status_code == 200
    controls = response.json()["controls"]
    assert [item["seq"] for item in controls] == [1, 2]
    assert [item["code"] for item in controls] == ["31", "32"]
    assert [item["passed"] for item in controls] == [True, True]
    assert [item["verify_method"] for item in controls] == ["GPS_PASS", "OCR_PASS"]
    assert [item["leg_duration_ms"] for item in controls] == [4_000, 4_000]
    assert [item["distance_m"] for item in controls] == [2.5, 18.0]
    assert response.json()["review"]["poster_available"] is True
