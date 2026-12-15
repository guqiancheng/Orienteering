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
import queue
import re
import threading
from collections.abc import Iterator
from contextlib import contextmanager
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
from sqlalchemy import and_, func, or_, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement

from app.api.errors import ApiError, COMMON_ERROR_RESPONSES
from app.config import Settings
from app.db import create_db_engine, create_session_factory, get_db, utc_now_ms
from app.domain.geo import distance_wgs84_to_gcj02_m, wgs84_to_gcj02
from app.domain.scoring import Attempt as ScoringAttempt
from app.domain.scoring import ClockPoint, ScoreResult, score_run
from app.domain.state import ABANDONED, RunState, apply_exit, can_appeal, can_confirm
from app.models import Checkpoint, Event, PunchAttempt, Run
from app.schemas import (
    AttemptId,
    AttemptSummary,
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
from app.services.ocr import OCRResult, recognize_control_code
from app.services.storage import (
    InvalidObjectKeyError,
    LocalDiskStorage,
    attempt_photo_object_key,
)

logger = logging.getLogger(__name__)

#: Player handlers replace their M1-1 placeholders, so 501 is no longer documented.
PLAYER_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}

router = APIRouter(tags=["player"], responses=PLAYER_ERROR_RESPONSES)

#: A record counts as active for takeover while the player may still work on it.
_ACTIVE_PHASES: tuple[str, ...] = ("REGISTERED", "RUNNING", "FINISHING", "SUBMITTED")

#: Phases that occupy one ``max_runners`` seat. Scored (SUBMITTED) and every
#: CLOSED record (waiting-list cancellation, abandonment, force-end) free it.
_OCCUPYING_PHASES: tuple[str, ...] = ("REGISTERED", "RUNNING", "FINISHING")

#: Only an ASCII digit run is a legacy sequence number; ``A01``/``12A``/``1e3``
#: are left alone and never parsed.
_NUMERIC_BIB = re.compile(r"[0-9]+")


def occupied_run_clause() -> ColumnElement[bool]:
    """Seats currently taken: an occupying phase, or a verification in flight.

    SUBMITTED results and every CLOSED record (waiting-list cancellation,
    abandonment, force-end) never occupy a seat, even if a stale upload state
    still says VERIFYING.
    """

    return or_(
        Run.phase.in_(_OCCUPYING_PHASES),
        and_(Run.upload_state == "VERIFYING", Run.phase.notin_(("SUBMITTED", "CLOSED"))),
    )


def is_occupied(*, phase: str, upload_state: str) -> bool:
    """Python mirror of :func:`occupied_run_clause` for loaded rows."""

    return phase in _OCCUPYING_PHASES or (
        upload_state == "VERIFYING" and phase not in ("SUBMITTED", "CLOSED")
    )


def _next_bib(bibs: list[str]) -> str:
    """Next sequential bib: max of the strictly numeric bibs + 1, at least 3 digits."""

    numeric = [int(bib) for bib in bibs if _NUMERIC_BIB.fullmatch(bib)]
    return f"{(max(numeric) + 1) if numeric else 1:03d}"

#: Bounded dispatcher capacity; overflow stays persisted and is retried by the sweep.
_VERIFY_QUEUE_SIZE = 64
_SWEEP_INTERVAL_SECONDS = 2.0
_WORKER_POLL_SECONDS = 0.2
_TEMP_FILE_MIN_AGE_SECONDS = 60.0

#: Serialize same-run uploads inside one process (cross-process races still hit
#: the DB unique constraints and the storage's overwrite=False guard).
_UPLOAD_LOCKS = tuple(threading.Lock() for _ in range(64))


# ---------------------------------------------------------------------------
# Token derivation and small helpers
# ---------------------------------------------------------------------------


