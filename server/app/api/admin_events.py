"""Web admin event CRUD, draft course editing and IMAGE-mode material handlers.

M2-1 covers ONLINE events; IMG-2 adds the picture-backed flow: base-picture
upload/normalisation, checkpoint image centres with label drag offsets, the
leg-distance style, and loading an uploaded survey collection into the draft
course (the single WGS84 -> GCJ-02 conversion).
"""

from __future__ import annotations

import hashlib
import secrets
from typing import Any

from fastapi import APIRouter, Depends, File, Form, Query, Request, UploadFile, status
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import case, delete, func, select, text, update
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.api.player import occupied_run_clause
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.domain.codes import (
    CODE_COUNT,
    CodeValidationError,
    generate_codes,
    validate_codes,
)
from app.domain.geo import total_route_distance_m, wgs84_to_gcj02
from app.models import BaseImage, Checkpoint, Event, Run, SurveyCollection
from app.schemas import (
    AdminEventListResponse,
    AdminEventSummary,
    ArtifactDescriptor,
    ArtifactName,
    BasemapMeta,
    CheckpointResponse,
    CreateEventRequest,
    DeleteEventResponse,
    DistanceStyle,
    EventDetailResponse,
    EventStatus,
    ImageMapMeta,
    ImageMarker,
    RenderMode,
    UpdateCourseRequest,
    UpdateCourseResponse,
    UpdateEventRequest,
)
from app.services.render_map import MAX_IMAGE_CONTROLS, MAX_IMAGE_SURVEY_POINTS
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

#: App admin PIN hashing parameters (scrypt, TECH_PLAN section 2.1).
_PIN_SCRYPT_N = 2**14
_PIN_SCRYPT_R = 8
_PIN_SCRYPT_P = 1
_PIN_SCRYPT_MAXMEM = 64 * 1024 * 1024

router = APIRouter(tags=["admin-events"], responses=ADMIN_ERROR_RESPONSES)

#: Serialise event-row writes without SELECT-then-UPDATE races on SQLite, which
#: has no row locks and runs plain reads in autocommit mode.
_WRITE_LOCK_STATEMENT = text("UPDATE events SET id = id WHERE id = :event_id")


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


def _lock_event_row(db: Session, event_id: int) -> None:
    """Start the write transaction and drop stale reads of the event row."""

    db.execute(_WRITE_LOCK_STATEMENT, {"event_id": event_id})
    db.expire_all()


def image_map_meta(event_id: int, image: BaseImage) -> ImageMapMeta:
    """Public metadata of an event's normalised base picture."""

    return ImageMapMeta(
        width_px=image.width_px,
        height_px=image.height_px,
        mime_type=image.mime_type,
        render_mode=image.render_mode,
        image_url=f"/api/v1/events/{event_id}/base-image",
        size_bytes=image.size_bytes,
        sha256=image.content_sha256,
        uploaded_at=image.created_at,
    )


def _base_image(db: Session, event_id: int) -> BaseImage | None:
    return db.scalar(select(BaseImage).where(BaseImage.event_id == event_id))


def _distance_style(event: Event) -> DistanceStyle | None:
    if not isinstance(event.distance_style, dict):
        return None
    try:
        return DistanceStyle.model_validate(event.distance_style)
    except ValueError:
        return None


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


def _checkpoint_response(checkpoint: Checkpoint) -> CheckpointResponse:
    marker = None
    if checkpoint.image_x is not None and checkpoint.image_y is not None:
        marker = ImageMarker(
            x=checkpoint.image_x,
            y=checkpoint.image_y,
            label_dx_mm=checkpoint.label_dx_mm,
            label_dy_mm=checkpoint.label_dy_mm,
        )
    return CheckpointResponse(
        id=checkpoint.id,
        event_id=checkpoint.event_id,
        kind=checkpoint.kind,
        seq=checkpoint.seq,
        lng_gcj02=checkpoint.lng_gcj02,
        lat_gcj02=checkpoint.lat_gcj02,
        code=checkpoint.code,
        image_marker=marker,
    )


def _ordered_checkpoints(db: Session, event_id: int) -> list[Checkpoint]:
    return list(
        db.execute(
            select(Checkpoint).where(Checkpoint.event_id == event_id).order_by(Checkpoint.seq)
        )
        .scalars()
        .all()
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
                run_counts.get(event.id, (0, 0, 0, 0, 0)),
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
        rule_version="RETAKE_V2",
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
        checkpoints=[_checkpoint_response(cp) for cp in _ordered_checkpoints(db, id)],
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
        checkpoints=[_checkpoint_response(cp) for cp in checkpoints],
    )
