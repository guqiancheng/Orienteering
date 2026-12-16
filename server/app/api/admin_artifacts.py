"""Web admin artifact rendering, publishing, revocation, and download (M2-2).

Contract (TECH_PLAN sections 4.2 and 5.1):

- ``POST /render`` snapshots ``course_revision`` and the course content, writes a
  fresh, non-overwriting file set, and only after all three artifacts succeed
  registers ``artifact_revision``/``artifacts_meta``/``basemap_meta`` in one short
  transaction conditioned on ``course_revision``.  A concurrent course edit makes
  the losing render fail with ``409`` and removes its orphan files, so an old
  request can never overwrite the newer revision.
- IMAGE-mode events (IMG-2) print the uploaded picture instead: the render is
  blocked until every checkpoint centre is marked, no ``basemap_meta`` is
  written (image metadata stays decoupled), and the response carries
  ``image_meta`` instead.
- ``POST /publish`` refuses to publish unless ``artifact_revision ==
  course_revision`` and all five files of the three-artifact set exist, then
  generates the join code and QR.  Retrying the same published revision returns
  the original publish result.
- ``POST /unpublish`` only reverts PUBLISHED events that still have no runners.
- ``GET /artifacts/{name}`` serves the registered file through the storage
  interface; storage paths are never exposed publicly.
"""

from __future__ import annotations

import hashlib
import io
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse
from PIL import Image
from pydantic import BaseModel
from qrcode.exceptions import DataOverflowError
from sqlalchemy import select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.admin_events import image_map_meta
from app.api.errors import ApiError
from app.config import Settings, resolve_public_base_url
from app.db import get_db, utc_now_ms
from app.domain.render_math import NoZoomCoversBbox
from app.models import BaseImage, Checkpoint, Event, Run
from app.schemas import (
    ArtifactDescriptor,
    ArtifactName,
    BasemapMeta,
    ErrorResponse,
    EventStatus,
    ImageMapMeta,
    PublishEventResponse,
    RenderArtifactsResponse,
    UnpublishEventResponse,
)
from app.services.amap_client import AmapError
from app.services.qr import generate_join_code, join_url, render_join_qr_png
from app.services.render_map import (
    ArtifactPackage,
    ControlPoint,
    CourseSnapshot,
    ImageMarkerPoint,
    LegLabelStyle,
    MissingImageMarkers,
    image_missing_markers,
    render_artifact_package,
    render_image_artifact_package,
)
from app.services.storage import (
    ARTIFACT_FILENAMES,
    InvalidObjectKeyError,
    LocalDiskStorage,
    artifact_object_key,
    join_qr_object_key,
    validate_object_key,
)

#: Three artifacts (player map, staff map, cards) spread over five files.
REQUIRED_ARTIFACTS: tuple[str, ...] = (
    "map_player.png",
    "map_player.pdf",
    "map_staff.png",
    "map_staff.pdf",
    "cards.pdf",
)

#: Random join codes are checked against the UNIQUE column before publish.
JOIN_CODE_ATTEMPTS = 8

_MEDIA_TYPES: dict[str, str] = {
    "map_player.png": "image/png",
    "map_player.pdf": "application/pdf",
    "map_staff.png": "image/png",
    "map_staff.pdf": "application/pdf",
    "cards.pdf": "application/pdf",
    "join_qr.png": "image/png",
}

router = APIRouter(tags=["admin-artifacts"], responses=ADMIN_ERROR_RESPONSES)


class ImageRenderArtifactsResponse(BaseModel):
    """IMAGE-mode render result: picture metadata replaces ``basemap_meta``."""

    event_id: int
    course_revision: int
    artifact_revision: int
    artifacts: dict[ArtifactName, ArtifactDescriptor]
    image_meta: ImageMapMeta


def _get_event(db: Session, event_id: int) -> Event:
    event = db.get(Event, event_id)
    if event is None:
        raise ApiError(404, "EVENT_NOT_FOUND", f"Event {event_id} not found")
    return event


def _require_status(event: Event, expected: EventStatus, conflict_code: str) -> None:
    if event.status == EventStatus.ENDED:
        raise ApiError(410, "EVENT_ENDED", "Event has ended and can no longer be modified")
    if event.status != expected:
        raise ApiError(
            409,
            conflict_code,
            f"Event must be {expected.value} for this operation, got {event.status}",
        )


