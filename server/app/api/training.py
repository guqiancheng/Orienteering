"""Post-event reuse training endpoints (v2 P5, Gates G13–G16, G20, G29).

All writes target only ``training_runs`` and ``run_tracks``
(``owner_type='TRAINING'``). Formal ``runs``, leaderboards, headcounts,
``max_runners`` and ``events.state_version`` are never modified.
"""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import COMMON_ERROR_RESPONSES, ApiError
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.models import Checkpoint, Event, RunTrack, TrainingRun
from app.schemas import (
    ErrorResponse,
    PrepareTrainingRunRequest,
    PrepareTrainingRunResponse,
    TrackUploadRequest,
    TrackUploadResponse,
    TrainingCourseItem,
    TrainingCourseListResponse,
    TrainingFinishRequest,
    TrainingFinishResponse,
    TrainingRunResponse,
)
from app.services.athlete_auth import require_athlete
from app.services.db_locking import write_transaction as _write_transaction
from app.services.poster import PosterControlRow, render_training_run_poster
from app.services.run_helpers import control_count as _control_count
from app.services.run_helpers import control_rows as _control_rows
from app.services.run_helpers import get_event as _get_event
from app.services.tracks import (
    TrackPayloadTooLargeError,
    TrackPayloadValidationError,
    evaluate_track_status,
    expected_lists_match,
    merge_expected_keys,
    missing_expected_keys,
    parse_track_segment,
)
from app.services.training import (
    TRAINING_WINDOW_MS,
    build_training_run_response,
    canonical_training_finish_sha256,
    ensure_training_window_open,
    get_training_run,
    issue_training_upload_token,
    ordered_training_uploaded_keys,
    require_athlete_allow_inactive,
    require_training_upload_token,
    score_training_punches,
)

TRAINING_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}
TRAINING_ERROR_RESPONSES[413] = {
    "model": ErrorResponse,
    "description": "Compressed, decompressed or point-count track segment limit exceeded",
}

router = APIRouter(tags=["athlete"], responses=TRAINING_ERROR_RESPONSES)
Db = Annotated[Session, Depends(get_db)]


async def _raw_request_body(request: Request) -> bytes:
    return await request.body()


RawBody = Annotated[bytes, Depends(_raw_request_body)]

_FAILURE_REASON_LABELS = {
    "MISSING": "缺件",
    "NOT_PASSED": "未通过",
    "OUT_OF_ORDER": "顺序错误",
}


def _owned_training_run(db: Session, athlete_id: int, training_run_id: int) -> TrainingRun:
    run = get_training_run(db, training_run_id)
    if run.athlete_id != athlete_id:
        raise ApiError(403, "FORBIDDEN", "Training run does not belong to the current athlete")
    return run


@router.get(
    "/athlete/training-courses",
    response_model=TrainingCourseListResponse,
    operation_id="listTrainingCourses",
    summary="List ENDED events open for post-event training (no map image URL)",
)
def list_training_courses(request: Request, db: Db) -> TrainingCourseListResponse:
    require_athlete(request, db)
    events = list(
        db.scalars(
            select(Event)
            .where(
                Event.status == "ENDED",
                Event.allow_post_event_training.is_(True),
                Event.deleted_at.is_(None),
            )
            .order_by(Event.ended_at.desc(), Event.id.desc())
        ).all()
    )
    event_ids = [event.id for event in events]
    counts: dict[int, int] = {}
    if event_ids:
        rows = db.execute(
            select(Checkpoint.event_id, func.count(Checkpoint.id))
            .where(Checkpoint.event_id.in_(event_ids), Checkpoint.kind == "CONTROL")
            .group_by(Checkpoint.event_id)
        ).all()
        counts = {int(event_id): int(cnt) for event_id, cnt in rows}
    items = [
        TrainingCourseItem(
            event_id=event.id,
            name=event.name,
            status=event.status,
            rule_version=event.rule_version,
            control_count=counts.get(event.id, 0),
            total_distance_m=event.total_distance_m,
            ended_at=event.ended_at,
            allow_post_event_training=event.allow_post_event_training,
        )
        for event in events
    ]
    return TrainingCourseListResponse(items=items)


