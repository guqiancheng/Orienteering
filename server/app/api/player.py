"""Mobile player race lifecycle: registration, receipts, uploads, results, verification.

M3-1A implements the frozen §5.2 handlers in ``player.py``: atomic join
registration, start reporting, finish-intent receipts, idempotent photo
uploads with atomic on-disk commits, the bounded background verification /
OCR dispatcher, startup recovery, and player-scope result views.

The dispatcher entry points (:func:`queue_run_verification` and
:func:`queue_ocr_rerun`) are shared with M4-1 arbitration reruns.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import re
import threading
from pathlib import Path
from typing import Annotated, Any

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Path as PathParam,
    Request,
    UploadFile,
    status,
)
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.errors import ApiError, COMMON_ERROR_RESPONSES
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.domain.geo import distance_wgs84_to_gcj02_m, wgs84_to_gcj02
from app.domain.state import ABANDONED, RunState, apply_exit, can_appeal, can_confirm
from app.models import Event, PunchAttempt, Run, RunTrack
from app.schemas import (
    AttemptId,
    ControlResultItem,
    EventByCodeResponse,
    ExitRunRequest,
    FinishIntentRequest,
    FinishIntentResponse,
    FinishType,
    JoinRunRequest,
    JoinRunResponse,
    RunActionResponse,
    RunResultResponse,
    StartRunRequest,
    StartRunResponse,
    SubmitAppealRequest,
    UploadAttemptResponse,
)
from app.services import verification
from app.services.athlete_auth import resolve_optional_athlete
from app.services.db_locking import write_transaction as _write_transaction
from app.services.ocr import OCRResult, recognize_control_code
from app.services.run_helpers import (
    bump_state_version as _bump_state_version,
    control_count as _control_count,
    control_rows as _control_rows,
    get_event as _get_event,
    get_run as _get_run,
    missing_ids as _missing_ids,
    occupied_run_clause,
    uploaded_ids as _uploaded_ids,
)
from app.services.run_tokens import derive_run_token, token_digest
from app.services.tracks import (
    evaluate_track_status,
    expected_lists_match,
    merge_expected_keys,
)
from app.services.storage import (
    InvalidObjectKeyError,
    LocalDiskStorage,
    attempt_photo_object_key,
)
from app.services.verification import (
    queue_ocr_rerun,
    queue_run_verification,
    run_startup_recovery,
    stop_background_verifier,
)

logger = logging.getLogger(__name__)

#: Player handlers replace their M1-1 placeholders, so 501 is no longer documented.
PLAYER_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}

router = APIRouter(tags=["player"], responses=PLAYER_ERROR_RESPONSES)

#: Only an ASCII digit run is a legacy sequence number; ``A01``/``12A``/``1e3``
#: are left alone and never parsed.
_NUMERIC_BIB = re.compile(r"[0-9]+")


def _next_bib(bibs: list[str]) -> str:
    """Next sequential bib: max of the strictly numeric bibs + 1, at least 3 digits."""

    numeric = [int(bib) for bib in bibs if _NUMERIC_BIB.fullmatch(bib)]
    return f"{(max(numeric) + 1) if numeric else 1:03d}"


#: Serialize same-run uploads inside one process (cross-process races still hit
#: the DB unique constraints and the storage's overwrite=False guard).
_UPLOAD_LOCKS = tuple(threading.Lock() for _ in range(64))


# ---------------------------------------------------------------------------
# Token derivation and small helpers
# ---------------------------------------------------------------------------


def _require_run_token(request: Request, run: Run) -> None:
    """Player bearer tokens are limited to the owning run (TECH_PLAN §5)."""

    settings: Settings = request.app.state.settings
    authorization = request.headers.get("authorization")
    if not authorization or not authorization.startswith("Bearer "):
        raise ApiError(401, "UNAUTHORIZED", "Player run token is required")
    token = authorization[len("Bearer ") :].strip()
    expected = derive_run_token(settings, run.event_id, run.id, run.token_version)
    if not (
        token
        and hmac.compare_digest(token_digest(token), run.token_hash)
        and hmac.compare_digest(run.token_hash, token_digest(expected))
    ):
        raise ApiError(401, "INVALID_TOKEN", "Player run token is invalid")


def _require_published(event: Event) -> None:
    if event.status == "ENDED":
        raise ApiError(410, "EVENT_ENDED", "Event has ended; stop retrying player writes")
    if event.status != "PUBLISHED":
        raise ApiError(409, "EVENT_NOT_PUBLISHED", "Event is not published")


def _start_snapshot_matches(run: Run, payload: StartRunRequest | FinishIntentRequest) -> bool:
    return (
        run.started_at_device == payload.started_at_device
        and run.started_boot_id == payload.started_boot_id
        and run.started_elapsed_ms == payload.started_elapsed_ms
    )


def _finish_snapshot_matches(run: Run, payload: FinishIntentRequest) -> bool:
    return (
        run.finished_at_device == payload.finished_at_device
        and run.finished_boot_id == payload.finished_boot_id
        and run.finished_elapsed_ms == payload.finished_elapsed_ms
    )


def _uploaded_track_keys(db: Session, run_id: int) -> set[str]:
    return set(_uploaded_track_keys_ordered(db, run_id))


def _uploaded_track_keys_ordered(db: Session, run_id: int) -> list[str]:
    return list(
        db.scalars(
            select(RunTrack.segment_key)
            .where(RunTrack.owner_type == "RACE", RunTrack.run_id == run_id)
            .order_by(RunTrack.segment_seq)
        ).all()
    )


def _receipt_base_matches(run: Run, payload: FinishIntentRequest) -> bool:
    stored = run.expected_attempt_ids
    if run.finish_type != payload.type or stored is None:
        return False
    if len(stored) != len(payload.expected_attempt_ids) or set(stored) != set(
        payload.expected_attempt_ids
    ):
        return False
    return _start_snapshot_matches(run, payload) and _finish_snapshot_matches(run, payload)


def _seal_finish_manifest(db: Session, run: Run, payload_keys: list[str]) -> bool:
    """Seal/backfill the member manifest while keeping runtime uploaded segments.

    An empty stored manifest or a takeover token rotation may be completed by a
    later manifest; a non-empty manifest with un-uploaded keys stays immutable.
    """

    uploaded_order = _uploaded_track_keys_ordered(db, run.id)
    uploaded = set(uploaded_order)
    payload_list = list(payload_keys)
    existing = run.expected_track_segments
    if existing is None:
        run.expected_track_segments = merge_expected_keys(payload_list, uploaded_order)
    elif expected_lists_match(existing, payload_list):
        merged = merge_expected_keys(list(existing), uploaded_order)
        if set(merged) != set(existing):
            run.expected_track_segments = merged
    else:
        existing_list = list(existing)
        existing_set = set(existing_list)
        if existing_set <= uploaded:
            run.expected_track_segments = merge_expected_keys(
                payload_list, uploaded_order, existing=existing_list
            )
        elif run.token_version > 1:
            # Takeover: the old device cannot upload anymore, so its unsealed
            # keys must never block the replacing device's own manifest.
            run.expected_track_segments = merge_expected_keys(payload_list, uploaded_order)
        else:
            return False

    next_track_status = evaluate_track_status(run.expected_track_segments, uploaded_order)
    if next_track_status is not None:
        run.track_status = next_track_status
    elif run.track_status == "NONE":
        run.track_status = "RECORDING"
    return True


def _finish_response(db: Session, run: Run) -> FinishIntentResponse:
    is_member = run.entry_mode == "MEMBER"
    return FinishIntentResponse(
        run_id=run.id,
        phase=run.phase,
        finish_type=run.finish_type or FinishType.FINISHED,
        finish_received_at=run.finish_received_at or utc_now_ms(),
        upload_state=run.upload_state,
        missing=_missing_ids(run, _uploaded_ids(db, run.id)),
        outcome=run.outcome if run.upload_state == "READY" else None,
        track_status=run.track_status if is_member else "NONE",
        expected_track_segments=run.expected_track_segments if is_member else None,
    )


def _result_action(run: Run) -> RunActionResponse:
    return RunActionResponse(
        run_id=run.id,
        phase=run.phase,
        outcome=run.outcome,
        appeal_state=run.appeal_state,
    )


# ---------------------------------------------------------------------------
# §5.2 player endpoints
# ---------------------------------------------------------------------------


@router.get(
    "/events/by-code/{join_code}",
    response_model=EventByCodeResponse,
    operation_id="getEventByCode",
    summary="Look up event summary by 6-character join code",
)
def get_event_by_code(join_code: str, db: Session = Depends(get_db)) -> EventByCodeResponse:
    code = join_code.strip().upper()
    event = db.scalar(select(Event).where(Event.join_code == code, Event.deleted_at.is_(None)))
    if event is None:
        raise ApiError(404, "EVENT_NOT_FOUND", f"No event with join code {code!r}")
    return EventByCodeResponse(
        event_id=event.id,
        name=event.name,
        status=event.status,
        control_count=_control_count(db, event.id),
        rule_version=event.rule_version,
    )


@router.post(
    "/events/{id}/runs",
    response_model=JoinRunResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="joinEventRun",
    summary="Register a player run for a published event",
)
def join_event_run(
    id: int,
    payload: JoinRunRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> JoinRunResponse:
    settings: Settings = request.app.state.settings
    athlete = resolve_optional_athlete(request, db)
    entry_mode = "MEMBER" if athlete is not None else "LIGHTWEIGHT"
    athlete_id = athlete.id if athlete is not None else None
    # Member mode locks the stored player name to the athlete profile name.
    locked_name = athlete.name if athlete is not None else payload.player_name
    group_name_snapshot = athlete.group_name if athlete is not None else None

    # Capacity, uniqueness and replay checks share one short write transaction.
    with _write_transaction(db):
        event = _get_event(db, id)
        _require_published(event)

        # Idempotent replay is checked before capacity / uniqueness (TECH_PLAN §5.2)
        # and returns the original record with its original bib.
        existing = db.scalar(
            select(Run).where(Run.event_id == id, Run.join_request_id == payload.join_request_id)
        )
        if existing is not None:
            if existing.token_version != 1:
                raise ApiError(
                    409,
                    "TOKEN_REISSUED",
                    "This join request was superseded by a takeover code",
                )
            if existing.player_name != locked_name or existing.device_id != payload.device_id:
                raise ApiError(
                    409, "JOIN_CONFLICT", "Join request content does not match the original"
                )
            if existing.entry_mode != entry_mode or existing.athlete_id != athlete_id:
                raise ApiError(
                    409,
                    "JOIN_CONFLICT",
                    "Join request mode or athlete does not match the original",
                )
            token = derive_run_token(settings, id, existing.id, existing.token_version)
            if not hmac.compare_digest(token_digest(token), existing.token_hash):
                raise ApiError(
                    409, "JOIN_CONFLICT", "Stored run token is inconsistent, contact staff"
                )
            return JoinRunResponse(
                run_id=existing.id,
                run_token=token,
                n=_control_count(db, id),
                rule_version=event.rule_version,
                bib=existing.bib,
            )

        if _control_count(db, id) < 1:
            raise ApiError(409, "EVENT_NOT_READY", "Event has no published controls")

        occupied = int(
            db.scalar(select(func.count(Run.id)).where(Run.event_id == id, occupied_run_clause()))
            or 0
        )
        if occupied >= event.max_runners:
            raise ApiError(409, "EVENT_FULL", f"Event already has {occupied} runners")

        # The bib is derived inside the same write transaction that inserts the
        # row, so concurrent registrations cannot pick the same number.
        bib = _next_bib(list(db.scalars(select(Run.bib).where(Run.event_id == id)).all()))

        run = Run(
            event_id=id,
            player_name=locked_name,
            bib=bib,
            join_request_id=payload.join_request_id,
            device_id=payload.device_id,
            token_hash="pending",
            token_version=1,
            phase="REGISTERED",
            upload_state="NONE",
            athlete_id=athlete_id,
            entry_mode=entry_mode,
            group_name_snapshot=group_name_snapshot,
        )
        db.add(run)
        try:
            db.flush()
        except IntegrityError as exc:
            raise ApiError(409, "JOIN_CONFLICT", "Concurrent registration conflict, retry") from exc
        token = derive_run_token(settings, id, run.id, 1)
        run.token_hash = token_digest(token)
        _bump_state_version(db, id)
        db.commit()

    return JoinRunResponse(
        run_id=run.id, run_token=token, n=_control_count(db, id), rule_version=event.rule_version, bib=bib
    )


@router.post(
    "/runs/{id}/exit",
    response_model=RunActionResponse,
    operation_id="exitRun",
    summary="Exit a run explicitly: cancel an unstarted registration or abandon the run",
)
def exit_run(
    id: int,
    payload: ExitRunRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> RunActionResponse:
    """Apply the player's exit intent once; later calls replay the stored state.

    A change closes the run under the write lock, so it is ordered against the
    last photo upload and the background verification write-back. Once the
    event has ended the record is frozen and the caller only clears its device.
    """
    with _write_transaction(db):
        run = _get_run(db, id)
        _require_run_token(request, run)
        _require_published(_get_event(db, run.event_id))

        current = RunState(
            phase=run.phase,
            outcome=run.outcome,
            upload_state=run.upload_state,
            finish_type=run.finish_type,
            registration_cancelled_at=run.registration_cancelled_at,
        )
        now = utc_now_ms()
        updated, changed = apply_exit(
            current, payload.intent.value, now=now, started_boot_id=run.started_boot_id
        )
        if not changed:
            return _result_action(run)

        run.phase = updated.phase
        run.outcome = updated.outcome
        run.finish_type = updated.finish_type
        run.upload_state = updated.upload_state
        run.registration_cancelled_at = updated.registration_cancelled_at
        run.last_contact_at = now
        if updated.outcome == ABANDONED:
            run.duration_ms = None
            run.result_ready_at = run.result_ready_at or now
        _bump_state_version(db, run.event_id)
        db.commit()
        return _result_action(run)


@router.post(
    "/runs/{id}/start",
    response_model=StartRunResponse,
    operation_id="startRun",
    summary="Report player start snapshot",
)
def start_run(
    id: int,
    payload: StartRunRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> StartRunResponse:
    with _write_transaction(db):
        run = _get_run(db, id)
        _require_run_token(request, run)
        _require_published(_get_event(db, run.event_id))

        if run.phase == "REGISTERED":
            run.started_at_device = payload.started_at_device
            run.started_boot_id = payload.started_boot_id
            run.started_elapsed_ms = payload.started_elapsed_ms
            run.server_started_at = utc_now_ms()
            run.last_contact_at = run.server_started_at
            run.phase = "RUNNING"
            if run.entry_mode == "MEMBER" and run.track_status == "NONE":
                run.track_status = "RECORDING"
            _bump_state_version(db, run.event_id)
            db.commit()
            return StartRunResponse(
                rule_version=_get_event(db, run.event_id).rule_version,
                run_id=run.id,
                phase=run.phase,
                server_started_at=run.server_started_at,
            )

        # A receipt already froze the run: only an identical snapshot replays and
        # a late start report can never move the record back to RUNNING.
        if run.started_boot_id is not None and _start_snapshot_matches(run, payload):
            return StartRunResponse(
                rule_version=_get_event(db, run.event_id).rule_version,
                run_id=run.id,
                phase=run.phase,
                server_started_at=run.server_started_at or run.finish_received_at or utc_now_ms(),
            )

        raise ApiError(
            409,
            "START_CONFLICT",
            f"Cannot report start in phase {run.phase} with a different start snapshot",
        )


@router.post(
    "/runs/{id}/finish-intent",
    response_model=FinishIntentResponse,
    operation_id="submitFinishIntent",
    summary="Submit stop-clock receipt and freeze expected attempt manifest",
)
def submit_finish_intent(
    id: int,
    payload: FinishIntentRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> FinishIntentResponse:
    with _write_transaction(db):
        run = _get_run(db, id)
        _require_run_token(request, run)
        event = _get_event(db, run.event_id)
        _require_published(event)

        # A retried receipt must match every frozen field and replays the original
        # without touching the receipt time or bumping the state version again.
        if run.finish_received_at is not None:
            if not _receipt_base_matches(run, payload):
                raise ApiError(
                    409,
                    "FINISH_INTENT_CONFLICT",
                    "Finish receipt differs from the one already stored",
                )
            if run.entry_mode == "MEMBER" and not _seal_finish_manifest(
                db, run, list(payload.expected_segment_keys)
            ):
                raise ApiError(
                    409,
                    "FINISH_INTENT_CONFLICT",
                    "Expected segment keys differ from the sealed list",
                )
            db.commit()
            return _finish_response(db, run)

        if run.phase not in ("REGISTERED", "RUNNING"):
            raise ApiError(
                409, "FINISH_NOT_ALLOWED", f"Cannot submit finish receipt in phase {run.phase}"
            )

        if run.started_boot_id is not None and not _start_snapshot_matches(run, payload):
            raise ApiError(
                409,
                "START_SNAPSHOT_MISMATCH",
                "Receipt start snapshot does not match the reported start",
            )

        control_count = _control_count(db, event.id)
        if payload.type == FinishType.FINISHED and len(payload.expected_attempt_ids) < control_count:
            raise ApiError(
                422,
                "INCOMPLETE_MANIFEST",
                f"FINISHED manifest needs at least {control_count} attempt IDs",
            )

        now = utc_now_ms()
        if run.started_boot_id is None:
            # Offline start: the receipt backfills the start snapshot.
            run.started_at_device = payload.started_at_device
            run.started_boot_id = payload.started_boot_id
            run.started_elapsed_ms = payload.started_elapsed_ms
            run.server_started_at = now

        run.finished_at_device = payload.finished_at_device
        run.finished_boot_id = payload.finished_boot_id
        run.finished_elapsed_ms = payload.finished_elapsed_ms
        run.finish_type = payload.type.value
        run.expected_attempt_ids = list(payload.expected_attempt_ids)
        run.finish_received_at = now
        run.last_contact_at = now
        # Lightweight runs never store a track manifest or leave NONE.
        if run.entry_mode == "MEMBER" and not _seal_finish_manifest(
            db, run, list(payload.expected_segment_keys)
        ):
            raise ApiError(
                409,
                "FINISH_INTENT_CONFLICT",
                "Expected segment keys differ from the sealed list",
            )

        if payload.type == FinishType.ABANDONED and not payload.expected_attempt_ids:
            # Zero-photo abandonment scores synchronously in the receipt transaction.
            run.phase = "SUBMITTED"
            run.upload_state = "READY"
            run.outcome = "ABANDONED"
            run.duration_ms = None
            run.result_ready_at = now
            run.result_detail = {
                "finish_type": "ABANDONED",
                "expected_count": 0,
                "uploaded_count": 0,
                "controls": [],
            }
        else:
            run.phase = "FINISHING"
            run.upload_state = "FINISHING"

        _bump_state_version(db, run.event_id)
        db.commit()
        return _finish_response(db, run)


# ---------------------------------------------------------------------------
# Attempt upload (idempotent, atomic on-disk commit)
# ---------------------------------------------------------------------------


def _upload_lock(run_id: int) -> threading.Lock:
    return _UPLOAD_LOCKS[run_id % len(_UPLOAD_LOCKS)]


_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def _sniff_image_extension(data: bytes) -> str:
    """Derive the object-key extension from the bytes, never from the request.

    A retried upload that renames the file or changes its Content-Type still maps
    to the same object key, so a crashed upload can never leave two objects for
    one attempt.
    """

    if data.startswith(_PNG_MAGIC):
        return "png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return "jpg"


def _attempt_metadata_matches(
    attempt: PunchAttempt,
    *,
    seq: int,
    attempt_seq: int,
    captured_at_device: int,
    captured_boot_id: str,
    captured_elapsed_ms: int,
    lng: float | None,
    lat: float | None,
    accuracy: float | None,
    gps_fix_age_ms: int | None,
    gps_provider: str | None,
) -> bool:
    return (
        attempt.seq == seq
        and attempt.attempt_seq == attempt_seq
        and attempt.captured_at_device == captured_at_device
        and attempt.captured_boot_id == captured_boot_id
        and attempt.captured_elapsed_ms == captured_elapsed_ms
        and attempt.lng_wgs84 == lng
        and attempt.lat_wgs84 == lat
        and attempt.accuracy_m == accuracy
        and attempt.gps_fix_age_ms == gps_fix_age_ms
        and attempt.gps_provider == gps_provider
    )


@router.put(
    "/runs/{id}/attempts/{client_attempt_id}",
    response_model=UploadAttemptResponse,
    operation_id="uploadPunchAttempt",
    summary="Upload a punch attempt photo and metadata idempotently",
)
def upload_punch_attempt(
    id: int,
    client_attempt_id: Annotated[AttemptId, PathParam()],
    request: Request,
    seq: int = Form(...),
    attempt_seq: int = Form(...),
    captured_at_device: int = Form(...),
    captured_boot_id: str = Form(...),
    captured_elapsed_ms: int = Form(...),
    lng: float | None = Form(default=None),
    lat: float | None = Form(default=None),
    accuracy: float | None = Form(default=None),
    gps_fix_age_ms: int | None = Form(default=None),
    gps_provider: str | None = Form(default=None),
    photo: UploadFile = File(...),
    db: Session = Depends(get_db),
) -> UploadAttemptResponse:
    # A synchronous handler keeps file and DB work in the threadpool, so the
    # in-process upload lock is never held across a suspension point.
    settings: Settings = request.app.state.settings
    storage = LocalDiskStorage(settings.data_dir)

    data = photo.file.read()
    if not data:
        raise ApiError(422, "EMPTY_PHOTO", "Uploaded photo is empty")

    with _upload_lock(id):
        run = _get_run(db, id)
        _require_run_token(request, run)
        event = _get_event(db, run.event_id)
        _require_published(event)

        if run.finish_type is None or run.expected_attempt_ids is None:
            raise ApiError(409, "FINISH_NOT_RECEIVED", "Finish receipt must be stored before uploads")
        expected = list(run.expected_attempt_ids)
        if client_attempt_id not in expected:
            raise ApiError(409, "ATTEMPT_NOT_IN_MANIFEST", "Attempt ID is not in the frozen manifest")

        existing = db.scalar(
            select(PunchAttempt).where(
                PunchAttempt.run_id == id,
                PunchAttempt.client_attempt_id == client_attempt_id,
            )
        )
        if existing is not None:
            staged = storage.write_temp_bytes(data, prefix="attempt")
            try:
                identical = existing.content_sha256 == staged.sha256 and _attempt_metadata_matches(
                    existing,
                    seq=seq,
                    attempt_seq=attempt_seq,
                    captured_at_device=captured_at_device,
                    captured_boot_id=captured_boot_id,
                    captured_elapsed_ms=captured_elapsed_ms,
                    lng=lng,
                    lat=lat,
                    accuracy=accuracy,
                    gps_fix_age_ms=gps_fix_age_ms,
                    gps_provider=gps_provider,
                )
            finally:
                storage.discard_temp(staged)
            if not identical:
                raise ApiError(
                    409,
                    "ATTEMPT_CONFLICT",
                    "Attempt already exists with different content or metadata",
                )
            uploaded = _uploaded_ids(db, id)
            return UploadAttemptResponse(
                run_id=id,
                attempt_id=existing.id,
                client_attempt_id=existing.client_attempt_id,
                seq=existing.seq,
                attempt_seq=existing.attempt_seq,
                content_sha256=existing.content_sha256,
                upload_state=run.upload_state,
                missing=_missing_ids(run, uploaded),
                deduplicated=True,
            )

        if run.phase != "FINISHING":
            raise ApiError(409, "FINISH_NOT_OPEN", f"Cannot accept first upload in phase {run.phase}")

        # Commit the photo first, then re-check everything under the write lock:
        # an upload that arrives after the event ended must leave no object and
        # no attempt row behind.
        staged = storage.write_temp_bytes(data, prefix="attempt")
        key = attempt_photo_object_key(
            event.id, run.id, client_attempt_id, _sniff_image_extension(data)
        )
        created_object = False
        all_received = False
        try:
            try:
                storage.commit_temp(staged, key, overwrite=False)
                created_object = True
            except FileExistsError as exc:
                # A crash may have committed the file before the DB row. Reuse only
                # identical bytes; never overwrite an existing original.
                storage.discard_temp(staged)
                try:
                    on_disk = storage.read_bytes(key)
                except (FileNotFoundError, InvalidObjectKeyError):
                    on_disk = None
                if on_disk is None or hashlib.sha256(on_disk).hexdigest() != staged.sha256:
                    raise ApiError(
                        409, "ATTEMPT_CONFLICT", "Stored object already exists with different content"
                    ) from exc

            with _write_transaction(db):
                try:
                    run = _get_run(db, id)
                    _require_run_token(request, run)
                    event = _get_event(db, run.event_id)
                    _require_published(event)
                    if run.finish_type is None or run.expected_attempt_ids is None:
                        raise ApiError(
                            409, "FINISH_NOT_RECEIVED", "Finish receipt must be stored before uploads"
                        )
                    expected = list(run.expected_attempt_ids)
                    if client_attempt_id not in expected:
                        raise ApiError(
                            409, "ATTEMPT_NOT_IN_MANIFEST", "Attempt ID is not in the frozen manifest"
                        )
                    if run.phase != "FINISHING":
                        raise ApiError(
                            409, "FINISH_NOT_OPEN", f"Cannot accept first upload in phase {run.phase}"
                        )

                    # Another process may have committed this attempt while the object
                    # was being written. Its row references this shared object key, so
                    # keep the object and replay the stored row instead of deleting it.
                    existing = db.scalar(
                        select(PunchAttempt).where(
                            PunchAttempt.run_id == id,
                            PunchAttempt.client_attempt_id == client_attempt_id,
                        )
                    )
                    if existing is not None:
                        if (
                            existing.content_sha256 != staged.sha256
                            or not _attempt_metadata_matches(
                                existing,
                                seq=seq,
                                attempt_seq=attempt_seq,
                                captured_at_device=captured_at_device,
                                captured_boot_id=captured_boot_id,
                                captured_elapsed_ms=captured_elapsed_ms,
                                lng=lng,
                                lat=lat,
                                accuracy=accuracy,
                                gps_fix_age_ms=gps_fix_age_ms,
                                gps_provider=gps_provider,
                            )
                        ):
                            raise ApiError(
                                409,
                                "ATTEMPT_CONFLICT",
                                "Attempt already exists with different content or metadata",
                            )
                        replay = UploadAttemptResponse(
                            run_id=id,
                            attempt_id=existing.id,
                            client_attempt_id=existing.client_attempt_id,
                            seq=existing.seq,
                            attempt_seq=existing.attempt_seq,
                            content_sha256=existing.content_sha256,
                            upload_state=run.upload_state,
                            missing=_missing_ids(run, _uploaded_ids(db, id)),
                            deduplicated=True,
                        )
                        created_object = False
                        db.rollback()
                        return replay

                    controls = {checkpoint.seq: checkpoint for checkpoint in _control_rows(db, event.id)}
                    control = controls.get(seq)
                    if control is None:
                        raise ApiError(422, "INVALID_SEQ", f"seq {seq} is not a control of this event")
                    if attempt_seq < 1:
                        raise ApiError(422, "INVALID_ATTEMPT_SEQ", "attempt_seq must be >= 1")
                    if (
                        db.scalar(
                            select(PunchAttempt.id).where(
                                PunchAttempt.run_id == id, PunchAttempt.attempt_seq == attempt_seq
                            )
                        )
                        is not None
                    ):
                        raise ApiError(
                            409, "ATTEMPT_SEQ_CONFLICT", "attempt_seq already used for this run"
                        )

                    gps_pass = False
                    lng_gcj02: float | None = None
                    lat_gcj02: float | None = None
                    distance_m: float | None = None
                    if lng is not None and lat is not None:
                        lng_gcj02, lat_gcj02 = wgs84_to_gcj02(lng, lat)
                        distance_m = distance_wgs84_to_gcj02_m(
                            (lng, lat), (control.lng_gcj02, control.lat_gcj02)
                        )
                        gps_pass = distance_m <= event.gps_radius_m

                    attempt = PunchAttempt(
                        run_id=id,
                        client_attempt_id=client_attempt_id,
                        seq=seq,
                        attempt_seq=attempt_seq,
                        captured_at_device=captured_at_device,
                        captured_boot_id=captured_boot_id,
                        captured_elapsed_ms=captured_elapsed_ms,
                        lng_wgs84=lng,
                        lat_wgs84=lat,
                        accuracy_m=accuracy,
                        gps_fix_age_ms=gps_fix_age_ms,
                        gps_provider=gps_provider,
                        lng_gcj02=lng_gcj02,
                        lat_gcj02=lat_gcj02,
                        distance_m=distance_m,
                        gps_pass=gps_pass,
                        photo_path=key,
                        content_sha256=staged.sha256,
                        ocr_status="SKIPPED_GPS_PASS" if gps_pass else "PENDING",
                        ocr_pass=False,
                    )
                    db.add(attempt)
                    try:
                        db.flush()
                    except IntegrityError as exc:
                        raise ApiError(
                            409, "ATTEMPT_CONFLICT", "Concurrent attempt conflict, retry"
                        ) from exc

                    uploaded = _uploaded_ids(db, id)
                    all_received = set(expected) <= uploaded
                    run.upload_state = "VERIFYING" if all_received else "UPLOADING"
                    run.last_contact_at = utc_now_ms()
                    _bump_state_version(db, run.event_id)
                    db.commit()
                except BaseException:
                    # Delete the object this request created while the write lock is
                    # still held, so no concurrent writer can adopt it after rollback.
                    if created_object:
                        storage.delete(key)
                    raise
        finally:
            storage.discard_temp(staged)

        if all_received:
            queue_run_verification(id)

        return UploadAttemptResponse(
            run_id=id,
            attempt_id=attempt.id,
            client_attempt_id=attempt.client_attempt_id,
            seq=attempt.seq,
            attempt_seq=attempt.attempt_seq,
            content_sha256=attempt.content_sha256,
            upload_state=run.upload_state,
            missing=_missing_ids(run, _uploaded_ids(db, id)),
            deduplicated=False,
        )


# ---------------------------------------------------------------------------
# Result, confirm, appeal
# ---------------------------------------------------------------------------


@router.get(
    "/runs/{id}/result",
    response_model=RunResultResponse,
    operation_id="getRunResult",
    summary="Get player run progress, scoring result, and per-control comparison",
)
def get_run_result(
    id: int, request: Request, db: Session = Depends(get_db)
) -> RunResultResponse:
    run = _get_run(db, id)
    _require_run_token(request, run)
    expected = list(run.expected_attempt_ids or [])
    uploaded = _uploaded_ids(db, id)

    controls: list[ControlResultItem] = []
    detail = run.result_detail if isinstance(run.result_detail, dict) else {}
    for raw in detail.get("controls") or []:
        try:
            controls.append(ControlResultItem.model_validate(raw))
        except ValidationError:
            logger.warning("Ignoring malformed result_detail control for run %s", id)
    if not run.result_ready_at:
        controls = []

    # Pending or finally rejected clock reviews never expose an unapproved rank time.
    hide_duration = run.clock_review_state in ("PENDING", "REJECTED")
    duration_ms = None if hide_duration else run.duration_ms
    approved_duration_ms = (
        run.approved_duration_ms if run.clock_review_state == "APPROVED" else None
    )

    return RunResultResponse(
        rule_version=_get_event(db, run.event_id).rule_version,
        run_id=run.id,
        event_id=run.event_id,
        player_name=run.player_name,
        bib=run.bib,
        phase=run.phase,
        upload_state=run.upload_state,
        finish_type=run.finish_type,
        outcome=run.outcome if run.result_ready_at else None,
        appeal_state=run.appeal_state,
        appeal_reason=run.appeal_reason,
        resolve_note=run.resolve_note,
        clock_anomaly=run.clock_anomaly,
        clock_review_state=run.clock_review_state,
        clock_review_note=run.clock_review_note,
        duration_ms=duration_ms,
        approved_duration_ms=approved_duration_ms,
        result_ready_at=run.result_ready_at,
        incomplete_upload_reason=run.incomplete_upload_reason,
        missing=_missing_ids(run, uploaded),
        uploaded_count=len([attempt_id for attempt_id in expected if attempt_id in uploaded]),
        expected_count=len(expected),
        controls=controls,
    )


@router.post(
    "/runs/{id}/confirm",
    response_model=RunActionResponse,
    operation_id="confirmRunResult",
    summary="Confirm scored run result (irreversible)",
)
def confirm_run_result(
    id: int, request: Request, db: Session = Depends(get_db)
) -> RunActionResponse:
    with _write_transaction(db):
        run = _get_run(db, id)
        _require_run_token(request, run)
        event = _get_event(db, run.event_id)

        if run.phase == "CLOSED" and run.appeal_state == "CONFIRMED":
            return _result_action(run)

        if event.status == "ENDED":
            raise ApiError(410, "EVENT_ENDED", "Event has ended; confirmation is frozen")

        if run.clock_review_state == "PENDING":
            raise ApiError(409, "CLOCK_REVIEW_PENDING", "Wait for the administrator clock review")

        state = RunState(
            phase=run.phase,
            outcome=run.outcome,
            appeal_state=run.appeal_state,
            clock_review_state=run.clock_review_state,
        )
        if not can_confirm(state):
            raise ApiError(409, "CONFIRM_CONFLICT", f"Cannot confirm in phase {run.phase}")

        run.phase = "CLOSED"
        run.appeal_state = "CONFIRMED"
        _bump_state_version(db, run.event_id)
        db.commit()
        return _result_action(run)


@router.post(
    "/runs/{id}/appeal",
    response_model=RunActionResponse,
    operation_id="submitRunAppeal",
    summary="Submit appeal for an INVALID normal-scored run",
)
def submit_run_appeal(
    id: int,
    payload: SubmitAppealRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> RunActionResponse:
    with _write_transaction(db):
        run = _get_run(db, id)
        _require_run_token(request, run)
        event = _get_event(db, run.event_id)

        reason = payload.reason.strip()
        if run.appeal_state == "APPEALED" and run.appeal_reason == reason:
            return _result_action(run)

        if event.status == "ENDED":
            raise ApiError(410, "EVENT_ENDED", "Event has ended; appeals are locked")

        state = RunState(
            phase=run.phase,
            outcome=run.outcome,
            appeal_state=run.appeal_state,
            clock_review_state=run.clock_review_state,
        )
        if not can_appeal(state):
            raise ApiError(
                409,
                "APPEAL_NOT_ALLOWED",
                f"Cannot appeal in phase {run.phase} outcome={run.outcome} "
                f"clock={run.clock_review_state}",
            )

        run.appeal_state = "APPEALED"
        run.appeal_reason = reason
        _bump_state_version(db, run.event_id)
        db.commit()
        return _result_action(run)


# ---------------------------------------------------------------------------
# Background verification / OCR dispatcher and startup recovery
# ---------------------------------------------------------------------------


def _recognize_control_code(image_path: str | Path, expected_code: str) -> OCRResult:
    """Resolve through this module so ``player.recognize_control_code`` patches still apply."""

    return recognize_control_code(image_path, expected_code)


def start_background_verifier(settings: Settings) -> None:
    """Start the bounded dispatcher once per process (FastAPI lifespan)."""

    verification.start_background_verifier(settings, recognizer=_recognize_control_code)
