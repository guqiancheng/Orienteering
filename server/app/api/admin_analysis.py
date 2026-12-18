"""Coach analysis, lazy track segments and arbitration track reference (v2 P6)."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy.orm import Session

from app.api.admin_auth import require_admin
from app.api.errors import COMMON_ERROR_RESPONSES
from app.api.event_admin import _require_event_access
from app.db import get_db
from app.schemas import (
    AnalysisScope,
    EventAnalysisResponse,
    TrackOwnerType,
    TrackReferenceResponse,
    TrackSegmentsResponse,
)
from app.services.analysis import (
    build_event_analysis,
    build_track_reference,
    load_owner_segments,
    read_snapshot,
)
from app.services.run_helpers import get_event, get_run

ANALYSIS_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}

router = APIRouter(tags=["admin-analysis"], responses=ANALYSIS_ERROR_RESPONSES)
Db = Annotated[Session, Depends(get_db)]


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
) -> EventAnalysisResponse:
    require_admin(request)
    with read_snapshot(db):
        event = get_event(db, id)
        return build_event_analysis(db, event, scope=scope)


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
