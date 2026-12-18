"""V2-MEMBER-RACE-FLOW R1 coverage: G03, G04, G07 and G11 (P3 member race flow)."""

from __future__ import annotations

import io

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.admin_events import _hash_admin_pin
from app.api.media import issue_event_admin_token
from app.db import utc_now_ms
from app.models import Athlete, Checkpoint, Event, Run
from app.services.athlete_auth import hash_pin, issue_athlete_token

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


def new_athlete(
    db: Session,
    code: str = "M001",
    *,
    name: str = "队员张三",
    group_name: str | None = "A组",
    is_active: bool = True,
) -> Athlete:
    now = utc_now_ms()
    athlete = Athlete(
        member_code=code,
        name=name,
        group_name=group_name,
        pin_hash=hash_pin("2468"),
        token_version=1,
        is_active=is_active,
        created_at=now,
        updated_at=now,
    )
    db.add(athlete)
    db.commit()
    db.refresh(athlete)
    return athlete


def new_event(db: Session, *, status: str = "PUBLISHED", name: str = "正式赛") -> Event:
    event = Event(name=name, status=status, admin_pin_hash=_hash_admin_pin("0246"))
    db.add(event)
    db.flush()
    db.add(
        Checkpoint(
            event_id=event.id,
            kind="CONTROL",
            seq=1,
            code="A3",
            lng_gcj02=1.0,
            lat_gcj02=1.0,
        )
    )
    db.commit()
    db.refresh(event)
    return event


def join_payload(
    name: str = "轻量选手", *, device_id: str = "device-1", request_id: str = "join-req-0001"
) -> dict[str, str]:
    return {
        "player_name": name,
        "device_id": device_id,
        "join_request_id": request_id,
    }


def test_g03_member_and_lightweight_share_leaderboard(app_client, db_session, test_settings):
    event = new_event(db_session)
    athlete = new_athlete(db_session)
    athlete_headers = bearer(issue_athlete_token(test_settings, athlete)[0])

    lightweight = app_client.post(
        f"{API}/events/{event.id}/runs",
        json=join_payload("轻量选手", device_id="device-l", request_id="join-light-001"),
    )
    assert lightweight.status_code == 201
    member = app_client.post(
        f"{API}/events/{event.id}/runs",
        headers=athlete_headers,
        json=join_payload("忽略的姓名", device_id="device-m", request_id="join-member-01"),
    )
    assert member.status_code == 201

    db_session.expire_all()
    light_run = db_session.scalar(select(Run).where(Run.id == lightweight.json()["run_id"]))
    member_run = db_session.scalar(select(Run).where(Run.id == member.json()["run_id"]))
    assert light_run is not None and member_run is not None
    assert light_run.entry_mode == "LIGHTWEIGHT"
    assert light_run.athlete_id is None
    assert light_run.group_name_snapshot is None
    assert light_run.track_status == "NONE"
    assert light_run.player_name == "轻量选手"

    # Member mode locks the name to the athlete profile and snapshots the group.
    assert member_run.entry_mode == "MEMBER"
    assert member_run.athlete_id == athlete.id
    assert member_run.group_name_snapshot == "A组"
    assert member_run.player_name == "队员张三"

    # Rank both runs in one mixed leaderboard via the event-admin endpoint.
    for run, duration in ((light_run, 90_000), (member_run, 80_000)):
        run.phase = "SUBMITTED"
        run.upload_state = "READY"
        run.outcome = "VALID"
        run.finish_type = "FINISHED"
        run.duration_ms = duration
        run.result_ready_at = utc_now_ms()
    db_session.commit()

    headers = bearer(issue_event_admin_token(test_settings, event.id)[0])
    board = app_client.get(f"{API}/events/{event.id}/leaderboard", headers=headers)
    assert board.status_code == 200
    entries = board.json()["entries"]
    assert [(row["run_id"], row["rank"], row["entry_mode"], row["group_name_snapshot"]) for row in entries] == [
        (member_run.id, 1, "MEMBER", "A组"),
        (light_run.id, 2, "LIGHTWEIGHT", None),
    ]


