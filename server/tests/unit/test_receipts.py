"""M3-1A: join registration, finish receipts, idempotent uploads, verification,
startup recovery, and media authentication.

The worker only performs real RapidOCR inference when an attempt fails GPS; these
tests either upload a passing GPS fix or patch ``player.recognize_control_code``
so the light suite never loads the OCR model.
"""

from __future__ import annotations

import hashlib
import os
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine
from sqlalchemy.orm import Session

from app.api import media, player
from app.api.errors import ApiError
from app.config import Settings
from app.db import create_session_factory, utc_now_ms
from app.domain.geo import gcj02_to_wgs84
from app.models import Checkpoint, Event, PunchAttempt, Run
from app.schemas import (
    ExitRunRequest,
    FinishIntentRequest,
    JoinRunRequest,
    StartRunRequest,
    SubmitAppealRequest,
)
from app.services import verification
from app.services.ocr import OCRResult
from app.services.storage import (
    LocalDiskStorage,
    attempt_photo_object_key,
)
from app.services.verification import BackgroundVerifier

START_SNAPSHOT = {
    "started_at_device": 1_700_000_000_000,
    "started_boot_id": "boot-1",
    "started_elapsed_ms": 1_000,
}
FINISH_SNAPSHOT = {
    "finished_at_device": 1_700_000_060_000,
    "finished_boot_id": "boot-1",
    "finished_elapsed_ms": 61_000,
}

_CONTROL_COORDS = {1: (116.301, 40.0), 2: (116.302, 40.0)}
_CONTROL_CODES = {1: "A7", 2: "3K"}


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _make_event(
    db: Session,
    *,
    status: str = "PUBLISHED",
    join_code: str | None = "A73K4C",
    max_runners: int = 50,
    gps_radius_m: int = 25,
    controls: int = 2,
) -> Event:
    event = Event(
        name="Spring Sprint",
        status=status,
        join_code=join_code,
        admin_pin_hash="scrypt$dummy",
        max_runners=max_runners,
        gps_radius_m=gps_radius_m,
        created_at=utc_now_ms(),
    )
    db.add(event)
    db.flush()
    db.add(
        Checkpoint(
            event_id=event.id, kind="START", seq=0, lng_gcj02=116.300, lat_gcj02=40.0, code=None
        )
    )
    for seq in range(1, controls + 1):
        lng, lat = _CONTROL_COORDS[seq]
        db.add(
            Checkpoint(
                event_id=event.id,
                kind="CONTROL",
                seq=seq,
                lng_gcj02=lng,
                lat_gcj02=lat,
                code=_CONTROL_CODES[seq],
            )
        )
    db.add(
        Checkpoint(
            event_id=event.id,
            kind="FINISH",
            seq=controls + 1,
            lng_gcj02=116.303,
            lat_gcj02=40.0,
            code=None,
        )
    )
    db.commit()
    db.refresh(event)
    return event


def _join(
    client: TestClient,
    event_id: int,
    *,
    name: str = "Alice",
    device: str = "dev-1",
    join_request_id: str = "join-00000001",
):
    return client.post(
        f"/api/v1/events/{event_id}/runs",
        json={
            "player_name": name,
            "device_id": device,
            "join_request_id": join_request_id,
        },
    )


def _joined_run(client: TestClient, event_id: int, **kwargs: Any) -> tuple[int, str]:
    response = _join(client, event_id, **kwargs)
    assert response.status_code == 201, response.text
    body = response.json()
    return body["run_id"], body["run_token"]


def _exit(client: TestClient, run_id: int, token: str, intent: str):
    return client.post(
        f"/api/v1/runs/{run_id}/exit",
        headers=_auth(token),
        json={"intent": intent},
    )


def _finish_payload(
    finish_type: str,
    attempt_ids: list[str],
    *,
    start: dict[str, Any] | None = None,
    finish: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "type": finish_type,
        **START_SNAPSHOT,
        **FINISH_SNAPSHOT,
        **(start or {}),
        **(finish or {}),
        "expected_attempt_ids": attempt_ids,
    }


def _upload(
    client: TestClient,
    run_id: int,
    token: str,
    client_attempt_id: str,
    *,
    seq: int = 1,
    attempt_seq: int = 1,
    captured_elapsed_ms: int = 5_000,
    lng: float | None = None,
    lat: float | None = None,
    content: bytes = b"jpeg-photo-bytes",
    filename: str = "p.jpg",
    content_type: str = "image/jpeg",
):
    data: dict[str, str] = {
        "seq": str(seq),
        "attempt_seq": str(attempt_seq),
        "captured_at_device": "1700000005000",
        "captured_boot_id": "boot-1",
        "captured_elapsed_ms": str(captured_elapsed_ms),
    }
    if lng is not None and lat is not None:
        data.update(
            {
                "lng": str(lng),
                "lat": str(lat),
                "accuracy": "5.0",
                "gps_fix_age_ms": "100",
                "gps_provider": "gps",
            }
        )
    return client.put(
        f"/api/v1/runs/{run_id}/attempts/{client_attempt_id}",
        headers=_auth(token),
        data=data,
        files={"photo": (filename, content, content_type)},
    )


def _poll_result(
    client: TestClient,
    run_id: int,
    token: str,
    predicate: Callable[[dict[str, Any]], bool],
    *,
    timeout: float = 10.0,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    body: dict[str, Any] = {}
    while time.monotonic() < deadline:
        response = client.get(f"/api/v1/runs/{run_id}/result", headers=_auth(token))
        assert response.status_code == 200, response.text
        body = response.json()
        if predicate(body):
            return body
        time.sleep(0.05)
    raise AssertionError(f"result did not reach expected state: {body}")


def _passing_fix(seq: int) -> tuple[float, float]:
    # Upload WGS-84 so the server's GCJ-02 conversion lands on the control.
    return gcj02_to_wgs84(*_CONTROL_COORDS[seq])


def _request(settings: Settings, token: str | None = None) -> Any:
    """Minimal stand-in for a Starlette Request for deterministic direct calls."""
    headers = {"authorization": f"Bearer {token}"} if token is not None else {}
    return SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(settings=settings)), headers=headers
    )


def _wait_worker_idle(timeout: float = 10.0) -> None:
    verifier = verification._verifier
    assert verifier is not None
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with verifier._lock:
            if not verifier._pending:
                return
        time.sleep(0.02)
    raise AssertionError("background verifier did not drain its queue")


def _seeded_run(
    db_session: Session,
    settings: Settings,
    event: Event,
    *,
    bib: str,
    device: str,
    phase: str,
    outcome: str | None = None,
    upload_state: str = "READY",
    join_request_id: str | None = None,
) -> tuple[Run, str]:
    """Persist a run without HTTP and return it with its derived bearer token."""
    run = Run(
        event_id=event.id,
        player_name=f"Seed {bib}",
        bib=bib,
        join_request_id=join_request_id or f"join-seed-{bib}",
        device_id=device,
        token_hash="pending",
        token_version=1,
        phase=phase,
        outcome=outcome,
        upload_state=upload_state,
    )
    db_session.add(run)
    db_session.flush()
    token = player.derive_run_token(settings, event.id, run.id, 1)
    run.token_hash = player.token_digest(token)
    db_session.commit()
    return run, token