@router.post(
    "/athlete/training-runs/prepare",
    response_model=PrepareTrainingRunResponse,
    operation_id="prepareTrainingRun",
    summary="Prepare (or idempotently replay) a post-event training run with a fixed 72h window",
)
def prepare_training_run(
    payload: PrepareTrainingRunRequest,
    request: Request,
    db: Db,
) -> PrepareTrainingRunResponse:
    settings: Settings = request.app.state.settings
    athlete = require_athlete_allow_inactive(request, db)
    client_training_id = payload.client_training_id.strip()
    if not client_training_id:
        raise ApiError(422, "VALIDATION_ERROR", "client_training_id must not be blank")

    with _write_transaction(db):
        existing = db.scalar(
            select(TrainingRun).where(
                TrainingRun.athlete_id == athlete.id,
                TrainingRun.client_training_id == client_training_id,
            )
        )
        now_ms = utc_now_ms()
        if existing is not None:
            if existing.event_id != payload.event_id:
                raise ApiError(
                    409,
                    "TRAINING_CONFLICT",
                    "client_training_id was already used for a different event",
                )
            ensure_training_window_open(existing, now_ms)
            event = _get_event(db, existing.event_id)
            token = issue_training_upload_token(
                settings,
                athlete_id=existing.athlete_id,
                training_run_id=existing.id,
                expires_at=existing.expires_at,
            )
            return PrepareTrainingRunResponse(
                training_run_id=existing.id,
                event_id=existing.event_id,
                event_name=event.name,
                athlete_id=existing.athlete_id,
                status=existing.status,
                rule_version=existing.rule_version,
                control_count=_control_count(db, event.id),
                total_distance_m=event.total_distance_m,
                group_name_snapshot=existing.group_name_snapshot,
                prepared_at=existing.prepared_at,
                expires_at=existing.expires_at,
                training_upload_token=token,
                replayed=True,
            )

        if not athlete.is_active:
            raise ApiError(403, "ATHLETE_INACTIVE", "Athlete account is inactive")
        event = _get_event(db, payload.event_id)
        if event.status != "ENDED" or not event.allow_post_event_training:
            raise ApiError(
                409,
                "TRAINING_DISABLED",
                "Post-event training is not enabled for this event",
            )
        prepared_at = now_ms
        expires_at = prepared_at + TRAINING_WINDOW_MS
        run = TrainingRun(
            event_id=event.id,
            athlete_id=athlete.id,
            client_training_id=client_training_id,
            status="IN_PROGRESS",
            rule_version=event.rule_version,
            group_name_snapshot=athlete.group_name,
            prepared_at=prepared_at,
            expires_at=expires_at,
        )
        db.add(run)
        db.flush()
        token = issue_training_upload_token(
            settings,
            athlete_id=run.athlete_id,
            training_run_id=run.id,
            expires_at=run.expires_at,
        )
        response = PrepareTrainingRunResponse(
            training_run_id=run.id,
            event_id=run.event_id,
            event_name=event.name,
            athlete_id=run.athlete_id,
            status=run.status,
            rule_version=run.rule_version,
            control_count=_control_count(db, event.id),
            total_distance_m=event.total_distance_m,
            group_name_snapshot=run.group_name_snapshot,
            prepared_at=run.prepared_at,
            expires_at=run.expires_at,
            training_upload_token=token,
            replayed=False,
        )
        db.commit()
        return response


@router.get(
    "/athlete/training-runs/{id}",
    response_model=TrainingRunResponse,
    operation_id="getTrainingRun",
    summary="Get one owned post-event training run detail",
)
def get_training_run_detail(id: int, request: Request, db: Db) -> TrainingRunResponse:
    athlete = require_athlete(request, db)
    run = _owned_training_run(db, athlete.id, id)
    event = _get_event(db, run.event_id)
    return build_training_run_response(
        run,
        event_name=event.name,
        control_count=_control_count(db, event.id),
    )


