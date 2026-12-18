"""Race track segment upload and window enforcement (v2 P4)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import COMMON_ERROR_RESPONSES, ApiError
from app.api.player import _require_run_token
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.models import Event, Run, RunTrack
from app.schemas import ErrorResponse, TrackUploadRequest, TrackUploadResponse
from app.services.db_locking import write_transaction as _write_transaction
from app.services.run_helpers import get_event as _get_event
from app.services.run_helpers import get_run as _get_run
from app.services.tracks import (
    TrackPayloadTooLargeError,
    TrackPayloadValidationError,
    evaluate_track_status,
    expected_lists_match,
    merge_expected_keys,
    missing_expected_keys,
    parse_track_segment,
)

_HOUR_MS = 3_600_000

TRACK_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}
TRACK_ERROR_RESPONSES[413] = {
    "model": ErrorResponse,
    "description": "Compressed, decompressed or point-count track segment limit exceeded",
}

router = APIRouter(tags=["player"], responses=TRACK_ERROR_RESPONSES)


def _ensure_track_window_open(event: Event, settings: Settings, now_ms: int) -> None:
    if event.status == "PUBLISHED":
        return
    if event.status == "ENDED":
        if event.ended_at is None:
            raise ApiError(410, "TRACK_WINDOW_CLOSED", "Track upload window is closed")
        deadline = event.ended_at + settings.track_upload_grace_hours * _HOUR_MS
        if now_ms > deadline:
            raise ApiError(410, "TRACK_WINDOW_CLOSED", "Track upload window is closed")
        return
    raise ApiError(409, "EVENT_NOT_PUBLISHED", "Event is not published")


def _require_member_run(run: Run) -> None:
    if run.entry_mode != "MEMBER":
        raise ApiError(409, "TRACK_NOT_ALLOWED", "Lightweight runs do not accept track uploads")


def _uploaded_keys(db: Session, run_id: int) -> set[str]:
    return set(_ordered_uploaded_keys(db, run_id))


def _ordered_uploaded_keys(db: Session, run_id: int) -> list[str]:
    return list(
        db.scalars(
            select(RunTrack.segment_key)
            .where(RunTrack.owner_type == "RACE", RunTrack.run_id == run_id)
            .order_by(RunTrack.segment_seq)
        ).all()
    )


@router.put(
    "/runs/{id}/track",
    response_model=TrackUploadResponse,
    operation_id="uploadRunTrack",
    summary="Upload one gzip-compressed track segment for a member run",
)
def upload_run_track(
    id: int,
    payload: TrackUploadRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> TrackUploadResponse:
    settings: Settings = request.app.state.settings

    # Cheap contract checks first; heavy parsing happens outside the write lock.
    run = _get_run(db, id)
    _require_run_token(request, run)
    _require_member_run(run)
    _ensure_track_window_open(_get_event(db, run.event_id), settings, utc_now_ms())

    try:
        parsed = parse_track_segment(payload.points_gzip_base64)
    except TrackPayloadTooLargeError as exc:
        raise ApiError(413, "TRACK_TOO_LARGE", str(exc)) from exc
    except TrackPayloadValidationError as exc:
        raise ApiError(422, "VALIDATION_ERROR", str(exc)) from exc

    with _write_transaction(db):
        run = _get_run(db, id)
        _require_run_token(request, run)
        _require_member_run(run)
        event = _get_event(db, run.event_id)
        _ensure_track_window_open(event, settings, utc_now_ms())

        expected = payload.expected_segment_keys
        if expected is not None and len(expected) > 0:
            if run.expected_track_segments is None:
                run.expected_track_segments = merge_expected_keys(
                    list(expected), _ordered_uploaded_keys(db, run.id)
                )
            elif not expected_lists_match(run.expected_track_segments, expected):
                existing_list = list(run.expected_track_segments)
                existing_set = set(existing_list)
                uploaded_before = _ordered_uploaded_keys(db, run.id)
                if not existing_set or existing_set <= set(uploaded_before):
                    # Empty placeholder or an already-delivered sealed list may be
                    # expanded ("补写") by a later manifest.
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
                RunTrack.owner_type == "RACE",
                RunTrack.run_id == run.id,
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
                        RunTrack.owner_type == "RACE", RunTrack.run_id == run.id
                    )
                )
                or 0
            )
            now = utc_now_ms()
            track = RunTrack(
                owner_type="RACE",
                run_id=run.id,
                event_id=run.event_id,
                segment_key=payload.segment_key,
                segment_seq=max_seq + 1,
                start_boot_id=payload.start_boot_id,
                start_elapsed_ms=payload.start_elapsed_ms,
                content_sha256=parsed.content_sha256,
                point_count=parsed.point_count,
                cleaned_point_count=parsed.cleaned_point_count,
                total_distance_m=parsed.total_distance_m,
                points_blob=parsed.compressed_bytes,
                uploaded_at=now,
            )
            db.add(track)
            db.flush()

        uploaded_keys = _uploaded_keys(db, run.id)
        if run.finish_received_at is not None:
            next_status = evaluate_track_status(run.expected_track_segments, uploaded_keys)
            if next_status is not None and run.track_status != next_status:
                run.track_status = next_status
        elif run.track_status == "NONE":
            # Runtime uploads before finish-intent must not claim completion.
            run.track_status = "RECORDING"
        expected_segments = (
            list(run.expected_track_segments)
            if run.expected_track_segments is not None
            else None
        )
        missing = missing_expected_keys(expected_segments, uploaded_keys)
        response = TrackUploadResponse(
            owner_type="RACE",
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