def test_join_registration_atomic_validation_and_idempotency(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session)

    by_code = client.get(f"/api/v1/events/by-code/{event.join_code.lower()}")
    assert by_code.status_code == 200
    assert by_code.json() == {
        "rule_version": "LEGACY",
        "event_id": event.id,
        "name": event.name,
        "status": "PUBLISHED",
        "control_count": 2,
    }
    assert client.get("/api/v1/events/by-code/ZZZZZZ").status_code == 404

    first = _join(client, event.id)
    assert first.status_code == 201
    body = first.json()
    assert body["n"] == 2
    assert body["bib"] == "001"
    assert len(body["run_token"]) == 64
    run_id, token = body["run_id"], body["run_token"]

    replay = _join(client, event.id)
    assert replay.status_code == 201
    assert replay.json() == {
        "rule_version": "LEGACY",
        "run_id": run_id,
        "run_token": token,
        "n": 2,
        "bib": "001",
    }
    stored_run = db_session.get(Run, run_id)
    assert stored_run is not None
    assert stored_run.token_hash == hashlib.sha256(token.encode("utf-8")).hexdigest()
    assert stored_run.token_hash != token

    changed = _join(client, event.id, name="Different")
    assert changed.status_code == 409
    assert changed.json()["code"] == "JOIN_CONFLICT"

    # Duplicate names are allowed and get their own sequential bibs.
    same_name = _join(
        client, event.id, join_request_id="join-00000002", device="dev-2"
    )
    assert same_name.status_code == 201
    assert same_name.json()["bib"] == "002"

    # The same device may register another run without an active-run lock.
    same_device = _join(
        client, event.id, join_request_id="join-00000003", device="dev-1"
    )
    assert same_device.status_code == 201
    assert same_device.json()["run_id"] != run_id
    assert same_device.json()["bib"] == "003"

    small = _make_event(db_session, join_code="FULL01", max_runners=1)
    assert (
        _join(client, small.id, device="dev-a", join_request_id="join-0000000a").status_code
        == 201
    )
    full = _join(client, small.id, device="dev-b", join_request_id="join-0000000b")
    assert full.status_code == 409
    assert full.json()["code"] == "EVENT_FULL"

    draft = _make_event(db_session, status="DRAFT", join_code=None, controls=1)
    not_published = _join(client, draft.id, join_request_id="join-draft")
    assert not_published.status_code == 409
    assert not_published.json()["code"] == "EVENT_NOT_PUBLISHED"

    ended = _make_event(db_session, status="ENDED", join_code="END001", controls=1)
    ended_res = _join(client, ended.id, join_request_id="join-ended")
    assert ended_res.status_code == 410
    assert ended_res.json()["code"] == "EVENT_ENDED"