def test_g04_lightweight_isolation_member_lock_and_replay_conflicts(
    app_client, db_session, test_settings
):
    event = new_event(db_session)
    athlete_a = new_athlete(db_session, "M001", name="张三", group_name="A组")
    athlete_b = new_athlete(db_session, "M002", name="李四", group_name="B组")
    headers_a = bearer(issue_athlete_token(test_settings, athlete_a)[0])
    headers_b = bearer(issue_athlete_token(test_settings, athlete_b)[0])

    # Lightweight (no Authorization header) stays athlete-less and track-free.
    light_payload = join_payload("轻量甲", device_id="dev-l", request_id="join-light-abc")
    light = app_client.post(f"{API}/events/{event.id}/runs", json=light_payload)
    assert light.status_code == 201
    assert light.json()["run_id"] > 0
    run = db_session.scalar(select(Run).where(Run.id == light.json()["run_id"]))
    assert run is not None and run.entry_mode == "LIGHTWEIGHT"
    assert run.athlete_id is None and run.track_status == "NONE"

    # Replaying the same lightweight request returns the identical record.
    replay_light = app_client.post(f"{API}/events/{event.id}/runs", json=light_payload)
    assert replay_light.status_code == 201
    assert replay_light.json()["run_id"] == light.json()["run_id"]
    assert replay_light.json()["run_token"] == light.json()["run_token"]

    # Member replay: name is locked, athlete/entry_mode conflicts return 409 JOIN_CONFLICT.
    member_payload = join_payload("随便写", device_id="dev-m", request_id="join-member-abc")
    member = app_client.post(
        f"{API}/events/{event.id}/runs", headers=headers_a, json=member_payload
    )
    assert member.status_code == 201
    member_replay = app_client.post(
        f"{API}/events/{event.id}/runs",
        headers=headers_a,
        json=join_payload("另一个名字", device_id="dev-m", request_id="join-member-abc"),
    )
    assert member_replay.status_code == 201
    assert member_replay.json()["run_id"] == member.json()["run_id"]
    assert member_replay.json()["bib"] == member.json()["bib"]

    # Different athlete on the same join_request_id conflicts.
    other_athlete = app_client.post(
        f"{API}/events/{event.id}/runs", headers=headers_b, json=member_payload
    )
    assert other_athlete.status_code == 409
    assert other_athlete.json()["code"] == "JOIN_CONFLICT"
    # Same request without a token (mode mismatch) conflicts.
    no_token = app_client.post(f"{API}/events/{event.id}/runs", json=member_payload)
    assert no_token.status_code == 409 and no_token.json()["code"] == "JOIN_CONFLICT"
    # A lightweight request cannot be replayed with an athlete token.
    with_token = app_client.post(
        f"{API}/events/{event.id}/runs", headers=headers_a, json=light_payload
    )
    assert with_token.status_code == 409 and with_token.json()["code"] == "JOIN_CONFLICT"

    # A present but invalid/inactive athlete token is rejected, never downgraded.
    assert (
        app_client.post(
            f"{API}/events/{event.id}/runs",
            headers=bearer("not-a-token"),
            json=join_payload("x", device_id="dev-x", request_id="join-bad-token"),
        ).status_code
        == 401
    )
    inactive = new_athlete(db_session, "M003", name="停用队员", is_active=False)
    inactive_headers = bearer(issue_athlete_token(test_settings, inactive)[0])
    assert (
        app_client.post(
            f"{API}/events/{event.id}/runs",
            headers=inactive_headers,
            json=join_payload("x", device_id="dev-x", request_id="join-inactive"),
        ).status_code
        == 403
    )


