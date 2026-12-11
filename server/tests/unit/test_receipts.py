"""M3-1A: join registration, finish receipts, idempotent uploads, verification,
startup recovery, and media authentication.

The worker only performs real RapidOCR inference when an attempt fails GPS; these
tests either upload a passing GPS fix or patch ``player.recognize_control_code``
so the light suite never loads the OCR model.
"""

from __future__ import annotations

import hashlib
import os
import time
from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api import media, player
from app.config import Settings
from app.db import utc_now_ms
from app.domain.geo import gcj02_to_wgs84
from app.models import Checkpoint, Event, PunchAttempt, Run
from app.services.ocr import OCRResult
from app.services.storage import (
    LocalDiskStorage,
    attempt_photo_object_key,
)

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
    bib: str = "101",
    device: str = "dev-1",
    join_request_id: str = "join-00000001",
):
    return client.post(
        f"/api/v1/events/{event_id}/runs",
        json={
            "player_name": name,
            "bib": bib,
            "device_id": device,
            "join_request_id": join_request_id,
        },
    )


def _joined_run(client: TestClient, event_id: int, **kwargs: Any) -> tuple[int, str]:
    response = _join(client, event_id, **kwargs)
    assert response.status_code == 201, response.text
    body = response.json()
    return body["run_id"], body["run_token"]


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


def test_join_registration_atomic_validation_and_idempotency(
    client: TestClient, db_session: Session
) -> None:
    event = _make_event(db_session)

    by_code = client.get(f"/api/v1/events/by-code/{event.join_code.lower()}")
    assert by_code.status_code == 200
    assert by_code.json() == {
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
    assert len(body["run_token"]) == 64
    run_id, token = body["run_id"], body["run_token"]

    replay = _join(client, event.id)
    assert replay.status_code == 200
    assert replay.json() == {"run_id": run_id, "run_token": token, "n": 2}

    changed = _join(client, event.id, bib="999")
    assert changed.status_code == 409
    assert changed.json()["code"] == "JOIN_CONFLICT"

    other_bib = _join(client, event.id, bib="101", join_request_id="join-00000002", device="dev-2")
    assert other_bib.status_code == 409
    assert other_bib.json()["code"] == "BIB_TAKEN"

    same_device = _join(
        client, event.id, bib="102", join_request_id="join-00000003", device="dev-1"
    )
    assert same_device.status_code == 409
    assert same_device.json()["code"] == "DEVICE_ALREADY_ACTIVE"

    small = _make_event(db_session, join_code="FULL01", max_runners=1)
    assert (
        _join(client, small.id, device="dev-a", bib="201", join_request_id="join-0000000a").status_code
        == 201
    )
    full = _join(client, small.id, device="dev-b", bib="202", join_request_id="join-0000000b")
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
        client, event.id, bib="102", join_request_id="join-offline", device="dev-offline"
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
        client, event.id, bib="103", join_request_id="join-pending", device="dev-pending"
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
        client, event.id, bib="104", join_request_id="join-second", device="dev-second"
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
    run.token_hash = token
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
