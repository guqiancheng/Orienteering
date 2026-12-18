"""Post-event reuse training domain services and upload-token auth (v2 P5).

Provides:
- Independent ``training_upload_token`` signing and verification using
  ``itsdangerous`` with isolated salt ``orienteering-training-upload``, bound
  to ``(athlete_id, training_run_id, expires_at)``.
- Fixed 72-hour window enforcement (``TRAINING_WINDOW_CLOSED``).
- Sequential GPS-only punch evaluation (no photos, no OCR) and scoring via
  the shared ``app.domain.scoring.score_run`` engine using the snapshotted
  ``rule_version``.
- Helpers to keep training strictly isolated to ``training_runs`` and
  ``run_tracks`` with ``owner_type='TRAINING'``.
"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from collections.abc import Sequence
from typing import Any

from fastapi import Request
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ApiError
from app.config import Settings
from app.db import utc_now_ms
from app.domain.geo import distance_wgs84_to_gcj02_m
from app.domain.scoring import Attempt as ScoringAttempt
from app.domain.scoring import (
    ClockPoint,
    ScoreResult,
    _evaluate_clock,
    score_run,
)
from app.models import Athlete, Checkpoint, Event, RunTrack, TrainingRun
from app.schemas import (
    TrainingFinishRequest,
    TrainingPunchAttemptResult,
    TrainingPunchResultItem,
    TrainingRunResponse,
)
from app.services.athlete_auth import ATHLETE_TOKEN_TTL_SECONDS
from app.services.athlete_auth import _serializer as _athlete_serializer

#: Isolated salt so training upload tokens can never interchange with Admin,
#: EventAdmin, Athlete or Run tokens (Gate G20).
TRAINING_UPLOAD_TOKEN_SALT = "orienteering-training-upload"
TRAINING_WINDOW_HOURS = 72
TRAINING_WINDOW_MS = TRAINING_WINDOW_HOURS * 3_600_000

#: GPS fixes coarser than 50 m always fail training punch verification.
MAX_TRAINING_GPS_ACCURACY_M = 50.0


def _serializer(settings: Settings) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(settings.app_secret_key, salt=TRAINING_UPLOAD_TOKEN_SALT)


def issue_training_upload_token(
    settings: Settings,
    *,
    athlete_id: int,
    training_run_id: int,
    expires_at: int,
) -> str:
    """Sign a ``training_upload_token`` bound to ``(athlete_id, training_run_id)``."""

    return _serializer(settings).dumps(
        {
            "role": "training_upload",
            "athlete_id": athlete_id,
            "training_run_id": training_run_id,
            "expires_at": expires_at,
        }
    )


def get_training_run(db: Session, training_run_id: int) -> TrainingRun:
    run = db.get(TrainingRun, training_run_id)
    if run is None:
        raise ApiError(404, "TRAINING_RUN_NOT_FOUND", f"Training run {training_run_id} not found")
    return run


def ensure_training_window_open(training_run: TrainingRun, now_ms: int) -> None:
    if now_ms > training_run.expires_at:
        raise ApiError(410, "TRAINING_WINDOW_CLOSED", "Training upload window is closed")


def require_athlete_allow_inactive(request: Request, db: Session) -> Athlete:
    """Validate an athlete bearer token without rejecting deactivated accounts.

    Used only by ``POST /athlete/training-runs/prepare`` so an already-prepared
    training run can still replay idempotently if the account was deactivated
    after the initial prepare (design §3.3). New prepares still require
    ``athlete.is_active == True``.
    """

    authorization = request.headers.get("authorization")
    if not authorization or not authorization.startswith("Bearer "):
        raise ApiError(401, "UNAUTHORIZED", "Athlete bearer token is required")
    token = authorization[len("Bearer ") :].strip()
    if not token:
        raise ApiError(401, "UNAUTHORIZED", "Athlete bearer token is required")
    settings: Settings = request.app.state.settings
    try:
        claims = _athlete_serializer(settings).loads(token, max_age=ATHLETE_TOKEN_TTL_SECONDS)
    except SignatureExpired as exc:
        raise ApiError(401, "TOKEN_EXPIRED", "Athlete token has expired, log in again") from exc
    except BadSignature as exc:
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid") from exc
    if not isinstance(claims, dict) or claims.get("role") != "athlete":
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid")
    athlete_id = claims.get("athlete_id")
    token_version = claims.get("token_version")
    if (
        type(athlete_id) is not int
        or athlete_id < 1
        or type(token_version) is not int
        or token_version < 1
    ):
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid")
    athlete = db.get(Athlete, athlete_id)
    if athlete is None or athlete.token_version != token_version:
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid")
    return athlete


def require_training_upload_token(
    request: Request, db: Session, training_run_id: int
) -> TrainingRun:
    """Validate ``training_upload_token`` against the target training run.

    Intentionally does NOT re-check ``athlete.is_active`` or
    ``event.allow_post_event_training``: once legally prepared, a training run
    remains submittable until its frozen ``expires_at`` (design §3.3).
    """

    authorization = request.headers.get("authorization")
    if not authorization or not authorization.startswith("Bearer "):
        raise ApiError(401, "UNAUTHORIZED", "Training upload token is required")
    token = authorization[len("Bearer ") :].strip()
    if not token:
        raise ApiError(401, "UNAUTHORIZED", "Training upload token is required")
    settings: Settings = request.app.state.settings
    try:
        # Verify the signature without a signature-age cap: once the 72h
        # business window has closed (even days offline) callers must get
        # 410 TRAINING_WINDOW_CLOSED from the frozen ``expires_at`` check.
        claims = _serializer(settings).loads(token)
    except BadSignature as exc:
        raise ApiError(401, "INVALID_TOKEN", "Training upload token is invalid") from exc
    if not isinstance(claims, dict) or claims.get("role") != "training_upload":
        raise ApiError(401, "INVALID_TOKEN", "Training upload token is invalid")
    athlete_id = claims.get("athlete_id")
    claimed_run_id = claims.get("training_run_id")
    expires_at = claims.get("expires_at")
    if (
        type(athlete_id) is not int
        or athlete_id < 1
        or type(claimed_run_id) is not int
        or claimed_run_id < 1
        or type(expires_at) is not int
        or expires_at < 0
    ):
        raise ApiError(401, "INVALID_TOKEN", "Training upload token is invalid")
    if claimed_run_id != training_run_id:
        raise ApiError(401, "INVALID_TOKEN", "Training upload token does not match this run")
    training_run = get_training_run(db, training_run_id)
    if (
        training_run.athlete_id != athlete_id
        or training_run.expires_at != expires_at
    ):
        raise ApiError(401, "INVALID_TOKEN", "Training upload token is invalid")
    ensure_training_window_open(training_run, utc_now_ms())
    return training_run


class _RawJsonNumber(str):
    """Keeps a received JSON number literal verbatim during canonicalization."""


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"Non-standard JSON constant is not allowed: {value}")


def _canonical_json_text(value: Any) -> str:
    if isinstance(value, _RawJsonNumber):
        return str(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if value is True:
        return "true"
    if value is False:
        return "false"
    if value is None:
        return "null"
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json_text(item) for item in value) + "]"
    if isinstance(value, dict):
        parts = [
            f"{json.dumps(key, ensure_ascii=False)}:{_canonical_json_text(value[key])}"
            for key in sorted(value)
        ]
        return "{" + ",".join(parts) + "}"
    raise ApiError(
        422, "VALIDATION_ERROR", "Finish payload contains an unsupported JSON value"
    )


def canonical_training_finish_sha256(raw_body: bytes) -> str:
    """Recompute the documented canonical SHA-256 from the raw finish JSON body.

    Uses the received JSON text as the source of truth so number literals stay
    verbatim (JavaScript's ``8`` stays ``8`` instead of Pydantic's ``8.0``).
    Keys are sorted, separators compacted and non-ASCII characters emitted as
    UTF-8 while omitting the top-level ``payload_sha256`` field.
    """

    try:
        parsed = json.loads(
            raw_body,
            parse_float=_RawJsonNumber,
            parse_int=_RawJsonNumber,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError, TypeError) as exc:
        raise ApiError(
            422, "VALIDATION_ERROR", "Finish payload is not valid JSON"
        ) from exc
    if not isinstance(parsed, dict):
        raise ApiError(422, "VALIDATION_ERROR", "Finish payload must be a JSON object")
    parsed.pop("payload_sha256", None)
    return hashlib.sha256(_canonical_json_text(parsed).encode("utf-8")).hexdigest()


def ordered_training_uploaded_keys(db: Session, training_run_id: int) -> list[str]:
    return list(
        db.scalars(
            select(RunTrack.segment_key)
            .where(
                RunTrack.owner_type == "TRAINING",
                RunTrack.training_run_id == training_run_id,
            )
            .order_by(RunTrack.segment_seq)
        ).all()
    )


def evaluate_training_punch_gps(
    *,
    is_mock_location: bool,
    lng_wgs84: float | None,
    lat_wgs84: float | None,
    accuracy_m: float | None,
    control: Checkpoint,
    gps_radius_m: int,
) -> bool:
    """Return True only for a real, accurate WGS84 fix inside the control radius."""

    if is_mock_location:
        return False
    if lng_wgs84 is None or lat_wgs84 is None:
        return False
    if accuracy_m is None or accuracy_m > MAX_TRAINING_GPS_ACCURACY_M:
        return False
    if control.lng_gcj02 is None or control.lat_gcj02 is None:
        return False
    distance_m = distance_wgs84_to_gcj02_m(
        (lng_wgs84, lat_wgs84), (control.lng_gcj02, control.lat_gcj02)
    )
    return distance_m <= gps_radius_m


def score_training_punches(
    *,
    event: Event,
    controls: Sequence[Checkpoint],
    rule_version: str,
    payload: TrainingFinishRequest,
) -> tuple[ScoreResult, list[dict[str, Any]]]:
    """Evaluate GPS punches and score them under ``rule_version``."""

    controls_by_seq = {cp.seq: cp for cp in controls}
    n = len(controls)
    scoring_attempts: list[ScoringAttempt] = []
    attempts_by_seq: dict[int, list[TrainingPunchAttemptResult]] = defaultdict(list)
    seen_attempt_seqs: set[int] = set()

    for punch in payload.punches:
        if punch.seq not in controls_by_seq:
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                f"Punch seq {punch.seq} is outside event controls",
            )
        if punch.attempt_seq in seen_attempt_seqs:
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                f"Duplicate attempt_seq {punch.attempt_seq}",
            )
        seen_attempt_seqs.add(punch.attempt_seq)
        control = controls_by_seq[punch.seq]
        gps_pass = evaluate_training_punch_gps(
            is_mock_location=punch.is_mock_location,
            lng_wgs84=punch.lng_wgs84,
            lat_wgs84=punch.lat_wgs84,
            accuracy_m=punch.accuracy_m,
            control=control,
            gps_radius_m=event.gps_radius_m,
        )
        scoring_attempts.append(
            ScoringAttempt(
                attempt_id=str(punch.attempt_seq),
                seq=punch.seq,
                attempt_seq=punch.attempt_seq,
                captured_boot_id=punch.captured_boot_id,
                captured_elapsed_ms=punch.captured_elapsed_ms,
                gps_pass=gps_pass,
                ocr_pass=False,
                captured_at_device=punch.captured_at_device,
            )
        )
        attempts_by_seq[punch.seq].append(
            TrainingPunchAttemptResult(
                attempt_seq=punch.attempt_seq,
                captured_at_device=punch.captured_at_device,
                captured_boot_id=punch.captured_boot_id,
                captured_elapsed_ms=punch.captured_elapsed_ms,
                lng_wgs84=punch.lng_wgs84,
                lat_wgs84=punch.lat_wgs84,
                accuracy_m=punch.accuracy_m,
                gps_fix_age_ms=punch.gps_fix_age_ms,
                gps_provider=punch.gps_provider,
                is_mock_location=punch.is_mock_location,
                gps_pass=gps_pass,
            )
        )

    started = ClockPoint(payload.started_boot_id, payload.started_elapsed_ms)
    finished = ClockPoint(payload.finished_boot_id, payload.finished_elapsed_ms)

    if n == 0:
        duration_ms, clock_anomaly = _evaluate_clock(started, finished, scoring_attempts)
        result = ScoreResult(
            outcome="VALID",
            duration_ms=duration_ms,
            clock_anomaly=clock_anomaly,
            controls=(),
        )
        return result, []

    result = score_run(
        n=n,
        started=started,
        finished=finished,
        attempts=scoring_attempts,
        finish_type="FINISHED",
        rule_version=rule_version,
    )
    score_by_seq = {item.seq: item for item in result.controls}
    detail: list[dict[str, Any]] = []
    for control in controls:
        scored = score_by_seq[control.seq]
        ordered_attempts = sorted(
            attempts_by_seq.get(control.seq, []), key=lambda item: item.attempt_seq
        )
        item = TrainingPunchResultItem(
            seq=control.seq,
            expected_code=control.code,
            passed=scored.passed,
            failure_reason=scored.failure_reason,
            adopted_attempt_seq=(
                int(scored.adopted.attempt_seq) if scored.adopted is not None else None
            ),
            attempts=ordered_attempts,
        )
        detail.append(item.model_dump(mode="json"))
    return result, detail


def build_training_run_response(
    run: TrainingRun,
    *,
    event_name: str | None,
    control_count: int,
    now_ms: int | None = None,
) -> TrainingRunResponse:
    current = utc_now_ms() if now_ms is None else now_ms
    return TrainingRunResponse(
        training_run_id=run.id,
        event_id=run.event_id,
        event_name=event_name,
        control_count=control_count,
        athlete_id=run.athlete_id,
        client_training_id=run.client_training_id,
        status=run.status,
        rule_version=run.rule_version,
        group_name_snapshot=run.group_name_snapshot,
        payload_sha256=run.payload_sha256,
        started_at_device=run.started_at_device,
        started_boot_id=run.started_boot_id,
        started_elapsed_ms=run.started_elapsed_ms,
        server_started_at=run.server_started_at,
        finished_at_device=run.finished_at_device,
        finished_boot_id=run.finished_boot_id,
        finished_elapsed_ms=run.finished_elapsed_ms,
        duration_ms=run.duration_ms,
        clock_anomaly=run.clock_anomaly,
        outcome=run.outcome,
        track_status=run.track_status,
        expected_track_segments=(
            list(run.expected_track_segments)
            if run.expected_track_segments is not None
            else None
        ),
        expired=run.status == "IN_PROGRESS" and current > run.expires_at,
        prepared_at=run.prepared_at,
        expires_at=run.expires_at,
        finished_received_at=run.finished_received_at,
        punch_detail=(
            [TrainingPunchResultItem.model_validate(item) for item in run.punch_detail]
            if run.punch_detail is not None
            else None
        ),
    )