@router.get(
    "/athlete/training-runs/{id}/poster.png",
    operation_id="generateTrainingRunPoster",
    summary="Render one owned training run as a personal poster PNG on demand",
    responses={
        200: {
            "description": "Rendered training poster PNG (never stored under media/)",
            "content": {"image/png": {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
def generate_training_run_poster(id: int, request: Request, db: Db) -> Response:
    athlete = require_athlete(request, db)
    run = _owned_training_run(db, athlete.id, id)
    event = _get_event(db, run.event_id)
    controls_total = _control_count(db, event.id)
    poster_controls: list[PosterControlRow] = []
    for raw in run.punch_detail or []:
        if not isinstance(raw, dict):
            continue
        seq = raw.get("seq")
        if isinstance(seq, bool) or not isinstance(seq, int):
            continue
        expected_code = raw.get("expected_code")
        failure_reason = raw.get("failure_reason")
        poster_controls.append(
            PosterControlRow(
                seq=seq,
                code=expected_code if isinstance(expected_code, str) else None,
                passed=raw.get("passed") is True,
                status_text=(
                    _FAILURE_REASON_LABELS.get(str(failure_reason))
                    if failure_reason is not None
                    else None
                ),
            )
        )
    png = render_training_run_poster(
        event_name=event.name,
        player_name=athlete.name,
        member_code=athlete.member_code,
        group_name=run.group_name_snapshot,
        status=run.status,
        outcome=run.outcome,
        duration_ms=run.duration_ms,
        clock_anomaly=run.clock_anomaly,
        control_count=controls_total,
        controls=poster_controls,
        prepared_at=run.prepared_at,
        finished_at=run.finished_received_at,
        expired=run.status == "IN_PROGRESS" and utc_now_ms() > run.expires_at,
    )
    return Response(content=png, media_type="image/png")


@router.post(
    "/athlete/training-runs/{id}/finish",
    response_model=TrainingFinishResponse,
    operation_id="finishTrainingRun",
    summary="Step 1 of training submission: idempotent payload hash and GPS scoring",
)
def finish_training_run(
    id: int,
    payload: TrainingFinishRequest,
    raw_body: RawBody,
    request: Request,
    db: Db,
) -> TrainingFinishResponse:
    require_training_upload_token(request, db, id)
    normalized_sha = payload.payload_sha256.lower()

    with _write_transaction(db):
        run = require_training_upload_token(request, db, id)
        now_ms = utc_now_ms()
        ensure_training_window_open(run, now_ms)
        if normalized_sha != canonical_training_finish_sha256(raw_body):
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                "payload_sha256 does not match the canonical finish payload",
            )
        event = _get_event(db, run.event_id)
        controls = _control_rows(db, event.id)

        if run.status == "SUBMITTED":
            if run.payload_sha256 == normalized_sha:
                base = build_training_run_response(
                    run,
                    event_name=event.name,
                    control_count=len(controls),
                    now_ms=now_ms,
                )
                return TrainingFinishResponse(**base.model_dump(), deduplicated=True)
            raise ApiError(
                409,
                "TRAINING_CONFLICT",
                "Training run was already submitted with a different payload",
            )
        if run.status != "IN_PROGRESS":
            raise ApiError(
                409,
                "TRAINING_CONFLICT",
                f"Training run cannot be finished from status {run.status}",
            )

        result, punch_detail = score_training_punches(
            event=event,
            controls=controls,
            rule_version=run.rule_version,
            payload=payload,
        )

        uploaded_keys = ordered_training_uploaded_keys(db, run.id)
        if payload.expected_segment_keys:
            run.expected_track_segments = merge_expected_keys(
                list(payload.expected_segment_keys),
                uploaded_keys,
                existing=(
                    list(run.expected_track_segments)
                    if run.expected_track_segments is not None
                    else None
                ),
            )
        elif run.expected_track_segments is None and uploaded_keys:
            run.expected_track_segments = list(uploaded_keys)

        run.status = "SUBMITTED"
        run.payload_sha256 = normalized_sha
        run.started_at_device = payload.started_at_device
        run.started_boot_id = payload.started_boot_id
        run.started_elapsed_ms = payload.started_elapsed_ms
        if run.server_started_at is None:
            run.server_started_at = run.prepared_at
        run.finished_at_device = payload.finished_at_device
        run.finished_boot_id = payload.finished_boot_id
        run.finished_elapsed_ms = payload.finished_elapsed_ms
        run.duration_ms = result.duration_ms
        run.clock_anomaly = result.clock_anomaly
        run.outcome = result.outcome
        run.punch_detail = punch_detail
        run.finished_received_at = now_ms

        next_status = evaluate_track_status(run.expected_track_segments, set(uploaded_keys))
        if next_status is not None:
            run.track_status = next_status

        base = build_training_run_response(
            run,
            event_name=event.name,
            control_count=len(controls),
            now_ms=now_ms,
        )
        response = TrainingFinishResponse(**base.model_dump(), deduplicated=False)
        db.commit()
        return response


@router.put(
    "/athlete/training-runs/{id}/track",
    response_model=TrackUploadResponse,
    operation_id="uploadTrainingTrack",
    summary="Step 2 of training submission: upload one gzip-compressed track segment",
)
def upload_training_track(
    id: int,
    payload: TrackUploadRequest,
    request: Request,
    db: Db,
) -> TrackUploadResponse:
    run = require_training_upload_token(request, db, id)
    ensure_training_window_open(run, utc_now_ms())

    try:
        parsed = parse_track_segment(payload.points_gzip_base64)
    except TrackPayloadTooLargeError as exc:
        raise ApiError(413, "TRACK_TOO_LARGE", str(exc)) from exc
    except TrackPayloadValidationError as exc:
        raise ApiError(422, "VALIDATION_ERROR", str(exc)) from exc

    with _write_transaction(db):
        run = require_training_upload_token(request, db, id)
        ensure_training_window_open(run, utc_now_ms())

        expected = payload.expected_segment_keys
        if expected is not None and len(expected) > 0:
            uploaded_before = ordered_training_uploaded_keys(db, run.id)
            if run.expected_track_segments is None:
                run.expected_track_segments = merge_expected_keys(
                    list(expected), uploaded_before
                )
            elif not expected_lists_match(run.expected_track_segments, expected):
                existing_list = list(run.expected_track_segments)
                existing_set = set(existing_list)
                if not existing_set or existing_set <= set(uploaded_before):
                    run.expected_track_segments = merge_expected_keys(
                        list(expected), uploaded_before, existing=existing_list
                    )
                else:
                    raise ApiError(
                        409,
                        "TRACK_CONFLICT",
                        "Expected segment keys differ from the sealed list",
                    )

        existing = db.scalar(
            select(RunTrack).where(
                RunTrack.owner_type == "TRAINING",
                RunTrack.training_run_id == run.id,
                RunTrack.segment_key == payload.segment_key,
            )
        )
        deduplicated = False
        if existing is not None:
            if existing.content_sha256 != parsed.content_sha256:
                raise ApiError(
                    409,
                    "TRACK_CONFLICT",
                    "Segment already exists with different content",
                )
            deduplicated = True
            track = existing
        else:
            max_seq = int(
                db.scalar(
                    select(func.max(RunTrack.segment_seq)).where(
                        RunTrack.owner_type == "TRAINING",
                        RunTrack.training_run_id == run.id,
                    )
                )
                or 0
            )
            now_ms = utc_now_ms()
            track = RunTrack(
                owner_type="TRAINING",
                run_id=None,
                event_id=None,
                training_run_id=run.id,
                segment_key=payload.segment_key,
                segment_seq=max_seq + 1,
                start_boot_id=payload.start_boot_id,
                start_elapsed_ms=payload.start_elapsed_ms,
                content_sha256=parsed.content_sha256,
                point_count=parsed.point_count,
                cleaned_point_count=parsed.cleaned_point_count,
                total_distance_m=parsed.total_distance_m,
                points_blob=parsed.compressed_bytes,
                uploaded_at=now_ms,
            )
            db.add(track)
            db.flush()

        uploaded_keys = set(ordered_training_uploaded_keys(db, run.id))
        if run.finished_received_at is not None:
            next_status = evaluate_track_status(run.expected_track_segments, uploaded_keys)
            if next_status is not None and run.track_status != next_status:
                run.track_status = next_status
        elif run.track_status == "NONE":
            run.track_status = "RECORDING"

        expected_segments = (
            list(run.expected_track_segments)
            if run.expected_track_segments is not None
            else None
        )
        missing = missing_expected_keys(expected_segments, uploaded_keys)
        response = TrackUploadResponse(
            owner_type="TRAINING",
            owner_id=run.id,
            event_id=run.event_id,
            segment_id=track.id,
            segment_key=track.segment_key,
            segment_seq=track.segment_seq,
            content_sha256=track.content_sha256,
            point_count=track.point_count,
            cleaned_point_count=track.cleaned_point_count,
            total_distance_m=track.total_distance_m,
            track_status=run.track_status,
            expected_track_segments=expected_segments,
            missing_segment_keys=missing,
            uploaded_at=track.uploaded_at,
            deduplicated=deduplicated,
        )
        db.commit()
        return response