def _download_url(event_id: int, name: str) -> str:
    return f"/api/v1/admin/events/{event_id}/artifacts/{name}"


def _storage(request: Request) -> LocalDiskStorage:
    settings: Settings = request.app.state.settings
    return LocalDiskStorage(settings.data_dir)


def _public_base_url(request: Request, configured: str) -> str:
    url = request.url
    return resolve_public_base_url(
        configured,
        scheme=url.scheme,
        host=url.hostname or "",
        port=url.port,
    )


def _artifact_key(descriptor: object) -> str | None:
    """Return the stored object key of a descriptor, or ``None`` when unusable."""
    if not isinstance(descriptor, dict):
        return None
    raw = descriptor.get("path")
    if not isinstance(raw, str):
        return None
    try:
        return validate_object_key(raw)
    except InvalidObjectKeyError:
        return None


def _descriptor(
    event_id: int,
    name: str,
    revision: int,
    key: str,
    sha256: str | None,
    size_bytes: int | None,
) -> dict[str, Any]:
    return {
        "name": name,
        "download_url": _download_url(event_id, name),
        "status": "READY",
        "revision": revision,
        "path": key,
        "sha256": sha256,
        "size_bytes": size_bytes,
    }


def _course_snapshot(db: Session, event: Event) -> CourseSnapshot:
    rows = (
        db.execute(
            select(Checkpoint).where(Checkpoint.event_id == event.id).order_by(Checkpoint.seq)
        )
        .scalars()
        .all()
    )
    start: tuple[float, float] | None = None
    finish: tuple[float, float] | None = None
    controls: list[ControlPoint] = []
    for checkpoint in rows:
        if checkpoint.kind == "START":
            start = (checkpoint.lng_gcj02, checkpoint.lat_gcj02)
        elif checkpoint.kind == "FINISH":
            finish = (checkpoint.lng_gcj02, checkpoint.lat_gcj02)
        else:
            controls.append(
                ControlPoint(
                    seq=checkpoint.seq,
                    lng=checkpoint.lng_gcj02,
                    lat=checkpoint.lat_gcj02,
                    code=checkpoint.code or "",
                )
            )
    return CourseSnapshot(
        event_id=event.id,
        name=event.name,
        course_revision=event.course_revision,
        controls=tuple(controls),
        start=start,
        finish=finish,
        total_distance_m=event.total_distance_m,
    )


def _render_package(snapshot: CourseSnapshot, settings: Settings) -> ArtifactPackage:
    """Render seam: tests replace this to reuse a synthetic basemap."""
    return render_artifact_package(snapshot, settings)


def _render_image_package(
    snapshot: CourseSnapshot,
    picture: Image.Image,
    *,
    render_mode: str,
) -> ArtifactPackage:
    """IMAGE-mode render seam: tests replace this to run at a reduced dpi."""
    return render_image_artifact_package(snapshot, picture, render_mode=render_mode)


def _image_course_snapshot(db: Session, event: Event) -> CourseSnapshot:
    """Snapshot the IMAGE-mode course including centres, offsets and style."""

    rows = (
        db.execute(
            select(Checkpoint).where(Checkpoint.event_id == event.id).order_by(Checkpoint.seq)
        )
        .scalars()
        .all()
    )
    start: tuple[float, float] | None = None
    finish: tuple[float, float] | None = None
    start_marker: ImageMarkerPoint | None = None
    finish_marker: ImageMarkerPoint | None = None
    controls: list[ControlPoint] = []
    for checkpoint in rows:
        marker = None
        if checkpoint.image_x is not None and checkpoint.image_y is not None:
            marker = ImageMarkerPoint(
                x=checkpoint.image_x,
                y=checkpoint.image_y,
                label_dx_mm=checkpoint.label_dx_mm,
                label_dy_mm=checkpoint.label_dy_mm,
            )
        if checkpoint.kind == "START":
            start = (checkpoint.lng_gcj02, checkpoint.lat_gcj02)
            start_marker = marker
        elif checkpoint.kind == "FINISH":
            finish = (checkpoint.lng_gcj02, checkpoint.lat_gcj02)
            finish_marker = marker
        else:
            controls.append(
                ControlPoint(
                    seq=checkpoint.seq,
                    lng=checkpoint.lng_gcj02,
                    lat=checkpoint.lat_gcj02,
                    code=checkpoint.code or "",
                    marker=marker,
                )
            )
    return CourseSnapshot(
        event_id=event.id,
        name=event.name,
        course_revision=event.course_revision,
        controls=tuple(controls),
        start=start,
        finish=finish,
        total_distance_m=event.total_distance_m,
        map_mode="IMAGE",
        start_marker=start_marker,
        finish_marker=finish_marker,
        distance_style=LegLabelStyle.from_meta(event.distance_style),
    )