def test_start_and_finish_receipt_contract(client: TestClient, db_session: Session) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    headers = _auth(token)

    started = client.post(f"/api/v1/runs/{run_id}/start", headers=headers, json=START_SNAPSHOT)
    assert started.status_code == 200
    assert started.json()["phase"] == "RUNNING"
    assert started.json()["server_started_at"] > 0

    replayed = client.post(f"/api/v1/runs/{run_id}/start", headers=headers, json=START_SNAPSHOT)
    assert replayed.status_code == 200
    assert replayed.json()["server_started_at"] == started.json()["server_started_at"]

    crossed = client.post(
        f"/api/v1/runs/{run_id}/start",
        headers=headers,
        json={**START_SNAPSHOT, "started_elapsed_ms": 2_000},
    )
    assert crossed.status_code == 409
    assert crossed.json()["code"] == "START_CONFLICT"

    too_short = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("FINISHED", ["att-1"]),
    )
    assert too_short.status_code == 422
    assert too_short.json()["code"] == "INCOMPLETE_MANIFEST"

    receipt = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert receipt.status_code == 200
    receipt_body = receipt.json()
    assert receipt_body["phase"] == "FINISHING"
    assert receipt_body["upload_state"] == "FINISHING"
    assert receipt_body["finish_type"] == "FINISHED"
    assert receipt_body["missing"] == ["att-1", "att-2"]
    received_at = receipt_body["finish_received_at"]

    replay_receipt = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert replay_receipt.status_code == 200
    assert replay_receipt.json()["finish_received_at"] == received_at

    changed_finish = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload(
            "FINISHED", ["att-1", "att-2"], finish={"finished_elapsed_ms": 62_000}
        ),
    )
    assert changed_finish.status_code == 409
    assert changed_finish.json()["code"] == "FINISH_INTENT_CONFLICT"

    changed_type = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("ABANDONED", []),
    )
    assert changed_type.status_code == 409
    assert changed_type.json()["code"] == "FINISH_INTENT_CONFLICT"

    assert db_session.get(Run, run_id).expected_attempt_ids == ["att-1", "att-2"]

    late_start = client.post(f"/api/v1/runs/{run_id}/start", headers=headers, json=START_SNAPSHOT)
    assert late_start.status_code == 200
    assert late_start.json()["phase"] == "FINISHING"

    mismatched_start = client.post(
        f"/api/v1/runs/{run_id}/start",
        headers=headers,
        json={**START_SNAPSHOT, "started_boot_id": "boot-2"},
    )
    assert mismatched_start.status_code == 409

    # Offline start: the receipt backfills the snapshot, and the later start report replays.
    offline_id, offline_token = _joined_run(
        client, event.id, join_request_id="join-offline", device="dev-offline"
    )
    offline_receipt = client.post(
        f"/api/v1/runs/{offline_id}/finish-intent",
        headers=_auth(offline_token),
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert offline_receipt.status_code == 200
    backfilled_start = client.post(
        f"/api/v1/runs/{offline_id}/start",
        headers=_auth(offline_token),
        json=START_SNAPSHOT,
    )
    assert backfilled_start.status_code == 200
    assert backfilled_start.json()["phase"] == "FINISHING"


def test_zero_photo_abandonment_scores_immediately(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    headers = _auth(token)

    receipt = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("ABANDONED", []),
    )
    assert receipt.status_code == 200
    body = receipt.json()
    assert body["phase"] == "SUBMITTED"
    assert body["upload_state"] == "READY"
    assert body["outcome"] == "ABANDONED"
    assert body["missing"] == []

    result = client.get(f"/api/v1/runs/{run_id}/result", headers=headers)
    assert result.status_code == 200
    result_body = result.json()
    assert result_body["outcome"] == "ABANDONED"
    assert result_body["upload_state"] == "READY"
    assert result_body["duration_ms"] is None
    assert result_body["expected_count"] == 0
    assert result_body["controls"] == []
    assert result_body["result_ready_at"] is not None

    replay = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("ABANDONED", []),
    )
    assert replay.json()["finish_received_at"] == body["finish_received_at"]

    confirmed = client.post(f"/api/v1/runs/{run_id}/confirm", headers=headers)
    assert confirmed.status_code == 200
    assert confirmed.json()["phase"] == "CLOSED"
    assert confirmed.json()["appeal_state"] == "CONFIRMED"
    assert client.post(f"/api/v1/runs/{run_id}/confirm", headers=headers).status_code == 200

    appeal = client.post(
        f"/api/v1/runs/{run_id}/appeal", headers=headers, json={"reason": "please review"}
    )
    assert appeal.status_code == 409

    # Progress view for a finished run that has not uploaded anything yet.
    pending_id, pending_token = _joined_run(
        client, event.id, join_request_id="join-pending", device="dev-pending"
    )
    pending_headers = _auth(pending_token)
    pending_receipt = client.post(
        f"/api/v1/runs/{pending_id}/finish-intent",
        headers=pending_headers,
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert pending_receipt.status_code == 200
    progress = client.get(f"/api/v1/runs/{pending_id}/result", headers=pending_headers).json()
    assert progress["outcome"] is None
    assert progress["result_ready_at"] is None
    assert progress["upload_state"] == "FINISHING"
    assert progress["expected_count"] == 2
    assert progress["uploaded_count"] == 0
    assert progress["missing"] == ["att-1", "att-2"]
    assert (
        client.post(f"/api/v1/runs/{pending_id}/confirm", headers=pending_headers).status_code
        == 409
    )


def test_upload_idempotency_atomic_commit_and_verification(
    client: TestClient,
    db_session: Session,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    headers = _auth(token)

    client.post(f"/api/v1/runs/{run_id}/start", headers=headers, json=START_SNAPSHOT)

    # Uploads are rejected before the finish receipt freezes a manifest.
    early = _upload(client, run_id, token, "att-1", seq=1)
    assert early.status_code == 409
    assert early.json()["code"] == "FINISH_NOT_RECEIVED"

    receipt = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert receipt.status_code == 200

    not_manifest = _upload(client, run_id, token, "att-9", seq=1)
    assert not_manifest.status_code == 409
    assert not_manifest.json()["code"] == "ATTEMPT_NOT_IN_MANIFEST"

    lng1, lat1 = _passing_fix(1)
    payload_one = b"first-photo-bytes"
    first = _upload(
        client, run_id, token, "att-1", seq=1, attempt_seq=1, captured_elapsed_ms=5_000, lng=lng1, lat=lat1,
        content=payload_one,
    )
    assert first.status_code == 200, first.text
    first_body = first.json()
    assert first_body["deduplicated"] is False
    assert first_body["content_sha256"] == hashlib.sha256(payload_one).hexdigest()
    assert first_body["upload_state"] == "UPLOADING"
    assert first_body["missing"] == ["att-2"]

    photo_key = attempt_photo_object_key(event.id, run_id, "att-1")
    assert storage.read_bytes(photo_key) == payload_one

    duplicate = _upload(
        client, run_id, token, "att-1", seq=1, attempt_seq=1, captured_elapsed_ms=5_000, lng=lng1, lat=lat1,
        content=payload_one,
    )
    assert duplicate.status_code == 200
    assert duplicate.json()["deduplicated"] is True
    assert duplicate.json()["attempt_id"] == first_body["attempt_id"]
    assert (
        db_session.query(PunchAttempt).filter(PunchAttempt.run_id == run_id).count() == 1
    )

    conflicting = _upload(
        client, run_id, token, "att-1", seq=1, attempt_seq=1, captured_elapsed_ms=5_000, lng=lng1, lat=lat1,
        content=b"different-photo",
    )
    assert conflicting.status_code == 409
    assert conflicting.json()["code"] == "ATTEMPT_CONFLICT"
    assert storage.read_bytes(photo_key) == payload_one

    sequence_conflict = _upload(client, run_id, token, "att-2", seq=2, attempt_seq=1)
    assert sequence_conflict.status_code == 409
    assert sequence_conflict.json()["code"] == "ATTEMPT_SEQ_CONFLICT"

    # Second attempt fails GPS and is verified through OCR. Patch the adapter so the
    # light suite never loads the recognizer.
    def fake_ocr(image_path, expected_code, *, engine=None) -> OCRResult:
        del image_path
        return OCRResult(ocr_code=expected_code, ocr_raw=[])

    monkeypatch.setattr(player, "recognize_control_code", fake_ocr)

    second = _upload(
        client, run_id, token, "att-2", seq=2, attempt_seq=2, captured_elapsed_ms=9_000,
        content=b"second-photo-bytes",
    )
    assert second.status_code == 200, second.text
    assert second.json()["upload_state"] == "VERIFYING"
    assert second.json()["missing"] == []

    result = _poll_result(client, run_id, token, lambda body: body["result_ready_at"] is not None)
    assert result["outcome"] == "VALID"
    assert result["duration_ms"] == 60_000
    assert result["clock_review_state"] == "NONE"
    assert result["uploaded_count"] == 2
    assert len(result["controls"]) == 2
    first_control, second_control = result["controls"]
    assert first_control["passed"] is True
    assert first_control["status_text"] == "GPS 已通过，未执行 OCR"
    assert second_control["passed"] is True
    assert second_control["status_text"] == "OCR 识别通过"
    assert second_control["adopted_attempt"]["ocr_status"] == "DONE"
    assert second_control["adopted_attempt"]["photo_url"].endswith(
        f"/runs/{run_id}/attempts/{second_control['adopted_attempt']['attempt_id']}/photo"
    )

    # Media auth: owner token, admin token for the same event, and denials.
    photo = client.get(
        f"/api/v1/runs/{run_id}/attempts/{first_body['attempt_id']}/photo", headers=headers
    )
    assert photo.status_code == 200
    assert photo.headers["content-type"].startswith("image/jpeg")
    assert photo.content == payload_one

    wrong_token = client.get(
        f"/api/v1/runs/{run_id}/attempts/{first_body['attempt_id']}/photo",
        headers=_auth("0" * 64),
    )
    assert wrong_token.status_code == 401

    no_token = client.get(f"/api/v1/runs/{run_id}/attempts/{first_body['attempt_id']}/photo")
    assert no_token.status_code == 401

    other_event = _make_event(db_session, join_code="OTHR01", controls=1)
    other_admin_token, _ = media.issue_event_admin_token(
        client.app.state.settings, other_event.id
    )
    wrong_scope = client.get(
        f"/api/v1/runs/{run_id}/attempts/{first_body['attempt_id']}/photo",
        headers=_auth(other_admin_token),
    )
    assert wrong_scope.status_code == 403

    admin_token, _ = media.issue_event_admin_token(client.app.state.settings, event.id)
    admin_photo = client.get(
        f"/api/v1/runs/{run_id}/attempts/{first_body['attempt_id']}/photo",
        headers=_auth(admin_token),
    )
    assert admin_photo.status_code == 200

    # Player writes stop once the event has ended.
    db_session.expire_all()
    stored_event = db_session.get(Event, event.id)
    assert stored_event is not None
    stored_event.status = "ENDED"
    db_session.commit()
    ended_upload = _upload(client, run_id, token, "att-2", seq=2, attempt_seq=2)
    assert ended_upload.status_code == 410
    assert ended_upload.json()["code"] == "EVENT_ENDED"


def test_conflict_run_rejects_uploads_and_mismatched_receipts(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    headers = _auth(token)

    client.post(f"/api/v1/runs/{run_id}/start", headers=headers, json=START_SNAPSHOT)
    client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )

    # A receipt carrying a different start snapshot than the stored start is rejected.
    second_id, second_token = _joined_run(
        client, event.id, join_request_id="join-second", device="dev-second"
    )
    second_headers = _auth(second_token)
    client.post(f"/api/v1/runs/{second_id}/start", headers=second_headers, json=START_SNAPSHOT)
    mismatch = client.post(
        f"/api/v1/runs/{second_id}/finish-intent",
        headers=second_headers,
        json=_finish_payload(
            "FINISHED", ["att-1", "att-2"], start={"started_elapsed_ms": 2_000}
        ),
    )
    assert mismatch.status_code == 409
    assert mismatch.json()["code"] == "START_SNAPSHOT_MISMATCH"

    # Attempts carrying another run's token are rejected.
    foreign = _upload(client, second_id, token, "att-1", seq=1)
    assert foreign.status_code == 401


def test_startup_recovery_resumes_verification_and_pending_ocr(
    client: TestClient,
    db_session: Session,
    storage: LocalDiskStorage,
    test_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    event = _make_event(db_session)

    run = Run(
        event_id=event.id,
        player_name="Recover",
        bib="301",
        join_request_id="join-recover",
        device_id="dev-recover",
        token_hash="pending",
        token_version=1,
        phase="FINISHING",
        upload_state="VERIFYING",
        finish_type="FINISHED",
        expected_attempt_ids=["rec-1", "rec-2"],
        started_at_device=START_SNAPSHOT["started_at_device"],
        started_boot_id="boot-1",
        started_elapsed_ms=1_000,
        finished_at_device=FINISH_SNAPSHOT["finished_at_device"],
        finished_boot_id="boot-1",
        finished_elapsed_ms=61_000,
        finish_received_at=utc_now_ms(),
    )
    db_session.add(run)
    db_session.flush()
    token = player.derive_run_token(test_settings, event.id, run.id, 1)
    run.token_hash = player.token_digest(token)
    for index, seq in enumerate((1, 2), start=1):
        key = attempt_photo_object_key(event.id, run.id, f"rec-{index}")
        storage.put_bytes_atomic(key, b"recover-photo")
        db_session.add(
            PunchAttempt(
                run_id=run.id,
                client_attempt_id=f"rec-{index}",
                seq=seq,
                attempt_seq=index,
                captured_at_device=1_700_000_005_000,
                captured_boot_id="boot-1",
                captured_elapsed_ms=5_000 + index * 1_000,
                photo_path=key,
                content_sha256=hashlib.sha256(b"recover-photo").hexdigest(),
                gps_pass=True,
                ocr_status="SKIPPED_GPS_PASS",
                ocr_pass=False,
            )
        )
    db_session.commit()

    player.run_startup_recovery()

    recovered = _poll_result(client, run.id, token, lambda body: body["result_ready_at"] is not None)
    assert recovered["outcome"] == "VALID"
    assert recovered["duration_ms"] == 60_000

    # A READY run with a PENDING arbitration rerun is resumed without rescoring.
    ready_run = Run(
        event_id=event.id,
        player_name="Arbitration",
        bib="302",
        join_request_id="join-arbitration",
        device_id="dev-arbitration",
        token_hash="pending",
        token_version=1,
        phase="SUBMITTED",
        upload_state="READY",
        finish_type="FINISHED",
        outcome="INVALID",
        expected_attempt_ids=["rerun-1"],
        result_ready_at=utc_now_ms(),
        result_detail={"finish_type": "FINISHED", "expected_count": 1, "uploaded_count": 1, "controls": []},
    )
    db_session.add(ready_run)
    db_session.flush()
    rerun_key = attempt_photo_object_key(event.id, ready_run.id, "rerun-1")
    storage.put_bytes_atomic(rerun_key, b"rerun-photo")
    rerun_attempt = PunchAttempt(
        run_id=ready_run.id,
        client_attempt_id="rerun-1",
        seq=1,
        attempt_seq=1,
        captured_at_device=1_700_000_005_000,
        captured_boot_id="boot-1",
        captured_elapsed_ms=5_000,
        photo_path=rerun_key,
        content_sha256=hashlib.sha256(b"rerun-photo").hexdigest(),
        gps_pass=False,
        ocr_status="PENDING",
        ocr_pass=False,
    )
    db_session.add(rerun_attempt)
    db_session.commit()

    def fake_ocr(image_path, expected_code, *, engine=None) -> OCRResult:
        del image_path
        return OCRResult(ocr_code=expected_code, ocr_raw=[])

    monkeypatch.setattr(player, "recognize_control_code", fake_ocr)
    player.run_startup_recovery()

    deadline = time.monotonic() + 10.0
    ocr_status = "PENDING"
    while time.monotonic() < deadline:
        db_session.expire_all()
        stored_attempt = db_session.get(PunchAttempt, rerun_attempt.id)
        assert stored_attempt is not None
        ocr_status = stored_attempt.ocr_status
        if ocr_status == "DONE":
            break
        time.sleep(0.05)
    assert ocr_status == "DONE"
    stored_run = db_session.get(Run, ready_run.id)
    assert stored_run is not None
    assert stored_run.outcome == "INVALID"

    # Startup recovery clears stale temp files and unreferenced media only.
    stale_temp = storage.write_temp_bytes(b"stale-temp", prefix="crash")
    old = time.time() - 3_600
    os.utime(stale_temp.temp_path, (old, old))
    orphan_key = "media/events/1/runs/999/attempts/orphan.jpg"
    storage.put_bytes_atomic(orphan_key, b"orphan")
    os.utime(storage.resolve_existing_path(orphan_key), (old, old))
    referenced_key = attempt_photo_object_key(event.id, run.id, "rec-1")

    player.run_startup_recovery()

    assert not stale_temp.temp_path.exists()
    assert not storage.exists(orphan_key)
    assert storage.exists(referenced_key)


# ---------------------------------------------------------------------------
# R2: serialized writes, atomic receipt/upload commits, token digests
# ---------------------------------------------------------------------------


def _join_directly(
    db_engine: Engine, settings: Settings, event_id: int, payload: JoinRunRequest
) -> Any:
    session = create_session_factory(db_engine)()
    try:
        return player.join_event_run(event_id, payload, _request(settings), session)
    except ApiError as exc:
        return exc
    finally:
        session.close()


def test_concurrent_joins_never_exceed_capacity(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session, join_code="RACE01", max_runners=1)
    barrier = threading.Barrier(2, timeout=5.0)

    def attempt(suffix: str) -> Any:
        payload = JoinRunRequest(
            player_name=f"Runner {suffix}",
            device_id=f"dev-{suffix}",
            join_request_id=f"join-race-{suffix}",
        )
        barrier.wait()
        return _join_directly(db_engine, test_settings, event.id, payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(attempt, s) for s in ("a", "b")]
        results = [future.result(timeout=20) for future in futures]

    accepted = [result for result in results if isinstance(result, player.JoinRunResponse)]
    rejected = [result for result in results if isinstance(result, ApiError)]
    assert len(accepted) == 1
    assert [error.code for error in rejected] == ["EVENT_FULL"]
    db_session.expire_all()
    assert db_session.query(Run).filter(Run.event_id == event.id).count() == 1


def test_same_join_request_concurrently_replays_the_same_run(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session, join_code="RACE02")
    payload = JoinRunRequest(
        player_name="Alice", device_id="dev-1", join_request_id="join-same-key"
    )
    barrier = threading.Barrier(2, timeout=5.0)

    def attempt(_index: int) -> Any:
        barrier.wait()
        return _join_directly(db_engine, test_settings, event.id, payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(attempt, i) for i in range(2)]
        results = [future.result(timeout=20) for future in futures]

    assert all(isinstance(result, player.JoinRunResponse) for result in results)
    assert len({result.run_id for result in results}) == 1
    assert len({result.run_token for result in results}) == 1
    assert {result.bib for result in results} == {"001"}
    db_session.expire_all()
    assert db_session.query(Run).filter(Run.event_id == event.id).count() == 1


def test_same_device_concurrently_gets_distinct_runs_with_sequential_bibs(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session, join_code="RACE03")
    barrier = threading.Barrier(2, timeout=5.0)

    def attempt(suffix: str) -> Any:
        payload = JoinRunRequest(
            player_name=f"Runner {suffix}",
            device_id="dev-shared",
            join_request_id=f"join-device-{suffix}",
        )
        barrier.wait()
        return _join_directly(db_engine, test_settings, event.id, payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(attempt, s) for s in ("a", "b")]
        results = [future.result(timeout=20) for future in futures]

    assert all(isinstance(result, player.JoinRunResponse) for result in results)
    assert len({result.run_id for result in results}) == 2
    assert {result.bib for result in results} == {"001", "002"}


def test_concurrent_finish_receipts_store_one_receipt(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    db_session.expire_all()
    before_version = db_session.get(Event, event.id).state_version
    payload = FinishIntentRequest(**_finish_payload("FINISHED", ["att-1", "att-2"]))
    barrier = threading.Barrier(2, timeout=5.0)

    def submit(_index: int) -> Any:
        session = create_session_factory(db_engine)()
        try:
            barrier.wait()
            return player.submit_finish_intent(
                run_id, payload, _request(test_settings, token), session
            )
        except ApiError as exc:
            return exc
        finally:
            session.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(submit, i) for i in range(2)]
        results = [future.result(timeout=20) for future in futures]

    assert all(isinstance(result, player.FinishIntentResponse) for result in results)
    assert len({result.finish_received_at for result in results}) == 1
    db_session.expire_all()
    stored = db_session.get(Run, run_id)
    assert stored.phase == "FINISHING"
    assert stored.expected_attempt_ids == ["att-1", "att-2"]
    assert db_session.get(Event, event.id).state_version == before_version + 1


def test_concurrent_conflicting_receipts_keep_the_first(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    db_session.expire_all()
    before_version = db_session.get(Event, event.id).state_version
    barrier = threading.Barrier(2, timeout=5.0)

    def submit(finished_elapsed_ms: int) -> Any:
        payload = FinishIntentRequest(
            **_finish_payload(
                "FINISHED",
                ["att-1", "att-2"],
                finish={"finished_elapsed_ms": finished_elapsed_ms},
            )
        )
        session = create_session_factory(db_engine)()
        try:
            barrier.wait()
            return player.submit_finish_intent(
                run_id, payload, _request(test_settings, token), session
            )
        except ApiError as exc:
            return exc
        finally:
            session.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(submit, elapsed) for elapsed in (61_000, 62_000)]
        results = [future.result(timeout=20) for future in futures]

    accepted = [result for result in results if isinstance(result, player.FinishIntentResponse)]
    rejected = [result for result in results if isinstance(result, ApiError)]
    assert len(accepted) == 1
    assert [error.code for error in rejected] == ["FINISH_INTENT_CONFLICT"]
    db_session.expire_all()
    stored = db_session.get(Run, run_id)
    assert stored.finish_received_at == accepted[0].finish_received_at
    assert db_session.get(Event, event.id).state_version == before_version + 1


def test_concurrent_start_and_receipt_finalize_finishing(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    start_payload = StartRunRequest(**START_SNAPSHOT)
    receipt = FinishIntentRequest(**_finish_payload("FINISHED", ["att-1", "att-2"]))
    barrier = threading.Barrier(2, timeout=5.0)

    def report_start(_index: int) -> Any:
        session = create_session_factory(db_engine)()
        try:
            barrier.wait()
            return player.start_run(run_id, start_payload, _request(test_settings, token), session)
        except ApiError as exc:
            return exc
        finally:
            session.close()

    def report_finish(_index: int) -> Any:
        session = create_session_factory(db_engine)()
        try:
            barrier.wait()
            return player.submit_finish_intent(
                run_id, receipt, _request(test_settings, token), session
            )
        except ApiError as exc:
            return exc
        finally:
            session.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(report_start, 0), pool.submit(report_finish, 0)]
        start_result, finish_result = [future.result(timeout=20) for future in futures]

    assert isinstance(finish_result, player.FinishIntentResponse)
    assert finish_result.phase == "FINISHING"
    assert isinstance(start_result, player.StartRunResponse)
    assert start_result.phase in ("RUNNING", "FINISHING")
    db_session.expire_all()
    stored = db_session.get(Run, run_id)
    assert stored.phase == "FINISHING"
    assert stored.upload_state == "FINISHING"
    assert stored.finish_received_at is not None


def test_concurrent_confirm_and_appeal_allow_one_transition(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session)
    run, token = _seeded_run(
        db_session,
        test_settings,
        event,
        bib="301",
        device="dev-301",
        phase="SUBMITTED",
        outcome="INVALID",
    )
    db_session.expire_all()
    before_version = db_session.get(Event, event.id).state_version
    barrier = threading.Barrier(2, timeout=5.0)

    def confirm(_index: int) -> Any:
        session = create_session_factory(db_engine)()
        try:
            barrier.wait()
            return player.confirm_run_result(run.id, _request(test_settings, token), session)
        except ApiError as exc:
            return exc
        finally:
            session.close()

    def appeal(_index: int) -> Any:
        session = create_session_factory(db_engine)()
        try:
            barrier.wait()
            return player.submit_run_appeal(
                run.id,
                SubmitAppealRequest(reason="please review"),
                _request(test_settings, token),
                session,
            )
        except ApiError as exc:
            return exc
        finally:
            session.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(confirm, 0), pool.submit(appeal, 0)]
        results = [future.result(timeout=20) for future in futures]

    accepted = [result for result in results if isinstance(result, player.RunActionResponse)]
    rejected = [result for result in results if isinstance(result, ApiError)]
    assert len(accepted) == 1
    assert [error.code for error in rejected] in (
        ["APPEAL_NOT_ALLOWED"],
        ["CONFIRM_CONFLICT"],
    )
    db_session.expire_all()
    stored = db_session.get(Run, run.id)
    assert (stored.phase, stored.appeal_state) in {
        ("CLOSED", "CONFIRMED"),
        ("SUBMITTED", "APPEALED"),
    }
    assert db_session.get(Event, event.id).state_version == before_version + 1


def _receipt_for_upload(client: TestClient, event_id: int) -> tuple[int, str]:
    run_id, token = _joined_run(client, event_id)
    headers = _auth(token)
    assert client.post(f"/api/v1/runs/{run_id}/start", headers=headers, json=START_SNAPSHOT).status_code == 200
    receipt = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert receipt.status_code == 200
    return run_id, token


def _attempt_objects(storage: LocalDiskStorage, run_id: int) -> list[str]:
    base = storage.root_dir / "media"
    return sorted(
        path.relative_to(storage.root_dir).as_posix()
        for path in base.rglob("*")
        if path.is_file()
        and f"/runs/{run_id}/attempts/" in path.relative_to(storage.root_dir).as_posix()
    )


def test_upload_rejected_after_event_end_removes_its_object(
    client: TestClient,
    db_session: Session,
    db_engine: Engine,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    event = _make_event(db_session)
    run_id, token = _receipt_for_upload(client, event.id)
    db_session.expire_all()
    before_version = db_session.get(Event, event.id).state_version

    original_commit = LocalDiskStorage.commit_temp

    def commit_then_end(self, staged, key, *, overwrite: bool = True):
        # The event ends after the photo hit the disk but before the row commits.
        committed = original_commit(self, staged, key, overwrite=overwrite)
        closer = create_session_factory(db_engine)()
        try:
            stored_event = closer.get(Event, event.id)
            assert stored_event is not None
            stored_event.status = "ENDED"
            closer.commit()
        finally:
            closer.close()
        return committed

    monkeypatch.setattr(LocalDiskStorage, "commit_temp", commit_then_end)
    lng, lat = _passing_fix(1)
    rejected = _upload(client, run_id, token, "att-1", seq=1, content=b"photo-after-end", lng=lng, lat=lat)
    monkeypatch.undo()

    assert rejected.status_code == 410
    assert rejected.json()["code"] == "EVENT_ENDED"
    assert not storage.exists(attempt_photo_object_key(event.id, run_id, "att-1"))
    db_session.expire_all()
    assert db_session.query(PunchAttempt).filter(PunchAttempt.run_id == run_id).count() == 0
    stored_run = db_session.get(Run, run_id)
    assert stored_run.phase == "FINISHING"
    assert stored_run.upload_state == "FINISHING"
    assert db_session.get(Event, event.id).state_version == before_version


def test_upload_retry_keeps_one_object_per_attempt(
    client: TestClient, db_session: Session, storage: LocalDiskStorage
) -> None:
    event = _make_event(db_session)
    run_id, token = _receipt_for_upload(client, event.id)
    payload = b"\xff\xd8\xff\xe0jpeg-bytes"
    key = attempt_photo_object_key(event.id, run_id, "att-1")

    first = _upload(
        client, run_id, token, "att-1", seq=1, content=payload, filename="one.jpg",
        content_type="image/jpeg",
    )
    assert first.status_code == 200, first.text
    assert storage.read_bytes(key) == payload

    # Simulate a crash between the object commit and the row commit.
    db_session.expire_all()
    lost = db_session.query(PunchAttempt).filter(PunchAttempt.run_id == run_id).one()
    db_session.delete(lost)
    stored_run = db_session.get(Run, run_id)
    assert stored_run is not None
    stored_run.upload_state = "FINISHING"
    db_session.commit()

    retried = _upload(
        client, run_id, token, "att-1", seq=1, content=payload, filename="renamed.png",
        content_type="image/png",
    )
    assert retried.status_code == 200, retried.text
    assert retried.json()["deduplicated"] is False
    assert _attempt_objects(storage, run_id) == [key]
    assert storage.read_bytes(key) == payload

    # Different bytes never reuse the stray object.
    db_session.expire_all()
    lost_again = db_session.query(PunchAttempt).filter(PunchAttempt.run_id == run_id).one()
    db_session.delete(lost_again)
    stored_run = db_session.get(Run, run_id)
    assert stored_run is not None
    stored_run.upload_state = "FINISHING"
    db_session.commit()

    conflict = _upload(
        client, run_id, token, "att-1", seq=1, content=b"\xff\xd8different", filename="other.png",
        content_type="image/png",
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "ATTEMPT_CONFLICT"
    assert _attempt_objects(storage, run_id) == [key]
    assert storage.read_bytes(key) == payload


def test_object_key_extension_follows_file_bytes(
    client: TestClient, db_session: Session, storage: LocalDiskStorage
) -> None:
    event = _make_event(db_session)
    run_id, token = _receipt_for_upload(client, event.id)
    png = b"\x89PNG\r\n\x1a\n" + b"png-body"

    response = _upload(
        client, run_id, token, "att-1", seq=1, content=png, filename="photo.jpg",
        content_type="image/jpeg",
    )
    assert response.status_code == 200, response.text
    assert storage.read_bytes(attempt_photo_object_key(event.id, run_id, "att-1", "png")) == png
    assert player._sniff_image_extension(b"RIFF\x00\x00\x00\x00WEBPVP8 ") == "webp"
    assert player._sniff_image_extension(png) == "png"
    assert player._sniff_image_extension(b"not-an-image") == "jpg"


def test_recovery_fallback_updates_state_inside_a_write_transaction(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session)
    run = Run(
        event_id=event.id,
        player_name="Recover",
        bib="401",
        join_request_id="join-fallback",
        device_id="dev-fallback",
        token_hash="pending",
        token_version=1,
        phase="FINISHING",
        upload_state="VERIFYING",
        finish_type="FINISHED",
        expected_attempt_ids=["fb-1", "fb-2"],
        started_at_device=START_SNAPSHOT["started_at_device"],
        started_boot_id="boot-1",
        started_elapsed_ms=1_000,
        finished_at_device=FINISH_SNAPSHOT["finished_at_device"],
        finished_boot_id="boot-1",
        finished_elapsed_ms=61_000,
        finish_received_at=utc_now_ms(),
    )
    db_session.add(run)
    db_session.commit()
    db_session.expire_all()
    before_version = db_session.get(Event, event.id).state_version

    player.queue_run_verification(run.id)
    _wait_worker_idle()

    db_session.expire_all()
    stored = db_session.get(Run, run.id)
    assert stored is not None
    assert stored.upload_state == "UPLOADING"
    assert db_session.get(Event, event.id).state_version == before_version + 1

    # Once the event ended, the fallback leaves the record and version untouched.
    stored_event = db_session.get(Event, event.id)
    assert stored_event is not None
    stored_event.status = "ENDED"
    stored.upload_state = "VERIFYING"
    db_session.commit()
    ended_version = stored_event.state_version

    player.queue_run_verification(run.id)
    _wait_worker_idle()

    db_session.expire_all()
    assert db_session.get(Run, run.id).upload_state == "VERIFYING"
    assert db_session.get(Event, event.id).state_version == ended_version


def test_arbitration_ocr_skips_write_back_when_event_ends(
    client: TestClient,
    db_session: Session,
    db_engine: Engine,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    event = _make_event(db_session)
    run = Run(
        event_id=event.id,
        player_name="Arbitration",
        bib="402",
        join_request_id="join-ocr-end",
        device_id="dev-ocr-end",
        token_hash="pending",
        token_version=1,
        phase="SUBMITTED",
        upload_state="READY",
        finish_type="FINISHED",
        outcome="INVALID",
        expected_attempt_ids=["r1"],
        result_ready_at=utc_now_ms(),
        result_detail={
            "finish_type": "FINISHED",
            "expected_count": 1,
            "uploaded_count": 1,
            "controls": [],
        },
    )
    db_session.add(run)
    db_session.flush()
    key = attempt_photo_object_key(event.id, run.id, "r1")
    storage.put_bytes_atomic(key, b"ocr-photo")
    attempt = PunchAttempt(
        run_id=run.id,
        client_attempt_id="r1",
        seq=1,
        attempt_seq=1,
        captured_at_device=1_700_000_005_000,
        captured_boot_id="boot-1",
        captured_elapsed_ms=5_000,
        photo_path=key,
        content_sha256=hashlib.sha256(b"ocr-photo").hexdigest(),
        gps_pass=False,
        ocr_status="PENDING",
        ocr_pass=False,
    )
    db_session.add(attempt)
    db_session.commit()
    db_session.expire_all()
    before_version = db_session.get(Event, event.id).state_version

    def ending_ocr(image_path, expected_code, *, engine=None) -> OCRResult:
        del image_path
        closer = create_session_factory(db_engine)()
        try:
            stored_event = closer.get(Event, event.id)
            assert stored_event is not None
            stored_event.status = "ENDED"
            closer.commit()
        finally:
            closer.close()
        return OCRResult(ocr_code=expected_code, ocr_raw=[])

    monkeypatch.setattr(player, "recognize_control_code", ending_ocr)
    player.queue_ocr_rerun(attempt.id)
    _wait_worker_idle()

    db_session.expire_all()
    stored_attempt = db_session.get(PunchAttempt, attempt.id)
    assert stored_attempt is not None
    assert stored_attempt.ocr_status == "PENDING"
    stored_run = db_session.get(Run, run.id)
    assert stored_run is not None
    assert stored_run.outcome == "INVALID"
    assert db_session.get(Event, event.id).state_version == before_version


@pytest.mark.parametrize("rule,expected", [("LEGACY", "INVALID"), ("RETAKE_V2", "VALID")])
def test_event_rule_drives_verification_and_preserves_ready_results(client, db_session, monkeypatch, rule, expected):
    for seq, code in [(3, "C4"), (4, "D7"), (5, "E3")]:
        monkeypatch.setitem(_CONTROL_COORDS, seq, (116.300 + seq * .001, 40.0))
        monkeypatch.setitem(_CONTROL_CODES, seq, code)
    event = _make_event(db_session, controls=5)
    event.rule_version = rule
    db_session.commit()
    assert client.get(f"/api/v1/events/by-code/{event.join_code}").json()["rule_version"] == rule
    joined = _join(client, event.id).json()
    assert joined["rule_version"] == rule
    run_id, token = joined["run_id"], joined["run_token"]
    start = client.post(f"/api/v1/runs/{run_id}/start", headers=_auth(token), json=START_SNAPSHOT)
    assert start.json()["rule_version"] == rule
    ids = [f"v2-{i}" for i in range(1, 7)]
    response = client.post(f"/api/v1/runs/{run_id}/finish-intent", headers=_auth(token),
        json=_finish_payload("FINISHED", ids))
    assert response.status_code == 200
    monkeypatch.setattr(player, "recognize_control_code", lambda path, code: OCRResult(ocr_code=None, ocr_raw=[]))
    for i, seq in enumerate([1, 2, 3, 4, 3, 5], 1):
        fix = {} if i == 3 else dict(zip(("lng", "lat"), _passing_fix(seq)))
        response = _upload(client, run_id, token, ids[i - 1], seq=seq, attempt_seq=i,
            captured_elapsed_ms=2000 + i * 2000, **fix)
        assert response.status_code == 200, response.text
    result = _poll_result(client, run_id, token, lambda b: b["result_ready_at"] is not None)
    assert result["rule_version"] == rule and result["outcome"] == expected
    if rule == "RETAKE_V2":
        third, fourth = result["controls"][2:4]
        assert third["first_attempt"]["attempt_seq"] == 3
        assert third["adopted_attempt"]["attempt_seq"] == 5
        assert fourth["adopted_attempt"]["attempt_seq"] == 4
    db_session.expire_all()
    run = db_session.get(Run, run_id)
    frozen = (run.outcome, run.result_detail, run.duration_ms)
    # A duplicate verification request and arbitration OCR refresh keep the frozen decision.
    verification._verifier._verify_run(run_id)
    failed = next(a for a in run.attempts if a.attempt_seq == 3)
    failed.ocr_status = "PENDING"
    db_session.commit()
    monkeypatch.setattr(player, "recognize_control_code", lambda path, code: OCRResult(ocr_code=code, ocr_raw=[]))
    verification._verifier._ocr_attempt(failed.id)
    db_session.expire_all()
    run = db_session.get(Run, run_id)
    assert (run.outcome, run.result_detail, run.duration_ms) == frozen
    admin_token, _ = media.issue_event_admin_token(client.app.state.settings, event.id)
    review = client.get(f"/api/v1/runs/{run_id}/review", headers=_auth(admin_token))
    assert review.status_code == 200 and review.json()["rule_version"] == rule
    assert review.json()["outcome"] == expected
    if rule == "RETAKE_V2":
        first = review.json()["controls"][2]["first_attempt"]
        evidence = next(a for a in review.json()["attempts"] if a["attempt_id"] == first["attempt_id"])
        assert first["ocr_status"] == evidence["ocr_status"] == "DONE"
        assert first["ocr_pass"] == evidence["ocr_pass"] is True


# ---------------------------------------------------------------------------
# V1.4: explicit exit, capacity by occupancy, auto bib
# ---------------------------------------------------------------------------


def test_exit_cancel_registration_is_terminal_and_idempotent(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session)
    response = _join(client, event.id)
    assert response.status_code == 201
    body = response.json()
    run_id, token = body["run_id"], body["run_token"]
    db_session.expire_all()
    before_version = db_session.get(Event, event.id).state_version
    assert before_version == 1

    cancelled = _exit(client, run_id, token, "CANCEL_REGISTRATION")
    assert cancelled.status_code == 200
    assert cancelled.json() == {
        "run_id": run_id,
        "phase": "CLOSED",
        "outcome": None,
        "appeal_state": "NONE",
    }
    db_session.expire_all()
    stored = db_session.get(Run, run_id)
    assert stored is not None
    assert (stored.phase, stored.outcome, stored.finish_type, stored.upload_state) == (
        "CLOSED", None, None, "NONE",
    )
    assert stored.registration_cancelled_at is not None
    cancelled_at = stored.registration_cancelled_at
    assert db_session.get(Event, event.id).state_version == before_version + 1

    replay = _exit(client, run_id, token, "CANCEL_REGISTRATION")
    assert replay.status_code == 200
    assert replay.json() == cancelled.json()
    db_session.expire_all()
    assert db_session.get(Run, run_id).registration_cancelled_at == cancelled_at
    assert db_session.get(Event, event.id).state_version == before_version + 1

    abandon_closed = _exit(client, run_id, token, "ABANDON")
    assert abandon_closed.status_code == 200
    assert abandon_closed.json() == cancelled.json()
    db_session.expire_all()
    assert db_session.get(Event, event.id).state_version == before_version + 1
    assert db_session.get(Run, run_id).outcome is None

    invalid = _exit(client, run_id, token, "UNKNOWN")
    assert invalid.status_code == 422
    assert invalid.json()["code"] == "VALIDATION_ERROR"
    assert client.post(
        f"/api/v1/runs/{run_id}/exit", json={"intent": "ABANDON"}
    ).status_code == 401
    assert _exit(client, run_id, "0" * 64, "ABANDON").status_code == 401

    event.status = "ENDED"
    db_session.commit()
    ended = _exit(client, run_id, token, "ABANDON")
    assert ended.status_code == 410
    assert ended.json()["code"] == "EVENT_ENDED"


def test_exit_offline_start_abandon_and_running_never_downgraded(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session)
    offline_id, offline_token = _joined_run(
        client, event.id, join_request_id="join-offline-exit", device="dev-offline-exit"
    )
    db_session.expire_all()
    version = db_session.get(Event, event.id).state_version
    abandoned = _exit(client, offline_id, offline_token, "ABANDON")
    assert abandoned.status_code == 200
    assert abandoned.json()["phase"] == "CLOSED"
    assert abandoned.json()["outcome"] == "ABANDONED"
    db_session.expire_all()
    stored = db_session.get(Run, offline_id)
    assert stored is not None
    assert (stored.phase, stored.outcome, stored.finish_type, stored.upload_state) == (
        "CLOSED", "ABANDONED", "ABANDONED", "READY",
    )
    assert stored.registration_cancelled_at is None
    assert db_session.get(Event, event.id).state_version == version + 1
    replay = _exit(client, offline_id, offline_token, "ABANDON")
    assert replay.status_code == 200
    assert db_session.get(Event, event.id).state_version == version + 1

    running_id, running_token = _joined_run(
        client, event.id, join_request_id="join-running-exit", device="dev-running-exit"
    )
    started = client.post(
        f"/api/v1/runs/{running_id}/start", headers=_auth(running_token), json=START_SNAPSHOT
    )
    assert started.status_code == 200
    db_session.expire_all()
    running_version = db_session.get(Event, event.id).state_version
    cancelled = _exit(client, running_id, running_token, "CANCEL_REGISTRATION")
    assert cancelled.status_code == 200
    assert cancelled.json() == {
        "run_id": running_id,
        "phase": "RUNNING",
        "outcome": None,
        "appeal_state": "NONE",
    }
    db_session.expire_all()
    stored_running = db_session.get(Run, running_id)
    assert stored_running.phase == "RUNNING"
    assert stored_running.registration_cancelled_at is None
    assert db_session.get(Event, event.id).state_version == running_version

    closed = _exit(client, running_id, running_token, "ABANDON")
    assert closed.status_code == 200 and closed.json()["phase"] == "CLOSED"
    db_session.expire_all()
    assert db_session.get(Event, event.id).state_version == running_version + 1

    submitted_id, submitted_token = _joined_run(
        client, event.id, join_request_id="join-submitted-exit", device="dev-submitted-exit"
    )
    client.post(
        f"/api/v1/runs/{submitted_id}/start",
        headers=_auth(submitted_token), json=START_SNAPSHOT,
    )
    receipt = client.post(
        f"/api/v1/runs/{submitted_id}/finish-intent",
        headers=_auth(submitted_token), json=_finish_payload("ABANDONED", []),
    )
    assert receipt.status_code == 200 and receipt.json()["phase"] == "SUBMITTED"
    db_session.expire_all()
    submitted_version = db_session.get(Event, event.id).state_version
    preserved = _exit(client, submitted_id, submitted_token, "ABANDON")
    assert preserved.status_code == 200
    assert preserved.json()["phase"] == "SUBMITTED"
    assert preserved.json()["outcome"] == "ABANDONED"
    db_session.expire_all()
    assert db_session.get(Run, submitted_id).phase == "SUBMITTED"
    assert db_session.get(Event, event.id).state_version == submitted_version


def test_capacity_frees_after_submitted_or_closed_and_allows_self_rerun(
    client: TestClient, db_session: Session, test_settings: Settings
) -> None:
    event = _make_event(db_session, max_runners=1)
    first = _join(client, event.id, join_request_id="join-cap-0001", device="dev-cap-1")
    assert first.status_code == 201 and first.json()["bib"] == "001"
    full = _join(client, event.id, join_request_id="join-cap-0002", device="dev-cap-2")
    assert full.status_code == 409 and full.json()["code"] == "EVENT_FULL"

    cancelled = _exit(
        client, first.json()["run_id"], first.json()["run_token"], "CANCEL_REGISTRATION"
    )
    assert cancelled.status_code == 200
    second = _join(client, event.id, join_request_id="join-cap-0002", device="dev-cap-2")
    assert second.status_code == 201 and second.json()["bib"] == "002"
    second_id, second_token = second.json()["run_id"], second.json()["run_token"]
    client.post(f"/api/v1/runs/{second_id}/start", headers=_auth(second_token), json=START_SNAPSHOT)
    scored = client.post(
        f"/api/v1/runs/{second_id}/finish-intent",
        headers=_auth(second_token), json=_finish_payload("ABANDONED", []),
    )
    assert scored.status_code == 200 and scored.json()["phase"] == "SUBMITTED"

    rerun = _join(client, event.id, join_request_id="join-cap-0003", device="dev-cap-2")
    assert rerun.status_code == 201 and rerun.json()["bib"] == "003"
    rerun_id, rerun_token = rerun.json()["run_id"], rerun.json()["run_token"]
    client.post(f"/api/v1/runs/{rerun_id}/start", headers=_auth(rerun_token), json=START_SNAPSHOT)
    finishing = client.post(
        f"/api/v1/runs/{rerun_id}/finish-intent",
        headers=_auth(rerun_token), json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert finishing.status_code == 200 and finishing.json()["phase"] == "FINISHING"
    blocked = _join(client, event.id, join_request_id="join-cap-0004", device="dev-cap-4")
    assert blocked.status_code == 409 and blocked.json()["code"] == "EVENT_FULL"

    exit_finishing = _exit(client, rerun_id, rerun_token, "ABANDON")
    assert exit_finishing.status_code == 200
    fourth = _join(client, event.id, join_request_id="join-cap-0004", device="dev-cap-4")
    assert fourth.status_code == 201 and fourth.json()["bib"] == "004"

    verifying_event = _make_event(db_session, join_code="VERIFY", max_runners=1)
    seeded, _ = _seeded_run(
        db_session, test_settings, verifying_event, bib="101", device="dev-verify",
        phase="FINISHING", upload_state="VERIFYING",
    )
    occupied = _join(
        client, verifying_event.id, join_request_id="join-cap-0005", device="dev-cap-5"
    )
    assert occupied.status_code == 409 and occupied.json()["code"] == "EVENT_FULL"
    seeded.phase = "CLOSED"
    seeded.outcome = "ABANDONED"
    seeded.finish_type = "ABANDONED"
    db_session.commit()
    freed = _join(
        client, verifying_event.id, join_request_id="join-cap-0005", device="dev-cap-5"
    )
    assert freed.status_code == 201 and freed.json()["bib"] == "102"


def test_auto_bib_ignores_legacy_non_numeric_and_handles_four_digits(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session, join_code="MIXBIB")
    for index, bib in enumerate(("A01", "12A", "1e3", "007", " 9", "١٢"), start=1):
        db_session.add(
            Run(
                event_id=event.id,
                player_name=f"Legacy {index}",
                bib=bib,
                join_request_id=f"join-legacy-{index}",
                device_id=f"dev-legacy-{index}",
                token_hash="legacy",
                phase="CLOSED",
            )
        )
    db_session.commit()
    first = _join(client, event.id, join_request_id="join-mixed-001", device="dev-mixed-1")
    assert first.status_code == 201 and first.json()["bib"] == "008"
    second = _join(client, event.id, join_request_id="join-mixed-002", device="dev-mixed-2")
    assert second.status_code == 201 and second.json()["bib"] == "009"

    rollover = _make_event(db_session, join_code="BIB999")
    db_session.add(
        Run(
            event_id=rollover.id,
            player_name="Old 999",
            bib="999",
            join_request_id="join-rollover-old",
            device_id="dev-rollover-old",
            token_hash="legacy",
            phase="CLOSED",
        )
    )
    db_session.commit()
    rolled = _join(client, rollover.id, join_request_id="join-rollover-new", device="dev-rollover")
    assert rolled.status_code == 201 and rolled.json()["bib"] == "1000"

    small = _make_event(db_session, join_code="REUSE01")
    old = _seeded_run(
        db_session, client.app.state.settings, small, bib="A01", device="dev-old",
        phase="CLOSED",
    )[0]
    assert old.bib == "A01"
    fresh = _join(client, small.id, join_request_id="join-reuse-001", device="dev-reuse-1")
    assert fresh.status_code == 201 and fresh.json()["bib"] == "001"


def test_concurrent_auto_bib_allocations_are_unique_and_sequential(
    client: TestClient, db_session: Session, db_engine: Engine, test_settings: Settings
) -> None:
    event = _make_event(db_session, join_code="RACE08", max_runners=50)
    barrier = threading.Barrier(8, timeout=5.0)

    def attempt(index: int) -> Any:
        payload = JoinRunRequest(
            player_name=f"Runner {index}",
            device_id=f"dev-batch-{index}",
            join_request_id=f"join-batch-{index:04d}",
        )
        barrier.wait()
        return _join_directly(db_engine, test_settings, event.id, payload)

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(attempt, index) for index in range(8)]
        results = [future.result(timeout=30) for future in futures]

    assert all(isinstance(result, player.JoinRunResponse) for result in results)
    bibs = sorted(result.bib for result in results)
    assert bibs == [f"{number:03d}" for number in range(1, 9)]
    assert len({result.run_id for result in results}) == 8
    db_session.expire_all()
    assert db_session.query(Run).filter(Run.event_id == event.id).count() == 8


def test_exit_abandon_races_with_last_upload_and_rejects_new_photos(
    client: TestClient,
    db_session: Session,
    db_engine: Engine,
    test_settings: Settings,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    event = _make_event(db_session)
    run_id, token = _joined_run(client, event.id)
    headers = _auth(token)
    client.post(f"/api/v1/runs/{run_id}/start", headers=headers, json=START_SNAPSHOT)
    receipt = client.post(
        f"/api/v1/runs/{run_id}/finish-intent",
        headers=headers,
        json=_finish_payload("FINISHED", ["att-1", "att-2"]),
    )
    assert receipt.status_code == 200
    lng, lat = _passing_fix(1)
    first = _upload(
        client, run_id, token, "att-1", seq=1, attempt_seq=1, lng=lng, lat=lat,
        content=b"first-photo",
    )
    assert first.status_code == 200

    original_commit = LocalDiskStorage.commit_temp
    exit_versions: list[int] = []

    def commit_then_exit(self, staged, key, *, overwrite: bool = True):
        committed = original_commit(self, staged, key, overwrite=overwrite)
        session = create_session_factory(db_engine)()
        try:
            result = player.exit_run(
                run_id,
                ExitRunRequest(intent="ABANDON"),
                _request(test_settings, token),
                session,
            )
            assert result.phase == "CLOSED" and result.outcome == "ABANDONED"
            exit_versions.append(session.get(Event, event.id).state_version)
        finally:
            session.close()
        return committed

    monkeypatch.setattr(LocalDiskStorage, "commit_temp", commit_then_exit)
    rejected = _upload(
        client, run_id, token, "att-2", seq=2, attempt_seq=2, lng=lng, lat=lat,
        content=b"second-photo",
    )
    monkeypatch.undo()

    assert rejected.status_code == 409
    assert rejected.json()["code"] == "FINISH_NOT_OPEN"
    assert exit_versions
    db_session.expire_all()
    stored = db_session.get(Run, run_id)
    assert stored is not None
    assert (stored.phase, stored.outcome, stored.finish_type, stored.upload_state) == (
        "CLOSED", "ABANDONED", "ABANDONED", "READY",
    )
    assert db_session.query(PunchAttempt).filter(PunchAttempt.run_id == run_id).count() == 1
    assert not storage.exists(attempt_photo_object_key(event.id, run_id, "att-2"))
    assert db_session.get(Event, event.id).state_version == exit_versions[0]

    after_exit = _upload(
        client, run_id, token, "att-2", seq=2, attempt_seq=2, lng=lng, lat=lat,
        content=b"third-photo",
    )
    assert after_exit.status_code == 409
    assert after_exit.json()["code"] == "FINISH_NOT_OPEN"
    assert not storage.exists(attempt_photo_object_key(event.id, run_id, "att-2"))


def test_exit_abandon_drops_pending_verification_write_back(
    db_session: Session, db_engine: Engine, test_settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    event = _make_event(db_session)
    run = Run(
        event_id=event.id,
        player_name="Racer",
        bib="501",
        join_request_id="join-verify-race",
        device_id="dev-verify-race",
        token_hash="pending",
        token_version=1,
        phase="FINISHING",
        upload_state="VERIFYING",
        finish_type="FINISHED",
        expected_attempt_ids=["att-1", "att-2"],
        started_at_device=START_SNAPSHOT["started_at_device"],
        started_boot_id="boot-1",
        started_elapsed_ms=1_000,
        finished_at_device=FINISH_SNAPSHOT["finished_at_device"],
        finished_boot_id="boot-1",
        finished_elapsed_ms=61_000,
        finish_received_at=utc_now_ms(),
    )
    db_session.add(run)
    db_session.flush()
    token = player.derive_run_token(test_settings, event.id, run.id, 1)
    run.token_hash = player.token_digest(token)
    for index, (seq, coord) in enumerate(((1, (116.301, 40.0)), (2, (116.302, 40.0))), 1):
        db_session.add(
            PunchAttempt(
                run_id=run.id,
                client_attempt_id=f"att-{index}",
                seq=seq,
                attempt_seq=index,
                captured_at_device=1_700_000_005_000,
                captured_boot_id="boot-1",
                captured_elapsed_ms=5_000 + index * 1_000,
                photo_path=f"media/test/att-{index}.jpg",
                content_sha256=hashlib.sha256(b"photo").hexdigest(),
                gps_pass=index == 1,
                ocr_status="SKIPPED_GPS_PASS" if index == 1 else "PENDING",
                ocr_pass=False,
            )
        )
    db_session.commit()
    db_session.refresh(event)
    before_version = event.state_version

    exit_calls: list[str] = []

    def racing_ocr(self, attempt, code):
        session = create_session_factory(db_engine)()
        try:
            result = player.exit_run(
                run.id,
                ExitRunRequest(intent="ABANDON"),
                _request(test_settings, token),
                session,
            )
            exit_calls.append(result.phase)
        finally:
            session.close()
        return "DONE", code, []

    monkeypatch.setattr(BackgroundVerifier, "_run_ocr", racing_ocr)
    verifier = BackgroundVerifier(test_settings)
    try:
        verifier._verify_run(run.id)
    finally:
        verifier._engine.dispose()

    assert exit_calls == ["CLOSED"]
    db_session.expire_all()
    stored = db_session.get(Run, run.id)
    assert stored is not None
    assert (stored.phase, stored.outcome, stored.finish_type, stored.upload_state) == (
        "CLOSED", "ABANDONED", "ABANDONED", "READY",
    )
    assert stored.result_detail is None
    assert stored.duration_ms is None
    assert db_session.get(Event, event.id).state_version == before_version + 1
