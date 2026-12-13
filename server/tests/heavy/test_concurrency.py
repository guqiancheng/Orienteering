"""M5-1 heavy concurrency regression over real HTTP.

Covers the stop-clock receipt versus forced event end, confirm/appeal,
duplicate uploads, background verification and the race between late uploads
and event end. Threads hit the live uvicorn server through one shared
httpx.Client; SQLite write serialisation and the per-run upload lock are
exercised under real contention.
"""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import select

from app.api import player
from app.db import create_session_factory, utc_now_ms
from app.models import Event, PunchAttempt, Run
from app.services.storage import LocalDiskStorage, attempt_photo_object_key
from tests.heavy.helpers import (
    API,
    admin_login,
    bearer,
    code_card_png,
    create_event,
    event_admin_headers,
    finish_intent,
    finish_payload,
    join_run,
    passing_fix,
    render_and_publish,
    photo_bytes,
    poll_result,
    start_run,
    upload_attempt,
)

pytestmark = pytest.mark.heavy


def _race(callables):
    barrier = threading.Barrier(len(callables), timeout=10.0)

    def run(fn):
        barrier.wait()
        return fn()

    with ThreadPoolExecutor(max_workers=len(callables)) as pool:
        futures = [pool.submit(run, fn) for fn in callables]
        return [future.result(timeout=60.0) for future in futures]