def _image_checkpoint_label(checkpoint: Checkpoint) -> str:
    if checkpoint.kind == "START":
        return "起"
    if checkpoint.kind == "FINISH":
        return "终"
    return f"{checkpoint.seq:02d}"


def _image_course_rows(db: Session, event_id: int) -> list[Checkpoint]:
    return list(
        db.execute(
            select(Checkpoint).where(Checkpoint.event_id == event_id).order_by(Checkpoint.seq)
        )
        .scalars()
        .all()
    )


def _image_unbound_labels(rows: list[Checkpoint]) -> list[str]:
    return [
        _image_checkpoint_label(checkpoint)
        for checkpoint in rows
        if checkpoint.lng_gcj02 is None or checkpoint.lat_gcj02 is None
    ]


def _validate_image_event_points(db: Session, event_id: int) -> None:
    """Every IMAGE route point needs a canvas centre and a real GPS coordinate."""

    rows = _image_course_rows(db, event_id)
    missing_centres = [
        _image_checkpoint_label(checkpoint)
        for checkpoint in rows
        if checkpoint.image_x is None or checkpoint.image_y is None
    ]
    if missing_centres:
        raise ApiError(
            409,
            "IMAGE_MARKERS_INCOMPLETE",
            "Mark the image centre of every point before rendering or publishing",
            details={"missing": missing_centres},
        )
    unbound = _image_unbound_labels(rows)
    if unbound:
        raise ApiError(
            409,
            "IMAGE_COORDINATES_UNBOUND",
            "Bind a real GPS coordinate to every route point before rendering or publishing",
            details={"missing": unbound},
        )


