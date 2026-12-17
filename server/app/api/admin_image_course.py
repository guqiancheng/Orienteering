"""IMAGE-mode route points placed on the picture and bound to real GPS points.

A DRAFT image course may be saved with canvas centres (``image_x/image_y``)
before any real coordinate exists. Each route point can then be bound,
rebound or unbound to one of the event's uploaded ``survey_points``; binding
converts that point's WGS84 coordinate once into GCJ-02, the same conversion
unit as ``load-survey``. Rendering and publishing reject courses that still
have unbound points or missing centres.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.api.event_views import checkpoint_response
from app.db import get_db
from app.domain.codes import (
    CODE_COUNT,
    CodeValidationError,
    generate_codes,
    validate_codes,
)
from app.domain.geo import total_route_distance_m, wgs84_to_gcj02
from app.models import Checkpoint, Event, SurveyCollection, SurveyPoint
from app.schemas import (
    CheckpointBindingRequest,
    CheckpointKind,
    EventStatus,
    ImageCourseResponse,
    SaveImageCoursePointsRequest,
)
from app.services.db_locking import lock_event_row
from app.services.event_helpers import base_image as _base_image
from app.services.event_helpers import ordered_checkpoints as _ordered_checkpoints
from app.services.event_helpers import require_draft as _require_draft
from app.services.run_helpers import get_event

router = APIRouter(tags=["admin-image-course"], responses=ADMIN_ERROR_RESPONSES)


def _route_total(rows: list[Checkpoint]) -> float | None:
    """Total route distance only when every point has a real coordinate."""

    if not rows:
        return None
    coordinates = []
    for row in rows:
        if row.lng_gcj02 is None or row.lat_gcj02 is None:
            return None
        coordinates.append((row.lng_gcj02, row.lat_gcj02))
    return round(total_route_distance_m(coordinates), 2)


def _image_course_response(db: Session, event_id: int) -> ImageCourseResponse:
    rows = _ordered_checkpoints(db, event_id)
    revision = db.scalar(select(Event.course_revision).where(Event.id == event_id)) or 0
    total_distance_m = db.scalar(select(Event.total_distance_m).where(Event.id == event_id))
    bound_count = sum(
        1 for row in rows if row.lng_gcj02 is not None and row.lat_gcj02 is not None
    )
    return ImageCourseResponse(
        event_id=event_id,
        course_revision=revision,
        total_distance_m=total_distance_m,
        control_count=sum(1 for row in rows if row.kind == "CONTROL"),
        bound_count=bound_count,
        unbound_count=len(rows) - bound_count,
        checkpoints=[checkpoint_response(row) for row in rows],
    )


def _require_image_draft(event: Event) -> None:
    _require_draft(event)
    if event.map_mode != "IMAGE":
        raise ApiError(
            409,
            "EVENT_NOT_IMAGE_MODE",
            "Route points can only be placed on an IMAGE-mode event",
        )


def _event_survey_points(db: Session, event_id: int, point_ids: list[int]) -> dict[int, SurveyPoint]:
    if not point_ids:
        return {}
    rows = (
        db.execute(
            select(SurveyPoint)
            .join(SurveyCollection, SurveyPoint.collection_id == SurveyCollection.id)
            .where(SurveyCollection.event_id == event_id, SurveyPoint.id.in_(point_ids))
        )
        .scalars()
        .all()
    )
    return {row.id: row for row in rows}


@router.put(
    "/admin/events/{id}/course/image-points",
    response_model=ImageCourseResponse,
    operation_id="saveEventImageCoursePoints",
    summary="Save IMAGE-mode draft route points with canvas centres and optional GPS bindings",
)
def save_event_image_course_points(
    id: int,
    payload: SaveImageCoursePointsRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> ImageCourseResponse:
    require_admin(request)
    lock_event_row(db, id)
    event = get_event(db, id)
    _require_image_draft(event)
    if _base_image(db, id) is None:
        raise ApiError(
            409, "IMAGE_NOT_UPLOADED", "Upload or import a base picture before placing points"
        )

    requested_ids = sorted(
        {point.survey_point_id for point in payload.points if point.survey_point_id is not None}
    )
    survey_points = _event_survey_points(db, id, requested_ids)
    missing = [point_id for point_id in requested_ids if point_id not in survey_points]
    if missing:
        raise ApiError(
            404,
            "SURVEY_POINT_NOT_FOUND",
            "Some survey points do not belong to this event",
            {"missing": missing},
        )
    duplicated = sorted(
        {
            point.survey_point_id
            for point in payload.points
            if point.survey_point_id is not None
            and sum(
                1 for other in payload.points if other.survey_point_id == point.survey_point_id
            )
            > 1
        }
    )
    if duplicated:
        raise ApiError(
            409,
            "SURVEY_POINT_ALREADY_BOUND",
            "A survey point can be bound to only one route point",
            {"survey_point_ids": duplicated},
        )

    controls = [point for point in payload.points if point.kind == CheckpointKind.CONTROL]
    provided_codes = [point.code for point in controls if point.code is not None]
    try:
        validate_codes(provided_codes, expected_count=len(provided_codes))
    except CodeValidationError as exc:
        raise ApiError(422, "INVALID_CONTROL_CODE", str(exc)) from exc
    taken = set(provided_codes)
    needed = len(controls) - len(provided_codes)
    if needed > 0:
        available = [code for code in generate_codes(CODE_COUNT) if code not in taken]
        if len(available) < needed:
            raise ApiError(422, "CONTROL_CODE_EXHAUSTED", "Not enough unused control codes")
    else:
        available = []
    generated = iter(available)
    control_codes = [
        point.code if point.code is not None else next(generated) for point in controls
    ]
    try:
        validate_codes(control_codes, expected_count=len(control_codes))
    except CodeValidationError as exc:
        raise ApiError(422, "INVALID_CONTROL_CODE", str(exc)) from exc

    db.execute(delete(Checkpoint).where(Checkpoint.event_id == id))
    checkpoints: list[Checkpoint] = []
    control_index = 0
    for seq, point in enumerate(payload.points):
        code: str | None = None
        if point.kind == CheckpointKind.CONTROL:
            code = control_codes[control_index]
            control_index += 1
        survey_point = (
            survey_points.get(point.survey_point_id) if point.survey_point_id is not None else None
        )
        lng: float | None = None
        lat: float | None = None
        if survey_point is not None:
            lng, lat = wgs84_to_gcj02(survey_point.lng_wgs84, survey_point.lat_wgs84)
        checkpoints.append(
            Checkpoint(
                event_id=id,
                kind=point.kind.value,
                seq=seq,
                lng_gcj02=lng,
                lat_gcj02=lat,
                code=code,
                image_x=point.x,
                image_y=point.y,
                label_dx_mm=point.label_dx_mm,
                label_dy_mm=point.label_dy_mm,
                bound_survey_point_id=survey_point.id if survey_point is not None else None,
            )
        )
    db.add_all(checkpoints)
    total_distance_m = _route_total(checkpoints)

    result = db.execute(
        update(Event)
        .where(Event.id == id, Event.status == EventStatus.DRAFT.value)
        .values(
            total_distance_m=total_distance_m,
            course_revision=Event.course_revision + 1,
        )
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        _require_draft(get_event(db, id))
        raise ApiError(409, "EVENT_COURSE_CONFLICT", "Event changed concurrently, retry saving points")
    db.commit()
    db.expire_all()
    return _image_course_response(db, id)


@router.put(
    "/admin/events/{id}/checkpoints/{checkpoint_id}/binding",
    response_model=ImageCourseResponse,
    operation_id="updateEventCheckpointBinding",
    summary="Bind, rebind or unbind an IMAGE-mode route point to a survey point",
)
def update_event_checkpoint_binding(
    id: int,
    checkpoint_id: int,
    payload: CheckpointBindingRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> ImageCourseResponse:
    require_admin(request)
    lock_event_row(db, id)
    event = get_event(db, id)
    _require_image_draft(event)

    rows = _ordered_checkpoints(db, id)
    checkpoint = next((row for row in rows if row.id == checkpoint_id), None)
    if checkpoint is None:
        raise ApiError(
            404,
            "CHECKPOINT_NOT_FOUND",
            f"Checkpoint {checkpoint_id} does not belong to event {id}",
            {"checkpoint_id": checkpoint_id},
        )

    target = payload.survey_point_id
    if target is None:
        old_bound = checkpoint.bound_survey_point_id
        old_lng, old_lat = checkpoint.lng_gcj02, checkpoint.lat_gcj02
        checkpoint.bound_survey_point_id = None
        checkpoint.lng_gcj02 = None
        checkpoint.lat_gcj02 = None
        changed = old_bound is not None or old_lng is not None or old_lat is not None
    else:
        survey_point = _event_survey_points(db, id, [target]).get(target)
        if survey_point is None:
            raise ApiError(
                404,
                "SURVEY_POINT_NOT_FOUND",
                f"Survey point {target} does not belong to event {id}",
                {"survey_point_id": target},
            )
        other = next(
            (row for row in rows if row.id != checkpoint.id and row.bound_survey_point_id == target),
            None,
        )
        if other is not None:
            raise ApiError(
                409,
                "SURVEY_POINT_ALREADY_BOUND",
                f"Survey point {target} is already bound to checkpoint {other.id}",
                {"survey_point_id": target, "checkpoint_id": other.id},
            )
        lng, lat = wgs84_to_gcj02(survey_point.lng_wgs84, survey_point.lat_wgs84)
        changed = (
            checkpoint.bound_survey_point_id != target
            or checkpoint.lng_gcj02 != lng
            or checkpoint.lat_gcj02 != lat
        )
        checkpoint.bound_survey_point_id = target
        checkpoint.lng_gcj02 = lng
        checkpoint.lat_gcj02 = lat

    total_distance_m = _route_total(rows)
    if changed or event.total_distance_m != total_distance_m:
        result = db.execute(
            update(Event)
            .where(Event.id == id, Event.status == EventStatus.DRAFT.value)
            .values(
                total_distance_m=total_distance_m,
                course_revision=Event.course_revision + 1,
            )
            .execution_options(synchronize_session=False)
        )
        if result.rowcount == 0:
            db.rollback()
            _require_draft(get_event(db, id))
            raise ApiError(409, "EVENT_COURSE_CONFLICT", "Event changed concurrently, retry binding")
    db.commit()
    db.expire_all()
    return _image_course_response(db, id)