def derive_run_token(
    settings: Settings,
    event_id: int,
    run_id: int,
    token_version: int,
) -> str:
    """Deterministic player bearer token (TECH_PLAN §2.3)."""

    message = f"run:{event_id}:{run_id}:{token_version}".encode("utf-8")
    return hmac.new(settings.app_secret_key.encode("utf-8"), message, hashlib.sha256).hexdigest()


def token_digest(token: str) -> str:
    """Digest persisted in ``Run.token_hash``; the raw token is never stored.

    Rotation is the M4-1 takeover contract: bump ``token_version``, derive the
    new token from the bumped version, and store its digest here. Every other
    digest then fails authentication, and the superseded join request keeps
    answering ``409 TOKEN_REISSUED``.
    """

    return hashlib.sha256(token.encode("utf-8")).hexdigest()


@contextmanager
def _write_transaction(db: Session) -> Iterator[None]:
    """Run read-then-write checks inside one serialized short write transaction.

    SQLite only emits ``BEGIN`` before DML, so a preceding SELECT leaves the
    connection in autocommit and two writers can both pass capacity, receipt,
    or PUBLISHED checks on stale reads. ``BEGIN IMMEDIATE`` takes the reserved
    write lock up front (waiting up to ``busy_timeout``), and ``expire_all``
    forces the following reads to come from the database after that lock is
    held, so the checks and the write commit atomically.
    """

    if db.get_bind().dialect.name == "sqlite":
        db.execute(text("BEGIN IMMEDIATE"))
    db.expire_all()
    try:
        yield
    except BaseException:
        db.rollback()
        raise
    finally:
        # Replay paths return without committing; release the write lock now
        # instead of holding it until the request session closes.
        if db.in_transaction():
            db.rollback()


def _get_run(db: Session, run_id: int) -> Run:
    run = db.get(Run, run_id)
    if run is None:
        raise ApiError(404, "RUN_NOT_FOUND", f"Run {run_id} not found")
    return run


def _get_event(db: Session, event_id: int) -> Event:
    event = db.get(Event, event_id)
    if event is None:
        raise ApiError(404, "EVENT_NOT_FOUND", f"Event {event_id} not found")
    return event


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


def _bump_state_version(db: Session, event_id: int) -> None:
    db.execute(
        update(Event)
        .where(Event.id == event_id)
        .values(state_version=Event.state_version + 1)
        .execution_options(synchronize_session=False)
    )


def _control_rows(db: Session, event_id: int) -> list[Checkpoint]:
    return list(
        db.scalars(
            select(Checkpoint)
            .where(Checkpoint.event_id == event_id, Checkpoint.kind == "CONTROL")
            .order_by(Checkpoint.seq)
        ).all()
    )


def _control_count(db: Session, event_id: int) -> int:
    return int(
        db.scalar(
            select(func.count(Checkpoint.id)).where(
                Checkpoint.event_id == event_id, Checkpoint.kind == "CONTROL"
            )
        )
        or 0
    )


def _uploaded_ids(db: Session, run_id: int) -> set[str]:
    return set(
        db.scalars(select(PunchAttempt.client_attempt_id).where(PunchAttempt.run_id == run_id)).all()
    )


def _missing_ids(run: Run, uploaded: set[str]) -> list[str]:
    expected = run.expected_attempt_ids or []
    return [attempt_id for attempt_id in expected if attempt_id not in uploaded]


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


def _receipt_matches(run: Run, payload: FinishIntentRequest) -> bool:
    stored = run.expected_attempt_ids
    if run.finish_type != payload.type or stored is None:
        return False
    if len(stored) != len(payload.expected_attempt_ids) or set(stored) != set(
        payload.expected_attempt_ids
    ):
        return False
    return _start_snapshot_matches(run, payload) and _finish_snapshot_matches(run, payload)