def test_g07_verifying_run_is_not_closed_by_local_leave(app_client, db_session, test_settings):
    event = new_event(db_session)
    athlete = new_athlete(db_session)
    headers = bearer(issue_athlete_token(test_settings, athlete)[0])
    joined = app_client.post(
        f"{API}/events/{event.id}/runs",
        headers=headers,
        json=join_payload("队员张三", device_id="dev-v", request_id="join-verify-01"),
    )
    assert joined.status_code == 201
    run_id = joined.json()["run_id"]
    player_headers = bearer(joined.json()["run_token"])
    start = {
        "started_at_device": 1_000,
        "started_boot_id": "boot-1",
        "started_elapsed_ms": 0,
    }
    assert app_client.post(f"{API}/runs/{run_id}/start", headers=player_headers, json=start).status_code == 200
    finish = {
        **start,
        "finished_at_device": 9_000,
        "finished_boot_id": "boot-1",
        "finished_elapsed_ms": 8_000,
        "type": "FINISHED",
        "expected_attempt_ids": ["attempt-1"],
    }
    receipt = app_client.post(
        f"{API}/runs/{run_id}/finish-intent", headers=player_headers, json=finish
    )
    assert receipt.status_code == 200
    upload = app_client.put(
        f"{API}/runs/{run_id}/attempts/attempt-1",
        headers=player_headers,
        data={
            "seq": "1",
            "attempt_seq": "1",
            "captured_at_device": "2000",
            "captured_boot_id": "boot-1",
            "captured_elapsed_ms": "1000",
        },
        files={"photo": ("p.jpg", io.BytesIO(b"\xff\xd8\xff\xe0fake-jpeg"), "image/jpeg")},
    )
    assert upload.status_code == 200 and upload.json()["upload_state"] == "VERIFYING"

    # Photos are complete: leaving the device must not call /exit, so the pending
    # verification record stays intact for scoring.
    result = app_client.get(f"{API}/runs/{run_id}/result", headers=player_headers)
    assert result.status_code == 200
    body = result.json()
    assert body["phase"] == "FINISHING"
    assert body["upload_state"] == "VERIFYING"
    assert body["outcome"] is None

    # By contrast a genuinely unfinished run still accepts an ABANDON exit.
    other = app_client.post(
        f"{API}/events/{event.id}/runs",
        headers=headers,
        json=join_payload("队员张三", device_id="dev-v2", request_id="join-verify-02"),
    )
    other_id = other.json()["run_id"]
    other_headers = bearer(other.json()["run_token"])
    assert app_client.post(f"{API}/runs/{other_id}/start", headers=other_headers, json=start).status_code == 200
    exited = app_client.post(
        f"{API}/runs/{other_id}/exit", headers=other_headers, json={"intent": "ABANDON"}
    )
    assert exited.status_code == 200
    assert exited.json()["phase"] == "CLOSED"
    assert exited.json()["outcome"] == "ABANDONED"


def test_g11_takeover_inherits_entry_mode(app_client, db_session, test_settings):
    event = new_event(db_session)
    athlete = new_athlete(db_session)
    athlete_headers = bearer(issue_athlete_token(test_settings, athlete)[0])
    member = app_client.post(
        f"{API}/events/{event.id}/runs",
        headers=athlete_headers,
        json=join_payload("队员张三", device_id="dev-m", request_id="join-takeover-1"),
    )
    lightweight = app_client.post(
        f"{API}/events/{event.id}/runs",
        json=join_payload("轻量乙", device_id="dev-l", request_id="join-takeover-2"),
    )
    assert member.status_code == 201 and lightweight.status_code == 201
    event_headers = bearer(issue_event_admin_token(test_settings, event.id)[0])

    for source, expected_mode in ((member, "MEMBER"), (lightweight, "LIGHTWEIGHT")):
        run_id = source.json()["run_id"]
        old_token = source.json()["run_token"]
        issued = app_client.post(
            f"{API}/events/{event.id}/runs/{run_id}/takeover-code",
            headers=event_headers,
            json={"request_id": f"takeover-{run_id}"},
        )
        assert issued.status_code == 200
        redeemed = app_client.post(
            f"{API}/takeover/redeem",
            json={"code": issued.json()["code"], "device_id": f"new-device-{run_id}"},
        )
        assert redeemed.status_code == 200
        body = redeemed.json()
        assert body["entry_mode"] == expected_mode
        assert body["run_id"] == run_id
        # Old token is invalidated immediately (401 stops old-device uploads).
        assert (
            app_client.get(f"{API}/runs/{run_id}/result", headers=bearer(old_token)).status_code
            == 401
        )
        assert (
            app_client.get(f"{API}/runs/{run_id}/result", headers=bearer(body["run_token"])).status_code
            == 200
        )
