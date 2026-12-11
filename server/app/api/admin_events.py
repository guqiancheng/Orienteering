"""Web admin event CRUD and draft course editing handlers (M2-1)."""

from __future__ import annotations

import hashlib
import secrets
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, status
from sqlalchemy import case, delete, func, select, update
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.db import get_db, utc_now_ms
from app.domain.codes import CodeValidationError, validate_codes
from app.domain.geo import total_route_distance_m
from app.models import Checkpoint, Event, Run
from app.schemas import (
    AdminEventListResponse,
    AdminEventSummary,
    ArtifactDescriptor,
    ArtifactName,
    BasemapMeta,
    CheckpointResponse,
    CreateEventRequest,
    DeleteEventResponse,
    EventDetailResponse,
    EventStatus,
    UpdateCourseRequest,
    UpdateCourseResponse,
    UpdateEventRequest,
)

#: App admin PIN hashing parameters (scrypt, TECH_PLAN section 2.1).
_PIN_SCRYPT_N = 2**14
_PIN_SCRYPT_R = 8
_PIN_SCRYPT_P = 1
_PIN_SCRYPT_MAXMEM = 64 * 1024 * 1024

router = APIRouter(tags=["admin-events"], responses=ADMIN_ERROR_RESPONSES)


def _hash_admin_pin(pin: str) -> str:
    """Hash the event admin PIN so the plaintext is never persisted."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        pin.encode("utf-8"),
        salt=salt,
        n=_PIN_SCRYPT_N,
        r=_PIN_SCRYPT_R,
        p=_PIN_SCRYPT_P,
        maxmem=_PIN_SCRYPT_MAXMEM,
        dklen=32,
    )
    return f"scrypt${_PIN_SCRYPT_N}${_PIN_SCRYPT_R}${_PIN_SCRYPT_P}${salt.hex()}${digest.hex()}"


def _get_event(db: Session, event_id: int) -> Event:
    event = db.get(Event, event_id)
    if event is None:
        raise ApiError(404, "EVENT_NOT_FOUND", f"Event {event_id} not found")
    return event


def _require_draft(event: Event) -> None:
    if event.status != EventStatus.DRAFT:
        raise ApiError(409, "EVENT_NOT_DRAFT", "Only DRAFT events can be modified")


def _run_counts(db: Session, event_ids: list[int]) -> dict[int, tuple[int, int, int]]:
    """Map event id -> (registered, finished, valid) runner counts.

    ``finished`` counts the finish receipt ``finish_type == 'FINISHED'`` and stays
    independent of ``upload_state`` (result-ready progress), so an abandoned run
    that already has a result is not counted as finished.
    """
    if not event_ids:
        return {}
    rows = db.execute(
        select(
            Run.event_id,
            func.count(Run.id),
            func.sum(case((Run.finish_type == "FINISHED", 1), else_=0)),
            func.sum(case((Run.outcome == "VALID", 1), else_=0)),
        )
        .where(Run.event_id.in_(event_ids))
        .group_by(Run.event_id)
    ).all()
    return {int(row[0]): (int(row[1]), int(row[2] or 0), int(row[3] or 0)) for row in rows}


def _control_counts(db: Session, event_ids: list[int]) -> dict[int, int]:
    if not event_ids:
        return {}
    rows = db.execute(
        select(Checkpoint.event_id, func.count(Checkpoint.id))
        .where(Checkpoint.event_id.in_(event_ids), Checkpoint.kind == "CONTROL")
        .group_by(Checkpoint.event_id)
    ).all()
    return {int(row[0]): int(row[1]) for row in rows}


def _checkpoint_response(checkpoint: Checkpoint) -> CheckpointResponse:
    return CheckpointResponse(
        id=checkpoint.id,
        event_id=checkpoint.event_id,
        kind=checkpoint.kind,
        seq=checkpoint.seq,
        lng_gcj02=checkpoint.lng_gcj02,
        lat_gcj02=checkpoint.lat_gcj02,
        code=checkpoint.code,
    )


def _ordered_checkpoints(db: Session, event_id: int) -> list[Checkpoint]:
    return list(
        db.execute(
            select(Checkpoint).where(Checkpoint.event_id == event_id).order_by(Checkpoint.seq)
        )
        .scalars()
        .all()
    )


def _event_summary(event: Event, counts: tuple[int, int, int], control_count: int) -> AdminEventSummary:
    registered, finished, valid = counts
    return AdminEventSummary(
        id=event.id,
        name=event.name,
        status=event.status,
        join_code=event.join_code,
        gps_radius_m=event.gps_radius_m,
        map_mode=event.map_mode,
        total_distance_m=event.total_distance_m,
        control_count=control_count,
        course_revision=event.course_revision,
        artifact_revision=event.artifact_revision,
        state_version=event.state_version,
        max_runners=event.max_runners,
        registered_count=registered,
        finished_count=finished,
        valid_count=valid,
        created_at=event.created_at,
        published_at=event.published_at,
        ended_at=event.ended_at,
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
    registered, _, _ = _run_counts(db, [event.id]).get(event.id, (0, 0, 0))
    return EventDetailResponse(
        id=event.id,
        name=event.name,
        status=event.status,
        join_code=event.join_code,
        gps_radius_m=event.gps_radius_m,
        map_mode=event.map_mode,
        basemap_meta=BasemapMeta.model_validate(event.basemap_meta) if event.basemap_meta else None,
        total_distance_m=event.total_distance_m,
        course_revision=event.course_revision,
        artifact_revision=event.artifact_revision,
        artifacts=_event_artifacts(event),
        state_version=event.state_version,
        max_runners=event.max_runners,
        registered_count=registered,
        created_at=event.created_at,
        published_at=event.published_at,
        ended_at=event.ended_at,
        checkpoints=[_checkpoint_response(cp) for cp in _ordered_checkpoints(db, event.id)],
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
    db: Session = Depends(get_db),
) -> AdminEventListResponse:
    require_admin(request)

    statement = select(Event)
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
                run_counts.get(event.id, (0, 0, 0)),
                control_counts.get(event.id, 0),
            )
            for event in events
        ]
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
        name=payload.name,
        gps_radius_m=payload.gps_radius_m,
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
    summary="Delete a draft event",
)
def delete_admin_event(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> DeleteEventResponse:
    require_admin(request)
    # Condition the delete on DRAFT so a concurrent publish cannot lose the event.
    result = db.execute(
        delete(Event)
        .where(Event.id == id, Event.status == EventStatus.DRAFT.value)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        _require_draft(_get_event(db, id))
        raise ApiError(409, "EVENT_DELETE_CONFLICT", "Event changed concurrently, retry the delete")
    db.commit()
    return DeleteEventResponse(deleted=True, event_id=id)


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
        checkpoints=[_checkpoint_response(cp) for cp in checkpoints],
    )
