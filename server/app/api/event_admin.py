"""App event administration, takeover redemption, ended-event history,
offline survey-collection uploads and IMAGE-mode picture access."""

from __future__ import annotations

import csv
import hashlib
import hmac
import io
import json
import re
import time
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import fields
from threading import Lock
from typing import Annotated, Any, Iterator, NoReturn

from fastapi import APIRouter, Depends, Request, Response, status
from fastapi.responses import FileResponse
from itsdangerous import BadSignature, SignatureExpired
from pydantic import ValidationError
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from app.api.admin_auth import require_admin
from app.api.admin_telemetry import build_telemetry_summary
from app.api.errors import ApiError, COMMON_ERROR_RESPONSES
from app.api.media import (
    EVENT_ADMIN_TOKEN_TTL_SECONDS,
    _event_admin_serializer,
    issue_event_admin_token,
)
from app.api.run_views import run_view
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.domain import state
from app.domain.geo import haversine_m
from app.domain.state import is_registration_cancelled
from app.models import BaseImage, Checkpoint, Event, PunchAttempt, Run, SurveyCollection, SurveyPoint, TakeoverCode
from app.schemas import (
    AppealSummaryItem,
    AppealsListResponse,
    ClockReviewDecisionRequest,
    ClockReviewDecisionResponse,
    ClockReviewItem,
    ClockReviewsListResponse,
    ControlResultItem,
    ControlStatItem,
    EndEventPreviewResponse,
    EndEventRequest,
    EndEventResponse,
    EndPreviewRunner,
    ErrorResponse,
    EventAdminSessionRequest,
    EventAdminSessionResponse,
    EventHistoryResponse,
    EventMonitorCounts,
    EventMonitorResponse,
    EventPosterRequest,
    HistoryRunItem,
    IssueTakeoverCodeRequest,
    IssueTakeoverCodeResponse,
    LeaderboardEntry,
    LeaderboardResponse,
    LegStatItem,
    MonitorRunnerItem,
    PurgeMediaResponse,
    RedeemTakeoverRequest,
    RedeemTakeoverResponse,
    ResolveAppealRequest,
    ResolveAppealResponse,
    ReviewAttemptDetail,
    RunOcrRerunResponse,
    RunReviewResponse,
    SurveyCollectionDetailResponse,
    SurveyCollectionListResponse,
    SurveyCollectionSummary,
    SurveyCollectionUploadRequest,
    SurveyCollectionUploadResponse,
    SurveyPointResponse,
)
from app.services.admin_pin import verify_admin_pin as _verify_pin
from app.services.analysis import build_event_race_heatmap
from app.services.db_locking import write_transaction as _write_transaction
from app.services.event_helpers import ordered_checkpoints as _ordered_checkpoints
from app.services.poster import PosterHeatmap, PosterRow, render_event_poster
from app.services.run_helpers import (
    ACTIVE_PHASES as _ACTIVE_PHASES,
    control_count as _control_count,
    get_event as _get_event,
    get_run as _get_run,
    is_occupied,
    missing_ids as _missing_ids,
)
from app.services.run_results import attempt_summary as _attempt_summary
from app.services.run_tokens import derive_run_token, token_digest
from app.services.storage import (
    InvalidObjectKeyError,
    LocalDiskStorage,
)
from app.services.verification import queue_ocr_rerun

router = APIRouter(
    tags=["event-admin"],
    responses={code: spec for code, spec in COMMON_ERROR_RESPONSES.items() if code != 501},
)

Db = Annotated[Session, Depends(get_db)]
_TAKEOVER_TTL_MS = 5 * 60 * 1000
_RATE_LIMIT_RESPONSE = {429: {"model": ErrorResponse, "description": "Too many attempts"}}
_LIMITS_INIT_LOCK = Lock()
_STATE_FIELDS = tuple(
    field.name for field in fields(state.RunState)
    if field.name not in {"expected_count", "uploaded_count"}
)


class _AttemptLimits:
    """Process-local counters for the single-process server."""

    def __init__(self) -> None:
        self.pin_lock = Lock()
        self.pin_failures: dict[int, tuple[float, int]] = {}
        self.redeem_lock = Lock()
        self.redeem_attempts: OrderedDict[str, tuple[float, int]] = OrderedDict()

    def verify_pin(self, event: Event, pin: str) -> None:
        with self.pin_lock:
            now = time.monotonic()
            self.pin_failures = {
                event_id: failure for event_id, failure in self.pin_failures.items()
                if failure[0] > now
            }
            _, failures = self.pin_failures.get(event.id, (0, 0))
            if failures >= 5:
                raise ApiError(429, "PIN_LOCKED", "Too many PIN failures; try again later")
            if _verify_pin(event.admin_pin_hash, pin):
                self.pin_failures.pop(event.id, None)
                return
            self.pin_failures[event.id] = (now + 300, failures + 1)
            raise ApiError(401, "INVALID_CREDENTIALS", "Event PIN is incorrect")

    def check_redeem(self, request: Request) -> None:
        peer = request.client.host if request.client else "unknown"
        with self.redeem_lock:
            now = time.monotonic()
            while self.redeem_attempts:
                oldest = next(iter(self.redeem_attempts))
                if self.redeem_attempts[oldest][0] > now:
                    break
                self.redeem_attempts.popitem(last=False)
            expires_at, count = self.redeem_attempts.get(peer, (now + 60, 0))
            if count >= 10 or (not count and len(self.redeem_attempts) >= 4096):
                raise ApiError(429, "TOO_MANY_REQUESTS", "Too many takeover attempts")
            self.redeem_attempts[peer] = (expires_at, count + 1)


def _limits(request: Request) -> _AttemptLimits:
    with _LIMITS_INIT_LOCK:
        if not hasattr(request.app.state, "event_admin_limits"):
            request.app.state.event_admin_limits = _AttemptLimits()
        return request.app.state.event_admin_limits


def _wrong_role_or_invalid(request: Request, db: Session, token: str) -> NoReturn:
    if re.fullmatch(r"[0-9a-f]{64}", token):
        run = db.scalar(select(Run).where(Run.token_hash == token_digest(token)).limit(1))
        if run is not None and hmac.compare_digest(
            derive_run_token(request.app.state.settings, run.event_id, run.id, run.token_version),
            token,
        ):
            raise ApiError(403, "FORBIDDEN", "Player token does not grant admin access")
    raise ApiError(401, "INVALID_TOKEN", "Admin token is invalid")


