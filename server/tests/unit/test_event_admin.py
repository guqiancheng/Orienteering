"""API-level coverage for the event administrator's write and snapshot boundaries."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api import event_admin
from app.api.admin_auth import issue_admin_token
from app.api.admin_events import _hash_admin_pin
from app.api.media import issue_event_admin_token
from app.api.player import derive_run_token, token_digest
from app.db import utc_now_ms
from app.models import Checkpoint, Event, PunchAttempt, Run, TakeoverCode

API = "/api/v1"


@pytest.fixture
def app_client(test_settings, db_engine):
    # Exercise the real routes on migrated SQLite. Keep the background worker
    # paused so the tests can control exactly when verification completes.
    from app.main import create_app

    with TestClient(create_app(test_settings)) as client:
        yield client


@pytest.fixture(autouse=True)
def pause_verifier(monkeypatch):
    monkeypatch.setattr("app.main.player.start_background_verifier", lambda settings: None)
    monkeypatch.setattr("app.main.player.run_startup_recovery", lambda: None)


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def new_event(db, *, status="PUBLISHED"):
    event = Event(name="Field race", status=status, admin_pin_hash=_hash_admin_pin("0246"))
    db.add(event)
    db.flush()
    db.add(Checkpoint(event_id=event.id, kind="CONTROL", seq=1, code="A3", lng_gcj02=1, lat_gcj02=1))
    db.commit()
    return event


def new_run(db, settings, event, bib, **options):
    player_name = options.pop("player_name", f"Runner {bib}")
    run = Run(
        event_id=event.id, bib=bib, player_name=player_name, device_id=f"device-{bib}",
        join_request_id=f"join-{bib}", token_hash="", **options,
    )
    db.add(run)
    db.flush()
    token = derive_run_token(settings, event.id, run.id, run.token_version)
    run.token_hash = token_digest(token)
    db.commit()
    return run, bearer(token)


def new_attempt(db, run, **options):
    attempt = PunchAttempt(
        run_id=run.id, client_attempt_id="attempt-1", seq=1, attempt_seq=1,
        captured_at_device=1, captured_boot_id="boot", captured_elapsed_ms=1,
        photo_path="private/image.jpg", content_sha256="a" * 64, **options,
    )
    db.add(attempt)
    db.commit()
    return attempt


def event_bearer(settings, event):
    return bearer(issue_event_admin_token(settings, event.id)[0])


def test_pin_role_scope_and_lockout(app_client, db_session, test_settings, monkeypatch):
    event = new_event(db_session)
    other = new_event(db_session)
    _, player_headers = new_run(db_session, test_settings, event, "1")
    base = f"{API}/events/{event.id}"
    pin = f"{base}/admin-session"
    monitor = f"{base}/monitor"
    monotonic = [2000]
    # Replace only the router's time reference, since the app's async loop also uses monotonic.
    monkeypatch.setattr(event_admin, "time", type("Clock", (), {"monotonic": lambda: monotonic[0]}))
    for _ in range(5):
        assert app_client.post(pin, json={"pin": "wrong"}).status_code == 401
    assert app_client.post(pin, json={"pin": "0246"}).status_code == 429
    monotonic[0] += 300
    session = app_client.post(pin, json={"pin": "0246"})
    assert session.status_code == 200
    headers = bearer(session.json()["admin_token"])
    assert app_client.get(monitor).status_code == 401
    assert app_client.get(monitor, headers=bearer("invalid")).status_code == 401
    assert app_client.get(monitor, headers=player_headers).status_code == 403
    web = bearer(issue_admin_token(test_settings)[0])
    assert app_client.get(monitor, headers=web).status_code == 403
    assert app_client.get(monitor, headers=event_bearer(test_settings, other)).status_code == 403
    response = app_client.get(monitor, headers=headers)
    assert response.status_code == 200
    assert response.json()["counts"]["registered"] == 1
    assert response.json()["counts"]["started_reported"] == 0
    assert app_client.get(f"{API}/admin/events/{event.id}/history", headers=headers).status_code == 403
    assert app_client.get(f"{API}/admin/events/{event.id}/history", headers=web).status_code == 409


def test_monitor_embeds_realtime_telemetry_with_legacy_fields(
    app_client, db_session, test_settings, monkeypatch,
):
    now = 1_800_000_000_000
    monkeypatch.setattr("app.api.admin_telemetry.utc_now_ms", lambda: now)
    event = new_event(db_session)
    event.total_distance_m = 2000
    db_session.commit()
    other = new_event(db_session)
    base = f"{API}/events/{event.id}"

    assert app_client.get(f"{base}/monitor").status_code == 401
    session = app_client.post(f"{base}/admin-session", json={"pin": "0246"})
    assert session.status_code == 200
    headers = bearer(session.json()["admin_token"])

    empty = app_client.get(f"{base}/monitor", headers=headers).json()
    assert empty["event_id"] == event.id
    assert empty["status"] == "PUBLISHED"
    assert {"event_id", "status", "state_version", "counts", "runners", "telemetry"} <= set(empty)
    assert empty["counts"]["registered"] == 0
    assert empty["runners"] == []
    assert empty["telemetry"] == {
        "active_runners": 0, "total_runners": 0, "finished_runners": 0,
        "verified_runners": 0, "valid_runners": 0,
        "finish_rate": 0, "fastest_pace_sec_per_km": None, "leader_bib": None,
        "recent_10m_finishes": 0, "pending_appeals_count": 0,
        "pending_appeals": [], "pending_clock_reviews_count": 0,
    }

    running, _ = new_run(db_session, test_settings, event, "A", phase="RUNNING")
    appealed, _ = new_run(
        db_session, test_settings, event, "B", phase="SUBMITTED", finish_type="FINISHED",
        finish_received_at=now - 600_000, outcome="VALID", result_ready_at=now - 600_000,
        upload_state="READY",
        appeal_state="APPEALED", clock_review_state="APPROVED",
        approved_duration_ms=600_000, duration_ms=900_000,
    )
    pending_clock, _ = new_run(
        db_session, test_settings, event, "C", phase="CLOSED", finish_type="FINISHED",
        finish_received_at=now - 600_001, outcome="VALID", duration_ms=100,
        clock_review_state="PENDING",
    )
    cancelled, _ = new_run(
        db_session, test_settings, event, "D", phase="CLOSED", registration_cancelled_at=now,
    )
    new_run(db_session, test_settings, other, "F", phase="RUNNING")

    monitor = app_client.get(f"{base}/monitor", headers=headers).json()
    summary = app_client.get(
        f"{API}/admin/events/{event.id}/telemetry/summary",
        headers=bearer(issue_admin_token(test_settings)[0]),
    ).json()
    assert monitor["telemetry"] == summary
    assert monitor["telemetry"] == {
        "active_runners": 1, "total_runners": 3, "finished_runners": 2,
        "verified_runners": 1, "valid_runners": 1,
        "finish_rate": 2 / 3, "fastest_pace_sec_per_km": 300, "leader_bib": "B",
        "recent_10m_finishes": 1, "pending_appeals_count": 1,
        "pending_appeals": [{"run_id": appealed.id, "bib": "B", "player_name": "Runner B"}],
        "pending_clock_reviews_count": 1,
    }
    # Existing monitor fields and count semantics stay unchanged.
    assert monitor["counts"]["registered"] == 4
    assert monitor["counts"]["registration_cancelled"] == 1
    assert monitor["counts"]["pending_appeals"] == 1
    assert monitor["counts"]["pending_clock_reviews"] == 1
    assert [runner["run_id"] for runner in monitor["runners"]] == [
        running.id, appealed.id, pending_clock.id, cancelled.id,
    ]
    assert [runner["phase"] for runner in monitor["runners"]] == [
        "RUNNING", "SUBMITTED", "CLOSED", "CLOSED",
    ]
    assert monitor["runners"][0]["player_name"] == "Runner A"
    assert monitor["runners"][0]["bib"] == "A"


def test_appeal_and_clock_decisions_preserve_state_and_rank(
    app_client, db_session, test_settings,
):
    event = new_event(db_session)
    headers = event_bearer(test_settings, event)
    ordinary, _ = new_run(
        db_session, test_settings, event, "1", phase="SUBMITTED", outcome="VALID",
        upload_state="READY", duration_ms=0, result_ready_at=1,
    )
    approved, player = new_run(
        db_session, test_settings, event, "2", phase="SUBMITTED", outcome="VALID",
        upload_state="READY", duration_ms=60000, result_ready_at=1, clock_anomaly=True,
        clock_review_state="PENDING",
    )
    appealed, rejected_player = new_run(
        db_session, test_settings, event, "3", phase="SUBMITTED", outcome="INVALID",
        upload_state="READY", duration_ms=1, result_ready_at=1, clock_anomaly=True,
        appeal_state="APPEALED", appeal_reason="Misread symbol",
    )
    base = f"{API}/events/{event.id}"
    approve_url = f"{API}/runs/{approved.id}/clock-review"
    confirm = f"{API}/runs/{approved.id}/confirm"
    assert app_client.post(confirm, headers=player).json()["code"] == "CLOCK_REVIEW_PENDING"
    assert [item["run_id"] for item in app_client.get(f"{base}/appeals", headers=headers).json()["items"]] == [
        appealed.id,
    ]
    resolve = f"{API}/runs/{appealed.id}/appeal/resolve"
    decision = {"decision": "ACCEPT", "note": "Verified manually"}
    first = app_client.post(resolve, headers=headers, json=decision)
    assert first.json()["clock_review_state"] == "PENDING"
    assert app_client.post(resolve, headers=headers, json=decision).json() == first.json()
    assert app_client.post(resolve, headers=headers, json={"decision": "REJECT"}).status_code == 409
    assert {item["run_id"] for item in app_client.get(f"{base}/clock-reviews", headers=headers).json()["items"]} == {
        approved.id, appealed.id,
    }
    assert app_client.get(f"{base}/monitor", headers=headers).json()["state_version"] == 1
    assert app_client.post(approve_url, headers=headers, json={"decision": "APPROVED"}).status_code == 422
    approval = {"decision": "APPROVED", "approved_duration_ms": 0}
    outcome = app_client.post(approve_url, headers=headers, json=approval)
    assert outcome.json()["approved_duration_ms"] == 0
    assert app_client.post(approve_url, headers=headers, json=approval).json() == outcome.json()
    assert app_client.get(f"{base}/monitor", headers=headers).json()["state_version"] == 2
    assert app_client.post(confirm, headers=player).json()["appeal_state"] == "CONFIRMED"

    reject_url = f"{API}/runs/{appealed.id}/clock-review"
    assert app_client.post(reject_url, headers=headers, json={"decision": "REJECTED"}).status_code == 422
    rejection = {"decision": "REJECTED", "clock_review_note": " Time unavailable ", "reviewed_by": "marshal"}
    result = app_client.post(reject_url, headers=headers, json=rejection)
    assert (result.json()["outcome"], result.json()["phase"], result.json()["appeal_state"]) == (
        "INVALID", "CLOSED", "REJECTED",
    )
    assert result.json()["clock_reviewed_by"] == "marshal"
    assert app_client.post(reject_url, headers=headers, json=rejection).json() == result.json()
    assert app_client.post(reject_url, headers=headers, json=approval).status_code == 409
    assert app_client.post(
        f"{API}/runs/{appealed.id}/appeal", headers=rejected_player, json={"reason": "Again"},
    ).status_code == 409
    entries = app_client.get(f"{base}/leaderboard", headers=headers).json()["entries"]
    assert [(row["run_id"], row["rank"], row["tied"]) for row in entries] == [
        (ordinary.id, 1, True), (approved.id, 1, True),
    ]


def test_takeover_idempotence_device_reuse_and_atomic_redemption(
    app_client, db_session, test_settings,
):
    event = new_event(db_session)
    headers = event_bearer(test_settings, event)
    run, old_player = new_run(
        db_session, test_settings, event, "1", player_name="Real Runner One"
    )
    other, _ = new_run(db_session, test_settings, event, "2")
    issue = f"{API}/events/{event.id}/runs/{run.id}/takeover-code"
    redeem = f"{API}/takeover/redeem"
    request = {"request_id": "transfer-one"}
    issued = app_client.post(issue, headers=headers, json=request)
    assert issued.status_code == 200
    assert app_client.post(issue, headers=headers, json=request).json() == issued.json()
    code = issued.json()["code"]
    assert code.isascii() and code.isdigit() and len(code) == 6
    assert issued.json()["qr_payload"] == code

    # The redeeming device already has its own active run, which no longer blocks reuse.
    redeemed = app_client.post(redeem, json={"code": code, "device_id": "device-2"})
    assert redeemed.status_code == 200
    body = redeemed.json()
    assert (body["run_id"], body["player_name"], body["bib"], body["n"]) == (
        run.id, "Real Runner One", "1", 1,
    )
    player_result = f"{API}/runs/{run.id}/result"
    assert app_client.get(player_result, headers=old_player).status_code == 401
    assert app_client.get(player_result, headers=bearer(body["run_token"])).status_code == 200
    assert app_client.post(redeem, json={"code": code, "device_id": "device-3"}).status_code == 409

    # A second code still redeems atomically when two devices race for it.
    second_issue = app_client.post(
        f"{API}/events/{event.id}/runs/{other.id}/takeover-code",
        headers=headers, json={"request_id": "transfer-two"},
    )
    second_code = second_issue.json()["code"]
    barrier = Barrier(2)

    def claim(device):
        barrier.wait(timeout=5)
        return app_client.post(redeem, json={"code": second_code, "device_id": device})

    with ThreadPoolExecutor(max_workers=2) as pool:
        claims = list(pool.map(claim, ["replacement-1", "replacement-2"]))
    assert sorted(response.status_code for response in claims) == [200, 409]
    winner = next(response.json() for response in claims if response.status_code == 200)
    assert winner["n"] == 1 and winner["run_id"] == other.id
    assert (winner["player_name"], winner["bib"]) == ("Runner 2", "2")
    assert app_client.post(issue, headers=headers, json=request).status_code == 409
    db_session.expire_all()
    persisted = db_session.scalar(select(TakeoverCode).where(TakeoverCode.run_id == run.id))
    assert persisted.consumed_at is not None and persisted.code_hash != code
    assert run.token_version == 2


def test_takeover_expiry_collision_and_rate_limit(app_client, db_session, test_settings, monkeypatch):
    event = new_event(db_session)
    run, _ = new_run(db_session, test_settings, event, "1")
    headers = event_bearer(test_settings, event)
    clock = [1_000]
    monkeypatch.setattr(event_admin, "utc_now_ms", lambda: clock[0])
    monkeypatch.setattr(event_admin, "_takeover_code", lambda *args: "000007")
    issue = f"{API}/events/{event.id}/runs/{run.id}/takeover-code"
    first = app_client.post(issue, headers=headers, json={"request_id": "one"})
    assert first.json()["code"] == "000007"
    collision = app_client.post(issue, headers=headers, json={"request_id": "two"})
    assert collision.json()["code"] == "TAKEOVER_CODE_COLLISION"
    clock[0] = first.json()["expires_at"]
    redeem = f"{API}/takeover/redeem"
    attempt = {"code": "000007", "device_id": "replacement"}
    expired = app_client.post(redeem, json=attempt)
    assert expired.status_code == 410 and expired.json()["code"] == "TAKEOVER_CODE_EXPIRED"
    assert app_client.post(issue, headers=headers, json={"request_id": "one"}).status_code == 409
    for _ in range(9):
        assert app_client.post(redeem, json=attempt).status_code == 410
    assert app_client.post(redeem, json=attempt).status_code == 429


def test_force_end_checks_verification_before_version_and_applies_dispositions(
    app_client, db_session, test_settings, monkeypatch,
):
    now = utc_now_ms()
    monkeypatch.setattr(event_admin, "utc_now_ms", lambda: now)
    event = new_event(db_session)
    headers = event_bearer(test_settings, event)
    waiting, _ = new_run(db_session, test_settings, event, "1")
    missing, _ = new_run(
        db_session, test_settings, event, "2", phase="FINISHING", upload_state="UPLOADING",
        finish_type="FINISHED", expected_attempt_ids=["attempt-1", "missing"], finish_received_at=2,
    )
    new_attempt(db_session, missing, ocr_status="DONE")
    clock, _ = new_run(
        db_session, test_settings, event, "3", phase="SUBMITTED", upload_state="READY",
        outcome="VALID", clock_review_state="PENDING", clock_anomaly=True,
        finish_type="FINISHED", result_ready_at=1,
    )
    appeal, _ = new_run(
        db_session, test_settings, event, "4", phase="SUBMITTED", upload_state="READY",
        outcome="INVALID", appeal_state="APPEALED", finish_type="FINISHED", result_ready_at=1,
    )
    fresh, _ = new_run(
        db_session, test_settings, event, "5", phase="FINISHING", upload_state="VERIFYING",
        finish_type="FINISHED", expected_attempt_ids=["attempt-1"],
    )
    attempt = new_attempt(db_session, fresh, ocr_status="DONE", distance_m=18)
    base = f"{API}/events/{event.id}"
    rerun = f"{API}/runs/{fresh.id}/attempts/{attempt.id}/run-ocr"
    assert app_client.post(rerun, headers=headers).status_code == 409
    for mode in ("NORMAL", "FORCE"):
        response = app_client.post(
            f"{base}/end", headers=headers, json={"mode": mode, "expected_state_version": 99},
        )
        assert response.json()["code"] == "VERIFICATION_IN_PROGRESS"

    fresh.phase = "SUBMITTED"
    fresh.upload_state = "READY"
    fresh.outcome = "VALID"
    fresh.duration_ms = 1500
    fresh.result_ready_at = now
    event.state_version += 1
    db_session.commit()

    queued = []

    def full_queue(attempt_id):
        with db_session.get_bind().connect() as conn:
            persisted = conn.scalar(select(PunchAttempt.ocr_status).where(PunchAttempt.id == attempt_id))
        assert persisted == "PENDING"
        queued.append(attempt_id)
        return False

    monkeypatch.setattr(event_admin, "queue_ocr_rerun", full_queue)
    assert app_client.post(rerun, headers=headers).status_code == 202
    assert app_client.post(rerun, headers=headers).status_code == 202
    assert queued == [attempt.id]
    preview = app_client.get(f"{base}/end-preview", headers=headers).json()
    assert preview["pending_reruns"] == 1 and preview["state_version"] == 2
    assert preview["incomplete_upload"][0]["uploaded_count"] == 1
    review = app_client.get(f"{API}/runs/{fresh.id}/review", headers=headers).json()
    assert review["attempts"][0]["photo_url"] == f"{API}/runs/{fresh.id}/attempts/{attempt.id}/photo"
    assert review["attempts"][0]["ocr_status"] == "PENDING"
    for mode in ("NORMAL", "FORCE"):
        response = app_client.post(
            f"{base}/end", headers=headers, json={"mode": mode, "expected_state_version": 1},
        )
        assert response.json()["code"] == "VERIFICATION_IN_PROGRESS"

    # Simulate the dispatcher's committed completion; its own tests cover OCR inference.
    db_session.refresh(attempt)
    db_session.refresh(event)
    attempt.ocr_status = "DONE"
    event.state_version += 1
    db_session.commit()
    assert app_client.post(
        f"{base}/end", headers=headers, json={"expected_state_version": 2},
    ).json()["code"] == "STATE_VERSION_MISMATCH"
    assert app_client.post(
        f"{base}/end", headers=headers, json={"expected_state_version": 3},
    ).json()["code"] == "NORMAL_END_BLOCKED"

    force = {
        "mode": "FORCE", "expected_state_version": 3,
        "confirm_dnf_run_ids": [waiting.id], "confirm_incomplete_upload_run_ids": [missing.id],
        "confirm_keep_appealed_run_ids": [appeal.id], "confirm_in_review_window_run_ids": [fresh.id],
    }
    assert app_client.post(
        f"{base}/end", headers=headers, json=force,
    ).json()["code"] == "CLOCK_REVIEW_CONFIRMATION_REQUIRED"
    force["reject_pending_clock_reviews"] = True
    assert app_client.post(
        f"{base}/end", headers=headers, json={**force, "confirm_dnf_run_ids": [waiting.id, waiting.id]},
    ).json()["code"] == "END_CONFIRMATION_MISMATCH"
    db_session.expire_all()
    assert event.status == "PUBLISHED" and waiting.outcome is None
    closed = app_client.post(f"{base}/end", headers=headers, json=force)
    assert closed.status_code == 200
    assert closed.json() == {
        "event_id": event.id, "status": "ENDED", "ended_at": now, "state_version": 4,
        "dnf_count": 1, "incomplete_upload_count": 1, "rejected_clock_review_count": 1,
        "auto_locked_count": 3,
    }
    db_session.expire_all()
    assert waiting.outcome == "DNF"
    assert (missing.outcome, missing.finish_received_at) == ("INCOMPLETE_UPLOAD", 2)
    assert missing.incomplete_upload_reason
    assert (clock.clock_review_state, clock.outcome, clock.appeal_state) == ("REJECTED", "INVALID", "REJECTED")
    assert (appeal.outcome, appeal.appeal_state, appeal.phase) == ("INVALID", "REJECTED", "CLOSED")
    assert app_client.post(f"{base}/end", headers=headers, json=force).status_code == 410
    assert app_client.post(rerun, headers=headers).status_code == 410

    board = app_client.get(f"{base}/leaderboard", headers=headers).json()
    assert board["locked"] and [entry["run_id"] for entry in board["entries"]] == [fresh.id]
    web = bearer(issue_admin_token(test_settings)[0])
    history = app_client.get(f"{API}/admin/events/{event.id}/history", headers=web).json()
    assert history["leaderboard"] == board["entries"]
    assert (history["registered_count"], history["finished_count"], history["valid_count"]) == (5, 4, 1)


def test_preview_reads_version_and_runners_from_one_snapshot(
    app_client, db_session, test_settings, monkeypatch,
):
    event = new_event(db_session)
    event_id = event.id
    headers = event_bearer(test_settings, event)
    list_runs = event_admin._event_runs

    def concurrent_commit(db, id, **kwargs):
        # Another SQLite connection commits between the event SELECT and the run SELECT.
        with db_session.get_bind().begin() as other:
            other.execute(Event.__table__.update().where(Event.id == event_id).values(state_version=1))
            other.execute(Run.__table__.insert().values(
                event_id=event_id, player_name="New runner", bib="1",
                join_request_id="new-join", device_id="new-device", token_hash="test",
            ))
        return list_runs(db, id, **kwargs)

    base = f"{API}/events/{event_id}"
    with monkeypatch.context() as changes:
        changes.setattr(event_admin, "_event_runs", concurrent_commit)
        old = app_client.get(f"{base}/end-preview", headers=headers).json()
    assert old["state_version"] == 0 and old["not_finished"] == []
    assert old["can_normal_end"]
    new = app_client.get(f"{base}/end-preview", headers=headers).json()
    assert new["state_version"] == 1 and len(new["not_finished"]) == 1
    assert app_client.post(
        f"{base}/end", headers=headers, json={"expected_state_version": old["state_version"]},
    ).json()["code"] == "STATE_VERSION_MISMATCH"


def test_rerun_and_normal_end_cannot_both_commit(
    app_client, db_session, test_settings, monkeypatch,
):
    event = new_event(db_session)
    headers = event_bearer(test_settings, event)
    run, _ = new_run(
        db_session, test_settings, event, "1", phase="SUBMITTED", upload_state="READY",
        outcome="VALID", duration_ms=4000, result_ready_at=1,
    )
    attempt = new_attempt(db_session, run, ocr_status="DONE")
    monkeypatch.setattr(event_admin, "queue_ocr_rerun", lambda attempt_id: False)
    end_path = f"{API}/events/{event.id}/end"
    rerun_path = f"{API}/runs/{run.id}/attempts/{attempt.id}/run-ocr"
    barrier = Barrier(2)

    def post(path, payload):
        barrier.wait(timeout=5)
        return app_client.post(path, headers=headers, json=payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        end = pool.submit(post, end_path, {"expected_state_version": 0})
        rerun = pool.submit(post, rerun_path, None)
        end_response, rerun_response = end.result(), rerun.result()
    db_session.expire_all()
    assert event.state_version == 1
    if end_response.status_code == 200:
        assert rerun_response.status_code == 410
        assert (event.status, attempt.ocr_status, run.appeal_state) == ("ENDED", "DONE", "AUTO_LOCKED")
    else:
        assert end_response.json()["code"] == "VERIFICATION_IN_PROGRESS"
        assert rerun_response.status_code == 202
        assert (event.status, attempt.ocr_status, run.appeal_state) == ("PUBLISHED", "PENDING", "NONE")


def test_same_device_multiple_rounds_then_takeover_returns_real_identity(
    app_client, db_session, test_settings,
):
    event = new_event(db_session)
    headers = event_bearer(test_settings, event)
    join_url = f"{API}/events/{event.id}/runs"
    first = app_client.post(
        join_url,
        json={"player_name": "Alice", "device_id": "dev-reuse", "join_request_id": "join-round-001"},
    )
    assert first.status_code == 201 and first.json()["bib"] == "001"
    first_body = first.json()
    cancelled = app_client.post(
        f"{API}/runs/{first_body['run_id']}/exit",
        headers=bearer(first_body["run_token"]),
        json={"intent": "CANCEL_REGISTRATION"},
    )
    assert cancelled.status_code == 200 and cancelled.json()["phase"] == "CLOSED"

    second = app_client.post(
        join_url,
        json={"player_name": "Bob", "device_id": "dev-reuse", "join_request_id": "join-round-002"},
    )
    assert second.status_code == 201 and second.json()["bib"] == "002"
    second_body = second.json()
    abandoned = app_client.post(
        f"{API}/runs/{second_body['run_id']}/exit",
        headers=bearer(second_body["run_token"]),
        json={"intent": "ABANDON"},
    )
    assert abandoned.status_code == 200
    assert abandoned.json()["outcome"] == "ABANDONED"

    third = app_client.post(
        join_url,
        json={"player_name": "Carol", "device_id": "dev-reuse", "join_request_id": "join-round-003"},
    )
    assert third.status_code == 201
    third_body = third.json()
    assert third_body["bib"] == "003"

    issued = app_client.post(
        f"{API}/events/{event.id}/runs/{third_body['run_id']}/takeover-code",
        headers=headers, json={"request_id": "reuse-transfer"},
    )
    assert issued.status_code == 200
    redeemed = app_client.post(
        f"{API}/takeover/redeem",
        json={"code": issued.json()["code"], "device_id": "fresh-device"},
    )
    assert redeemed.status_code == 200
    redeemed_body = redeemed.json()
    assert (redeemed_body["run_id"], redeemed_body["player_name"], redeemed_body["bib"]) == (
        third_body["run_id"], "Carol", "003",
    )
    result_url = f"{API}/runs/{third_body['run_id']}/result"
    assert app_client.get(result_url, headers=bearer(third_body["run_token"])).status_code == 401
    result = app_client.get(result_url, headers=bearer(redeemed_body["run_token"]))
    assert result.status_code == 200
    assert (result.json()["player_name"], result.json()["bib"]) == ("Carol", "003")


def test_run_counts_distinguish_registered_cancelled_and_occupied(
    app_client, db_session, test_settings,
):
    event = new_event(db_session)
    event_headers = event_bearer(test_settings, event)
    new_run(db_session, test_settings, event, "1", phase="CLOSED", registration_cancelled_at=111)
    new_run(db_session, test_settings, event, "2")
    new_run(db_session, test_settings, event, "3", phase="RUNNING")
    new_run(
        db_session, test_settings, event, "4", phase="FINISHING", upload_state="VERIFYING",
        finish_type="FINISHED", expected_attempt_ids=["att-1"],
    )
    new_run(
        db_session, test_settings, event, "5", phase="SUBMITTED", upload_state="READY",
        outcome="VALID", duration_ms=1000, finish_type="FINISHED", result_ready_at=1,
    )
    new_run(
        db_session, test_settings, event, "6", phase="CLOSED", upload_state="READY",
        outcome="ABANDONED", finish_type="ABANDONED",
    )

    monitor = app_client.get(f"{API}/events/{event.id}/monitor", headers=event_headers).json()
    assert (monitor["counts"]["registered"], monitor["counts"]["registration_cancelled"],
            monitor["counts"]["occupied"]) == (6, 1, 3)

    web = bearer(issue_admin_token(test_settings)[0])
    listing = app_client.get(f"{API}/admin/events", headers=web).json()["items"]
    item = next(entry for entry in listing if entry["id"] == event.id)
    assert (item["registered_count"], item["registration_cancelled_count"],
            item["occupied_count"]) == (6, 1, 3)
    detail = app_client.get(f"{API}/admin/events/{event.id}", headers=web).json()
    assert (detail["registered_count"], detail["registration_cancelled_count"],
            detail["occupied_count"]) == (6, 1, 3)

    history_event = new_event(db_session)
    history_event.status = "ENDED"
    db_session.commit()
    new_run(
        db_session, test_settings, history_event, "1", phase="CLOSED",
        registration_cancelled_at=222,
    )
    new_run(
        db_session, test_settings, history_event, "2", phase="CLOSED", upload_state="READY",
        outcome="VALID", duration_ms=2000, finish_type="FINISHED", result_ready_at=1,
    )
    new_run(
        db_session, test_settings, history_event, "3", phase="CLOSED", upload_state="READY",
        outcome="ABANDONED", finish_type="ABANDONED",
    )
    history = app_client.get(f"{API}/admin/events/{history_event.id}/history", headers=web).json()
    assert (history["registered_count"], history["registration_cancelled_count"],
            history["occupied_count"], history["finished_count"], history["valid_count"]) == (
        3, 1, 0, 1, 1,
    )


def test_end_skips_cancelled_registrations_and_abandoned_clears_verifying(
    app_client, db_session, test_settings,
):
    normal_event = new_event(db_session)
    normal_headers = event_bearer(test_settings, normal_event)
    cancelled, _ = new_run(
        db_session, test_settings, normal_event, "1", phase="CLOSED",
        registration_cancelled_at=333,
    )
    preview = app_client.get(f"{API}/events/{normal_event.id}/end-preview", headers=normal_headers).json()
    assert preview["not_finished"] == [] and preview["can_normal_end"]
    ended = app_client.post(
        f"{API}/events/{normal_event.id}/end", headers=normal_headers,
        json={"mode": "NORMAL", "expected_state_version": 0},
    )
    assert ended.status_code == 200 and ended.json()["auto_locked_count"] == 0
    db_session.expire_all()
    assert (cancelled.phase, cancelled.outcome, cancelled.registration_cancelled_at,
            cancelled.appeal_state) == ("CLOSED", None, 333, "NONE")

    force_event = new_event(db_session)
    force_headers = event_bearer(test_settings, force_event)
    force_cancelled, _ = new_run(
        db_session, test_settings, force_event, "1", phase="CLOSED",
        registration_cancelled_at=444,
    )
    active, _ = new_run(db_session, test_settings, force_event, "2", phase="RUNNING")
    force_preview = app_client.get(
        f"{API}/events/{force_event.id}/end-preview", headers=force_headers
    ).json()
    assert [item["run_id"] for item in force_preview["not_finished"]] == [active.id]
    forced = app_client.post(
        f"{API}/events/{force_event.id}/end", headers=force_headers,
        json={"mode": "FORCE", "expected_state_version": 0, "confirm_dnf_run_ids": [active.id]},
    )
    assert forced.status_code == 200
    db_session.expire_all()
    assert (active.phase, active.outcome) == ("CLOSED", "DNF")
    assert (force_cancelled.phase, force_cancelled.outcome,
            force_cancelled.registration_cancelled_at) == ("CLOSED", None, 444)

    verifying_event = new_event(db_session)
    verifying_headers = event_bearer(test_settings, verifying_event)
    verifying, player_headers = new_run(
        db_session, test_settings, verifying_event, "3", phase="FINISHING",
        upload_state="VERIFYING", finish_type="FINISHED",
        expected_attempt_ids=["attempt-1"], started_at_device=1, started_boot_id="boot-1",
        started_elapsed_ms=1, finished_at_device=2, finished_boot_id="boot-1",
        finished_elapsed_ms=2, finish_received_at=2,
    )
    new_attempt(db_session, verifying, ocr_status="PENDING")
    before = app_client.get(
        f"{API}/events/{verifying_event.id}/end-preview", headers=verifying_headers
    ).json()
    assert len(before["verifying"]) == 1 and not before["can_force_end"]
    exit_response = app_client.post(
        f"{API}/runs/{verifying.id}/exit", headers=player_headers, json={"intent": "ABANDON"},
    )
    assert exit_response.status_code == 200
    assert exit_response.json() == {
        "run_id": verifying.id, "phase": "CLOSED", "outcome": "ABANDONED",
        "appeal_state": "NONE",
    }
    db_session.expire_all()
    assert (verifying.phase, verifying.outcome, verifying.finish_type,
            verifying.upload_state, verifying.result_detail) == (
        "CLOSED", "ABANDONED", "ABANDONED", "READY", None,
    )
    after = app_client.get(
        f"{API}/events/{verifying_event.id}/end-preview", headers=verifying_headers
    ).json()
    assert after["verifying"] == [] and after["pending_reruns"] == 0
    assert after["can_normal_end"]
    finished = app_client.post(
        f"{API}/events/{verifying_event.id}/end", headers=verifying_headers,
        json={"mode": "NORMAL", "expected_state_version": after["state_version"]},
    )
    assert finished.status_code == 200


def test_leaderboard_exposes_start_time_and_keeps_old_results(
    app_client, db_session, test_settings,
):
    event = new_event(db_session)
    headers = event_bearer(test_settings, event)
    old_run, _ = new_run(
        db_session, test_settings, event, "1", phase="SUBMITTED", upload_state="READY",
        outcome="VALID", duration_ms=4000, finish_type="FINISHED", result_ready_at=1,
        result_detail={"historical": True},
    )
    new_run(
        db_session, test_settings, event, "2", phase="SUBMITTED", upload_state="READY",
        outcome="VALID", duration_ms=5000, finish_type="FINISHED", result_ready_at=1,
        started_at_device=1_700_000_000_123, server_started_at=1_700_000_002_000,
    )
    board = app_client.get(f"{API}/events/{event.id}/leaderboard", headers=headers)
    assert board.status_code == 200
    entries = board.json()["entries"]
    assert [(row["bib"], row["rank"], row["effective_duration_ms"]) for row in entries] == [
        ("1", 1, 4000), ("2", 2, 5000),
    ]
    assert entries[0]["started_at_device"] is None
    assert entries[0]["server_started_at"] is None
    assert entries[1]["started_at_device"] == 1_700_000_000_123
    assert entries[1]["server_started_at"] == 1_700_000_002_000
    db_session.expire_all()
    assert db_session.get(Run, old_run.id).result_detail == {"historical": True}