def _artifact_map(meta: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    if not isinstance(meta, dict):
        return {}
    return {name: dict(value) for name, value in meta.items() if isinstance(value, dict)}


def _published_join_url(event: Event, request: Request) -> str:
    """Use the committed QR payload. Older descriptors only have a PNG digest."""
    qr = _artifact_map(event.artifacts_meta).get("join_qr.png", {})
    saved = qr.get("join_url")
    if isinstance(saved, str) and saved.strip():
        return saved

    digest = qr.get("sha256")
    if digest and event.join_code:
        settings: Settings = request.app.state.settings
        # Legacy releases also supported a root-relative payload. Never replace
        # the published file or guess a URL when its bytes cannot be reproduced.
        bases = (settings.public_base_url, "", _public_base_url(request, ""))
        for base in dict.fromkeys(bases):
            candidate = join_url(base, event.join_code)
            try:
                png = render_join_qr_png(candidate)
            except DataOverflowError:
                continue
            if hashlib.sha256(png).hexdigest() == digest:
                return candidate
    raise ApiError(
        409,
        "PUBLISHED_JOIN_URL_UNVERIFIED",
        "Cannot verify the original join URL against the published QR checksum",
    )


def _publish_response(event: Event, payload: str) -> PublishEventResponse:
    join_code = event.join_code or ""
    return PublishEventResponse(
        event_id=event.id,
        status=EventStatus(event.status),
        join_code=join_code,
        join_url=payload,
        join_qr_url=_download_url(event.id, "join_qr.png"),
        published_at=event.published_at or 0,
        artifact_revision=event.artifact_revision or event.course_revision,
    )


def _unique_join_code(db: Session) -> str:
    for _ in range(JOIN_CODE_ATTEMPTS):
        candidate = generate_join_code()
        taken = db.scalar(select(Event.id).where(Event.join_code == candidate))
        if taken is None:
            return candidate
    raise ApiError(409, "JOIN_CODE_EXHAUSTED", "Could not allocate a unique join code, retry")


def _cleanup(storage: LocalDiskStorage, keys: list[str]) -> None:
    for key in keys:
        try:
            storage.delete(key)
        except (InvalidObjectKeyError, OSError):
            continue


_WRITE_LOCK_STATEMENT = text("UPDATE events SET id = id WHERE id = :event_id")


def _lock_event_write(db: Session, event_id: int) -> None:
    """Serialise a publish against concurrent edits and renders.

    SQLite has no row locks and pysqlite runs plain reads in autocommit, so a
    SELECT cannot be trusted between validation and the final UPDATE.  A no-op
    UPDATE starts the write transaction immediately (``BEGIN IMMEDIATE``
    semantics): competing writers wait until it ends, which makes the re-read
    that follows authoritative.
    """
    db.execute(_WRITE_LOCK_STATEMENT, {"event_id": event_id})
    db.expire_all()


def _register_artifacts(
    db: Session,
    event_id: int,
    revision: int,
    descriptors: dict[str, dict[str, Any]],
    basemap_meta: dict[str, Any] | None,
) -> bool:
    """Atomically attach the rendered set to ``course_revision == revision``.

    ``basemap_meta`` is ``None`` for IMAGE-mode renders so the AMap column of an
    event is never touched by a picture-backed map.
    """

    values: dict[str, Any] = {
        "artifact_revision": revision,
        "artifacts_meta": descriptors,
    }
    if basemap_meta is not None:
        values["basemap_meta"] = basemap_meta
    result = db.execute(
        update(Event)
        .where(
            Event.id == event_id,
            Event.status == EventStatus.DRAFT.value,
            Event.course_revision == revision,
        )
        .values(**values)
        .execution_options(synchronize_session=False)
    )
    return result.rowcount == 1


def _persist_package(
    db: Session,
    request: Request,
    event_id: int,
    revision: int,
    package: ArtifactPackage,
    *,
    basemap_meta: dict[str, Any] | None,
) -> dict[str, dict[str, Any]]:
    """Write the file set, then register it atomically against ``revision``."""

    produced = set(package.files)
    missing = sorted(set(REQUIRED_ARTIFACTS) - produced)
    unexpected = sorted(produced - set(REQUIRED_ARTIFACTS))
    if missing or unexpected:
        raise ApiError(
            500,
            "RENDER_OUTPUT_INVALID",
            "The renderer did not produce exactly the three-artifact set",
            details={"missing": missing, "unexpected": unexpected},
        )

    storage = _storage(request)
    render_id = uuid.uuid4().hex
    written: list[str] = []
    descriptors: dict[str, dict[str, Any]] = {}
    for name in sorted(package.files):
        if name not in ARTIFACT_FILENAMES:
            raise ApiError(500, "RENDER_OUTPUT_INVALID", f"Unexpected artifact {name}")
        payload = package.files[name]
        key = artifact_object_key(event_id, revision, render_id, name)
        try:
            committed, sha256 = storage.put_bytes_atomic(key, payload, overwrite=False)
        except Exception:
            _cleanup(storage, written)
            raise
        written.append(committed)
        descriptors[name] = _descriptor(
            event_id=event_id,
            name=name,
            revision=revision,
            key=committed,
            sha256=sha256,
            size_bytes=len(payload),
        )

    try:
        registered = _register_artifacts(db, event_id, revision, descriptors, basemap_meta)
        if registered:
            db.commit()
    except Exception:
        db.rollback()
        _cleanup(storage, written)
        raise

    if not registered:
        db.rollback()
        _cleanup(storage, written)
        current = _get_event(db, event_id)
        if current.status != EventStatus.DRAFT:
            raise ApiError(
                409,
                "EVENT_NOT_DRAFT",
                f"Event is {current.status}; the render was not registered",
            )
        raise ApiError(
            409,
            "ARTIFACT_REVISION_CONFLICT",
            f"Course revision changed from {revision} to {current.course_revision} during "
            "rendering; render the current revision again",
            details={
                "rendered_revision": revision,
                "current_revision": current.course_revision,
            },
        )
    return descriptors


def _render_image_artifacts(
    id: int,
    request: Request,
    db: Session,
) -> ImageRenderArtifactsResponse:
    """Render the uploaded picture for IMAGE-mode events.

    Blocked until every checkpoint (start, controls, finish) has a marked
    centre; the picture is read through the storage interface and rendered at
    the revision snapshotted before the slow composition starts.
    """

    event = _get_event(db, id)
    image = db.scalar(select(BaseImage).where(BaseImage.event_id == id))
    if image is None:
        raise ApiError(
            409, "IMAGE_NOT_UPLOADED", "Upload a base picture before rendering"
        )

    snapshot = _image_course_snapshot(db, event)
    if not snapshot.controls:
        raise ApiError(409, "COURSE_EMPTY", "Add at least one control before rendering")
    missing = image_missing_markers(snapshot)
    if missing:
        raise ApiError(
            409,
            "IMAGE_MARKERS_INCOMPLETE",
            "Mark the image centre of every point before rendering",
            details={"missing": list(missing)},
        )
    unbound = _image_unbound_labels(_image_course_rows(db, id))
    if unbound:
        raise ApiError(
            409,
            "IMAGE_COORDINATES_UNBOUND",
            "Bind a real GPS coordinate to every route point before rendering",
            details={"missing": unbound},
        )
    revision = snapshot.course_revision
    # Release the read transaction before the slow composition: registration
    # below must start from a fresh snapshot of the row.
    db.commit()

    storage = _storage(request)
    try:
        picture_bytes = storage.read_bytes(image.storage_key)
    except (FileNotFoundError, InvalidObjectKeyError) as exc:
        raise ApiError(
            409, "IMAGE_FILE_MISSING", "The stored base picture file is missing"
        ) from exc
    try:
        with Image.open(io.BytesIO(picture_bytes)) as opened:
            opened.load()
            picture = opened.copy()
    except OSError as exc:
        raise ApiError(
            409, "IMAGE_FILE_INVALID", "The stored base picture cannot be decoded"
        ) from exc

    try:
        package = _render_image_package(snapshot, picture, render_mode=image.render_mode)
    except MissingImageMarkers as exc:
        raise ApiError(
            409,
            "IMAGE_MARKERS_INCOMPLETE",
            "Mark the image centre of every point before rendering",
            details={"missing": list(exc.missing)},
        ) from exc
    except ValueError as exc:
        raise ApiError(500, "RENDER_OUTPUT_INVALID", str(exc)) from exc

    descriptors = _persist_package(
        db, request, id, revision, package, basemap_meta=None
    )
    return ImageRenderArtifactsResponse(
        event_id=id,
        course_revision=revision,
        artifact_revision=revision,
        artifacts={
            ArtifactName(name): ArtifactDescriptor.model_validate(descriptor)
            for name, descriptor in descriptors.items()
        },
        image_meta=image_map_meta(id, image),
    )


@router.post(
    "/admin/events/{id}/render",
    response_model=RenderArtifactsResponse | ImageRenderArtifactsResponse,
    operation_id="renderEventArtifacts",
    summary="Render player map, staff map, and control cards for current course revision",
    responses={
        503: {
            "model": ErrorResponse,
            "description": "AMap static-map service unavailable; nothing was registered",
        },
    },
)
def render_event_artifacts(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> RenderArtifactsResponse | ImageRenderArtifactsResponse:
    require_admin(request)
    event = _get_event(db, id)
    _require_status(event, EventStatus.DRAFT, "EVENT_NOT_DRAFT")
    if event.map_mode == "IMAGE":
        return _render_image_artifacts(id, request, db)

    snapshot = _course_snapshot(db, event)
    if not snapshot.controls:
        raise ApiError(409, "COURSE_EMPTY", "Add at least one control before rendering")
    revision = snapshot.course_revision
    # Release the read transaction before the slow basemap fetch: the atomic
    # registration below must start from a fresh snapshot of the row.
    db.commit()

    settings: Settings = request.app.state.settings
    try:
        package = _render_package(snapshot, settings)
    except NoZoomCoversBbox as exc:
        raise ApiError(422, "COURSE_TOO_LARGE", str(exc)) from exc
    except AmapError as exc:
        raise ApiError(
            503,
            "BASEMAP_UNAVAILABLE",
            exc.message,
            details={"reason": exc.code},
        ) from exc

    if package.basemap_meta is None:
        raise ApiError(
            500,
            "RENDER_OUTPUT_INVALID",
            "The ONLINE renderer did not produce basemap metadata",
        )
    descriptors = _persist_package(
        db, request, id, revision, package, basemap_meta=package.basemap_meta
    )
    return RenderArtifactsResponse(
        event_id=id,
        course_revision=revision,
        artifact_revision=revision,
        artifacts={
            ArtifactName(name): ArtifactDescriptor.model_validate(descriptor)
            for name, descriptor in descriptors.items()
        },
        basemap_meta=BasemapMeta.model_validate(package.basemap_meta),
    )


@router.post(
    "/admin/events/{id}/publish",
    response_model=PublishEventResponse,
    operation_id="publishEvent",
    summary="Publish event and generate join code and QR",
)
def publish_event(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> PublishEventResponse:
    require_admin(request)
    initial = _get_event(db, id)
    settings: Settings = request.app.state.settings
    # Keep LAN detection outside the write transaction on the normal draft path.
    base_url = (
        _public_base_url(request, settings.public_base_url)
        if initial.status == EventStatus.DRAFT
        else None
    )

    # Validate and write in one write transaction: a concurrent edit/render is
    # either visible to this re-read or blocked until the publish commits, so a
    # batch validated for revision N can never be registered onto revision N+1.
    _lock_event_write(db, id)
    event = _get_event(db, id)
    revision = event.course_revision

    if event.status == EventStatus.PUBLISHED:
        # Retrying the same published revision must return the original result.
        if event.join_code and event.artifact_revision == revision:
            # Preserve the locked snapshot across rollback. Legacy checksum
            # checks and address detection must not hold the SQLite write lock.
            db.expunge(event)
            db.rollback()
            return _publish_response(event, _published_join_url(event, request))
        db.rollback()
        raise ApiError(
            409,
            "EVENT_ALREADY_PUBLISHED",
            "Event is already published; unpublish before publishing a different revision",
        )
    _require_status(event, EventStatus.DRAFT, "EVENT_NOT_DRAFT")

    if event.map_mode == "IMAGE":
        image = db.scalar(select(BaseImage).where(BaseImage.event_id == id))
        if image is None:
            raise ApiError(409, "IMAGE_NOT_UPLOADED", "Upload a base picture before publishing")
        _validate_image_event_points(db, id)

    if event.artifact_revision != revision:
        raise ApiError(
            409,
            "ARTIFACTS_OUTDATED",
            "Render the current course revision before publishing",
            details={
                "course_revision": revision,
                "artifact_revision": event.artifact_revision,
            },
        )

    meta = _artifact_map(event.artifacts_meta)
    missing = [name for name in REQUIRED_ARTIFACTS if name not in meta]
    storage = _storage(request)
    unreadable = [
        name
        for name in REQUIRED_ARTIFACTS
        if name in meta
        and (
            _artifact_key(meta[name]) is None
            or not storage.exists(_artifact_key(meta[name]) or "")
        )
    ]
    incomplete = missing + unreadable
    if incomplete:
        raise ApiError(
            409,
            "ARTIFACTS_INCOMPLETE",
            "The three-artifact set is incomplete; render again before publishing",
            details={"missing": incomplete},
        )

    join_code = event.join_code or _unique_join_code(db)
    published_at = utc_now_ms()
    if base_url is None:  # Unpublished between the first read and the lock.
        base_url = _public_base_url(request, settings.public_base_url)
    payload = join_url(base_url, join_code)
    qr_bytes = render_join_qr_png(payload)
    qr_key, qr_sha256 = storage.put_bytes_atomic(
        join_qr_object_key(id, join_code), qr_bytes, overwrite=True
    )
    published_meta = dict(meta)
    published_meta["join_qr.png"] = _descriptor(
        event_id=id,
        name="join_qr.png",
        revision=revision,
        key=qr_key,
        sha256=qr_sha256,
        size_bytes=len(qr_bytes),
    )

    published_meta["join_qr.png"]["join_url"] = payload

    # A failed attempt keeps the QR file: its path is derived from the join code,
    # may still be referenced by an earlier publish, and the next publish
    # overwrites it, so no request ever deletes a file it does not own.
    try:
        result = db.execute(
            update(Event)
            .where(
                Event.id == id,
                Event.status == EventStatus.DRAFT.value,
                Event.course_revision == revision,
                Event.artifact_revision == revision,
            )
            .values(
                status=EventStatus.PUBLISHED.value,
                join_code=join_code,
                published_at=published_at,
                artifacts_meta=published_meta,
            )
            .execution_options(synchronize_session=False)
        )
        if result.rowcount == 0:
            raise ApiError(
                409,
                "EVENT_PUBLISH_CONFLICT",
                "Event changed while publishing; refresh and retry",
            )
        # Snapshot the conditional UPDATE before another writer can unpublish.
        db.refresh(event)
        response = _publish_response(event, payload)
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise ApiError(
            409,
            "JOIN_CODE_CONFLICT",
            "Join code allocation collided with another event; retry the publish",
        ) from exc
    except Exception:
        db.rollback()
        raise

    return response


@router.post(
    "/admin/events/{id}/unpublish",
    response_model=UnpublishEventResponse,
    operation_id="unpublishEvent",
    summary="Revert a published event with zero runners back to draft",
)
def unpublish_event(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> UnpublishEventResponse:
    require_admin(request)
    event = _get_event(db, id)
    _require_status(event, EventStatus.PUBLISHED, "EVENT_NOT_PUBLISHED")

    # Condition the write on "no runner has joined" so a concurrent join cannot
    # be silently reverted along with the publish.
    has_runners = select(Run.id).where(Run.event_id == Event.id).exists()
    result = db.execute(
        update(Event)
        .where(
            Event.id == id,
            Event.status == EventStatus.PUBLISHED.value,
            ~has_runners,
        )
        .values(status=EventStatus.DRAFT.value)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 0:
        db.rollback()
        current = _get_event(db, id)
        joined = current is not None and db.scalar(
            select(Run.id).where(Run.event_id == id).limit(1)
        )
        if joined:
            raise ApiError(
                409,
                "EVENT_HAS_RUNNERS",
                "Runners have already joined; an event with registrations cannot be reverted",
            )
        _require_status(current, EventStatus.PUBLISHED, "EVENT_NOT_PUBLISHED")
        raise ApiError(
            409,
            "EVENT_UNPUBLISH_CONFLICT",
            "Event changed while reverting; refresh and retry",
        )
    db.commit()
    return UnpublishEventResponse(event_id=id, status=EventStatus.DRAFT)


@router.get(
    "/admin/events/{id}/artifacts/{name}",
    operation_id="downloadEventArtifact",
    summary="Download rendered map, control cards, or join QR artifact",
    responses={
        200: {
            "description": "Binary artifact file (PNG or PDF)",
            "content": {
                "image/png": {"schema": {"type": "string", "format": "binary"}},
                "application/pdf": {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
def download_event_artifact(
    id: int,
    name: ArtifactName,
    request: Request,
    db: Session = Depends(get_db),
) -> FileResponse:
    require_admin(request)
    event = _get_event(db, id)
    descriptor = _artifact_map(event.artifacts_meta).get(name.value)
    if descriptor is None or descriptor.get("status", "READY") != "READY":
        raise ApiError(
            404,
            "ARTIFACT_NOT_FOUND",
            f"Artifact {name.value} is not available for event {id}",
        )

    key = _artifact_key(descriptor)
    if key is None:
        raise ApiError(404, "ARTIFACT_NOT_FOUND", f"Artifact {name.value} has no stored file")
    try:
        path = _storage(request).resolve_existing_path(key)
    except (InvalidObjectKeyError, FileNotFoundError) as exc:
        raise ApiError(
            404, "ARTIFACT_NOT_FOUND", f"Artifact {name.value} file is missing"
        ) from exc

    return FileResponse(path, media_type=_MEDIA_TYPES[name.value], filename=name.value)
