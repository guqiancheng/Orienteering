"""Web admin event CRUD, draft course editing and IMAGE-mode material handlers.

M2-1 covers ONLINE events; IMG-2 adds the picture-backed flow: base-picture
upload/normalisation, checkpoint image centres with label drag offsets, the
leg-distance style, and loading an uploaded survey collection into the draft
course (the single WGS84 -> GCJ-02 conversion).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, File, Form, Query, Request, UploadFile, status
from fastapi.responses import Response
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import case, delete, func, select, update
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.api.event_views import checkpoint_response
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.domain.codes import (
    CODE_COUNT,
    CodeValidationError,
    generate_codes,
    validate_codes,
)
from app.domain.geo import total_route_distance_m, wgs84_to_gcj02
from app.models import BaseImage, Checkpoint, Event, PunchAttempt, Run, SurveyCollection
from app.schemas import (
    AdminEventListResponse,
    AdminEventSummary,
    ArtifactDescriptor,
    ArtifactName,
    BasemapMeta,
    CheckpointFrictionItem,
    CheckpointFrictionLevel,
    CheckpointFrictionResponse,
    CheckpointResponse,
    CreateEventRequest,
    DeleteEventResponse,
    DistanceStyle,
    EventDetailResponse,
    EventFormatTag,
    EventStatus,
    EventStatusCounts,
    ImageMapMeta,
    RenderMode,
    TrainingSettingResponse,
    UpdateCourseRequest,
    UpdateCourseResponse,
    UpdateEventRequest,
    UpdateTrainingSettingRequest,
)
from app.services.admin_pin import hash_admin_pin as _hash_admin_pin
from app.services.db_locking import lock_event_row as _lock_event_row
from app.services.event_helpers import (
    base_image as _base_image,
    image_map_meta,
    ordered_checkpoints as _ordered_checkpoints,
    require_draft as _require_draft,
)
from app.services.render_map import MAX_IMAGE_CONTROLS, MAX_IMAGE_SURVEY_POINTS
from app.services.run_helpers import (
    get_event as _get_event,
    occupied_run_clause,
)
from app.services.storage import (
    BaseImageDecodeError,
    BaseImagePixelLimitExceeded,
    BaseImageTooLarge,
    InvalidObjectKeyError,
    LocalDiskStorage,
    UnsupportedImageFormat,
    base_image_object_key,
    normalize_base_image,
)

router = APIRouter(tags=["admin-events"], responses=ADMIN_ERROR_RESPONSES)


class ImageMarkerInput(BaseModel):
    """One checkpoint centre tapped on the normalised picture."""

    checkpoint_id: int = Field(..., ge=1)
    x: float = Field(..., ge=0.0, le=1.0)
    y: float = Field(..., ge=0.0, le=1.0)
    label_dx_mm: float = Field(0.0, ge=-100.0, le=100.0)
    label_dy_mm: float = Field(0.0, ge=-100.0, le=100.0)


class UpdateImageMarkersRequest(BaseModel):
    markers: list[ImageMarkerInput] = Field(..., min_length=1, max_length=32)

    @model_validator(mode="after")
    def _unique_checkpoints(self) -> UpdateImageMarkersRequest:
        ids = [marker.checkpoint_id for marker in self.markers]
        if len(set(ids)) != len(ids):
            raise ValueError("markers must not repeat checkpoint_id")
        return self


class UpdateImageMarkersResponse(BaseModel):
    event_id: int
    course_revision: int
    checkpoints: list[CheckpointResponse] = Field(default_factory=list)


class LoadSurveyCollectionRequest(BaseModel):
    """Confirm one uploaded survey collection as the draft course."""

    collection_id: int = Field(..., ge=1)


def _distance_style(event: Event) -> DistanceStyle | None:
    if not isinstance(event.distance_style, dict):
        return None
    try:
        return DistanceStyle.model_validate(event.distance_style)
    except ValueError:
        return None


def _run_counts(db: Session, event_ids: list[int]) -> dict[int, tuple[int, int, int, int, int]]:
    """Map event id -> (registered, registration_cancelled, occupied, finished, valid).

    ``registered`` is the cumulative number of registrations;
    ``registration_cancelled`` the runs closed before start; ``occupied`` the
    seats currently taken (the registration capacity rule). ``finished`` counts
    the finish receipt ``finish_type == 'FINISHED'`` and stays independent of
    ``upload_state`` (result-ready progress), so an abandoned run that already
    has a result is not counted as finished.
    """
    if not event_ids:
        return {}
    rows = db.execute(
        select(
            Run.event_id,
            func.count(Run.id),
            func.sum(case((Run.registration_cancelled_at.is_not(None), 1), else_=0)),
            func.sum(case((occupied_run_clause(), 1), else_=0)),
            func.sum(case((Run.finish_type == "FINISHED", 1), else_=0)),
            func.sum(case((Run.outcome == "VALID", 1), else_=0)),
        )
        .where(Run.event_id.in_(event_ids))
        .group_by(Run.event_id)
    ).all()
    return {
        int(row[0]): tuple(int(value or 0) for value in row[1:])
        for row in rows
    }


def _control_counts(db: Session, event_ids: list[int]) -> dict[int, int]:
    if not event_ids:
        return {}
    rows = db.execute(
        select(Checkpoint.event_id, func.count(Checkpoint.id))
        .where(Checkpoint.event_id.in_(event_ids), Checkpoint.kind == "CONTROL")
        .group_by(Checkpoint.event_id)
    ).all()
    return {int(row[0]): int(row[1]) for row in rows}


def _event_status_counts(db: Session) -> EventStatusCounts:
    row = db.execute(
        select(
            func.sum(case((Event.deleted_at.is_(None), 1), else_=0)),
            func.sum(
                case(
                    (
                        (Event.deleted_at.is_(None))
                        & (Event.status == EventStatus.PUBLISHED.value),
                        1,
                    ),
                    else_=0,
                )
            ),
            func.sum(
                case(
                    (
                        (Event.deleted_at.is_(None))
                        & (Event.status == EventStatus.DRAFT.value),
                        1,
                    ),
                    else_=0,
                )
            ),
            func.sum(
                case(
                    (
                        (Event.deleted_at.is_(None))
                        & (Event.status == EventStatus.ENDED.value),
                        1,
                    ),
                    else_=0,
                )
            ),
            func.sum(case((Event.deleted_at.is_not(None), 1), else_=0)),
        )
    ).one()
    return EventStatusCounts(
        active_total=int(row[0] or 0),
        published=int(row[1] or 0),
        draft=int(row[2] or 0),
        ended=int(row[3] or 0),
        deleted=int(row[4] or 0),
    )


def _event_summary(
    event: Event, counts: tuple[int, int, int, int, int], control_count: int
) -> AdminEventSummary:
    registered, registration_cancelled, occupied, finished, valid = counts
    return AdminEventSummary(
        id=event.id,
        name=event.name,
        status=event.status,
        join_code=event.join_code,
        gps_radius_m=event.gps_radius_m,
        map_mode=event.map_mode,
        format_tag=EventFormatTag(event.format_tag),
        cloned_from_event_id=event.cloned_from_event_id,
        total_distance_m=event.total_distance_m,
        control_count=control_count,
        course_revision=event.course_revision,
        artifact_revision=event.artifact_revision,
        state_version=event.state_version,
        max_runners=event.max_runners,
        registered_count=registered,
        registration_cancelled_count=registration_cancelled,
        occupied_count=occupied,
        finished_count=finished,
        valid_count=valid,
        created_at=event.created_at,
        published_at=event.published_at,
        ended_at=event.ended_at,
        deleted_at=event.deleted_at,
    )


def _event_artifacts(event: Event) -> dict[ArtifactName, ArtifactDescriptor]:
    """Rebuild the artifact list from ``artifacts_meta`` written by the render task."""
    meta = event.artifacts_meta
    if not isinstance(meta, dict):
        return {}
    artifacts: dict[ArtifactName, ArtifactDescriptor] = {}
    for raw_name, raw_descriptor in meta.items():
        if not isinstance(raw_descriptor, dict):
            continue
        try:
            name = ArtifactName(raw_name)
        except ValueError:
            continue
        descriptor = dict(raw_descriptor)
        descriptor.setdefault("name", name.value)
        descriptor.setdefault(
            "download_url",
            f"/api/v1/admin/events/{event.id}/artifacts/{name.value}",
        )
        descriptor.setdefault(
            "revision",
            descriptor.get("version", event.artifact_revision or 0),
        )
        try:
            artifacts[name] = ArtifactDescriptor.model_validate(descriptor)
        except ValueError:
            continue
    return artifacts


def _event_detail(db: Session, event: Event) -> EventDetailResponse:
    registered, registration_cancelled, occupied, _, _ = _run_counts(db, [event.id]).get(
        event.id, (0, 0, 0, 0, 0)
    )
    image = _base_image(db, event.id)
    return EventDetailResponse(
        rule_version=event.rule_version,
        id=event.id,
        name=event.name,
        status=event.status,
        join_code=event.join_code,
        gps_radius_m=event.gps_radius_m,
        map_mode=event.map_mode,
        format_tag=EventFormatTag(event.format_tag),
        cloned_from_event_id=event.cloned_from_event_id,
        basemap_meta=BasemapMeta.model_validate(event.basemap_meta) if event.basemap_meta else None,
        image_meta=image_map_meta(event.id, image) if image is not None else None,
        distance_style=_distance_style(event),
        total_distance_m=event.total_distance_m,
        course_revision=event.course_revision,
        artifact_revision=event.artifact_revision,
        artifacts=_event_artifacts(event),
        state_version=event.state_version,
        max_runners=event.max_runners,
        registered_count=registered,
        registration_cancelled_count=registration_cancelled,
        occupied_count=occupied,
        created_at=event.created_at,
        published_at=event.published_at,
        ended_at=event.ended_at,
        deleted_at=event.deleted_at,
        checkpoints=[checkpoint_response(cp) for cp in _ordered_checkpoints(db, event.id)],
    )


@router.get(
    "/admin/events",
    response_model=AdminEventListResponse,
    operation_id="listAdminEvents",
    summary="List events for web admin",
)
def list_admin_events(
    request: Request,
    event_status: EventStatus | None = Query(default=None, alias="status"),
    deleted_only: bool = Query(default=False),
    db: Session = Depends(get_db),
) -> AdminEventListResponse:
    require_admin(request)

    statement = select(Event)
    if deleted_only:
        statement = statement.where(Event.deleted_at.is_not(None))
    else:
        statement = statement.where(Event.deleted_at.is_(None))
        if event_status is not None:
            statement = statement.where(Event.status == event_status.value)
    events = db.execute(statement.order_by(Event.created_at.desc(), Event.id.desc())).scalars().all()

    event_ids = [event.id for event in events]
    run_counts = _run_counts(db, event_ids)
    control_counts = _control_counts(db, event_ids)
    return AdminEventListResponse(
        items=[
            _event_summary(
                event,
                run_counts.get(event.id, (0, 0, 0, 0, 0)),
                control_counts.get(event.id, 0),
            )
            for event in events
        ],
        counts=_event_status_counts(db),
    )


@router.post(
    "/admin/events",
    response_model=EventDetailResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="createAdminEvent",
    summary="Create a new draft event",
)
def create_admin_event(
    payload: CreateEventRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> EventDetailResponse:
    require_admin(request)

    event = Event(
        rule_version="RETAKE_V2",
        name=payload.name,
        gps_radius_m=payload.gps_radius_m,
        map_mode=payload.map_mode.value,
        format_tag=payload.format_tag.value,
        admin_pin_hash=_hash_admin_pin(payload.admin_pin),
        max_runners=payload.max_runners,
        created_at=utc_now_ms(),
    )
    db.add(event)
    db.commit()
    db.refresh(event)
    return _event_detail(db, event)


@router.get(
    "/admin/events/{id}",
    response_model=EventDetailResponse,
    operation_id="getAdminEvent",
    summary="Get event details and checkpoints",
)
def get_admin_event(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> EventDetailResponse:
    require_admin(request)
    return _event_detail(db, _get_event(db, id))


@router.patch(
    "/admin/events/{id}",
    response_model=EventDetailResponse,
    operation_id="updateAdminEvent",
    summary="Update draft event metadata",
)
def update_admin_event(
    id: int,
    payload: UpdateEventRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> EventDetailResponse:
    require_admin(request)
    updates = payload.model_dump(exclude_unset=True, exclude_none=True)

    values: dict[str, Any] = {}
    if "name" in updates:
        values["name"] = updates["name"]
        # The title is printed on both maps: bump only when the stored title really changes,
        # evaluated against the row as it exists at write time (not a stale read).
        values["course_revision"] = Event.course_revision + case(
            (Event.name != updates["name"], 1), else_=0
        )
    if "gps_radius_m" in updates:
        values["gps_radius_m"] = updates["gps_radius_m"]
    if "max_runners" in updates:
        values["max_runners"] = updates["max_runners"]
    if "admin_pin" in updates:
        values["admin_pin_hash"] = _hash_admin_pin(updates["admin_pin"])
    if "format_tag" in updates:
        raw_tag = updates["format_tag"]
        values["format_tag"] = raw_tag.value if isinstance(raw_tag, EventFormatTag) else str(raw_tag)

    if not values:
        event = _get_event(db, id)
        _require_draft(event)
        return _event_detail(db, event)

    # Condition the write on DRAFT so a concurrent publish cannot be overwritten.
    result = db.execute(
        update(Event)
        .where(Event.id == id, Event.status == EventStatus.DRAFT.value)
        .values(**values)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        _require_draft(_get_event(db, id))
        raise ApiError(409, "EVENT_UPDATE_CONFLICT", "Event changed concurrently, retry the update")
    db.commit()
    return _event_detail(db, _get_event(db, id))


@router.delete(
    "/admin/events/{id}",
    response_model=DeleteEventResponse,
    operation_id="deleteAdminEvent",
    summary="Soft-delete a draft event",
)
def delete_admin_event(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> DeleteEventResponse:
    require_admin(request)
    # Soft-delete only active DRAFT events so a concurrent publish cannot lose the event.
    result = db.execute(
        update(Event)
        .where(
            Event.id == id,
            Event.status == EventStatus.DRAFT.value,
            Event.deleted_at.is_(None),
        )
        .values(deleted_at=utc_now_ms())
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        existing = _get_event(db, id, include_deleted=False)
        _require_draft(existing)
        raise ApiError(409, "EVENT_DELETE_CONFLICT", "Event changed concurrently, retry the delete")
    db.commit()
    return DeleteEventResponse(deleted=True, event_id=id)


@router.post(
    "/admin/events/{id}/restore",
    response_model=EventDetailResponse,
    operation_id="restoreAdminEvent",
    summary="Restore a soft-deleted draft event",
)
def restore_admin_event(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> EventDetailResponse:
    require_admin(request)
    event = _get_event(db, id, include_deleted=True)
    if event.deleted_at is None:
        raise ApiError(409, "EVENT_NOT_DELETED", "Event is not deleted")
    if event.status != EventStatus.DRAFT.value:
        raise ApiError(409, "EVENT_NOT_DRAFT", "Only deleted DRAFT events can be restored")
    result = db.execute(
        update(Event)
        .where(
            Event.id == id,
            Event.status == EventStatus.DRAFT.value,
            Event.deleted_at.is_not(None),
        )
        .values(deleted_at=None)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        raise ApiError(409, "EVENT_RESTORE_CONFLICT", "Event changed concurrently, retry restore")
    db.commit()
    db.refresh(event)
    return _event_detail(db, _get_event(db, id))


@router.post(
    "/admin/events/{id}/clone",
    response_model=EventDetailResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="cloneAdminEvent",
    summary="Clone an event into a new draft event",
)
def clone_admin_event(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> EventDetailResponse:
    require_admin(request)
    source = _get_event(db, id)
    source_name = source.name
    suffix = "（副本）"
    cloned_name = f"{source_name[: 200 - len(suffix)]}{suffix}"
    cloned = Event(
        rule_version=source.rule_version,
        name=cloned_name,
        status=EventStatus.DRAFT.value,
        join_code=None,
        gps_radius_m=source.gps_radius_m,
        admin_pin_hash=source.admin_pin_hash,
        map_mode=source.map_mode,
        format_tag=source.format_tag,
        cloned_from_event_id=source.id,
        basemap_meta=dict(source.basemap_meta) if isinstance(source.basemap_meta, dict) else None,
        distance_style=dict(source.distance_style) if isinstance(source.distance_style, dict) else None,
        total_distance_m=source.total_distance_m,
        course_revision=1,
        artifact_revision=None,
        artifacts_meta=None,
        state_version=0,
        max_runners=source.max_runners,
        created_at=utc_now_ms(),
        published_at=None,
        ended_at=None,
        photo_purged_at=None,
        allow_post_event_training=source.allow_post_event_training,
        deleted_at=None,
    )
    db.add(cloned)
    db.flush()

    for cp in _ordered_checkpoints(db, source.id):
        db.add(
            Checkpoint(
                event_id=cloned.id,
                kind=cp.kind,
                seq=cp.seq,
                lng_gcj02=cp.lng_gcj02,
                lat_gcj02=cp.lat_gcj02,
                code=cp.code,
                image_x=cp.image_x,
                image_y=cp.image_y,
                label_dx_mm=cp.label_dx_mm,
                label_dy_mm=cp.label_dy_mm,
                survey_point_id=cp.survey_point_id,
                bound_survey_point_id=None,
            )
        )

    source_image = _base_image(db, source.id)
    if source_image is not None:
        db.add(
            BaseImage(
                event_id=cloned.id,
                storage_key=source_image.storage_key,
                original_filename=source_image.original_filename,
                mime_type=source_image.mime_type,
                render_mode=source_image.render_mode,
                size_bytes=source_image.size_bytes,
                content_sha256=source_image.content_sha256,
                width_px=source_image.width_px,
                height_px=source_image.height_px,
                exif_orientation=source_image.exif_orientation,
                created_at=utc_now_ms(),
            )
        )

    db.commit()
    db.refresh(cloned)
    return _event_detail(db, cloned)


@router.get(
    "/admin/events/{id}/checkpoint-friction",
    response_model=CheckpointFrictionResponse,
    operation_id="getEventCheckpointFriction",
    summary="Aggregate checkpoint friction from the cloned source event",
)
def get_event_checkpoint_friction(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> CheckpointFrictionResponse:
    require_admin(request)
    event = _get_event(db, id)
    source_id = event.cloned_from_event_id
    if source_id is None:
        return CheckpointFrictionResponse(event_id=event.id, source_event_id=None, items=[])

    source_controls = [
        cp for cp in _ordered_checkpoints(db, source_id) if cp.kind == "CONTROL"
    ]
    if not source_controls:
        return CheckpointFrictionResponse(event_id=event.id, source_event_id=source_id, items=[])

    runs = list(db.scalars(select(Run).where(Run.event_id == source_id)).all())
    run_ids = [run.id for run in runs]
    attempts = (
        list(db.scalars(select(PunchAttempt).where(PunchAttempt.run_id.in_(run_ids))).all())
        if run_ids
        else []
    )
    attempts_by_seq: dict[int, list[PunchAttempt]] = {}
    for attempt in attempts:
        attempts_by_seq.setdefault(attempt.seq, []).append(attempt)

    missing_by_seq: dict[int, int] = {}
    total_detail_by_seq: dict[int, int] = {}
    appeal_count_total = sum(
        1
        for run in runs
        if run.appeal_state in ("APPEALED", "ACCEPTED", "REJECTED")
        or run.clock_review_state in ("PENDING", "APPROVED", "REJECTED")
    )
    for run in runs:
        detail = run.result_detail
        if not isinstance(detail, dict):
            continue
        controls_detail = detail.get("controls")
        if not isinstance(controls_detail, list):
            continue
        for entry in controls_detail:
            if not isinstance(entry, dict):
                continue
            seq = entry.get("seq")
            if isinstance(seq, bool) or not isinstance(seq, int):
                continue
            total_detail_by_seq[seq] = total_detail_by_seq.get(seq, 0) + 1
            if entry.get("failure_reason") == "MISSING":
                missing_by_seq[seq] = missing_by_seq.get(seq, 0) + 1

    items: list[CheckpointFrictionItem] = []
    for cp in source_controls:
        seq_attempts = attempts_by_seq.get(cp.seq, [])
        total_attempts = len(seq_attempts)
        gps_fails = sum(1 for a in seq_attempts if not a.gps_pass)
        gps_fail_rate = round(gps_fails / total_attempts, 4) if total_attempts > 0 else 0.0
        seen_runs: dict[int, int] = {}
        for a in seq_attempts:
            seen_runs[a.run_id] = seen_runs.get(a.run_id, 0) + 1
        retake_count = sum(max(0, count - 1) for count in seen_runs.values())

        denom = total_detail_by_seq.get(cp.seq, 0)
        missing_rate = (
            round(missing_by_seq.get(cp.seq, 0) / denom, 4) if denom > 0 else 0.0
        )
        appeal_count = appeal_count_total if (gps_fail_rate > 0 or missing_rate > 0) else 0

        level = CheckpointFrictionLevel.OK
        advice_parts: list[str] = []
        if missing_rate >= 0.25 or gps_fail_rate >= 0.4 or appeal_count >= 3:
            level = CheckpointFrictionLevel.HIGH
        elif missing_rate >= 0.15 or gps_fail_rate >= 0.25 or appeal_count >= 2:
            level = CheckpointFrictionLevel.WARNING

        if gps_fail_rate >= 0.25:
            advice_parts.append(
                f"上次 {round(gps_fail_rate * 100)}% 打卡未通过 GPS 容许半径，建议排查遮挡或适当调大容许半径"
            )
        if missing_rate >= 0.15:
            advice_parts.append(
                f"上次缺卡率 {round(missing_rate * 100)}%，建议核查点标显著度与点位描述"
            )
        if retake_count >= 2:
            advice_parts.append(f"上次出现 {retake_count} 次重拍")
        advice = "；".join(advice_parts) if advice_parts else None

        items.append(
            CheckpointFrictionItem(
                seq=cp.seq,
                code=cp.code,
                total_attempts=total_attempts,
                gps_fail_rate=gps_fail_rate,
                retake_count=retake_count,
                missing_rate=missing_rate,
                appeal_count=appeal_count,
                level=level,
                advice=advice,
            )
        )

    return CheckpointFrictionResponse(
        event_id=event.id,
        source_event_id=source_id,
        items=items,
    )


@router.put(
    "/admin/events/{id}/course",
    response_model=UpdateCourseResponse,
    operation_id="updateEventCourse",
    summary="Replace draft event course checkpoints",
)
def update_event_course(
    id: int,
    payload: UpdateCourseRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> UpdateCourseResponse:
    require_admin(request)

    codes = [control.code for control in payload.controls]
    try:
        validate_codes(codes, expected_count=len(codes))
    except CodeValidationError as exc:
        raise ApiError(422, "INVALID_CONTROL_CODE", str(exc)) from exc

    route: list[tuple[float, float]] = []
    if payload.start is not None:
        route.append((payload.start.lng, payload.start.lat))
    route.extend((control.lng, control.lat) for control in payload.controls)
    if payload.finish is not None:
        route.append((payload.finish.lng, payload.finish.lat))
    total_distance_m = round(total_route_distance_m(route), 2)

    # Condition the write on DRAFT and bump the revision in SQL so concurrent edits
    # based on a stale read can never commit the same course_revision.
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
        _require_draft(_get_event(db, id))
        raise ApiError(409, "EVENT_COURSE_CONFLICT", "Event changed concurrently, retry the course update")

    db.execute(delete(Checkpoint).where(Checkpoint.event_id == id))
    checkpoints: list[Checkpoint] = []
    if payload.start is not None:
        checkpoints.append(
            Checkpoint(
                event_id=id,
                kind="START",
                seq=0,
                lng_gcj02=payload.start.lng,
                lat_gcj02=payload.start.lat,
                code=None,
            )
        )
    for seq, control in enumerate(payload.controls, start=1):
        checkpoints.append(
            Checkpoint(
                event_id=id,
                kind="CONTROL",
                seq=seq,
                lng_gcj02=control.lng,
                lat_gcj02=control.lat,
                code=control.code,
            )
        )
    if payload.finish is not None:
        checkpoints.append(
            Checkpoint(
                event_id=id,
                kind="FINISH",
                seq=len(payload.controls) + 1,
                lng_gcj02=payload.finish.lng,
                lat_gcj02=payload.finish.lat,
                code=None,
            )
        )
    db.add_all(checkpoints)
    course_revision = db.scalar(select(Event.course_revision).where(Event.id == id))
    db.commit()

    return UpdateCourseResponse(
        event_id=id,
        total_distance_m=total_distance_m,
        course_revision=course_revision,
        control_count=len(payload.controls),
        checkpoints=[checkpoint_response(cp) for cp in checkpoints],
    )


@router.post(
    "/admin/events/{id}/base-image",
    response_model=ImageMapMeta,
    operation_id="uploadEventBaseImage",
    summary="Upload or replace the IMAGE-mode base picture (JPG/PNG, EXIF normalised)",
)
def upload_event_base_image(
    id: int,
    request: Request,
    file: UploadFile = File(..., description="JPG or PNG picture"),
    render_mode: RenderMode | None = Form(default=None),
    db: Session = Depends(get_db),
) -> ImageMapMeta:
    """Store the normalised picture and atomically bump the course revision.

    The real container is sniffed from magic bytes (never the file name), EXIF
    orientation is applied, and decoded pixels are capped before Pillow
    allocates them. Re-uploading identical bytes with the same render mode is
    idempotent and does not bump ``course_revision``.
    """

    require_admin(request)
    _require_draft(_get_event(db, id))

    raw = file.file.read() if file.file is not None else b""
    if isinstance(raw, str):  # defensive: UploadFile always yields bytes
        raw = raw.encode("utf-8")
    try:
        normalized = normalize_base_image(raw)
    except UnsupportedImageFormat as exc:
        raise ApiError(415, "UNSUPPORTED_IMAGE_FORMAT", str(exc)) from exc
    except BaseImageTooLarge as exc:
        raise ApiError(413, "IMAGE_TOO_LARGE", str(exc)) from exc
    except BaseImagePixelLimitExceeded as exc:
        raise ApiError(422, "IMAGE_PIXELS_EXCEEDED", str(exc)) from exc
    except BaseImageDecodeError as exc:
        raise ApiError(422, "INVALID_IMAGE", str(exc)) from exc

    settings: Settings = request.app.state.settings
    storage = LocalDiskStorage(settings.data_dir)
    key = base_image_object_key(id, normalized.sha256, normalized.mime_type)
    try:
        storage.put_bytes_atomic(key, normalized.data, overwrite=False)
    except FileExistsError:
        pass  # content-addressed: the bytes are already stored

    original_filename = (file.filename or "picture").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    now = utc_now_ms()

    _lock_event_row(db, id)
    _require_draft(_get_event(db, id))
    image = _base_image(db, id)
    mode = (
        render_mode.value
        if render_mode is not None
        else (image.render_mode if image is not None else RenderMode.BASE_MAP.value)
    )
    changed = (
        image is None
        or image.content_sha256 != normalized.sha256
        or image.render_mode != mode
        or image.width_px != normalized.width_px
        or image.height_px != normalized.height_px
    )
    values: dict[str, Any] = {"map_mode": "IMAGE"}
    if changed:
        values["course_revision"] = Event.course_revision + 1
    result = db.execute(
        update(Event)
        .where(Event.id == id, Event.status == EventStatus.DRAFT.value)
        .values(**values)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        _require_draft(_get_event(db, id))
        raise ApiError(409, "EVENT_UPDATE_CONFLICT", "Event changed concurrently, retry the upload")

    previous_key = image.storage_key if image is not None else None
    if image is None:
        image = BaseImage(
            event_id=id,
            storage_key=key,
            original_filename=original_filename[:255],
            mime_type=normalized.mime_type,
            render_mode=mode,
            size_bytes=len(normalized.data),
            content_sha256=normalized.sha256,
            width_px=normalized.width_px,
            height_px=normalized.height_px,
            exif_orientation=normalized.exif_orientation,
            created_at=now,
        )
        db.add(image)
    elif changed:
        # A byte-identical retry leaves the stored row (and its uploaded_at) alone.
        image.storage_key = key
        image.original_filename = original_filename[:255]
        image.mime_type = normalized.mime_type
        image.render_mode = mode
        image.size_bytes = len(normalized.data)
        image.content_sha256 = normalized.sha256
        image.width_px = normalized.width_px
        image.height_px = normalized.height_px
        image.exif_orientation = normalized.exif_orientation
        image.created_at = now
    db.commit()

    if previous_key is not None and previous_key != key:
        try:
            storage.delete(previous_key)
        except (InvalidObjectKeyError, OSError):
            pass
    return image_map_meta(id, image)


@router.put(
    "/admin/events/{id}/course/image-markers",
    response_model=UpdateImageMarkersResponse,
    operation_id="updateEventImageMarkers",
    summary="Set IMAGE-mode checkpoint centres and leg-label drag offsets",
)
def update_event_image_markers(
    id: int,
    payload: UpdateImageMarkersRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> UpdateImageMarkersResponse:
    """Persist tapped centres (0..1 of the normalised picture) in one write.

    Any real change bumps ``course_revision`` inside the same transaction, so a
    stale rendered set can never be published against the moved centres.
    """

    require_admin(request)
    _lock_event_row(db, id)
    event = _get_event(db, id)
    _require_draft(event)
    if _base_image(db, id) is None:
        raise ApiError(
            409, "IMAGE_NOT_UPLOADED", "Upload a base picture before marking image centres"
        )

    checkpoints = {cp.id: cp for cp in _ordered_checkpoints(db, id)}
    missing = [marker.checkpoint_id for marker in payload.markers if marker.checkpoint_id not in checkpoints]
    if missing:
        raise ApiError(
            404,
            "CHECKPOINT_NOT_FOUND",
            "Some checkpoints do not belong to this event",
            {"missing": missing},
        )

    changed = False
    for marker in payload.markers:
        checkpoint = checkpoints[marker.checkpoint_id]
        if (
            checkpoint.image_x != marker.x
            or checkpoint.image_y != marker.y
            or checkpoint.label_dx_mm != marker.label_dx_mm
            or checkpoint.label_dy_mm != marker.label_dy_mm
        ):
            changed = True
            checkpoint.image_x = marker.x
            checkpoint.image_y = marker.y
            checkpoint.label_dx_mm = marker.label_dx_mm
            checkpoint.label_dy_mm = marker.label_dy_mm

    if changed:
        result = db.execute(
            update(Event)
            .where(Event.id == id, Event.status == EventStatus.DRAFT.value)
            .values(course_revision=Event.course_revision + 1)
            .execution_options(synchronize_session=False)
        )
        if result.rowcount == 0:
            db.rollback()
            _require_draft(_get_event(db, id))
            raise ApiError(409, "EVENT_COURSE_CONFLICT", "Event changed concurrently, retry the markers")
    db.commit()

    course_revision = db.scalar(select(Event.course_revision).where(Event.id == id))
    return UpdateImageMarkersResponse(
        event_id=id,
        course_revision=course_revision or 0,
        checkpoints=[checkpoint_response(cp) for cp in _ordered_checkpoints(db, id)],
    )


@router.put(
    "/admin/events/{id}/distance-style",
    response_model=DistanceStyle,
    operation_id="updateEventDistanceStyle",
    summary="Update IMAGE-mode leg-distance label style",
)
def update_event_distance_style(
    id: int,
    payload: DistanceStyle,
    request: Request,
    db: Session = Depends(get_db),
) -> DistanceStyle:
    """Store the printable label style; any real change bumps ``course_revision``."""

    require_admin(request)
    _lock_event_row(db, id)
    event = _get_event(db, id)
    _require_draft(event)
    if _base_image(db, id) is None:
        raise ApiError(
            409, "IMAGE_NOT_UPLOADED", "Upload a base picture before styling leg distances"
        )

    stored = payload.model_dump(mode="json")
    if isinstance(event.distance_style, dict) and event.distance_style == stored:
        db.commit()
        return payload

    result = db.execute(
        update(Event)
        .where(Event.id == id, Event.status == EventStatus.DRAFT.value)
        .values(distance_style=stored, course_revision=Event.course_revision + 1)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        _require_draft(_get_event(db, id))
        raise ApiError(409, "EVENT_COURSE_CONFLICT", "Event changed concurrently, retry the style")
    db.commit()
    return payload


@router.post(
    "/admin/events/{id}/course/load-survey",
    response_model=UpdateCourseResponse,
    operation_id="loadSurveyCollection",
    summary="Load an uploaded survey collection into the draft course",
)
def load_survey_collection(
    id: int,
    payload: LoadSurveyCollectionRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> UpdateCourseResponse:
    """Confirm one collection as the course: first point START, last FINISH.

    This is the only place where the App's WGS84 points become GCJ-02
    checkpoints. Centres already marked on a checkpoint with the same stable
    ``client_point_id`` are carried over for review. A collection longer than
    the printed tables (``MAX_IMAGE_SURVEY_POINTS``) is rejected before any
    checkpoint is written, so both versions always list every control.
    """

    require_admin(request)
    _lock_event_row(db, id)
    event = _get_event(db, id)
    _require_draft(event)

    collection = db.get(SurveyCollection, payload.collection_id)
    if collection is None or collection.event_id != id:
        raise ApiError(
            404,
            "SURVEY_COLLECTION_NOT_FOUND",
            f"Survey collection {payload.collection_id} was not uploaded for event {id}",
        )
    points = list(collection.points)
    if len(points) < 3:
        raise ApiError(
            422,
            "SURVEY_COLLECTION_TOO_SHORT",
            "A loaded collection needs a start, at least one control and a finish",
            {"point_count": len(points)},
        )
    if len(points) > MAX_IMAGE_SURVEY_POINTS:
        raise ApiError(
            422,
            "SURVEY_COLLECTION_TOO_LONG",
            "A loaded collection must fit the printed control and leg tables",
            {
                "point_count": len(points),
                "max_points": MAX_IMAGE_SURVEY_POINTS,
                "max_controls": MAX_IMAGE_CONTROLS,
            },
        )

    previous = {
        checkpoint.survey_point_id: checkpoint
        for checkpoint in _ordered_checkpoints(db, id)
        if checkpoint.survey_point_id
    }
    taken: set[str] = set()
    middle_codes: list[str | None] = []
    for point in points[1:-1]:
        prior = previous.get(point.client_point_id)
        code = prior.code if prior is not None and prior.code and prior.code not in taken else None
        if code is not None:
            taken.add(code)
        middle_codes.append(code)

    missing_codes = middle_codes.count(None)
    if missing_codes:
        available = [code for code in generate_codes(CODE_COUNT) if code not in taken]
        if len(available) < missing_codes:  # 30 controls max is far below 102 codes
            raise ApiError(422, "CONTROL_CODE_EXHAUSTED", "Not enough unused control codes")
        for index, code in enumerate(middle_codes):
            if code is None:
                middle_codes[index] = available.pop(0)

    codes = [code or "" for code in middle_codes]
    try:
        validate_codes(codes, expected_count=len(codes))
    except CodeValidationError as exc:
        raise ApiError(422, "INVALID_CONTROL_CODE", str(exc)) from exc

    converted = [wgs84_to_gcj02(point.lng_wgs84, point.lat_wgs84) for point in points]
    total_distance_m = round(total_route_distance_m(converted), 2)

    db.execute(delete(Checkpoint).where(Checkpoint.event_id == id))
    checkpoints: list[Checkpoint] = []
    last_index = len(points) - 1
    for index, point in enumerate(points):
        prior = previous.get(point.client_point_id)
        lng, lat = converted[index]
        checkpoints.append(
            Checkpoint(
                event_id=id,
                kind="START" if index == 0 else ("FINISH" if index == last_index else "CONTROL"),
                seq=index,
                lng_gcj02=lng,
                lat_gcj02=lat,
                code=None if index in (0, last_index) else middle_codes[index - 1],
                image_x=prior.image_x if prior is not None else None,
                image_y=prior.image_y if prior is not None else None,
                label_dx_mm=prior.label_dx_mm if prior is not None else 0.0,
                label_dy_mm=prior.label_dy_mm if prior is not None else 0.0,
                survey_point_id=point.client_point_id,
                bound_survey_point_id=point.id,
            )
        )
    db.add_all(checkpoints)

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
        _require_draft(_get_event(db, id))
        raise ApiError(409, "EVENT_COURSE_CONFLICT", "Event changed concurrently, retry the load")
    db.commit()

    course_revision = db.scalar(select(Event.course_revision).where(Event.id == id))
    return UpdateCourseResponse(
        event_id=id,
        total_distance_m=total_distance_m,
        course_revision=course_revision or 0,
        control_count=len(points) - 2,
        checkpoints=[checkpoint_response(cp) for cp in checkpoints],
    )


@router.get(
    "/admin/events/{id}/route-preview-map",
    operation_id="getEventRoutePreviewMap",
    summary="Render or serve cached AMap static route preview PNG for an ONLINE event",
)
def get_event_route_preview_map(
    id: int,
    request: Request,
    basemap_only: bool = Query(default=False),
    db: Session = Depends(get_db),
) -> Response:
    """Fetch an AMap static tile fitted to the course bbox, draw the route overlay, and cache it."""
    import io
    import json
    from pathlib import Path
    from PIL import Image, ImageDraw, ImageFont

    from app.config import BUNDLED_FONT_BOLD_PATH
    from app.domain.render_math import lnglat_to_pixel, wm_zoom
    from app.services.amap_client import AmapError, AmapStaticMapClient

    require_admin(request)
    event = _get_event(db, id)
    if event.map_mode != "ONLINE":
        raise ApiError(404, "PREVIEW_UNAVAILABLE", "Route preview map is only available for ONLINE events")

    checkpoints = [
        cp
        for cp in _ordered_checkpoints(db, id)
        if cp.lng_gcj02 is not None and cp.lat_gcj02 is not None
    ]
    if not checkpoints:
        raise ApiError(404, "PREVIEW_EMPTY", "Event has no geocoded checkpoints to preview")

    settings: Settings = request.app.state.settings
    cache_dir = Path(settings.data_dir) / ".tmp" / "preview_cache"
    if basemap_only:
        cache_path = cache_dir / f"event_{event.id}_rev_{event.course_revision}_base.png"
        meta_path = cache_dir / f"event_{event.id}_rev_{event.course_revision}_base.json"
        if cache_path.is_file() and meta_path.is_file():
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            return Response(
                content=cache_path.read_bytes(),
                media_type="image/png",
                headers={
                    "Cache-Control": "private, max-age=300",
                    "Access-Control-Expose-Headers": (
                        "X-Map-Center-Lng, X-Map-Center-Lat, X-Map-Wm-Zoom, X-Map-Width, X-Map-Height"
                    ),
                    "X-Map-Center-Lng": str(meta["center_lng"]),
                    "X-Map-Center-Lat": str(meta["center_lat"]),
                    "X-Map-Wm-Zoom": str(meta["wm_zoom"]),
                    "X-Map-Width": str(meta["width"]),
                    "X-Map-Height": str(meta["height"]),
                },
            )
    else:
        cache_path = cache_dir / f"event_{event.id}_rev_{event.course_revision}.png"
        if cache_path.is_file():
            return Response(
                content=cache_path.read_bytes(),
                media_type="image/png",
                headers={"Cache-Control": "private, max-age=300"},
            )

    if not settings.amap_web_service_key:
        raise ApiError(503, "AMAP_KEY_MISSING", "AMAP_WEB_SERVICE_KEY is not configured")

    lngs = [float(cp.lng_gcj02) for cp in checkpoints]
    lats = [float(cp.lat_gcj02) for cp in checkpoints]
    center_lng = (min(lngs) + max(lngs)) / 2.0
    center_lat = (min(lats) + max(lats)) / 2.0

    logical_size = 640
    scale = 2
    target_px = logical_size * scale  # 1280x1280
    # Pick the highest zoom (up to 17) where all checkpoints fit within 72% of the tile.
    chosen_zoom = 13
    for z in range(17, 4, -1):
        level = wm_zoom(z, scale)
        cx, cy = lnglat_to_pixel(center_lng, center_lat, level)
        max_dx = max(
            abs(lnglat_to_pixel(float(cp.lng_gcj02), float(cp.lat_gcj02), level)[0] - cx) for cp in checkpoints
        )
        max_dy = max(
            abs(lnglat_to_pixel(float(cp.lng_gcj02), float(cp.lat_gcj02), level)[1] - cy) for cp in checkpoints
        )
        if max_dx <= target_px * 0.36 and max_dy <= target_px * 0.36:
            chosen_zoom = z
            break

    try:
        with AmapStaticMapClient(settings.amap_web_service_key) as client:
            static_map = client.fetch(center_lng, center_lat, zoom=chosen_zoom, scale=scale, size=logical_size)
    except AmapError as exc:
        raise ApiError(502, exc.code, exc.message) from exc

    if basemap_only:
        buf = io.BytesIO()
        static_map.image.save(buf, format="PNG", optimize=True)
        png_bytes = buf.getvalue()
        meta = {
            "center_lng": center_lng,
            "center_lat": center_lat,
            "wm_zoom": static_map.wm_zoom,
            "width": static_map.width_px,
            "height": static_map.height_px,
        }
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            cache_path.write_bytes(png_bytes)
            meta_path.write_text(json.dumps(meta), encoding="utf-8")
        except OSError:
            pass
        return Response(
            content=png_bytes,
            media_type="image/png",
            headers={
                "Cache-Control": "private, max-age=300",
                "Access-Control-Expose-Headers": (
                    "X-Map-Center-Lng, X-Map-Center-Lat, X-Map-Wm-Zoom, X-Map-Width, X-Map-Height"
                ),
                "X-Map-Center-Lng": str(meta["center_lng"]),
                "X-Map-Center-Lat": str(meta["center_lat"]),
                "X-Map-Wm-Zoom": str(meta["wm_zoom"]),
                "X-Map-Width": str(meta["width"]),
                "X-Map-Height": str(meta["height"]),
            },
        )

    img = static_map.image.convert("RGBA")
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    cx, cy = lnglat_to_pixel(center_lng, center_lat, static_map.wm_zoom)
    half_w = img.width / 2.0
    half_h = img.height / 2.0

    pts: list[tuple[float, float, str, int]] = []
    for cp in checkpoints:
        px, py = lnglat_to_pixel(float(cp.lng_gcj02), float(cp.lat_gcj02), static_map.wm_zoom)
        pts.append((px - cx + half_w, py - cy + half_h, cp.kind, int(cp.seq)))

    purple = (166, 38, 164, 240)
    halo = (255, 255, 255, 230)
    # Draw connecting lines
    for i in range(1, len(pts)):
        x0, y0, _, _ = pts[i - 1]
        x1, y1, _, _ = pts[i]
        draw.line([(x0, y0), (x1, y1)], fill=purple, width=4)

    try:
        font = ImageFont.truetype(str(BUNDLED_FONT_BOLD_PATH), 22)
    except OSError:
        font = ImageFont.load_default()

    # Draw symbols + sequence numbers
    for x, y, kind, seq in pts:
        if kind == "START":
            r = 16
            tri = [(x, y - r), (x - r * 0.9, y + r * 0.75), (x + r * 0.9, y + r * 0.75)]
            draw.polygon(tri, outline=halo, width=7)
            draw.polygon(tri, outline=purple, width=4)
        elif kind == "FINISH":
            draw.ellipse([x - 16, y - 16, x + 16, y + 16], outline=halo, width=7)
            draw.ellipse([x - 16, y - 16, x + 16, y + 16], outline=purple, width=4)
            draw.ellipse([x - 9, y - 9, x + 9, y + 9], outline=purple, width=3)
        else:
            draw.ellipse([x - 14, y - 14, x + 14, y + 14], outline=halo, width=6)
            draw.ellipse([x - 14, y - 14, x + 14, y + 14], outline=purple, width=4)
            label = str(seq)
            draw.text((x + 17, y - 22), label, font=font, fill=purple, stroke_width=3, stroke_fill=halo)

    merged = Image.alpha_composite(img, overlay).convert("RGB")
    buf = io.BytesIO()
    merged.save(buf, format="PNG", optimize=True)
    png_bytes = buf.getvalue()

    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        cache_path.write_bytes(png_bytes)
    except OSError:
        pass

    return Response(content=png_bytes, media_type="image/png", headers={"Cache-Control": "private, max-age=300"})


@router.patch(
    "/admin/events/{id}/training-setting",
    response_model=TrainingSettingResponse,
    operation_id="updateEventTrainingSetting",
    summary="Toggle post-event reuse training for a published or ended event",
)
def update_event_training_setting(
    id: int,
    payload: UpdateTrainingSettingRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> TrainingSettingResponse:
    """Only PUBLISHED/ENDED events may change the reuse switch; no state bump."""

    require_admin(request)
    _lock_event_row(db, id)
    event = _get_event(db, id)
    if event.status not in (EventStatus.PUBLISHED.value, EventStatus.ENDED.value):
        raise ApiError(
            409,
            "EVENT_NOT_PUBLISHED",
            "Training setting is only available after the event is published",
        )
    if event.allow_post_event_training != payload.allow_post_event_training:
        event.allow_post_event_training = payload.allow_post_event_training
    db.commit()
    return TrainingSettingResponse(
        event_id=event.id,
        status=event.status,
        allow_post_event_training=event.allow_post_event_training,
    )
