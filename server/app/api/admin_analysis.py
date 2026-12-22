"""Coach analysis, lazy track segments and arbitration track reference (v2 P6)."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.admin_auth import require_admin
from app.api.errors import COMMON_ERROR_RESPONSES, ApiError
from app.api.event_admin import _require_event_access
from app.db import get_db, utc_now_ms
from app.domain.geo import wgs84_to_gcj02
from app.models import Event, Run, RunTrack, TrainingRun
from app.schemas import (
    AnalysisScope,
    EntryMode,
    EventAnalysisResponse,
    TrackOwnerType,
    TrackReferenceResponse,
    TrackSegmentsResponse,
)
from app.services.analysis import (
    TRACK_STREAM_BATCH,
    _build_leg_detours,
    _build_stop_hotspots,
    _consume_track,
    _device_prefix_expr,
    _flush_owner,
    _HeatGrid,
    _leg_direct_distances,
    _registration_result,
    _ScanAggregate,
    _start_owner,
    _stream_owner_rows,
    build_event_analysis,
    build_track_reference,
    iter_track_points,
    load_owner_segments,
    read_snapshot,
    registration_controls_from_checkpoints,
)
from app.services.event_helpers import base_image, ordered_checkpoints
from app.services.image_registration import choose_origin
from app.services.run_helpers import get_event, get_run

ANALYSIS_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}

router = APIRouter(tags=["admin-analysis"], responses=ANALYSIS_ERROR_RESPONSES)
Db = Annotated[Session, Depends(get_db)]


def _race_time_expr():
    return func.coalesce(Run.started_at_device, Run.server_started_at, Run.finished_at_device)


def _training_time_expr():
    return func.coalesce(
        TrainingRun.started_at_device,
        TrainingRun.server_started_at,
        TrainingRun.finished_at_device,
        TrainingRun.prepared_at,
    )


def _range_conditions(column, start_at: int | None, end_at: int | None) -> list[Any]:
    conditions: list[Any] = []
    if start_at is not None:
        conditions.append(column >= start_at)
    if end_at is not None:
        conditions.append(column <= end_at)
    return conditions


def _iter_filtered_scope_blobs(
    db: Session,
    event_id: int,
    scope: AnalysisScope,
    start_at: int | None,
    end_at: int | None,
):
    """Stream track blobs whose owner activity time falls inside the range."""

    if scope in (AnalysisScope.RACE, AnalysisScope.COMPARE):
        statement = (
            select(RunTrack.id, RunTrack.points_blob)
            .join(Run, Run.id == RunTrack.run_id)
            .where(
                RunTrack.owner_type == "RACE",
                RunTrack.event_id == event_id,
                *_range_conditions(_race_time_expr(), start_at, end_at),
            )
            .order_by(RunTrack.id)
        )
        for track_id, blob in db.execute(statement).yield_per(TRACK_STREAM_BATCH):
            yield int(track_id), blob
    if scope in (AnalysisScope.TRAINING, AnalysisScope.COMPARE):
        statement = (
            select(RunTrack.id, RunTrack.points_blob)
            .join(TrainingRun, TrainingRun.id == RunTrack.training_run_id)
            .where(
                RunTrack.owner_type == "TRAINING",
                TrainingRun.event_id == event_id,
                *_range_conditions(_training_time_expr(), start_at, end_at),
            )
            .order_by(RunTrack.id)
        )
        for track_id, blob in db.execute(statement).yield_per(TRACK_STREAM_BATCH):
            yield int(track_id), blob


def _filtered_heat_bbox(
    db: Session,
    event_id: int,
    scope: AnalysisScope,
    start_at: int | None,
    end_at: int | None,
) -> tuple[float, float, float, float] | None:
    found = False
    min_lng = min_lat = max_lng = max_lat = 0.0
    for _track_id, blob in _iter_filtered_scope_blobs(db, event_id, scope, start_at, end_at):
        for raw in iter_track_points(blob):
            lng_gcj02, lat_gcj02 = wgs84_to_gcj02(raw.lng_wgs84, raw.lat_wgs84)
            if not found:
                min_lng = max_lng = lng_gcj02
                min_lat = max_lat = lat_gcj02
                found = True
                continue
            if lng_gcj02 < min_lng:
                min_lng = lng_gcj02
            elif lng_gcj02 > max_lng:
                max_lng = lng_gcj02
            if lat_gcj02 < min_lat:
                min_lat = lat_gcj02
            elif lat_gcj02 > max_lat:
                max_lat = lat_gcj02
    if not found:
        return None
    return (min_lng, min_lat, max_lng, max_lat)


def _iter_filtered_race_track_rows(
    db: Session, event_id: int, start_at: int | None, end_at: int | None
):
    owner_col = RunTrack.run_id
    device = _device_prefix_expr()
    inner = (
        select(
            RunTrack.id.label("track_id"),
            owner_col.label("owner_id"),
            RunTrack.segment_key,
            RunTrack.segment_seq,
            RunTrack.start_boot_id,
            RunTrack.start_elapsed_ms,
            RunTrack.point_count,
            RunTrack.uploaded_at,
            RunTrack.points_blob,
            func.sum(RunTrack.point_count)
            .over(partition_by=owner_col)
            .label("owner_total_points"),
            func.min(RunTrack.segment_seq)
            .over(partition_by=[owner_col, device])
            .label("device_epoch"),
            Run.id.label("owner_record_id"),
            Run.entry_mode.label("entry_mode"),
            Run.clock_anomaly.label("clock_anomaly"),
            Run.started_boot_id.label("started_boot_id"),
            Run.started_elapsed_ms.label("started_elapsed_ms"),
            Run.finished_boot_id.label("finished_boot_id"),
            Run.finished_elapsed_ms.label("finished_elapsed_ms"),
            Run.result_detail.label("owner_detail"),
        )
        .select_from(RunTrack)
        .join(Run, Run.id == RunTrack.run_id)
        .where(
            RunTrack.owner_type == "RACE",
            RunTrack.event_id == event_id,
            *_range_conditions(_race_time_expr(), start_at, end_at),
        )
        .subquery()
    )
    statement = select(inner).order_by(
        inner.c.owner_id,
        inner.c.device_epoch,
        inner.c.start_boot_id,
        inner.c.start_elapsed_ms,
        inner.c.segment_seq,
        inner.c.track_id,
    )
    yield from _stream_owner_rows(db, statement, owner_type="RACE")


def _iter_filtered_training_track_rows(
    db: Session, event_id: int, start_at: int | None, end_at: int | None
):
    owner_col = RunTrack.training_run_id
    device = _device_prefix_expr()
    inner = (
        select(
            RunTrack.id.label("track_id"),
            owner_col.label("owner_id"),
            RunTrack.segment_key,
            RunTrack.segment_seq,
            RunTrack.start_boot_id,
            RunTrack.start_elapsed_ms,
            RunTrack.point_count,
            RunTrack.uploaded_at,
            RunTrack.points_blob,
            func.sum(RunTrack.point_count)
            .over(partition_by=owner_col)
            .label("owner_total_points"),
            func.min(RunTrack.segment_seq)
            .over(partition_by=[owner_col, device])
            .label("device_epoch"),
            TrainingRun.id.label("owner_record_id"),
            TrainingRun.clock_anomaly.label("clock_anomaly"),
            TrainingRun.started_boot_id.label("started_boot_id"),
            TrainingRun.started_elapsed_ms.label("started_elapsed_ms"),
            TrainingRun.finished_boot_id.label("finished_boot_id"),
            TrainingRun.finished_elapsed_ms.label("finished_elapsed_ms"),
            TrainingRun.punch_detail.label("owner_detail"),
        )
        .select_from(RunTrack)
        .join(TrainingRun, TrainingRun.id == RunTrack.training_run_id)
        .where(
            RunTrack.owner_type == "TRAINING",
            TrainingRun.event_id == event_id,
            *_range_conditions(_training_time_expr(), start_at, end_at),
        )
        .subquery()
    )
    statement = select(inner).order_by(
        inner.c.owner_id,
        inner.c.device_epoch,
        inner.c.start_boot_id,
        inner.c.start_elapsed_ms,
        inner.c.segment_seq,
        inner.c.track_id,
    )
    yield from _stream_owner_rows(db, statement, owner_type="TRAINING")


def _iter_filtered_owner_rows(
    db: Session,
    event_id: int,
    scope: AnalysisScope,
    start_at: int | None,
    end_at: int | None,
):
    if scope in (AnalysisScope.RACE, AnalysisScope.COMPARE):
        yield from _iter_filtered_race_track_rows(db, event_id, start_at, end_at)
    if scope in (AnalysisScope.TRAINING, AnalysisScope.COMPARE):
        yield from _iter_filtered_training_track_rows(db, event_id, start_at, end_at)


def _filtered_scan(
    db: Session,
    event: Event,
    scope: AnalysisScope,
    *,
    control_count: int,
    origin,
    start_at: int | None,
    end_at: int | None,
) -> _ScanAggregate:
    bbox = _filtered_heat_bbox(db, event.id, scope, start_at, end_at)
    scan = _ScanAggregate(grid=_HeatGrid.from_bbox(bbox) if bbox is not None else None)
    current_owner: tuple[str, int] | None = None
    owner_state = None
    for row in _iter_filtered_owner_rows(db, event.id, scope, start_at, end_at):
        owner_key = (row.owner_type, row.owner_id)
        if owner_key != current_owner:
            _flush_owner(owner_state, scan)
            current_owner = owner_key
            owner_state = _start_owner(row, scan, control_count)
        assert owner_state is not None
        _consume_track(row, owner_state, scan, origin)
    _flush_owner(owner_state, scan)
    return scan


def _build_filtered_analysis(
    db: Session,
    event: Event,
    *,
    scope: AnalysisScope,
    start_at: int | None,
    end_at: int | None,
) -> EventAnalysisResponse:
    checkpoints = ordered_checkpoints(db, event.id)
    control_count = sum(1 for checkpoint in checkpoints if checkpoint.kind == "CONTROL")
    base = base_image(db, event.id) if event.map_mode == "IMAGE" else None
    registration_controls = (
        registration_controls_from_checkpoints(checkpoints)
        if event.map_mode == "IMAGE"
        else []
    )
    origin = (
        choose_origin(registration_controls)
        if base is not None and registration_controls
        else None
    )
    direct_distances = (
        _leg_direct_distances(control_count, checkpoints) if control_count >= 1 else {}
    )
    scan = _filtered_scan(
        db,
        event,
        scope,
        control_count=control_count,
        origin=origin,
        start_at=start_at,
        end_at=end_at,
    )
    heatmap = (
        scan.grid.to_schema()
        if scan.grid is not None and scan.point_count > 0
        else None
    )
    registration = _registration_result(
        event, base, registration_controls, scan.track_extent
    )
    leg_detours = _build_leg_detours(control_count, scan.leg_stats, direct_distances)
    cache_key = (
        f"analysis:v1:{event.id}:{scope.value}:"
        f"{scan.max_uploaded_at if scan.max_uploaded_at is not None else 0}:"
        f"{scan.segment_count}:"
        f"{start_at if start_at is not None else ''}:"
        f"{end_at if end_at is not None else ''}"
    )
    return EventAnalysisResponse(
        event_id=event.id,
        scope=scope,
        generated_at=utc_now_ms(),
        cache_key=cache_key,
        entry_modes=[EntryMode(mode) for mode in sorted(scan.entry_modes)],
        track_count=scan.track_count,
        segment_count=scan.segment_count,
        point_count=scan.point_count,
        max_uploaded_at=scan.max_uploaded_at,
        heatmap=heatmap,
        registration=registration,
        leg_detours=leg_detours,
        stop_hotspots=_build_stop_hotspots(scan.stop_clusters),
        previews=scan.previews,
    )


def build_event_analysis_with_range(
    db: Session,
    event: Event,
    *,
    scope: AnalysisScope,
    start_at: int | None,
    end_at: int | None,
) -> EventAnalysisResponse:
    """Use the shared service when unfiltered; apply owner-time bounds otherwise."""

    if start_at is None and end_at is None:
        return build_event_analysis(db, event, scope=scope)
    with read_snapshot(db):
        return _build_filtered_analysis(
            db, event, scope=scope, start_at=start_at, end_at=end_at
        )


@router.get(
    "/admin/events/{id}/analysis",
    response_model=EventAnalysisResponse,
    operation_id="getAdminEventAnalysis",
    summary="Aggregate coach analysis for one event (heatmap, IMAGE registration, detours, hotspots, previews)",
)
def get_admin_event_analysis(
    id: int,
    request: Request,
    db: Db,
    scope: Annotated[AnalysisScope, Query()] = AnalysisScope.RACE,
    start_at: Annotated[
        int | None,
        Query(ge=0, description="Inclusive UTC ms lower bound on owner activity time"),
    ] = None,
    end_at: Annotated[
        int | None,
        Query(ge=0, description="Inclusive UTC ms upper bound on owner activity time"),
    ] = None,
) -> EventAnalysisResponse:
    require_admin(request)
    if start_at is not None and end_at is not None and start_at > end_at:
        raise ApiError(422, "VALIDATION_ERROR", "start_at must not be greater than end_at")
    with read_snapshot(db):
        event = get_event(db, id)
        return build_event_analysis_with_range(
            db, event, scope=scope, start_at=start_at, end_at=end_at
        )


@router.get(
    "/admin/tracks/{owner_type}/{owner_id}/segments",
    response_model=TrackSegmentsResponse,
    operation_id="listAdminTrackSegments",
    summary="Lazily load the full ordered track segments of one race or training owner (web admin)",
)
def list_admin_track_segments(
    owner_type: TrackOwnerType,
    owner_id: int,
    request: Request,
    db: Db,
) -> TrackSegmentsResponse:
    require_admin(request)
    return load_owner_segments(db, owner_type, owner_id)


@router.get(
    "/admin/runs/{id}/track-reference",
    response_model=TrackReferenceResponse,
    operation_id="getAdminRunTrackReference",
    summary="Read one race run's track reference for manual appeal arbitration",
)
def get_admin_run_track_reference(
    id: int,
    request: Request,
    db: Db,
) -> TrackReferenceResponse:
    run = get_run(db, id)
    _require_event_access(request, db, run.event_id)
    return build_track_reference(db, run)