def _finish_response(db: Session, run: Run) -> FinishIntentResponse:
    return FinishIntentResponse(
        run_id=run.id,
        phase=run.phase,
        finish_type=run.finish_type or FinishType.FINISHED,
        finish_received_at=run.finish_received_at or utc_now_ms(),
        upload_state=run.upload_state,
        missing=_missing_ids(run, _uploaded_ids(db, run.id)),
        outcome=run.outcome if run.upload_state == "READY" else None,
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
    event = db.scalar(select(Event).where(Event.join_code == code))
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
            if existing.player_name != payload.player_name or existing.device_id != payload.device_id:
                raise ApiError(
                    409, "JOIN_CONFLICT", "Join request content does not match the original"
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
            player_name=payload.player_name,
            bib=bib,
            join_request_id=payload.join_request_id,
            device_id=payload.device_id,
            token_hash="pending",
            token_version=1,
            phase="REGISTERED",
            upload_state="NONE",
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
            if not _receipt_matches(run, payload):
                raise ApiError(
                    409,
                    "FINISH_INTENT_CONFLICT",
                    "Finish receipt differs from the one already stored",
                )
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

            if db.get_bind().dialect.name == "sqlite":
                db.execute(text("BEGIN IMMEDIATE"))
            db.expire_all()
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
                db.rollback()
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


def _attempt_summary(attempt: PunchAttempt) -> AttemptSummary:
    return AttemptSummary(
        attempt_id=attempt.id,
        client_attempt_id=attempt.client_attempt_id,
        seq=attempt.seq,
        attempt_seq=attempt.attempt_seq,
        captured_at_device=attempt.captured_at_device,
        captured_boot_id=attempt.captured_boot_id,
        captured_elapsed_ms=attempt.captured_elapsed_ms,
        distance_m=attempt.distance_m,
        gps_pass=attempt.gps_pass,
        ocr_status=attempt.ocr_status,
        ocr_code=attempt.ocr_code,
        ocr_pass=attempt.ocr_pass,
        photo_url=f"/api/v1/runs/{attempt.run_id}/attempts/{attempt.id}/photo",
    )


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


def _status_text(attempt: ScoringAttempt | None) -> str | None:
    if attempt is None:
        return None
    if attempt.gps_pass:
        return "GPS 已通过，未执行 OCR"
    if attempt.ocr_pass:
        return "OCR 识别通过"
    return None


def _build_result_detail(
    score: ScoreResult,
    attempts_by_id: dict[int, PunchAttempt],
    codes: dict[int, str | None],
    *,
    expected_count: int,
    uploaded_count: int,
    finish_type: str,
) -> dict[str, Any]:
    controls: list[dict[str, Any]] = []
    for control in score.controls:
        first = attempts_by_id.get(int(control.first.attempt_id)) if control.first else None
        adopted = (
            attempts_by_id.get(int(control.adopted.attempt_id)) if control.adopted else None
        )
        latest = attempts_by_id.get(int(control.latest.attempt_id)) if control.latest else None
        item = ControlResultItem(
            seq=control.seq,
            first_attempt=_attempt_summary(first) if first else None,
            expected_code=codes.get(control.seq),
            passed=control.passed,
            failure_reason=control.failure_reason,
            adopted_attempt=_attempt_summary(adopted) if adopted else None,
            latest_attempt=_attempt_summary(latest) if latest else None,
            status_text=_status_text(control.adopted),
        )
        controls.append(item.model_dump(mode="json"))
    return {
        "finish_type": finish_type,
        "expected_count": expected_count,
        "uploaded_count": uploaded_count,
        "controls": controls,
    }


class _BackgroundVerifier:
    """Single-worker bounded dispatcher plus a periodic persistence sweep."""

    def __init__(self, settings: Settings) -> None:
        self._storage = LocalDiskStorage(settings.data_dir)
        self._engine = create_db_engine(settings.database_url)
        self._session_factory = create_session_factory(self._engine)
        self._queue: queue.Queue[tuple[str, int] | None] = queue.Queue(maxsize=_VERIFY_QUEUE_SIZE)
        self._pending: set[tuple[str, int]] = set()
        self._lock = threading.Lock()
        self._stopped = threading.Event()
        self._worker = threading.Thread(
            target=self._run_worker, name="orienteering-verifier", daemon=True
        )
        self._sweeper = threading.Thread(
            target=self._run_sweeper, name="orienteering-sweeper", daemon=True
        )

    def start(self) -> None:
        self._worker.start()
        self._sweeper.start()

    def stop(self) -> None:
        self._stopped.set()
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            # The worker also polls the stop event, so a full queue cannot strand it.
            pass
        self._worker.join(timeout=2.0)
        self._sweeper.join(timeout=2.0)
        self._engine.dispose()

    def submit(self, kind: str, target_id: int) -> bool:
        key = (kind, target_id)
        with self._lock:
            if key in self._pending:
                return False
            try:
                self._queue.put_nowait(key)
            except queue.Full:
                # Capacity is full: leave the persisted PENDING/VERIFYING state
                # for the next sweep instead of dropping the work.
                return False
            self._pending.add(key)
        return True

    def _run_worker(self) -> None:
        # Poll with a timeout so shutdown never depends on a queue slot being
        # free for the exit sentinel; persisted work stays for the next recovery.
        while not self._stopped.is_set():
            try:
                item = self._queue.get(timeout=_WORKER_POLL_SECONDS)
            except queue.Empty:
                continue
            if item is None:
                return
            try:
                if item[0] == "verify":
                    self._verify_run(item[1])
                else:
                    self._ocr_attempt(item[1])
            except Exception:
                logger.exception("Background %s job failed for %s", item[0], item[1])
            finally:
                with self._lock:
                    self._pending.discard(item)

    def _run_sweeper(self) -> None:
        while not self._stopped.wait(_SWEEP_INTERVAL_SECONDS):
            try:
                self.sweep_once()
            except Exception:
                logger.exception("Background verification sweep failed")

    def sweep_once(self) -> None:
        session = self._session_factory()
        try:
            run_ids = session.scalars(
                select(Run.id)
                .join(Event, Event.id == Run.event_id)
                .where(
                    Run.upload_state == "VERIFYING",
                    Run.phase == "FINISHING",
                    Event.status == "PUBLISHED",
                )
            ).all()
            for run_id in run_ids:
                self.submit("verify", int(run_id))
            attempt_ids = session.scalars(
                select(PunchAttempt.id)
                .join(Run, Run.id == PunchAttempt.run_id)
                .join(Event, Event.id == Run.event_id)
                .where(
                    PunchAttempt.ocr_status == "PENDING",
                    Run.upload_state == "READY",
                    Run.phase != "CLOSED",
                    Event.status == "PUBLISHED",
                )
            ).all()
            for attempt_id in attempt_ids:
                self.submit("ocr", int(attempt_id))
        finally:
            session.close()

    def recover(self) -> None:
        """Clean orphans and resume unfinished verification / arbitration OCR."""
        session = self._session_factory()
        try:
            referenced = set(session.scalars(select(PunchAttempt.photo_path)).all())
        finally:
            session.close()
        self._storage.cleanup_orphan_temps(max_age_seconds=_TEMP_FILE_MIN_AGE_SECONDS)
        self._storage.cleanup_unreferenced(
            referenced_keys=referenced,
            prefixes=("media/",),
            min_age_seconds=_TEMP_FILE_MIN_AGE_SECONDS,
        )
        self.sweep_once()

    def _run_ocr(self, attempt: PunchAttempt, code: str | None) -> tuple[str, str | None, Any]:
        if code is None:
            return "FAILED", None, None
        try:
            result: OCRResult = recognize_control_code(
                self._storage.resolve_existing_path(attempt.photo_path), code
            )
        except FileNotFoundError:
            logger.warning("Attempt photo missing for attempt %s", attempt.id)
            return "FAILED", None, None
        except Exception:
            logger.exception("OCR execution failed for attempt %s", attempt.id)
            return "FAILED", None, None
        return "DONE", result.ocr_code, result.ocr_raw

    def _verify_run(self, run_id: int) -> None:
        session = self._session_factory()
        try:
            run = session.get(Run, run_id)
            if run is None:
                return
            event = session.get(Event, run.event_id)
            if event is None or event.status != "PUBLISHED":
                return
            # A run closed by exit never reopens: verification only applies to a
            # run still in FINISHING with its verification in flight.
            if (
                run.phase != "FINISHING"
                or run.upload_state != "VERIFYING"
                or run.finish_type is None
            ):
                return
            if run.started_boot_id is None or run.finished_boot_id is None:
                return

            codes = {
                checkpoint.seq: checkpoint.code for checkpoint in _control_rows(session, run.event_id)
            }

            # Inference runs outside the SQLite write transaction.
            pending = list(
                session.scalars(
                    select(PunchAttempt)
                    .where(PunchAttempt.run_id == run_id, PunchAttempt.ocr_status == "PENDING")
                    .order_by(PunchAttempt.attempt_seq)
                ).all()
            )
            ocr_results: dict[int, tuple[str, str | None, Any]] = {
                attempt.id: self._run_ocr(attempt, codes.get(attempt.seq)) for attempt in pending
            }

            # Write-back re-reads the event, run and attempts after the lock is held,
            # so a race with event end keeps the original score and evidence.
            with _write_transaction(session):
                run = session.get(Run, run_id)
                if run is None:
                    return
                event_status = session.scalar(
                    select(Event.status).where(Event.id == run.event_id)
                )
                if event_status != "PUBLISHED":
                    return
                if (
                    run.phase != "FINISHING"
                    or run.upload_state != "VERIFYING"
                    or run.finish_type is None
                ):
                    # Closed by exit before the write-back: drop the result.
                    return
                if run.started_boot_id is None or run.finished_boot_id is None:
                    return

                expected = list(run.expected_attempt_ids or [])
                attempts = list(
                    session.scalars(
                        select(PunchAttempt)
                        .where(PunchAttempt.run_id == run_id)
                        .order_by(PunchAttempt.attempt_seq)
                    ).all()
                )
                if not set(expected) <= {attempt.client_attempt_id for attempt in attempts}:
                    # Not actually complete; fall back to uploading and wait for the retry.
                    run.upload_state = "UPLOADING"
                    _bump_state_version(session, run.event_id)
                    session.commit()
                    return

                for attempt in attempts:
                    update_result = ocr_results.get(attempt.id)
                    if update_result is None or attempt.ocr_status != "PENDING":
                        continue
                    ocr_status, ocr_code, ocr_raw = update_result
                    attempt.ocr_status = ocr_status
                    attempt.ocr_code = ocr_code
                    attempt.ocr_raw = ocr_raw
                    attempt.ocr_pass = ocr_code is not None

                scoring_attempts = [
                    ScoringAttempt(
                        attempt_id=str(attempt.id),
                        seq=attempt.seq,
                        attempt_seq=attempt.attempt_seq,
                        captured_boot_id=attempt.captured_boot_id,
                        captured_elapsed_ms=attempt.captured_elapsed_ms,
                        gps_pass=attempt.gps_pass,
                        ocr_pass=attempt.ocr_pass,
                        captured_at_device=attempt.captured_at_device,
                    )
                    for attempt in attempts
                ]
                score = score_run(
                    n=len(codes),
                    started=ClockPoint(run.started_boot_id, run.started_elapsed_ms or 0),
                    finished=ClockPoint(run.finished_boot_id, run.finished_elapsed_ms or 0),
                    attempts=scoring_attempts,
                    finish_type=run.finish_type,
                    rule_version=session.get(Event, run.event_id).rule_version,
                )

                now = utc_now_ms()
                run.outcome = score.outcome
                run.duration_ms = score.duration_ms
                run.clock_anomaly = score.clock_anomaly
                run.phase = "SUBMITTED"
                run.upload_state = "READY"
                run.result_ready_at = run.result_ready_at or now
                run.last_contact_at = now
                run.result_detail = _build_result_detail(
                    score,
                    {attempt.id: attempt for attempt in attempts},
                    codes,
                    expected_count=len(expected),
                    uploaded_count=len({attempt.client_attempt_id for attempt in attempts}),
                    finish_type=run.finish_type,
                )
                if score.outcome == "VALID" and score.clock_anomaly:
                    run.clock_review_state = "PENDING"
                _bump_state_version(session, run.event_id)
                session.commit()
        except Exception:
            session.rollback()
            logger.exception("Run verification failed for run %s", run_id)
        finally:
            session.close()

    def _ocr_attempt(self, attempt_id: int) -> None:
        session = self._session_factory()
        try:
            attempt = session.get(PunchAttempt, attempt_id)
            if attempt is None:
                return
            run = session.get(Run, attempt.run_id)
            if run is None:
                return
            event = session.get(Event, run.event_id)
            if event is None or event.status != "PUBLISHED":
                return
            # A record closed by exit keeps its stored evidence untouched.
            if run.phase == "CLOSED":
                return
            if run.upload_state != "READY" or attempt.ocr_status != "PENDING":
                return

            code = session.scalar(
                select(Checkpoint.code).where(
                    Checkpoint.event_id == run.event_id,
                    Checkpoint.kind == "CONTROL",
                    Checkpoint.seq == attempt.seq,
                )
            )
            ocr_status, ocr_code, ocr_raw = self._run_ocr(attempt, code)

            # Re-read under the write lock: evidence is never rewritten after the
            # event ended or the attempt or run moved on during inference.
            with _write_transaction(session):
                attempt = session.get(PunchAttempt, attempt_id)
                run = session.get(Run, attempt.run_id) if attempt is not None else None
                if attempt is None or run is None:
                    return
                if session.scalar(select(Event.status).where(Event.id == run.event_id)) != "PUBLISHED":
                    return
                if run.phase == "CLOSED":
                    return
                if run.upload_state != "READY" or attempt.ocr_status != "PENDING":
                    return
                attempt.ocr_status = ocr_status
                attempt.ocr_code = ocr_code
                attempt.ocr_raw = ocr_raw
                attempt.ocr_pass = ocr_code is not None
                _bump_state_version(session, run.event_id)
                session.commit()
        except Exception:
            session.rollback()
            logger.exception("Arbitration OCR rerun failed for attempt %s", attempt_id)
        finally:
            session.close()


_verifier: _BackgroundVerifier | None = None
_verifier_lock = threading.Lock()


def start_background_verifier(settings: Settings) -> None:
    """Start the bounded dispatcher once per process (FastAPI lifespan)."""

    global _verifier
    with _verifier_lock:
        if _verifier is None:
            _verifier = _BackgroundVerifier(settings)
            _verifier.start()


def stop_background_verifier() -> None:
    global _verifier
    with _verifier_lock:
        if _verifier is not None:
            _verifier.stop()
            _verifier = None


def run_startup_recovery() -> None:
    """Resume unfinished verification and clean orphan storage at startup."""

    verifier = _verifier
    if verifier is None:
        return
    verifier.recover()


def queue_run_verification(run_id: int) -> bool:
    """Shared main-verification entry; returns False when the queue is full."""

    verifier = _verifier
    return verifier.submit("verify", run_id) if verifier is not None else False


def queue_ocr_rerun(attempt_id: int) -> bool:
    """Shared arbitration rerun entry used by M4-1; False when the queue is full."""

    verifier = _verifier
    return verifier.submit("ocr", attempt_id) if verifier is not None else False