def test_concurrent_finish_receipts_store_exactly_one(http, live_server, heavy_engine, monkeypatch):
    admin = admin_login(http)
    event_id = create_event(http, admin)
    render_and_publish(http, admin, event_id, monkeypatch)
    run_id, token = join_run(http, event_id, bib="101")
    assert start_run(http, run_id, token).status_code == 200

    payload = finish_payload(["t1", "t2", "t3"])
    responses = _race(
        [
            lambda: http.post(
                f"{API}/runs/{run_id}/finish-intent", headers=bearer(token), json=payload
            )
            for _ in range(8)
        ]
    )
    assert all(response.status_code == 200 for response in responses)
    assert len({response.json()["finish_received_at"] for response in responses}) == 1

    conflict = finish_intent(
        http, run_id, token, ["t1", "t2", "t3"], finish={"finished_elapsed_ms": 62_000}
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "FINISH_INTENT_CONFLICT"

    factory = create_session_factory(heavy_engine)
    session = factory()
    try:
        stored = session.get(Run, run_id)
        assert stored.expected_attempt_ids == ["t1", "t2", "t3"]
        assert stored.phase == "FINISHING"
    finally:
        session.close()


def test_concurrent_duplicate_uploads_keep_one_row_and_object(http, live_server, heavy_engine, monkeypatch):
    admin = admin_login(http)
    event_id = create_event(http, admin)
    render_and_publish(http, admin, event_id, monkeypatch)
    run_id, token = join_run(http, event_id, bib="101")
    assert start_run(http, run_id, token).status_code == 200
    assert finish_intent(http, run_id, token, ["u1", "u2", "u3"]).status_code == 200

    lng, lat = passing_fix(1)
    content = photo_bytes("u1-shared")
    responses = _race(
        [
            lambda: upload_attempt(
                http, run_id, token, "u1", seq=1, lng=lng, lat=lat, content=content
            )
            for _ in range(8)
        ]
    )
    assert all(response.status_code == 200 for response in responses)
    flags = [response.json()["deduplicated"] for response in responses]
    assert flags.count(False) == 1
    assert len({response.json()["attempt_id"] for response in responses}) == 1

    factory = create_session_factory(heavy_engine)
    session = factory()
    try:
        attempts = list(session.scalars(
            select(PunchAttempt).where(PunchAttempt.run_id == run_id)
        ))
        assert len(attempts) == 1
    finally:
        session.close()

    storage = LocalDiskStorage(live_server.settings.data_dir)
    key = attempt_photo_object_key(event_id, run_id, "u1")
    assert storage.read_bytes(key) == content

    conflicting = upload_attempt(
        http, run_id, token, "u1", seq=1, lng=lng, lat=lat, content=photo_bytes("u1-other")
    )
    assert conflicting.status_code == 409
    assert conflicting.json()["code"] == "ATTEMPT_CONFLICT"
    assert storage.read_bytes(key) == content


def test_confirm_and_appeal_race_allows_one_transition(http, live_server, heavy_engine, heavy_settings):
    admin = admin_login(http)
    event_id = create_event(http, admin)

    factory = create_session_factory(heavy_engine)
    session = factory()
    try:
        run = Run(
            event_id=event_id,
            player_name="Race",
            bib="101",
            join_request_id="join-race",
            device_id="device-race",
            token_hash="pending",
            token_version=1,
            phase="SUBMITTED",
            outcome="INVALID",
            upload_state="READY",
            finish_type="FINISHED",
            result_ready_at=utc_now_ms(),
        )
        session.add(run)
        session.flush()
        token = player.derive_run_token(heavy_settings, event_id, run.id, 1)
        run.token_hash = player.token_digest(token)
        session.commit()
        run_id = run.id
    finally:
        session.close()

    confirm_response, appeal_response = _race(
        [
            lambda: http.post(f"{API}/runs/{run_id}/confirm", headers=bearer(token)),
            lambda: http.post(
                f"{API}/runs/{run_id}/appeal", headers=bearer(token), json={"reason": "复核"}
            ),
        ]
    )
    statuses = sorted([confirm_response.status_code, appeal_response.status_code])
    assert statuses == [200, 409]
    loser = confirm_response if confirm_response.status_code == 409 else appeal_response
    assert loser.json()["code"] in ("APPEAL_NOT_ALLOWED", "CONFIRM_CONFLICT")

    session = factory()
    try:
        stored = session.get(Run, run_id)
        assert (stored.phase, stored.appeal_state) in {
            ("CLOSED", "CONFIRMED"),
            ("SUBMITTED", "APPEALED"),
        }
    finally:
        session.close()


def test_late_upload_races_force_end(http, live_server, heavy_engine, monkeypatch):
    admin = admin_login(http)
    event_id = create_event(http, admin)
    render_and_publish(http, admin, event_id, monkeypatch)
    field = event_admin_headers(http, event_id)
    run_id, token = join_run(http, event_id, bib="101")
    assert start_run(http, run_id, token).status_code == 200
    assert finish_intent(http, run_id, token, ["u1", "u2", "u3"]).status_code == 200
    for seq, attempt in enumerate(("u1", "u2"), start=1):
        lng, lat = passing_fix(seq)
        assert upload_attempt(
            http, run_id, token, attempt, seq=seq, lng=lng, lat=lat
        ).status_code == 200

    preview = http.get(f"{API}/events/{event_id}/end-preview", headers=field).json()
    assert [item["run_id"] for item in preview["incomplete_upload"]] == [run_id]
    end_payload = {
        "mode": "FORCE",
        "expected_state_version": preview["state_version"],
        "confirm_incomplete_upload_run_ids": [run_id],
    }
    lng3, lat3 = passing_fix(3)

    end_response, upload_response = _race(
        [
            lambda: http.post(f"{API}/events/{event_id}/end", headers=field, json=end_payload),
            lambda: upload_attempt(
                http, run_id, token, "u3", seq=3, captured_elapsed_ms=30_000, lng=lng3, lat=lat3
            ),
        ]
    )

    storage = LocalDiskStorage(live_server.settings.data_dir)
    key = attempt_photo_object_key(event_id, run_id, "u3")
    factory = create_session_factory(heavy_engine)
    session = factory()
    try:
        if end_response.status_code == 200:
            assert upload_response.status_code == 410
            assert upload_response.json()["code"] == "EVENT_ENDED"
            assert not storage.exists(key)
            assert session.scalar(
                select(PunchAttempt.id).where(
                    PunchAttempt.run_id == run_id, PunchAttempt.client_attempt_id == "u3"
                )
            ) is None
            stored = session.get(Run, run_id)
            assert stored.outcome == "INCOMPLETE_UPLOAD"
            assert session.get(Event, event_id).status == "ENDED"
        else:
            assert upload_response.status_code == 200
            assert end_response.status_code == 409
            assert end_response.json()["code"] in (
                "VERIFICATION_IN_PROGRESS",
                "END_CONFIRMATION_MISMATCH",
                "STATE_VERSION_MISMATCH",
            )
            assert session.get(Event, event_id).status == "PUBLISHED"
            result = poll_result(
                http, run_id, token, lambda body: body["result_ready_at"] is not None
            )
            assert result["outcome"] == "VALID"
    finally:
        session.close()


def test_background_verification_blocks_end_until_drained(http, live_server, monkeypatch):
    admin = admin_login(http)
    event_id = create_event(http, admin)
    render_and_publish(http, admin, event_id, monkeypatch)
    field = event_admin_headers(http, event_id)
    run_id, token = join_run(http, event_id, bib="101")
    assert start_run(http, run_id, token).status_code == 200
    assert finish_intent(http, run_id, token, ["v1", "v2", "v3"]).status_code == 200

    # Gate the real OCR inference so the VERIFYING window is deterministic.
    release = threading.Event()
    real_ocr = player.recognize_control_code

    def gated_ocr(image_path, expected_code, *, engine=None):
        assert release.wait(timeout=60.0)
        return real_ocr(image_path, expected_code, engine=engine)

    monkeypatch.setattr(player, "recognize_control_code", gated_ocr)

    lng1, lat1 = passing_fix(1)
    lng3, lat3 = passing_fix(3)
    assert upload_attempt(http, run_id, token, "v1", seq=1, lng=lng1, lat=lat1).status_code == 200
    assert upload_attempt(
        http, run_id, token, "v2", seq=2, captured_elapsed_ms=15_000, content=code_card_png("3K")
    ).status_code == 200
    assert upload_attempt(
        http, run_id, token, "v3", seq=3, captured_elapsed_ms=30_000, lng=lng3, lat=lat3
    ).status_code == 200

    preview = http.get(f"{API}/events/{event_id}/end-preview", headers=field).json()
    assert [item["run_id"] for item in preview["verifying"]] == [run_id]
    for mode in ("NORMAL", "FORCE"):
        blocked = http.post(
            f"{API}/events/{event_id}/end",
            headers=field,
            json={"mode": mode, "expected_state_version": preview["state_version"]},
        )
        assert blocked.status_code == 409
        assert blocked.json()["code"] == "VERIFICATION_IN_PROGRESS"

    release.set()
    result = poll_result(http, run_id, token, lambda body: body["result_ready_at"] is not None)
    assert result["outcome"] == "VALID"
    assert http.post(f"{API}/runs/{run_id}/confirm", headers=bearer(token)).status_code == 200

    preview = http.get(f"{API}/events/{event_id}/end-preview", headers=field).json()
    assert preview["can_normal_end"] is True
    closed = http.post(
        f"{API}/events/{event_id}/end",
        headers=field,
        json={"expected_state_version": preview["state_version"]},
    )
    assert closed.status_code == 200, closed.text
    assert closed.json()["status"] == "ENDED"


def test_finish_receipt_races_force_end(http, live_server, heavy_engine, monkeypatch):
    admin = admin_login(http)
    event_id = create_event(http, admin)
    render_and_publish(http, admin, event_id, monkeypatch)
    field = event_admin_headers(http, event_id)
    run_id, token = join_run(http, event_id, bib="101")
    assert start_run(http, run_id, token).status_code == 200

    preview = http.get(f"{API}/events/{event_id}/end-preview", headers=field).json()
    assert [item["run_id"] for item in preview["not_finished"]] == [run_id]
    assert preview["can_force_end"] is True
    end_payload = {
        "mode": "FORCE",
        "expected_state_version": preview["state_version"],
        "confirm_dnf_run_ids": [run_id],
    }
    attempt_ids = ["t1", "t2", "t3"]

    end_response, finish_response = _race(
        [
            lambda: http.post(f"{API}/events/{event_id}/end", headers=field, json=end_payload),
            lambda: finish_intent(http, run_id, token, attempt_ids),
        ]
    )

    factory = create_session_factory(heavy_engine)
    session = factory()
    try:
        stored = session.get(Run, run_id)
        event = session.get(Event, event_id)
        if end_response.status_code == 200:
            # End won: the receipt must be rejected and leave no trace.
            assert finish_response.status_code == 410
            assert finish_response.json()["code"] == "EVENT_ENDED"
            assert stored.finish_received_at is None
            assert (stored.phase, stored.outcome) == ("CLOSED", "DNF")
            assert event.status == "ENDED"
        else:
            # Receipt won: it bumps state_version, so the stale end is refused.
            assert end_response.status_code == 409
            assert end_response.json()["code"] == "STATE_VERSION_MISMATCH"
            assert finish_response.status_code == 200
            assert stored.finish_received_at is not None
            assert stored.phase == "FINISHING"
            assert stored.expected_attempt_ids == attempt_ids
            assert event.status == "PUBLISHED"
    finally:
        session.close()


def test_sixty_concurrent_joins_respect_capacity_of_fifty(http, live_server, heavy_engine, monkeypatch):
    admin = admin_login(http)
    event_id = create_event(http, admin, max_runners=50)
    render_and_publish(http, admin, event_id, monkeypatch)

    def join(index: int):
        return http.post(
            f"{API}/events/{event_id}/runs",
            json={
                "player_name": f"Runner {index}",
                "bib": f"{200 + index}",
                "device_id": f"device-{index}",
                "join_request_id": f"join-stress-{index}",
            },
        )

    responses = _race([lambda index=index: join(index) for index in range(60)])
    accepted = [response for response in responses if response.status_code == 201]
    rejected = [response for response in responses if response.status_code == 409]
    assert len(accepted) == 50
    assert len(rejected) == 10
    assert all(response.json()["code"] == "EVENT_FULL" for response in rejected)

    factory = create_session_factory(heavy_engine)
    session = factory()
    try:
        assert len(list(session.scalars(select(Run).where(Run.event_id == event_id)))) == 50
    finally:
        session.close()
