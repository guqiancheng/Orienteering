"""V2-ATHLETE-BACKEND R1 coverage: G20, G21 and G29 (P2 member backend)."""

from __future__ import annotations

import io

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer
from PIL import Image
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.admin_auth import issue_admin_token
from app.api.admin_events import _hash_admin_pin
from app.api.media import issue_event_admin_token
from app.db import utc_now_ms
from app.models import (
    Athlete,
    Event,
    Run,
    RunTrack,
    TrainingRun,
)
from app.services import athlete_auth
from app.services.athlete_auth import (
    LoginRateLimiter,
    hash_pin,
    verify_pin,
)
from app.services.run_tokens import derive_run_token, token_digest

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
    pin: str = "2468",
    is_active: bool = True,
) -> Athlete:
    now = utc_now_ms()
    athlete = Athlete(
        member_code=code,
        name=name,
        group_name=group_name,
        pin_hash=hash_pin(pin),
        token_version=1,
        is_active=is_active,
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
    name: str = "单元测试赛事",
    ended_at: int | None = None,
) -> Event:
    event = Event(
        name=name,
        status=status,
        admin_pin_hash=_hash_admin_pin("0246"),
        ended_at=ended_at,
    )
    db.add(event)
    db.flush()
    return event


def new_run(db: Session, event: Event, bib: str, **options) -> Run:
    player_name = options.pop("player_name", f"Runner {bib}")
    run = Run(
        event_id=event.id,
        bib=bib,
        player_name=player_name,
        device_id=f"device-{event.id}-{bib}",
        join_request_id=f"join-{event.id}-{bib}",
        token_hash="token-hash",
        **options,
    )
    db.add(run)
    db.flush()
    return run


def new_training(
    db: Session, event: Event, athlete: Athlete, client_id: str, **options
) -> TrainingRun:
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


def new_track(
    db: Session,
    *,
    run: Run | None = None,
    training: TrainingRun | None = None,
    segment_key: str,
) -> RunTrack:
    if run is not None:
        track = RunTrack(
            owner_type="RACE",
            run_id=run.id,
            event_id=run.event_id,
            segment_key=segment_key,
            segment_seq=1,
            start_boot_id="boot-1",
            start_elapsed_ms=0,
            content_sha256="c" * 64,
            point_count=2,
            cleaned_point_count=2,
            total_distance_m=15.0,
            points_blob=b"compressed-points",
            uploaded_at=utc_now_ms(),
        )
    else:
        assert training is not None
        track = RunTrack(
            owner_type="TRAINING",
            training_run_id=training.id,
            segment_key=segment_key,
            segment_seq=1,
            start_boot_id="boot-1",
            start_elapsed_ms=0,
            content_sha256="d" * 64,
            point_count=2,
            cleaned_point_count=2,
            total_distance_m=15.0,
            points_blob=b"compressed-points",
            uploaded_at=utc_now_ms(),
        )
    db.add(track)
    db.flush()
    return track


def login(client: TestClient, member_code: str, pin: str):
    return client.post(
        f"{API}/athlete/login", json={"member_code": member_code, "pin": pin}
    )


# ---------------------------------------------------------------------------
# Admin athlete CRUD, PATCH token_version revocation and require_admin role
# ---------------------------------------------------------------------------