def _event_scope(request: Request, db: Session, *, web: bool = False) -> int:
    """Read a verified event-admin scope, or require Web admin for history."""
    authorization = request.headers.get("authorization", "")
    scheme, _, token = authorization.partition(" ")
    token = token.strip()
    if scheme.lower() != "bearer" or not token:
        raise ApiError(401, "UNAUTHORIZED", "Admin bearer token is required")

    if web:
        try:
            require_admin(request)
        except ApiError as exc:
            if exc.code == "TOKEN_EXPIRED":
                raise
        else:
            return 0  # Web admin has no event scope.

    try:
        claims = _event_admin_serializer(request.app.state.settings).loads(
            token, max_age=EVENT_ADMIN_TOKEN_TTL_SECONDS,
        )
    except SignatureExpired as exc:
        if not web:
            raise ApiError(401, "TOKEN_EXPIRED", "Event admin token has expired") from exc
        _wrong_role_or_invalid(request, db, token)
    except BadSignature:
        if not web:
            try:
                require_admin(request)
            except ApiError:
                pass
            else:
                raise ApiError(403, "FORBIDDEN", "Web admin token does not grant event access")
        _wrong_role_or_invalid(request, db, token)

    if not isinstance(claims, dict) or claims.get("role") != "event_admin":
        raise ApiError(401, "INVALID_TOKEN", "Event admin token is invalid")
    event_id = claims.get("event_id")
    if type(event_id) is not int or event_id < 1:
        raise ApiError(401, "INVALID_TOKEN", "Event admin token is invalid")
    if web:
        raise ApiError(403, "FORBIDDEN", "History requires a Web admin token")
    return event_id


def _require_scope(scope: int, event_id: int) -> None:
    if scope != event_id:
        raise ApiError(403, "FORBIDDEN", "Admin token is scoped to a different event")


def _web_or_event_scope(request: Request, db: Session) -> int | None:
    """Return the event-admin scope, or ``None`` for a Web admin bearer token."""

    authorization = request.headers.get("authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise ApiError(401, "UNAUTHORIZED", "Admin bearer token is required")
    try:
        require_admin(request)
    except ApiError as exc:
        if exc.code == "TOKEN_EXPIRED":
            raise
    else:
        return None
    return _event_scope(request, db)


def _require_event_access(request: Request, db: Session, event_id: int) -> None:
    """Web admin may read any event; an event-admin token is scoped to one."""

    scope = _web_or_event_scope(request, db)
    if scope is not None:
        _require_scope(scope, event_id)


def _require_draft_event(event: Event) -> None:
    if event.status == "ENDED":
        raise ApiError(410, "EVENT_ENDED", "Event has ended")
    if event.status != "DRAFT":
        raise ApiError(
            409,
            "EVENT_NOT_DRAFT",
            "Offline survey collections are only accepted for DRAFT events",
        )


def _survey_content_sha256(payload: SurveyCollectionUploadRequest) -> str:
    """Server-side digest of the normalised payload; the idempotency/409 basis."""

    canonical = {
        "batch_id": payload.batch_id,
        "name": payload.name.strip() if isinstance(payload.name, str) and payload.name.strip() else None,
        "points": [
            {
                "client_point_id": point.client_point_id,
                "seq": point.seq,
                "lng_wgs84": point.lng_wgs84,
                "lat_wgs84": point.lat_wgs84,
                "accuracy_m": point.accuracy_m,
                "captured_at_device": point.captured_at_device,
                "note": point.note,
            }
            for point in sorted(payload.points, key=lambda item: (item.seq, item.client_point_id))
        ],
    }
    encoded = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _survey_summary(collection: SurveyCollection) -> SurveyCollectionSummary:
    return SurveyCollectionSummary(
        id=collection.id,
        event_id=collection.event_id,
        batch_id=collection.batch_id,
        name=collection.name,
        point_count=collection.point_count,
        content_sha256=collection.content_sha256,
        created_at=collection.created_at,
    )


def _survey_upload_response(
    collection: SurveyCollection, *, deduplicated: bool
) -> SurveyCollectionUploadResponse:
    return SurveyCollectionUploadResponse(
        collection_id=collection.id,
        event_id=collection.event_id,
        batch_id=collection.batch_id,
        name=collection.name,
        point_count=collection.point_count,
        content_sha256=collection.content_sha256,
        created_at=collection.created_at,
        deduplicated=deduplicated,
    )


def _survey_retry_or_conflict(
    collection: SurveyCollection,
    digest: str,
    response: Response,
) -> SurveyCollectionUploadResponse:
    """Same ``batch_id``: identical content is idempotent, anything else is 409."""

    if hmac.compare_digest(collection.content_sha256, digest):
        response.status_code = status.HTTP_200_OK
        return _survey_upload_response(collection, deduplicated=True)
    raise ApiError(
        409,
        "SURVEY_BATCH_CONFLICT",
        "This batch_id was already uploaded with different content",
        {"collection_id": collection.id},
    )


def _require_published(event: Event, *, write: bool) -> None:
    if event.status == "ENDED" and write:
        raise ApiError(410, "EVENT_ENDED", "Event has ended")
    if event.status != "PUBLISHED":
        raise ApiError(409, "EVENT_NOT_PUBLISHED", "Event is not published")


def _scoped_run(db: Session, scope: int, run_id: int) -> Run:
    run = _get_run(db, run_id)
    _require_scope(scope, run.event_id)
    return run


@contextmanager
def _read_snapshot(db: Session) -> Iterator[None]:
    """SQLite legacy transaction mode does not BEGIN on the first SELECT."""
    if db.get_bind().dialect.name == "sqlite":
        db.execute(text("BEGIN"))
    try:
        yield
    finally:
        db.rollback()


def _event_runs(db: Session, event_id: int, *, with_attempts: bool = False) -> list[Run]:
    statement = select(Run).where(Run.event_id == event_id).order_by(Run.id)
    if with_attempts:
        statement = statement.options(
            selectinload(Run.attempts).load_only(
                PunchAttempt.client_attempt_id, PunchAttempt.ocr_status,
            )
        )
    return list(db.scalars(statement))


def _progress(run: Run) -> tuple[int, int]:
    uploaded = {attempt.client_attempt_id for attempt in run.attempts}
    expected = len(run.expected_attempt_ids or [])
    return expected - len(_missing_ids(run, uploaded)), expected


def _missing_upload(run: Run, uploaded: int, expected: int) -> bool:
    return run.phase in ("FINISHING", "SUBMITTED") and run.finish_type is not None and uploaded < expected


def _clock_pending(run: Run) -> bool:
    return run.outcome == "VALID" and run.clock_review_state == "PENDING"


def _registration_cancelled_count(runs: list[Run]) -> int:
    return sum(is_registration_cancelled(_run_state(run)) for run in runs)


def _occupied_count(runs: list[Run]) -> int:
    """Seats currently taken (same rule as registration capacity)."""

    return sum(is_occupied(phase=run.phase, upload_state=run.upload_state) for run in runs)


def _run_state(run: Run, *, uploaded: int = 0, expected: int = 0) -> state.RunState:
    return state.RunState(
        **{name: getattr(run, name) for name in _STATE_FIELDS},
        uploaded_count=uploaded,
        expected_count=expected,
    )


def _apply_state(run: Run, updated: state.RunState) -> None:
    for name in _STATE_FIELDS:
        setattr(run, name, getattr(updated, name))


def _leaderboard(runs: list[Run]) -> list[LeaderboardEntry]:
    by_id = {run.id: run for run in runs}
    ranked = state.rank_leaderboard(
        state.LeaderboardCandidate(
            run_id=run.id, outcome=run.outcome, clock_review_state=run.clock_review_state,
            duration_ms=run.duration_ms, approved_duration_ms=run.approved_duration_ms, bib=run.bib,
        )
        for run in runs
    )
    return [
        run_view(
            LeaderboardEntry, by_id[row.run_id], rank=row.rank,
            effective_duration_ms=row.effective_duration_ms, tied=row.tied,
        )
        for row in ranked
    ]


def _result_detail_controls(detail: object) -> list[dict[str, Any]] | None:
    """Return the control entries of a run's frozen ``result_detail``."""

    if not isinstance(detail, dict):
        return None
    controls = detail.get("controls")
    if not isinstance(controls, list):
        return None
    return [item for item in controls if isinstance(item, dict)]


def _history_run_items(runs: list[Run]) -> list[HistoryRunItem]:
    """Project every run (all outcomes) into the full participation table."""

    ranked = {
        row.run_id: row
        for row in state.rank_leaderboard(
            state.LeaderboardCandidate(
                run_id=run.id, outcome=run.outcome, clock_review_state=run.clock_review_state,
                duration_ms=run.duration_ms, approved_duration_ms=run.approved_duration_ms, bib=run.bib,
            )
            for run in runs
        )
    }
    items: list[HistoryRunItem] = []
    for run in runs:
        uploaded_set = {attempt.client_attempt_id for attempt in run.attempts}
        expected = len(run.expected_attempt_ids or [])
        missing = _missing_ids(run, uploaded_set)
        row = ranked.get(run.id)
        effective = (
            row.effective_duration_ms
            if row is not None
            else state.effective_duration_ms(run.approved_duration_ms, run.duration_ms)
        )
        items.append(
            run_view(
                HistoryRunItem,
                run,
                effective_duration_ms=effective,
                rank=row.rank if row is not None else None,
                tied=row.tied if row is not None else False,
                uploaded_count=expected - len(missing),
                expected_count=expected,
                missing=missing,
            )
        )
    return items


def _control_stats(runs: list[Run], checkpoints: list[Checkpoint]) -> list[ControlStatItem]:
    """Aggregate per-control pass statistics strictly from ``result_detail``."""

    codes = {cp.seq: cp.code for cp in checkpoints if cp.kind == "CONTROL"}
    buckets: dict[int, dict[str, Any]] = {}
    for run in runs:
        controls = _result_detail_controls(run.result_detail)
        if controls is None:
            continue
        seen: set[int] = set()
        for raw in controls:
            seq = raw.get("seq")
            if isinstance(seq, bool) or not isinstance(seq, int) or seq < 1 or seq in seen:
                continue
            seen.add(seq)
            bucket = buckets.setdefault(
                seq, {"total": 0, "passed": 0, "missing": 0, "expected_code": None}
            )
            bucket["total"] += 1
            if raw.get("passed") is True:
                bucket["passed"] += 1
            if raw.get("failure_reason") == "MISSING":
                bucket["missing"] += 1
            expected = raw.get("expected_code")
            if bucket["expected_code"] is None and isinstance(expected, str) and expected:
                bucket["expected_code"] = expected
    result: list[ControlStatItem] = []
    for seq in sorted(buckets):
        bucket = buckets[seq]
        total = bucket["total"]
        passed = bucket["passed"]
        result.append(
            ControlStatItem(
                seq=seq,
                expected_code=bucket["expected_code"] or codes.get(seq),
                total=total,
                passed=passed,
                failed=total - passed,
                missing=bucket["missing"],
                pass_rate=(passed / total) if total else 0.0,
            )
        )
    return result


def _leg_distances(
    control_count: int, checkpoints: list[Checkpoint]
) -> dict[int, float]:
    """Straight-line route distance (metres) of each leg, when coordinates exist."""

    def _point(raw: Checkpoint | None) -> tuple[float, float] | None:
        if raw is None or raw.lng_gcj02 is None or raw.lat_gcj02 is None:
            return None
        return (raw.lng_gcj02, raw.lat_gcj02)

    start = _point(next((cp for cp in checkpoints if cp.kind == "START"), None))
    finish = _point(next((cp for cp in checkpoints if cp.kind == "FINISH"), None))
    control_points = {
        cp.seq: _point(cp)
        for cp in checkpoints
        if cp.kind == "CONTROL" and 1 <= cp.seq <= control_count
    }
    points: dict[int, tuple[float, float] | None] = {0: start, control_count + 1: finish}
    points.update({seq: control_points.get(seq) for seq in range(1, control_count + 1)})
    distances: dict[int, float] = {}
    for leg in range(1, control_count + 2):
        first, second = points.get(leg - 1), points.get(leg)
        if first is not None and second is not None:
            distances[leg] = haversine_m(first, second)
    return distances


def _leg_stats(
    runs: list[Run], control_count: int, checkpoints: list[Checkpoint]
) -> list[LegStatItem]:
    """Aggregate per-leg durations from adopted attempts in ``result_detail``."""

    if control_count < 1:
        return []
    samples: dict[int, list[int]] = {leg: [] for leg in range(1, control_count + 2)}
    for run in runs:
        if run.clock_anomaly:
            continue
        if (
            run.started_boot_id is None
            or run.started_elapsed_ms is None
            or run.finished_boot_id is None
            or run.finished_elapsed_ms is None
        ):
            continue
        controls = _result_detail_controls(run.result_detail)
        if controls is None:
            continue
        adopted: dict[int, tuple[int, str]] = {}
        for raw in controls:
            seq = raw.get("seq")
            if isinstance(seq, bool) or not isinstance(seq, int) or not 1 <= seq <= control_count:
                continue
            if raw.get("passed") is not True:
                continue
            attempt = raw.get("adopted_attempt")
            if not isinstance(attempt, dict):
                continue
            elapsed = attempt.get("captured_elapsed_ms")
            boot = attempt.get("captured_boot_id")
            if (
                isinstance(elapsed, bool)
                or not isinstance(elapsed, int)
                or not isinstance(boot, str)
                or not boot
            ):
                continue
            adopted[seq] = (elapsed, boot)
        for leg in range(1, control_count + 2):
            start_seq, end_seq = leg - 1, leg
            if start_seq == 0:
                start_elapsed, start_boot = run.started_elapsed_ms, run.started_boot_id
            else:
                start_point = adopted.get(start_seq)
                if start_point is None:
                    continue
                start_elapsed, start_boot = start_point
            if end_seq == control_count + 1:
                end_elapsed, end_boot = run.finished_elapsed_ms, run.finished_boot_id
            else:
                end_point = adopted.get(end_seq)
                if end_point is None:
                    continue
                end_elapsed, end_boot = end_point
            if start_boot != end_boot:
                continue
            duration = end_elapsed - start_elapsed
            if duration < 0:
                continue
            samples[leg].append(duration)

    distances = _leg_distances(control_count, checkpoints)
    stats: list[LegStatItem] = []
    for leg in range(1, control_count + 2):
        values = samples[leg]
        raw_distance = distances.get(leg)
        distance = round(raw_distance, 1) if raw_distance is not None else None
        average = (sum(values) / len(values)) if values else None
        pace = (
            average / distance
            if average is not None and distance is not None and distance > 0
            else None
        )
        stats.append(
            LegStatItem(
                leg_index=leg,
                from_seq=leg - 1,
                to_seq=leg,
                sample_count=len(values),
                avg_duration_ms=average,
                min_duration_ms=min(values) if values else None,
                max_duration_ms=max(values) if values else None,
                avg_pace_sec_per_km=pace,
                distance_m=distance,
            )
        )
    return stats


def _event_history(db: Session, event: Event) -> EventHistoryResponse:
    """Build the full Web-admin history payload for one ended event."""

    runs = _event_runs(db, event.id, with_attempts=True)
    checkpoints = _ordered_checkpoints(db, event.id)
    control_count = sum(1 for cp in checkpoints if cp.kind == "CONTROL")
    return EventHistoryResponse(
        event_id=event.id, name=event.name, status=event.status,
        total_distance_m=event.total_distance_m, control_count=control_count,
        published_at=event.published_at, ended_at=event.ended_at,
        registered_count=len(runs),
        registration_cancelled_count=_registration_cancelled_count(runs),
        occupied_count=_occupied_count(runs),
        finished_count=sum(run.finish_type == "FINISHED" for run in runs),
        valid_count=sum(run.outcome == "VALID" for run in runs),
        leaderboard=_leaderboard(runs),
        photo_purged_at=event.photo_purged_at,
        allow_post_event_training=event.allow_post_event_training,
        all_runs=_history_run_items(runs),
        control_stats=_control_stats(runs, checkpoints),
        leg_stats=_leg_stats(runs, control_count, checkpoints),
    )


_CSV_HEADERS: tuple[str, ...] = (
    "run_id", "rank", "bib", "player_name", "athlete_id", "entry_mode", "group_name_snapshot",
    "phase", "outcome", "finish_type", "appeal_state", "upload_state", "clock_review_state",
    "clock_anomaly", "duration_ms", "approved_duration_ms", "effective_duration_ms",
    "uploaded_count", "expected_count", "missing", "track_status", "tied",
    "started_at_device", "finished_at_device", "finish_received_at", "result_ready_at",
    "registration_cancelled_at",
)


def _csv_cell(value: object) -> str:
    """Neutralise spreadsheet formula injection while preserving the text."""

    text = "" if value is None else str(value)
    stripped = text.lstrip()
    if text[:1] in ("\t", "\r") or stripped[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + text
    return text


def _history_csv(items: list[HistoryRunItem]) -> bytes:
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer)
    writer.writerow(_CSV_HEADERS)
    for item in items:
        values: tuple[object, ...] = (
            item.run_id, item.rank, item.bib, item.player_name, item.athlete_id,
            item.entry_mode, item.group_name_snapshot, item.phase, item.outcome,
            item.finish_type, item.appeal_state, item.upload_state,
            item.clock_review_state, item.clock_anomaly, item.duration_ms,
            item.approved_duration_ms, item.effective_duration_ms, item.uploaded_count,
            item.expected_count, ";".join(item.missing), item.track_status, item.tied,
            item.started_at_device, item.finished_at_device, item.finish_received_at,
            item.result_ready_at, item.registration_cancelled_at,
        )
        writer.writerow([_csv_cell(value) for value in values])
    return ("\ufeff" + buffer.getvalue()).encode("utf-8")


def _poster_rows(entries: list[LeaderboardEntry]) -> list[PosterRow]:
    return [
        PosterRow(
            rank=entry.rank,
            player_name=entry.player_name,
            bib=entry.bib,
            entry_mode=entry.entry_mode.value,
            group_name=entry.group_name_snapshot,
            time_ms=entry.effective_duration_ms,
            tied=entry.tied,
            clock_approved=entry.clock_review_state == "APPROVED",
        )
        for entry in entries
    ]


def _takeover_hmac(settings: Settings, message: str) -> bytes:
    return hmac.digest(settings.app_secret_key.encode(), message.encode(), "sha256")


def _takeover_code(settings: Settings, run: Run, request_id: str) -> str:
    digest = _takeover_hmac(settings, f"takeover-issue:{run.event_id}:{run.id}:{request_id}")
    return f"{int.from_bytes(digest, 'big') % 1_000_000:06d}"


def _takeover_digest(settings: Settings, code: str) -> str:
    return _takeover_hmac(settings, f"takeover-lookup:{code}").hex()


def _end_preview(
    event: Event, runs: list[Run], now: int, window_seconds: int,
) -> EndEventPreviewResponse:
    preview = EndEventPreviewResponse(
        event_id=event.id, status=event.status, state_version=event.state_version,
        pending_reruns=0, can_normal_end=False, can_force_end=False,
        review_window_seconds=window_seconds,
    )
    for run in runs:
        if is_registration_cancelled(_run_state(run)):
            # Closed before start: a terminal record that needs no disposition.
            continue
        uploaded, expected = _progress(run)
        item = run_view(EndPreviewRunner, run, uploaded_count=uploaded, expected_count=expected)
        if run.phase in ("REGISTERED", "RUNNING"):
            preview.not_finished.append(item)
        if _missing_upload(run, uploaded, expected):
            preview.incomplete_upload.append(item)
        if run.upload_state == "VERIFYING":
            preview.verifying.append(item)
        if run.phase != "CLOSED" and run.upload_state == "READY":
            preview.pending_reruns += sum(attempt.ocr_status == "PENDING" for attempt in run.attempts)
        if _clock_pending(run):
            preview.pending_clock_reviews.append(item)
        if run.appeal_state == "APPEALED":
            preview.pending_appeals.append(item)
        if (
            run.phase == "SUBMITTED" and run.appeal_state == "NONE"
            and run.result_ready_at is not None
            and now < run.result_ready_at + window_seconds * 1000
        ):
            preview.in_review_window.append(item)
    preview.can_force_end = not preview.verifying and not preview.pending_reruns
    preview.can_normal_end = preview.can_force_end and not (
        preview.not_finished or preview.incomplete_upload or preview.pending_clock_reviews
        or preview.pending_appeals or preview.in_review_window
    )
    return preview


def _validate_end(payload: EndEventRequest, preview: EndEventPreviewResponse) -> None:
    if not preview.can_force_end:
        raise ApiError(
            409, "VERIFICATION_IN_PROGRESS", "Wait for background work and refresh the end preview",
            {"verifying_count": len(preview.verifying), "pending_reruns": preview.pending_reruns},
        )
    if payload.expected_state_version != preview.state_version:
        raise ApiError(
            409, "STATE_VERSION_MISMATCH", "Event changed; refresh the end preview",
            {"state_version": preview.state_version},
        )
    if payload.mode == "NORMAL":
        if not preview.can_normal_end:
            raise ApiError(409, "NORMAL_END_BLOCKED", "Runs still require attention")
        if (
            payload.confirm_dnf_run_ids or payload.confirm_incomplete_upload_run_ids
            or payload.confirm_keep_appealed_run_ids or payload.confirm_in_review_window_run_ids
            or payload.reject_pending_clock_reviews or payload.reject_clock_review_note is not None
        ):
            raise ApiError(409, "END_CONFIRMATION_MISMATCH", "Normal end cannot apply dispositions")
        return

    confirmations = (
        ("confirm_dnf_run_ids", payload.confirm_dnf_run_ids, preview.not_finished),
        ("confirm_incomplete_upload_run_ids", payload.confirm_incomplete_upload_run_ids,
         preview.incomplete_upload),
        ("confirm_keep_appealed_run_ids", payload.confirm_keep_appealed_run_ids, preview.pending_appeals),
        ("confirm_in_review_window_run_ids", payload.confirm_in_review_window_run_ids,
         preview.in_review_window),
    )
    for field, confirmed, current in confirmations:
        if sorted(confirmed) != sorted(item.run_id for item in current):
            raise ApiError(
                409, "END_CONFIRMATION_MISMATCH", "Refresh and confirm the current affected runners",
                {"field": field},
            )
    if preview.pending_clock_reviews and not payload.reject_pending_clock_reviews:
        raise ApiError(409, "CLOCK_REVIEW_CONFIRMATION_REQUIRED", "Confirm rejection of pending clock reviews")


@router.get(
    "/admin/events/{id}/history",
    response_model=EventHistoryResponse,
    operation_id="getAdminEventHistory",
    summary="Get read-only final leaderboard summary for an ended event (web admin)",
)
def get_admin_event_history(id: int, request: Request, db: Db) -> EventHistoryResponse:
    _event_scope(request, db, web=True)
    with _read_snapshot(db):
        event = _get_event(db, id)
        if event.status != "ENDED":
            raise ApiError(409, "EVENT_NOT_ENDED", "History is only available after the event ends")
        return _event_history(db, event)


@router.get(
    "/admin/events/{id}/history/export.csv",
    operation_id="exportAdminEventHistoryCsv",
    summary="Export the full participation table of an ended event as CSV (web admin)",
    responses={
        200: {
            "description": "UTF-8 BOM CSV file with formula-injection neutralising",
            "content": {"text/csv": {"schema": {"type": "string"}}},
        }
    },
)
def export_admin_event_history_csv(id: int, request: Request, db: Db) -> Response:
    _event_scope(request, db, web=True)
    with _read_snapshot(db):
        event = _get_event(db, id)
        if event.status != "ENDED":
            raise ApiError(409, "EVENT_NOT_ENDED", "History is only available after the event ends")
        items = _history_run_items(_event_runs(db, id, with_attempts=True))
        content = _history_csv(items)
    return Response(
        content=content,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="event-{id}-history.csv"'},
    )


@router.post(
    "/admin/events/{id}/poster",
    operation_id="generateAdminEventPoster",
    summary="Render the event summary and leaderboard poster PNG on demand (web admin)",
    responses={
        200: {
            "description": "Rendered poster PNG (never stored under media/)",
            "content": {"image/png": {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
def generate_admin_event_poster(
    id: int,
    request: Request,
    db: Db,
    payload: EventPosterRequest | None = None,
) -> Response:
    """Render the summary + leaderboard and optional RACE-only heat thumbnail."""

    _event_scope(request, db, web=True)
    include_heatmap = bool(payload is not None and payload.include_track_heatmap)
    with _read_snapshot(db):
        event = _get_event(db, id)
        runs = _event_runs(db, id)
        entries = _leaderboard(runs)
        track_heatmap: PosterHeatmap | None = None
        if include_heatmap:
            heat_grid = build_event_race_heatmap(db, id)
            if heat_grid is not None:
                track_heatmap = PosterHeatmap(
                    cols=heat_grid.cols,
                    rows=heat_grid.rows,
                    values=heat_grid.values,
                    max_value=heat_grid.max_value,
                )
        png = render_event_poster(
            event_name=event.name,
            status=event.status,
            ended_at=event.ended_at,
            published_at=event.published_at,
            total_distance_m=event.total_distance_m,
            control_count=_control_count(db, id),
            registered_count=len(runs),
            finished_count=sum(run.finish_type == "FINISHED" for run in runs),
            valid_count=sum(run.outcome == "VALID" for run in runs),
            rows=_poster_rows(entries),
            track_heatmap=track_heatmap,
        )
    return Response(content=png, media_type="image/png")


@router.post(
    "/admin/events/{id}/purge-media",
    response_model=PurgeMediaResponse,
    operation_id="purgeAdminEventMedia",
    summary="Purge ended event punch photos and per-punch coordinates (web admin)",
)
def purge_admin_event_media(id: int, request: Request, db: Db) -> PurgeMediaResponse:
    """Delete only this event's punch photos; base images and library stay intact.

    Files are deleted before any ORM field changes so ``photo_path`` keeps the
    pending keys until deletion is confirmed. A deletion failure returns an
    explicit error with the database untouched; missing files left by an
    interrupted earlier request count as already deleted, making retries safe.
    """

    _event_scope(request, db, web=True)
    settings: Settings = request.app.state.settings
    storage = LocalDiskStorage(settings.data_dir)
    with _write_transaction(db):
        event = _get_event(db, id)
        if event.status != "ENDED":
            raise ApiError(
                409, "EVENT_NOT_ENDED", "Media purge is only available after the event ends"
            )
        if event.photo_purged_at is not None:
            return PurgeMediaResponse(
                event_id=id,
                photo_purged_at=event.photo_purged_at,
                purged_photo_count=0,
                cleared_location_count=0,
            )
        attempts = list(
            db.scalars(
                select(PunchAttempt)
                .join(Run, Run.id == PunchAttempt.run_id)
                .where(Run.event_id == id)
            ).all()
        )
        keys_to_delete: list[str] = []
        for attempt in attempts:
            if attempt.photo_path and attempt.photo_path not in keys_to_delete:
                keys_to_delete.append(attempt.photo_path)
        failed_keys: list[str] = []
        for key in keys_to_delete:
            try:
                # ``False`` means the file is already gone (e.g. retry after interruption).
                storage.delete(key)
            except InvalidObjectKeyError:
                # An invalid key can never map to a stored object; treat as absent.
                continue
            except OSError:
                failed_keys.append(key)
        if failed_keys:
            raise ApiError(
                500,
                "MEDIA_PURGE_FAILED",
                f"Failed to delete {len(failed_keys)} punch photo(s); no purge state was "
                "committed, resolve the storage error and retry",
                details={
                    "failed_photo_count": len(failed_keys),
                    "failed_photo_keys": failed_keys,
                },
            )
        now = utc_now_ms()
        purged_photos = 0
        cleared_locations = 0
        for attempt in attempts:
            if attempt.photo_path:
                attempt.photo_path = ""
                purged_photos += 1
            location_values = (
                attempt.lng_wgs84,
                attempt.lat_wgs84,
                attempt.lng_gcj02,
                attempt.lat_gcj02,
                attempt.accuracy_m,
                attempt.gps_fix_age_ms,
                attempt.gps_provider,
            )
            if any(value is not None for value in location_values):
                attempt.lng_wgs84 = None
                attempt.lat_wgs84 = None
                attempt.lng_gcj02 = None
                attempt.lat_gcj02 = None
                attempt.accuracy_m = None
                attempt.gps_fix_age_ms = None
                attempt.gps_provider = None
                cleared_locations += 1
        event.photo_purged_at = now
        db.commit()
    return PurgeMediaResponse(
        event_id=id,
        photo_purged_at=now,
        purged_photo_count=purged_photos,
        cleared_location_count=cleared_locations,
    )


@router.post(
    "/takeover/redeem",
    response_model=RedeemTakeoverResponse,
    operation_id="redeemTakeoverCode",
    summary="Redeem one-time 6-digit takeover code and rotate player token",
    responses=_RATE_LIMIT_RESPONSE,
)
def redeem_takeover_code(payload: RedeemTakeoverRequest, request: Request, db: Db) -> RedeemTakeoverResponse:
    _limits(request).check_redeem(request)
    if not re.fullmatch(r"[0-9]{6}", payload.code):
        raise ApiError(422, "VALIDATION_ERROR", "Takeover code must contain six ASCII digits")
    settings = request.app.state.settings
    digest = _takeover_digest(settings, payload.code)
    with _write_transaction(db):
        code = db.scalar(select(TakeoverCode).where(TakeoverCode.code_hash == digest))
        if code is None:
            raise ApiError(404, "TAKEOVER_CODE_NOT_FOUND", "Takeover code was not found")
        if code.consumed_at is not None:
            raise ApiError(409, "TAKEOVER_CODE_CONSUMED", "Takeover code was already used")
        now = utc_now_ms()
        if code.expires_at <= now:
            raise ApiError(410, "TAKEOVER_CODE_EXPIRED", "Takeover code has expired")
        event = _get_event(db, code.event_id)
        _require_published(event, write=True)
        run = _get_run(db, code.run_id)
        if run.phase not in _ACTIVE_PHASES:
            raise ApiError(409, "RUN_NOT_ACTIVE", "Run is no longer active")
        run.token_version += 1
        token = derive_run_token(settings, event.id, run.id, run.token_version)
        run.token_hash = token_digest(token)
        run.device_id = payload.device_id
        code.consumed_at = now
        response = RedeemTakeoverResponse(
            rule_version=_get_event(db, run.event_id).rule_version,
            event_id=event.id, run_id=run.id, run_token=token, n=_control_count(db, event.id),
            player_name=run.player_name, bib=run.bib, entry_mode=run.entry_mode,
        )
        db.commit()
        return response


@router.post(
    "/events/{id}/admin-session",
    response_model=EventAdminSessionResponse,
    operation_id="createEventAdminSession",
    summary="Authenticate event admin via event PIN",
    responses=_RATE_LIMIT_RESPONSE,
)
def create_event_admin_session(
    id: int, payload: EventAdminSessionRequest, request: Request, db: Db,
) -> EventAdminSessionResponse:
    event = _get_event(db, id)
    _limits(request).verify_pin(event, payload.pin)
    token, expires_at = issue_event_admin_token(request.app.state.settings, event.id)
    return EventAdminSessionResponse(admin_token=token, event_id=id, expires_at=expires_at)


@router.get(
    "/events/{id}/monitor",
    response_model=EventMonitorResponse,
    operation_id="getEventMonitor",
    summary="Poll observable field monitor status for an event",
)
def get_event_monitor(id: int, request: Request, db: Db) -> EventMonitorResponse:
    _require_scope(_event_scope(request, db), id)
    with _read_snapshot(db):
        event = _get_event(db, id)
        runs = _event_runs(db, id, with_attempts=True)
        counts = EventMonitorCounts(
            registered=len(runs),
            registration_cancelled=_registration_cancelled_count(runs),
            occupied=_occupied_count(runs),
        )
        items = []
        for run in runs:
            uploaded, expected = _progress(run)
            counts.started_reported += int(run.server_started_at is not None)
            counts.finishing_missing += int(_missing_upload(run, uploaded, expected))
            counts.verifying += int(run.upload_state == "VERIFYING")
            counts.ready += int(run.upload_state == "READY")
            counts.pending_clock_reviews += int(_clock_pending(run))
            counts.pending_appeals += int(run.appeal_state == "APPEALED")
            items.append(
                run_view(MonitorRunnerItem, run, uploaded_count=uploaded, expected_count=expected)
            )
        return EventMonitorResponse(
            event_id=id, status=event.status, state_version=event.state_version,
            counts=counts, runners=items, telemetry=build_telemetry_summary(db, event),
        )


@router.get(
    "/events/{id}/appeals",
    response_model=AppealsListResponse,
    operation_id="listEventAppeals",
    summary="List pending appeals for an event",
)
def list_event_appeals(id: int, request: Request, db: Db) -> AppealsListResponse:
    _require_scope(_event_scope(request, db), id)
    with _read_snapshot(db):
        _get_event(db, id)
        return AppealsListResponse(event_id=id, items=[
            run_view(AppealSummaryItem, run) for run in _event_runs(db, id)
            if run.appeal_state == "APPEALED"
        ])


@router.get(
    "/runs/{id}/review",
    response_model=RunReviewResponse,
    operation_id="getRunReview",
    summary="Inspect detailed arbitration evidence for a run",
)
def get_run_review(id: int, request: Request, db: Db) -> RunReviewResponse:
    scope = _event_scope(request, db)
    with _read_snapshot(db):
        run = _scoped_run(db, scope, id)
        summaries = {attempt.id: _attempt_summary(attempt) for attempt in run.attempts}
        attempts = [
            ReviewAttemptDetail(
                **summaries[attempt.id].model_dump(),
                lng_wgs84=attempt.lng_wgs84, lat_wgs84=attempt.lat_wgs84,
                accuracy_m=attempt.accuracy_m, gps_fix_age_ms=attempt.gps_fix_age_ms,
                gps_provider=attempt.gps_provider, lng_gcj02=attempt.lng_gcj02,
                lat_gcj02=attempt.lat_gcj02, ocr_raw=attempt.ocr_raw,
            )
            for attempt in run.attempts
        ]
        controls = []
        detail = run.result_detail if isinstance(run.result_detail, dict) else {}
        for raw in detail.get("controls") or []:
            try:
                control = ControlResultItem.model_validate(raw)
            except ValidationError:
                continue
            # Keep the original scoring decision while presenting current OCR evidence.
            for name in ("first_attempt", "adopted_attempt", "latest_attempt"):
                recorded = getattr(control, name)
                if recorded is not None:
                    setattr(control, name, summaries.get(recorded.attempt_id))
            controls.append(control)
        return run_view(RunReviewResponse, run, controls=controls, attempts=attempts,
                         rule_version=_get_event(db, run.event_id).rule_version)


@router.post(
    "/runs/{id}/appeal/resolve",
    response_model=ResolveAppealResponse,
    operation_id="resolveRunAppeal",
    summary="Accept or reject a player appeal",
)
def resolve_run_appeal(
    id: int, payload: ResolveAppealRequest, request: Request, db: Db,
) -> ResolveAppealResponse:
    scope = _event_scope(request, db)
    with _write_transaction(db):
        run = _scoped_run(db, scope, id)
        event = _get_event(db, run.event_id)
        _require_published(event, write=True)
        if run.appeal_state != "APPEALED":
            # A later clock rejection preserves the note of the accepted appeal.
            decision = None
            if run.appeal_state == "ACCEPTED" or run.clock_review_state == "REJECTED":
                decision = "ACCEPT"
            elif run.appeal_state == "REJECTED":
                decision = "REJECT"
            if decision == payload.decision and run.resolve_note == payload.note:
                return run_view(ResolveAppealResponse, run)
            raise ApiError(409, "APPEAL_CONFLICT", "There is no matching pending appeal")

        updated = state.resolve_appeal(_run_state(run), payload.decision, payload.note)
        _apply_state(run, updated)
        event.state_version += 1
        response = run_view(ResolveAppealResponse, run)
        db.commit()
        return response


@router.post(
    "/runs/{id}/attempts/{attempt_id}/run-ocr",
    response_model=RunOcrRerunResponse,
    status_code=status.HTTP_202_ACCEPTED,
    operation_id="rerunAttemptOcr",
    summary="Queue an on-demand OCR rerun for an attempt during arbitration",
)
def rerun_attempt_ocr(id: int, attempt_id: int, request: Request, db: Db) -> RunOcrRerunResponse:
    scope = _event_scope(request, db)
    with _write_transaction(db):
        run = _scoped_run(db, scope, id)
        event = _get_event(db, run.event_id)
        _require_published(event, write=True)
        attempt = db.get(PunchAttempt, attempt_id)
        if attempt is None or attempt.run_id != run.id:
            raise ApiError(404, "ATTEMPT_NOT_FOUND", "Attempt does not belong to this run")
        if run.upload_state != "READY":
            raise ApiError(409, "RUN_NOT_READY", "OCR rerun requires a ready result")
        if attempt.ocr_status == "PENDING":
            return RunOcrRerunResponse(run_id=id, attempt_id=attempt_id, ocr_status="PENDING")
        attempt.ocr_status = "PENDING"
        event.state_version += 1
        db.commit()

    # A full queue leaves the committed attempt PENDING for the dispatcher's next sweep.
    queue_ocr_rerun(attempt_id)
    return RunOcrRerunResponse(run_id=id, attempt_id=attempt_id, ocr_status="PENDING")


@router.get(
    "/events/{id}/clock-reviews",
    response_model=ClockReviewsListResponse,
    operation_id="listClockReviews",
    summary="List valid runs awaiting manual clock review",
)
def list_clock_reviews(id: int, request: Request, db: Db) -> ClockReviewsListResponse:
    _require_scope(_event_scope(request, db), id)
    with _read_snapshot(db):
        _get_event(db, id)
        return ClockReviewsListResponse(event_id=id, items=[
            run_view(ClockReviewItem, run) for run in _event_runs(db, id) if _clock_pending(run)
        ])


@router.post(
    "/runs/{id}/clock-review",
    response_model=ClockReviewDecisionResponse,
    operation_id="submitClockReviewDecision",
    summary="Approve or reject a run in pending clock review",
)
def submit_clock_review_decision(
    id: int, payload: ClockReviewDecisionRequest, request: Request, db: Db,
) -> ClockReviewDecisionResponse:
    scope = _event_scope(request, db)
    with _write_transaction(db):
        run = _scoped_run(db, scope, id)
        event = _get_event(db, run.event_id)
        _require_published(event, write=True)

        duration = payload.approved_duration_ms
        note = payload.clock_review_note
        if payload.decision == "APPROVED":
            if duration is None or duration > 2**63 - 1:
                raise ApiError(422, "VALIDATION_ERROR", "Approval requires a valid approved duration")
        else:
            note = (note or "").strip()
            if not note or duration is not None:
                raise ApiError(422, "VALIDATION_ERROR", "Rejection requires a note and no approved duration")
        actor = payload.reviewed_by or f"event_admin:{event.id}"
        if not _clock_pending(run):
            if (
                run.clock_review_state == payload.decision and run.approved_duration_ms == duration
                and run.clock_review_note == note and run.clock_reviewed_by == actor
            ):
                return run_view(ClockReviewDecisionResponse, run)
            raise ApiError(409, "CLOCK_REVIEW_CONFLICT", "There is no matching pending clock review")

        updated = state.apply_clock_review(
            _run_state(run), payload.decision, approved_duration_ms=duration, note=note, reviewed_by=actor,
        )
        _apply_state(run, updated)
        event.state_version += 1
        response = run_view(ClockReviewDecisionResponse, run)
        db.commit()
        return response


@router.post(
    "/events/{id}/runs/{run_id}/takeover-code",
    response_model=IssueTakeoverCodeResponse,
    operation_id="issueTakeoverCode",
    summary="Issue an idempotent one-time 6-digit device takeover code",
)
def issue_takeover_code(
    id: int, run_id: int, payload: IssueTakeoverCodeRequest, request: Request, db: Db,
) -> IssueTakeoverCodeResponse:
    _require_scope(_event_scope(request, db), id)
    settings = request.app.state.settings
    with _write_transaction(db):
        event = _get_event(db, id)
        run = _get_run(db, run_id)
        _require_scope(id, run.event_id)
        _require_published(event, write=True)
        if run.phase not in _ACTIVE_PHASES:
            raise ApiError(409, "RUN_NOT_ACTIVE", "Run is no longer active")

        code = _takeover_code(settings, run, payload.request_id)
        digest = _takeover_digest(settings, code)
        now = utc_now_ms()
        record = db.scalar(
            select(TakeoverCode).where(
                TakeoverCode.run_id == run_id, TakeoverCode.request_id == payload.request_id,
            )
        )
        if record is not None:
            if (
                record.expires_at <= now or record.consumed_at is not None
                or not hmac.compare_digest(record.code_hash, digest)
            ):
                raise ApiError(409, "TAKEOVER_REQUEST_CONFLICT", "Use a new takeover request ID")
            expires_at = record.expires_at
        else:
            if db.scalar(select(TakeoverCode.id).where(TakeoverCode.code_hash == digest)) is not None:
                raise ApiError(409, "TAKEOVER_CODE_COLLISION", "Use a new takeover request ID")
            expires_at = now + _TAKEOVER_TTL_MS
            db.add(TakeoverCode(
                event_id=id, run_id=run_id, request_id=payload.request_id, code_hash=digest,
                created_at=now, expires_at=expires_at,
            ))
            db.commit()
        return IssueTakeoverCodeResponse(
            event_id=id, run_id=run_id, code=code, qr_payload=code, expires_at=expires_at,
        )


@router.get(
    "/events/{id}/end-preview",
    response_model=EndEventPreviewResponse,
    operation_id="getEndEventPreview",
    summary="Preview affected runners, state_version, and pending_reruns before ending event",
)
def get_end_event_preview(id: int, request: Request, db: Db) -> EndEventPreviewResponse:
    _require_scope(_event_scope(request, db), id)
    with _read_snapshot(db):
        event = _get_event(db, id)
        _require_published(event, write=False)
        runs = _event_runs(db, id, with_attempts=True)
        return _end_preview(event, runs, utc_now_ms(), request.app.state.settings.review_window_seconds)


@router.post(
    "/events/{id}/end",
    response_model=EndEventResponse,
    operation_id="endEvent",
    summary="Atomically end an event in normal or force mode",
)
def end_event(id: int, payload: EndEventRequest, request: Request, db: Db) -> EndEventResponse:
    _require_scope(_event_scope(request, db), id)
    with _write_transaction(db):
        event = _get_event(db, id)
        _require_published(event, write=True)
        runs = _event_runs(db, id, with_attempts=True)
        now = utc_now_ms()
        preview = _end_preview(event, runs, now, request.app.state.settings.review_window_seconds)
        _validate_end(payload, preview)

        auto_locked = 0
        for run in runs:
            if is_registration_cancelled(_run_state(run)):
                # Waiting-list cancellations are terminal and need no disposition.
                continue
            uploaded, expected = _progress(run)
            updated = _run_state(run, uploaded=uploaded, expected=expected)
            if payload.mode == "FORCE":
                updated = state.apply_force_end(updated)
                if _clock_pending(run):
                    note = (payload.reject_clock_review_note or "").strip()
                    updated = state.apply_clock_review(
                        updated, state.CLOCK_REJECTED,
                        note=note or "Pending clock review rejected at event end",
                        reviewed_by=f"event_admin:{id}",
                    )
                if run.appeal_state == "APPEALED":
                    updated = state.resolve_appeal(
                        updated, state.DECISION_REJECT, "Original result upheld at event end",
                    )
            locked = state.auto_lock(updated)
            auto_locked += int(locked.appeal_state != updated.appeal_state)
            _apply_state(run, locked)

        event.status = "ENDED"
        event.ended_at = now
        event.state_version += 1
        response = EndEventResponse(
            event_id=id, status=event.status, ended_at=now, state_version=event.state_version,
            dnf_count=len(preview.not_finished), incomplete_upload_count=len(preview.incomplete_upload),
            rejected_clock_review_count=len(preview.pending_clock_reviews), auto_locked_count=auto_locked,
        )
        db.commit()
        return response


@router.get(
    "/events/{id}/leaderboard",
    response_model=LeaderboardResponse,
    operation_id="getEventLeaderboard",
    summary="Get event leaderboard (locked once event has ended)",
)
def get_event_leaderboard(id: int, request: Request, db: Db) -> LeaderboardResponse:
    _require_scope(_event_scope(request, db), id)
    with _read_snapshot(db):
        event = _get_event(db, id)
        if event.status == "DRAFT":
            _require_published(event, write=False)
        return LeaderboardResponse(
            event_id=id, event_name=event.name, status=event.status, locked=event.status == "ENDED",
            ended_at=event.ended_at, entries=_leaderboard(_event_runs(db, id)),
        )


@router.post(
    "/events/{id}/survey-collections",
    response_model=SurveyCollectionUploadResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="uploadSurveyCollection",
    summary="Idempotently upload one offline survey collection (WGS84 only)",
    responses={
        409: {
            "model": ErrorResponse,
            "description": "batch_id was already uploaded with different content",
        }
    },
)
def upload_survey_collection(
    id: int,
    payload: SurveyCollectionUploadRequest,
    request: Request,
    response: Response,
    db: Db,
) -> SurveyCollectionUploadResponse:
    """Store one App batch exactly once; retries never duplicate points.

    The App keeps WGS84 only. Replaying the same ``batch_id`` with identical
    content answers ``200`` with ``deduplicated=true``; reusing it with
    different content answers ``409 SURVEY_BATCH_CONFLICT`` instead of
    overwriting collected field data.
    """

    _require_event_access(request, db, id)
    event = _get_event(db, id)
    _require_draft_event(event)
    digest = _survey_content_sha256(payload)

    existing = db.scalar(
        select(SurveyCollection).where(
            SurveyCollection.event_id == id,
            SurveyCollection.batch_id == payload.batch_id,
        )
    )
    if existing is not None:
        return _survey_retry_or_conflict(existing, digest, response)

    collection = SurveyCollection(
        event_id=id,
        batch_id=payload.batch_id,
        name=payload.name.strip() if isinstance(payload.name, str) and payload.name.strip() else None,
        content_sha256=digest,
        point_count=len(payload.points),
        created_at=utc_now_ms(),
    )
    collection.points = [
        SurveyPoint(
            client_point_id=point.client_point_id,
            seq=point.seq,
            lng_wgs84=point.lng_wgs84,
            lat_wgs84=point.lat_wgs84,
            accuracy_m=point.accuracy_m,
            captured_at_device=point.captured_at_device,
            note=point.note,
        )
        for point in payload.points
    ]
    db.add(collection)
    try:
        db.commit()
    except IntegrityError:
        # A concurrent retry won the UNIQUE(event_id, batch_id) race.
        db.rollback()
        existing = db.scalar(
            select(SurveyCollection).where(
                SurveyCollection.event_id == id,
                SurveyCollection.batch_id == payload.batch_id,
            )
        )
        if existing is None:
            raise
        return _survey_retry_or_conflict(existing, digest, response)
    return _survey_upload_response(collection, deduplicated=False)


@router.get(
    "/events/{id}/survey-collections",
    response_model=SurveyCollectionListResponse,
    operation_id="listSurveyCollections",
    summary="List uploaded offline survey collections of an event",
)
def list_survey_collections(id: int, request: Request, db: Db) -> SurveyCollectionListResponse:
    _require_event_access(request, db, id)
    with _read_snapshot(db):
        _get_event(db, id)
        rows = db.scalars(
            select(SurveyCollection)
            .where(SurveyCollection.event_id == id)
            .order_by(SurveyCollection.created_at, SurveyCollection.id)
        ).all()
        return SurveyCollectionListResponse(
            event_id=id, items=[_survey_summary(collection) for collection in rows]
        )


@router.get(
    "/events/{id}/survey-collections/{collection_id}",
    response_model=SurveyCollectionDetailResponse,
    operation_id="getSurveyCollection",
    summary="Read one survey collection with its WGS84 points",
)
def get_survey_collection(
    id: int,
    collection_id: int,
    request: Request,
    db: Db,
) -> SurveyCollectionDetailResponse:
    _require_event_access(request, db, id)
    with _read_snapshot(db):
        _get_event(db, id)
        collection = db.get(SurveyCollection, collection_id)
        if collection is None or collection.event_id != id:
            raise ApiError(
                404,
                "SURVEY_COLLECTION_NOT_FOUND",
                f"Survey collection {collection_id} was not uploaded for event {id}",
            )
        summary = _survey_summary(collection)
        return SurveyCollectionDetailResponse(
            **summary.model_dump(),
            points=[
                SurveyPointResponse(
                    id=point.id,
                    client_point_id=point.client_point_id,
                    seq=point.seq,
                    lng_wgs84=point.lng_wgs84,
                    lat_wgs84=point.lat_wgs84,
                    accuracy_m=point.accuracy_m,
                    captured_at_device=point.captured_at_device,
                    note=point.note,
                )
                for point in collection.points
            ],
        )


@router.get(
    "/events/{id}/base-image",
    operation_id="getEventBaseImage",
    summary="Fetch the normalised IMAGE-mode base picture",
    responses={
        200: {
            "description": "Normalised JPG or PNG base picture",
            "content": {
                "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                "image/png": {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
def get_event_base_image(id: int, request: Request, db: Db) -> FileResponse:
    """Serve the stored picture through the storage interface, never its path."""

    _require_event_access(request, db, id)
    this_event = _get_event(db, id)
    image = db.scalar(select(BaseImage).where(BaseImage.event_id == id))
    if image is None:
        raise ApiError(404, "IMAGE_NOT_FOUND", f"Event {id} has no base picture")

    settings: Settings = request.app.state.settings
    storage = LocalDiskStorage(settings.data_dir)
    try:
        path = storage.resolve_existing_path(image.storage_key)
    except (FileNotFoundError, InvalidObjectKeyError) as exc:
        raise ApiError(404, "IMAGE_NOT_FOUND", "The base picture file is missing") from exc

    suffix = "png" if image.mime_type == "image/png" else "jpg"
    return FileResponse(
        path,
        media_type=image.mime_type,
        filename=f"event-{this_event.id}-base-image.{suffix}",
    )