def test_admin_athlete_crud_patch_and_token_revocation(
    app_client, db_session: Session, test_settings
) -> None:
    web = web_headers(test_settings)
    hidden = Athlete(
        member_code="HIDDEN",
        name="隐身",
        group_name=None,
        pin_hash=hash_pin("9999"),
        token_version=1,
        is_active=True,
    )
    db_session.add(hidden)
    db_session.commit()

    assert app_client.get(f"{API}/admin/athletes").status_code == 401

    created = app_client.post(
        f"{API}/admin/athletes",
        headers=web,
        json={
            "member_code": "  ab-01  ",
            "name": " 张三 ",
            "group_name": " A组 ",
            "pin": "2468",
        },
    )
    assert created.status_code == 201
    body = created.json()
    athlete_id = body["id"]
    assert body["member_code"] == "AB-01"
    assert body["name"] == "张三"
    assert body["group_name"] == "A组"
    assert body["is_active"] is True
    assert body["token_version"] == 1
    assert "pin_hash" not in body

    duplicate = app_client.post(
        f"{API}/admin/athletes",
        headers=web,
        json={"member_code": "ab-01", "name": "重复", "pin": "2468"},
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "ATHLETE_EXISTS"

    listed = app_client.get(f"{API}/admin/athletes", headers=web)
    assert listed.status_code == 200
    assert [item["member_code"] for item in listed.json()["items"]] == ["AB-01", "HIDDEN"]

    first_login = login(app_client, "  ab-01 ", "2468")
    assert first_login.status_code == 200
    login_body = first_login.json()
    assert login_body["server_instance_id"]
    assert login_body["expires_at"] > utc_now_ms()
    assert login_body["athlete"]["id"] == athlete_id
    assert "pin_hash" not in login_body["athlete"]
    old_token = login_body["token"]

    me = app_client.get(f"{API}/athlete/me", headers=bearer(old_token))
    assert me.status_code == 200
    assert me.json()["member_code"] == "AB-01"

    cleared = app_client.patch(
        f"{API}/admin/athletes/{athlete_id}", headers=web, json={"group_name": None}
    )
    assert cleared.status_code == 200
    assert cleared.json()["group_name"] is None
    assert cleared.json()["token_version"] == 1

    renamed = app_client.patch(
        f"{API}/admin/athletes/{athlete_id}",
        headers=web,
        json={"name": "李四", "group_name": "B组"},
    )
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "李四"
    assert renamed.json()["token_version"] == 1

    reset = app_client.patch(
        f"{API}/admin/athletes/{athlete_id}", headers=web, json={"pin": "1357"}
    )
    assert reset.status_code == 200
    assert reset.json()["token_version"] == 2
    revoked = app_client.get(f"{API}/athlete/me", headers=bearer(old_token))
    assert revoked.status_code == 401
    assert revoked.json()["code"] == "INVALID_TOKEN"
    assert login(app_client, "AB-01", "2468").status_code == 401
    new_login = login(app_client, "AB-01", "1357")
    assert new_login.status_code == 200
    new_token = new_login.json()["token"]

    deactivated = app_client.patch(
        f"{API}/admin/athletes/{athlete_id}", headers=web, json={"is_active": False}
    )
    assert deactivated.status_code == 200
    assert deactivated.json()["is_active"] is False
    assert deactivated.json()["token_version"] == 3
    assert app_client.get(f"{API}/athlete/me", headers=bearer(new_token)).status_code == 401
    inactive_login = login(app_client, "AB-01", "1357")
    assert inactive_login.status_code == 401
    assert inactive_login.json()["code"] == "INVALID_CREDENTIALS"

    # Account stays blocked after deactivation is reverted until a fresh login.
    reactivated = app_client.patch(
        f"{API}/admin/athletes/{athlete_id}", headers=web, json={"is_active": True}
    )
    assert reactivated.status_code == 200
    assert reactivated.json()["token_version"] == 4
    reactivated_login = login(app_client, "AB-01", "1357")
    assert reactivated_login.status_code == 200
    athlete_token = reactivated_login.json()["token"]

    assert app_client.patch(
        f"{API}/admin/athletes/999999", headers=web, json={"name": "x"}
    ).status_code == 404
    assert app_client.patch(
        f"{API}/admin/athletes/{athlete_id}", headers=web, json={"name": "   "}
    ).status_code == 422

    # Event-admin and athlete tokens are not Web admin tokens.
    event_admin = bearer(issue_event_admin_token(test_settings, 1)[0])
    assert app_client.get(f"{API}/admin/athletes", headers=event_admin).status_code == 401
    assert app_client.get(f"{API}/admin/athletes", headers=bearer(athlete_token)).status_code == 401

    # A same-salt token carrying a non-admin role is rejected by require_admin.
    wrong_role_token = URLSafeTimedSerializer(
        test_settings.app_secret_key, salt="orienteering-admin-auth"
    ).dumps({"role": "event_admin"})
    wrong_role = app_client.get(f"{API}/admin/athletes", headers=bearer(wrong_role_token))
    assert wrong_role.status_code == 401
    assert wrong_role.json()["code"] == "INVALID_TOKEN"


# ---------------------------------------------------------------------------
# G21: dual-dimension login limiter, normalisation and 4096 LRU cap
# ---------------------------------------------------------------------------


def test_login_rate_limiter_unit_windows_and_lru() -> None:
    now = [1000.0]
    limiter = LoginRateLimiter(
        capacity=4,
        account_limit=2,
        account_window_seconds=300.0,
        ip_limit=2,
        ip_window_seconds=60.0,
        clock=lambda: now[0],
    )
    limiter.check("A", "ip-1")
    limiter.check("A", "ip-1")
    with pytest.raises(Exception) as account_exc:
        limiter.check("A", "ip-2")
    assert getattr(account_exc.value, "status_code", None) == 429
    assert account_exc.value.code == "ATHLETE_LOCKED"

    # Expired windows reset the buckets; the limit applies again after reset.
    now[0] += 301.0
    limiter.check("A", "ip-1")
    limiter.check("A", "ip-1")
    with pytest.raises(Exception) as ip_exc:
        limiter.check("A", "ip-1")
    assert ip_exc.value.code == "ATHLETE_LOCKED"
    assert len(limiter) <= 4

    # Separate IP dimension blocks distinct accounts from one address.
    ip_limiter = LoginRateLimiter(
        account_limit=5,
        ip_limit=2,
        ip_window_seconds=60.0,
        clock=lambda: now[0],
    )
    ip_limiter.check("A", "same-ip")
    ip_limiter.check("B", "same-ip")
    with pytest.raises(Exception) as blocked_ip:
        ip_limiter.check("C", "same-ip")
    assert blocked_ip.value.code == "ATHLETE_LOCKED"

    # Default capacity is 4096 and LRU eviction keeps the entry count bounded.
    lru = LoginRateLimiter()
    for index in range(3000):
        lru.check(f"CODE{index}", f"10.0.{index // 256}.{index % 256}")
    assert len(lru) <= 4096
    assert lru.capacity == 4096


def test_login_limited_before_scrypt_and_normalised_account(
    app_client, db_session: Session, monkeypatch
) -> None:
    new_athlete(db_session, "M001", pin="2468")
    db_session.commit()
    calls = {"count": 0}
    original = athlete_auth.verify_pin

    def counting_verify(encoded: str, pin: str) -> bool:
        calls["count"] += 1
        return original(encoded, pin)

    monkeypatch.setattr(athlete_auth, "verify_pin", counting_verify)

    attempts = ["M001", " m001 ", "m001", "M001 ", "  m001"]
    for code in attempts:
        response = login(app_client, code, "0000")
        assert response.status_code == 401
        assert response.json()["code"] == "INVALID_CREDENTIALS"
    assert calls["count"] == 5

    locked = login(app_client, "  M001 ", "2468")
    assert locked.status_code == 429
    assert locked.json()["code"] == "ATHLETE_LOCKED"
    # The limiter runs before scrypt, so the locked attempt never verifies.
    assert calls["count"] == 5


def test_login_ip_limit_across_accounts(app_client, db_session: Session) -> None:
    for index in range(10):
        response = login(app_client, f"UNKNOWN{index}", "0000")
        assert response.status_code == 401
    blocked = login(app_client, "UNKNOWN-EXTRA", "0000")
    assert blocked.status_code == 429
    assert blocked.json()["code"] == "ATHLETE_LOCKED"


# ---------------------------------------------------------------------------
# CSV import: per-row validation, partial import, existing skipped
# ---------------------------------------------------------------------------


def test_csv_import_per_row_validation_and_partial_import(
    app_client, db_session: Session, test_settings
) -> None:
    new_athlete(
        db_session, "EXIST1", name="已存在", group_name="原组", pin="2468"
    )
    db_session.commit()
    web = web_headers(test_settings)
    csv_text = (
        "pin,group_name,name,member_code\n"
        "2468,A组,张三,NEW1\n"
        "2468,A组,已存在,EXIST1\n"
        "2468,B组,坏码,bad 01\n"
        "2468,A组,重复,NEW1\n"
        "12,A组,短口令,NEW2\n"
        " 2468 , B组 , 李四 , new2 \n"
        "\n"
    )
    url = f"{API}/admin/athletes/import"
    assert app_client.post(url, files={"file": ("a.csv", b"", "text/csv")}).status_code == 401

    response = app_client.post(
        url,
        headers=web,
        files={"file": ("athletes.csv", csv_text.encode("utf-8-sig"), "text/csv")},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["total_rows"] == 6
    assert body["created_count"] == 2
    assert body["updated_count"] == 0
    assert body["skipped_count"] == 1
    assert body["error_count"] == 3
    assert [row["row"] for row in body["rows"]] == [1, 2, 3, 4, 5, 6]
    assert [row["status"] for row in body["rows"]] == [
        "CREATED",
        "SKIPPED",
        "ERROR",
        "ERROR",
        "ERROR",
        "CREATED",
    ]
    assert body["rows"][0]["member_code"] == "NEW1"
    assert body["rows"][0]["name"] == "张三"
    assert body["rows"][1]["message"]
    assert body["rows"][2]["message"]
    assert "duplicate" in body["rows"][3]["message"]
    assert body["rows"][5]["member_code"] == "NEW2"
    assert body["rows"][5]["name"] == "李四"
    assert body["rows"][5]["group_name"] == "B组"

    db_session.expire_all()
    created_codes = set(db_session.scalars(select(Athlete.member_code)).all())
    assert {"NEW1", "NEW2", "EXIST1"} <= created_codes
    new1 = db_session.scalar(select(Athlete).where(Athlete.member_code == "NEW1"))
    assert new1 is not None
    assert verify_pin(new1.pin_hash, "2468")
    assert not verify_pin(new1.pin_hash, "0000")
    new2 = db_session.scalar(select(Athlete).where(Athlete.member_code == "NEW2"))
    assert new2 is not None and new2.group_name == "B组" and new2.name == "李四"
    existing = db_session.scalar(select(Athlete).where(Athlete.member_code == "EXIST1"))
    assert existing is not None and existing.name == "已存在" and existing.group_name == "原组"

    bad_header = app_client.post(
        url,
        headers=web,
        files={"file": ("bad.csv", b"member_code,name,pin\nA,1,2468\n", "text/csv")},
    )
    assert bad_header.status_code == 422
    assert bad_header.json()["code"] == "INVALID_CSV"
    empty = app_client.post(
        url, headers=web, files={"file": ("empty.csv", b"", "text/csv")}
    )
    assert empty.status_code == 422


# ---------------------------------------------------------------------------
# Admin delete athlete tracks: scoped, resets status, idempotent
# ---------------------------------------------------------------------------


def test_delete_athlete_tracks_scoped_and_idempotent(
    app_client, db_session: Session, test_settings
) -> None:
    athlete = new_athlete(db_session, "M100")
    other_athlete = new_athlete(db_session, "M200")
    event = new_event(db_session, status="ENDED")
    run_one = new_run(
        db_session,
        event,
        "001",
        athlete_id=athlete.id,
        entry_mode="MEMBER",
        track_status="UPLOADED",
        expected_track_segments=["s1"],
    )
    training_one = new_training(
        db_session,
        event,
        athlete,
        "client-1",
        track_status="PARTIAL",
        expected_track_segments=["t1"],
    )
    run_two = new_run(
        db_session,
        event,
        "002",
        athlete_id=other_athlete.id,
        entry_mode="MEMBER",
        track_status="UPLOADED",
        expected_track_segments=["o1"],
    )
    training_two = new_training(
        db_session,
        event,
        other_athlete,
        "client-2",
        track_status="PARTIAL",
        expected_track_segments=["o2"],
    )
    new_track(db_session, run=run_one, segment_key="s1")
    new_track(db_session, training=training_one, segment_key="t1")
    new_track(db_session, run=run_two, segment_key="o1")
    new_track(db_session, training=training_two, segment_key="o2")
    db_session.commit()

    url = f"{API}/admin/athletes/{athlete.id}/tracks"
    original_tracks = db_session.execute(select(RunTrack.__table__).order_by(RunTrack.id)).all()
    assert app_client.delete(url).status_code == 401
    for headers in (
        web_headers(test_settings),
        {**web_headers(test_settings), "X-Admin-Password": "incorrect"},
    ):
        assert app_client.delete(url, headers=headers).status_code == 403
        db_session.expire_all()
        assert db_session.execute(select(RunTrack.__table__).order_by(RunTrack.id)).all() == original_tracks
        assert db_session.get(Run, run_one.id).track_status == "UPLOADED"
        assert db_session.get(Run, run_one.id).expected_track_segments == ["s1"]
        assert db_session.get(TrainingRun, training_one.id).track_status == "PARTIAL"
        assert db_session.get(TrainingRun, training_one.id).expected_track_segments == ["t1"]

    headers = {**web_headers(test_settings), "X-Admin-Password": test_settings.admin_password}
    response = app_client.delete(url, headers=headers)
    assert response.status_code == 200
    assert response.json() == {
        "athlete_id": athlete.id,
        "deleted": True,
        "deleted_segments": 2,
    }

    db_session.expire_all()
    refreshed_run = db_session.get(Run, run_one.id)
    refreshed_training = db_session.get(TrainingRun, training_one.id)
    assert refreshed_run is not None
    assert refreshed_training is not None
    assert refreshed_run.track_status == "NONE"
    assert refreshed_run.expected_track_segments is None
    assert refreshed_training.track_status == "NONE"
    assert refreshed_training.expected_track_segments is None
    assert db_session.scalar(select(func.count(RunTrack.id)).where(RunTrack.run_id == run_one.id)) == 0
    assert db_session.scalar(
        select(func.count(RunTrack.id)).where(RunTrack.training_run_id == training_one.id)
    ) == 0
    assert db_session.scalar(select(func.count(RunTrack.id)).where(RunTrack.run_id == run_two.id)) == 1
    assert db_session.scalar(
        select(func.count(RunTrack.id)).where(RunTrack.training_run_id == training_two.id)
    ) == 1
    assert db_session.get(Run, run_two.id).track_status == "UPLOADED"
    assert db_session.get(Run, run_two.id).expected_track_segments == ["o1"]
    assert db_session.get(TrainingRun, training_two.id).track_status == "PARTIAL"
    assert db_session.get(TrainingRun, training_two.id).expected_track_segments == ["o2"]

    repeat = app_client.delete(url, headers=headers)
    assert repeat.status_code == 200
    assert repeat.json()["deleted_segments"] == 0
    assert app_client.delete(
        f"{API}/admin/athletes/999999/tracks", headers=headers
    ).status_code == 404


# ---------------------------------------------------------------------------
# Personal history, detail ownership, poster and admin history
# ---------------------------------------------------------------------------


def test_athlete_personal_history_detail_poster_and_admin_history(
    app_client, db_session: Session, test_settings
) -> None:
    now = utc_now_ms()
    athlete = new_athlete(db_session, "M300", name="王五", group_name="A组")
    other_athlete = new_athlete(db_session, "M400", name="赵六")
    ended = new_event(db_session, status="ENDED", name="已结束赛", ended_at=1000)
    published = new_event(db_session, status="PUBLISHED", name="进行中赛")
    other_event = new_event(db_session, status="ENDED", name="另一场")

    controls = [
        {
            "seq": 1,
            "expected_code": "31",
            "passed": True,
            "failure_reason": None,
        },
        {
            "seq": 2,
            "expected_code": "32",
            "passed": False,
            "failure_reason": "MISSING",
        },
    ]
    run_one = new_run(
        db_session,
        ended,
        "001",
        player_name="王五",
        athlete_id=athlete.id,
        entry_mode="MEMBER",
        group_name_snapshot="A组",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        appeal_state="AUTO_LOCKED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=30_000,
        result_ready_at=5000,
        finished_at_device=5500,
        started_at_device=1000,
        track_status="UPLOADED",
        result_detail={"controls": controls},
    )
    # A faster lightweight runner shares the event leaderboard.
    new_run(
        db_session,
        ended,
        "002",
        player_name="轻量选手",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        appeal_state="AUTO_LOCKED",
        upload_state="READY",
        duration_ms=20_000,
        result_ready_at=4000,
    )
    run_provisional = new_run(
        db_session,
        published,
        "003",
        player_name="王五",
        athlete_id=athlete.id,
        entry_mode="MEMBER",
        group_name_snapshot="A组",
        phase="RUNNING",
        started_at_device=9000,
    )
    other_run = new_run(
        db_session,
        other_event,
        "004",
        player_name="赵六",
        athlete_id=other_athlete.id,
        entry_mode="MEMBER",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        duration_ms=25_000,
        result_ready_at=3000,
    )
    training_done = new_training(
        db_session,
        ended,
        athlete,
        "client-done",
        status="SUBMITTED",
        outcome="VALID",
        duration_ms=25_000,
        group_name_snapshot="A组",
        track_status="UPLOADED",
        started_at_device=6000,
        finished_at_device=8000,
        prepared_at=2000,
        expires_at=now + 72 * 3600 * 1000,
    )
    training_expired = new_training(
        db_session,
        ended,
        athlete,
        "client-expired",
        status="IN_PROGRESS",
        outcome=None,
        duration_ms=None,
        started_at_device=None,
        finished_at_device=None,
        prepared_at=4000,
        expires_at=now - 1000,
    )
    db_session.commit()

    login_response = login(app_client, "m300", "2468")
    assert login_response.status_code == 200
    token = login_response.json()["token"]
    headers = bearer(token)

    me = app_client.get(f"{API}/athlete/me", headers=headers)
    assert me.status_code == 200
    assert me.json()["member_code"] == "M300"
    assert me.json()["name"] == "王五"

    runs = app_client.get(f"{API}/athlete/runs", headers=headers)
    assert runs.status_code == 200
    items = runs.json()["items"]
    assert [item["id"] for item in items] == [
        run_provisional.id,
        training_done.id,
        run_one.id,
        training_expired.id,
    ]
    by_key = {(item["kind"], item["id"]): item for item in items}
    race_item = by_key[("RACE", run_one.id)]
    assert race_item["event_name"] == "已结束赛"
    assert race_item["event_status"] == "ENDED"
    assert race_item["rule_version"] == "LEGACY"
    assert race_item["entry_mode"] == "MEMBER"
    assert race_item["group_name_snapshot"] == "A组"
    assert race_item["outcome"] == "VALID"
    assert race_item["phase"] == "CLOSED"
    assert race_item["finish_type"] == "FINISHED"
    assert race_item["duration_ms"] == 30_000
    assert race_item["effective_duration_ms"] == 30_000
    assert race_item["track_status"] == "UPLOADED"
    assert race_item["provisional"] is False
    assert race_item["expired"] is False
    assert race_item["bib"] == "001"
    assert race_item["rank"] == 2
    assert race_item["result_ready_at"] == 5000

    provisional_item = by_key[("RACE", run_provisional.id)]
    assert provisional_item["provisional"] is True
    assert provisional_item["phase"] == "RUNNING"
    assert provisional_item["rank"] is None

    training_item = by_key[("TRAINING", training_done.id)]
    assert training_item["event_name"] == "已结束赛"
    assert training_item["entry_mode"] == "MEMBER"
    assert training_item["rule_version"] == "RETAKE_V2"
    assert training_item["training_status"] == "SUBMITTED"
    assert training_item["outcome"] == "VALID"
    assert training_item["phase"] is None
    assert training_item["duration_ms"] == 25_000
    assert training_item["effective_duration_ms"] == 25_000
    assert training_item["track_status"] == "UPLOADED"
    assert training_item["bib"] is None and training_item["rank"] is None
    assert training_item["prepared_at"] == 2000
    assert training_item["expired"] is False

    expired_item = by_key[("TRAINING", training_expired.id)]
    assert expired_item["training_status"] == "IN_PROGRESS"
    assert expired_item["expired"] is True
    assert expired_item["provisional"] is False

    detail = app_client.get(f"{API}/athlete/runs/{run_one.id}", headers=headers)
    assert detail.status_code == 200
    detail_body = detail.json()
    assert detail_body["event_name"] == "已结束赛"
    assert detail_body["event_status"] == "ENDED"
    assert detail_body["event_ended_at"] == 1000
    assert detail_body["entry_mode"] == "MEMBER"
    assert detail_body["group_name_snapshot"] == "A组"
    assert detail_body["athlete_id"] == athlete.id
    assert detail_body["track_status"] == "UPLOADED"
    assert detail_body["outcome"] == "VALID"
    assert detail_body["duration_ms"] == 30_000
    assert [control["seq"] for control in detail_body["controls"]] == [1, 2]
    assert [control["passed"] for control in detail_body["controls"]] == [True, False]

    forbidden = app_client.get(
        f"{API}/athlete/runs/{other_run.id}", headers=headers
    )
    assert forbidden.status_code == 403
    assert forbidden.json()["code"] == "FORBIDDEN"
    assert app_client.get(f"{API}/athlete/runs/999999", headers=headers).status_code == 404
    assert app_client.get(f"{API}/athlete/runs/{run_one.id}").status_code == 401

    media_dir = test_settings.data_dir / "media"
    before = sorted(
        path.relative_to(media_dir).as_posix()
        for path in media_dir.rglob("*")
        if path.is_file()
    ) if media_dir.exists() else []
    poster = app_client.get(f"{API}/athlete/runs/{run_one.id}/poster.png", headers=headers)
    assert poster.status_code == 200
    assert poster.headers["content-type"] == "image/png"
    assert poster.content.startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(io.BytesIO(poster.content)) as image:
        assert image.format == "PNG"
        assert image.width == 1080
        assert image.height * image.width <= 12_000_000
        colors = image.convert("RGB").resize((60, 60)).getcolors(maxcolors=4000)
        assert colors is not None and len(colors) > 1
    after = sorted(
        path.relative_to(media_dir).as_posix()
        for path in media_dir.rglob("*")
        if path.is_file()
    ) if media_dir.exists() else []
    assert after == before

    assert app_client.get(
        f"{API}/athlete/runs/{other_run.id}/poster.png", headers=headers
    ).status_code == 403
    assert app_client.get(
        f"{API}/athlete/runs/{run_one.id}/poster.png", headers=web_headers(test_settings)
    ).status_code == 401

    history_url = f"{API}/admin/athletes/{athlete.id}/history"
    assert app_client.get(history_url).status_code == 401
    assert app_client.get(history_url, headers=headers).status_code == 401
    history = app_client.get(history_url, headers=web_headers(test_settings))
    assert history.status_code == 200
    history_body = history.json()
    assert history_body["athlete_id"] == athlete.id
    assert history_body["member_code"] == "M300"
    assert history_body["name"] == "王五"
    assert history_body["group_name"] == "A组"
    assert history_body["is_active"] is True
    assert {(item["kind"], item["id"]) for item in history_body["items"]} == {
        ("RACE", run_one.id),
        ("RACE", run_provisional.id),
        ("TRAINING", training_done.id),
        ("TRAINING", training_expired.id),
    }
    assert app_client.get(
        f"{API}/admin/athletes/999999/history", headers=web_headers(test_settings)
    ).status_code == 404


# ---------------------------------------------------------------------------
# G20: five-role token isolation (Admin / EventAdmin / Athlete / Run)
# ---------------------------------------------------------------------------


def test_athlete_token_isolation_between_roles(
    app_client, db_session: Session, test_settings
) -> None:
    event = new_event(db_session, status="PUBLISHED")
    athlete = new_athlete(db_session, "M500", pin="2468")
    run = new_run(
        db_session,
        event,
        "009",
        athlete_id=athlete.id,
        entry_mode="MEMBER",
    )
    run.token_version = 1
    run_token = derive_run_token(test_settings, event.id, run.id, run.token_version)
    run.token_hash = token_digest(run_token)
    event_admin_token = issue_event_admin_token(test_settings, event.id)[0]
    admin_token = issue_admin_token(test_settings)[0]
    db_session.commit()

    login_response = login(app_client, "M500", "2468")
    assert login_response.status_code == 200
    athlete_token = login_response.json()["token"]

    # Admin token cannot reach athlete endpoints; each other role fails too.
    for token in (admin_token, event_admin_token, run_token):
        response = app_client.get(f"{API}/athlete/me", headers=bearer(token))
        assert response.status_code == 401, token
    # Athlete token cannot reach admin, event-admin or run-token endpoints.
    assert app_client.get(
        f"{API}/admin/athletes", headers=bearer(athlete_token)
    ).status_code == 401
    assert app_client.get(
        f"{API}/events/{event.id}/monitor", headers=bearer(athlete_token)
    ).status_code == 401
    assert app_client.get(
        f"{API}/runs/{run.id}/result", headers=bearer(athlete_token)
    ).status_code == 401
    assert app_client.get(f"{API}/athlete/runs", headers=bearer(athlete_token)).status_code == 200

    # Cross-salt forged roles are rejected by both serializers.
    forged_athlete_role = URLSafeTimedSerializer(
        test_settings.app_secret_key, salt="orienteering-athlete-auth"
    ).dumps({"role": "admin", "athlete_id": athlete.id, "token_version": 1})
    assert app_client.get(
        f"{API}/athlete/me", headers=bearer(forged_athlete_role)
    ).status_code == 401
    forged_admin_role = URLSafeTimedSerializer(
        test_settings.app_secret_key, salt="orienteering-admin-auth"
    ).dumps({"role": "athlete", "athlete_id": athlete.id})
    assert app_client.get(
        f"{API}/admin/athletes", headers=bearer(forged_admin_role)
    ).status_code == 401

    # A stored run token still works only on its own player surface.
    assert app_client.get(f"{API}/runs/{run.id}/result", headers=bearer(run_token)).status_code == 200


def test_athlete_run_detail_hides_pending_clock_duration(
    app_client, db_session: Session
) -> None:
    event = new_event(db_session, status="ENDED", name="核时赛")
    athlete = new_athlete(db_session, "M600", pin="2468")
    self_clock_run = new_run(
        db_session,
        event,
        "010",
        player_name="核时选手",
        athlete_id=athlete.id,
        entry_mode="MEMBER",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        upload_state="READY",
        clock_anomaly=True,
        clock_review_state="PENDING",
        duration_ms=12_345,
        result_ready_at=100,
    )
    db_session.commit()
    token = login(app_client, "M600", "2468").json()["token"]
    response = app_client.get(
        f"{API}/athlete/runs/{self_clock_run.id}", headers=bearer(token)
    )
    assert response.status_code == 200
    body = response.json()
    assert body["clock_review_state"] == "PENDING"
    assert body["duration_ms"] is None
    assert body["approved_duration_ms"] is None
    poster = app_client.get(
        f"{API}/athlete/runs/{self_clock_run.id}/poster.png", headers=bearer(token)
    )
    assert poster.status_code == 200 and poster.content.startswith(b"\x89PNG")


def test_athlete_history_clock_review_projection_matches_admin_history(
    app_client, db_session: Session, test_settings
) -> None:
    event = new_event(db_session, status="ENDED", name="核时历史赛")
    athlete = new_athlete(db_session, "M700", name="核时队员", pin="2468")
    common = {
        "player_name": "核时队员",
        "athlete_id": athlete.id,
        "entry_mode": "MEMBER",
        "phase": "CLOSED",
        "finish_type": "FINISHED",
        "upload_state": "READY",
        "clock_anomaly": True,
    }
    pending_run = new_run(
        db_session,
        event,
        "P1",
        **common,
        outcome="VALID",
        clock_review_state="PENDING",
        duration_ms=12_345,
        result_ready_at=100,
    )
    rejected_run = new_run(
        db_session,
        event,
        "R1",
        **common,
        outcome="INVALID",
        appeal_state="REJECTED",
        clock_review_state="REJECTED",
        duration_ms=12_346,
        result_ready_at=200,
    )
    approved_run = new_run(
        db_session,
        event,
        "A1",
        **common,
        outcome="VALID",
        clock_review_state="APPROVED",
        duration_ms=13_000,
        approved_duration_ms=11_500,
        result_ready_at=300,
    )
    normal_run = new_run(
        db_session,
        event,
        "N1",
        **{**common, "clock_anomaly": False},
        outcome="VALID",
        clock_review_state="NONE",
        duration_ms=20_000,
        result_ready_at=400,
    )
    db_session.commit()
    token = login(app_client, "M700", "2468").json()["token"]
    headers = bearer(token)

    runs = app_client.get(f"{API}/athlete/runs", headers=headers)
    assert runs.status_code == 200
    items = {item["id"]: item for item in runs.json()["items"]}
    assert set(items) == {
        pending_run.id,
        rejected_run.id,
        approved_run.id,
        normal_run.id,
    }
    for hidden_id in (pending_run.id, rejected_run.id):
        hidden_item = items[hidden_id]
        assert hidden_item["duration_ms"] is None
        assert hidden_item["effective_duration_ms"] is None
        assert hidden_item["rank"] is None
    approved_item = items[approved_run.id]
    assert approved_item["duration_ms"] == 13_000
    assert approved_item["effective_duration_ms"] == 11_500
    assert approved_item["rank"] == 1
    normal_item = items[normal_run.id]
    assert normal_item["duration_ms"] == 20_000
    assert normal_item["effective_duration_ms"] == 20_000
    assert normal_item["rank"] == 2

    history = app_client.get(
        f"{API}/admin/athletes/{athlete.id}/history",
        headers=web_headers(test_settings),
    )
    assert history.status_code == 200
    admin_items = {item["id"]: item for item in history.json()["items"]}
    assert set(admin_items) == set(items)
    for run_id, item in items.items():
        for field in (
            "kind",
            "duration_ms",
            "effective_duration_ms",
            "rank",
            "outcome",
            "provisional",
        ):
            assert admin_items[run_id][field] == item[field]

    for hidden_id in (pending_run.id, rejected_run.id):
        detail = app_client.get(f"{API}/athlete/runs/{hidden_id}", headers=headers)
        assert detail.status_code == 200
        assert detail.json()["duration_ms"] is None
        assert detail.json()["approved_duration_ms"] is None
    approved_detail = app_client.get(
        f"{API}/athlete/runs/{approved_run.id}", headers=headers
    )
    assert approved_detail.status_code == 200
    assert approved_detail.json()["duration_ms"] == 13_000
    assert approved_detail.json()["approved_duration_ms"] == 11_500

    for run_id in (pending_run.id, rejected_run.id, approved_run.id):
        poster = app_client.get(
            f"{API}/athlete/runs/{run_id}/poster.png", headers=headers
        )
        assert poster.status_code == 200
        assert poster.headers["content-type"] == "image/png"
        assert poster.content.startswith(b"\x89PNG")
