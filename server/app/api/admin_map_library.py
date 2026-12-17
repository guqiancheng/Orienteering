"""Online map library and one-click import into an IMAGE-mode draft event.

The library is shared across events: pictures saved from the Web map studio
(``BASE_MAP`` clean base or ``FINISHED_MAP`` drawn course) carry their own
metadata and are copied into a content-addressed ``BaseImage`` when imported,
so deleting a library asset never affects an event that already imported it.
"""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, File, Form, Query, Request, UploadFile, status
from fastapi.responses import FileResponse
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.models import BaseImage, Event, MapLibraryAsset
from app.schemas import (
    DeleteMapLibraryAssetResponse,
    EventStatus,
    ImageMapMeta,
    ImportBaseImageFromLibraryRequest,
    MapLibraryAssetListResponse,
    MapLibraryAssetResponse,
    RenderMode,
)
from app.services.db_locking import lock_event_row
from app.services.event_helpers import base_image, image_map_meta, require_draft
from app.services.run_helpers import get_event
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

router = APIRouter(tags=["admin-map-library"], responses=ADMIN_ERROR_RESPONSES)


def _asset_response(asset: MapLibraryAsset) -> MapLibraryAssetResponse:
    return MapLibraryAssetResponse(
        id=asset.id,
        name=asset.name,
        render_mode=asset.render_mode,
        mime_type=asset.mime_type,
        original_filename=asset.original_filename,
        width_px=asset.width_px,
        height_px=asset.height_px,
        size_bytes=asset.size_bytes,
        sha256=asset.content_sha256,
        image_url=f"/api/v1/admin/map-library/{asset.id}/image",
        created_at=asset.created_at,
    )


def _storage(request: Request) -> LocalDiskStorage:
    settings: Settings = request.app.state.settings
    return LocalDiskStorage(settings.data_dir)


def _library_object_key(mime_type: str) -> str:
    ext = "png" if mime_type == "image/png" else "jpg"
    return f"media/map-library/{uuid.uuid4().hex}.{ext}"


@router.post(
    "/admin/map-library",
    response_model=MapLibraryAssetResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="saveMapLibraryAsset",
    summary="Save a JPG/PNG picture to the shared online map library",
    responses={
        409: {"description": "An asset with the same name already exists"},
    },
)
def save_map_library_asset(
    request: Request,
    file: UploadFile = File(..., description="JPG or PNG picture"),
    name: str = Form(..., min_length=1, max_length=200),
    render_mode: RenderMode = Form(...),
    db: Session = Depends(get_db),
) -> MapLibraryAssetResponse:
    require_admin(request)

    cleaned_name = name.strip()
    if not cleaned_name:
        raise ApiError(422, "INVALID_MAP_LIBRARY_NAME", "Map library asset name must not be blank")
    existing = db.scalar(select(MapLibraryAsset.id).where(MapLibraryAsset.name == cleaned_name))
    if existing is not None:
        raise ApiError(
            409,
            "MAP_LIBRARY_NAME_CONFLICT",
            f"Map library asset named {cleaned_name!r} already exists",
            {"name": cleaned_name},
        )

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

    storage = _storage(request)
    key = _library_object_key(normalized.mime_type)
    committed, _ = storage.put_bytes_atomic(key, normalized.data, overwrite=False)
    original_filename = (file.filename or "picture").rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
    asset = MapLibraryAsset(
        name=cleaned_name,
        storage_key=committed,
        original_filename=original_filename[:255],
        mime_type=normalized.mime_type,
        render_mode=render_mode.value,
        size_bytes=len(normalized.data),
        content_sha256=normalized.sha256,
        width_px=normalized.width_px,
        height_px=normalized.height_px,
        exif_orientation=normalized.exif_orientation,
        created_at=utc_now_ms(),
    )
    db.add(asset)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        try:
            storage.delete(committed)
        except (InvalidObjectKeyError, OSError):
            pass
        raise ApiError(
            409,
            "MAP_LIBRARY_NAME_CONFLICT",
            f"Map library asset named {cleaned_name!r} already exists",
            {"name": cleaned_name},
        ) from exc
    except Exception:
        db.rollback()
        try:
            storage.delete(committed)
        except (InvalidObjectKeyError, OSError):
            pass
        raise
    db.refresh(asset)
    return _asset_response(asset)


@router.get(
    "/admin/map-library",
    response_model=MapLibraryAssetListResponse,
    operation_id="listMapLibraryAssets",
    summary="List online map library assets, optionally filtered by render mode",
)
def list_map_library_assets(
    request: Request,
    render_mode: RenderMode | None = Query(default=None),
    db: Session = Depends(get_db),
) -> MapLibraryAssetListResponse:
    require_admin(request)
    statement = select(MapLibraryAsset)
    if render_mode is not None:
        statement = statement.where(MapLibraryAsset.render_mode == render_mode.value)
    assets = (
        db.execute(statement.order_by(MapLibraryAsset.created_at.desc(), MapLibraryAsset.id.desc()))
        .scalars()
        .all()
    )
    return MapLibraryAssetListResponse(items=[_asset_response(asset) for asset in assets])


@router.get(
    "/admin/map-library/{asset_id}/image",
    operation_id="downloadMapLibraryAssetImage",
    summary="Download the normalised picture of one online map library asset",
    responses={
        200: {
            "description": "Normalised JPG or PNG picture",
            "content": {
                "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                "image/png": {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
def download_map_library_asset_image(
    asset_id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> FileResponse:
    require_admin(request)
    asset = db.get(MapLibraryAsset, asset_id)
    if asset is None:
        raise ApiError(
            404,
            "MAP_LIBRARY_ASSET_NOT_FOUND",
            f"Map library asset {asset_id} not found",
        )
    try:
        path = _storage(request).resolve_existing_path(asset.storage_key)
    except (FileNotFoundError, InvalidObjectKeyError) as exc:
        raise ApiError(
            404,
            "MAP_LIBRARY_ASSET_FILE_MISSING",
            f"Map library asset {asset_id} file is missing",
        ) from exc
    suffix = "png" if asset.mime_type == "image/png" else "jpg"
    return FileResponse(
        path,
        media_type=asset.mime_type,
        filename=f"map-library-{asset.id}.{suffix}",
    )


@router.delete(
    "/admin/map-library/{asset_id}",
    response_model=DeleteMapLibraryAssetResponse,
    operation_id="deleteMapLibraryAsset",
    summary="Delete one online map library asset",
)
def delete_map_library_asset(
    asset_id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> DeleteMapLibraryAssetResponse:
    require_admin(request)
    asset = db.get(MapLibraryAsset, asset_id)
    if asset is None:
        raise ApiError(
            404,
            "MAP_LIBRARY_ASSET_NOT_FOUND",
            f"Map library asset {asset_id} not found",
        )
    storage_key = asset.storage_key
    db.delete(asset)
    db.commit()
    try:
        _storage(request).delete(storage_key)
    except (InvalidObjectKeyError, OSError):
        pass
    return DeleteMapLibraryAssetResponse(deleted=True, asset_id=asset_id)


@router.post(
    "/admin/events/{id}/base-image/import",
    response_model=ImageMapMeta,
    operation_id="importEventBaseImage",
    summary="Import an online map library picture as a draft event's base image",
)
def import_event_base_image(
    id: int,
    payload: ImportBaseImageFromLibraryRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> ImageMapMeta:
    require_admin(request)

    lock_event_row(db, id)
    event = get_event(db, id)
    require_draft(event)
    asset = db.get(MapLibraryAsset, payload.asset_id)
    if asset is None:
        raise ApiError(
            404,
            "MAP_LIBRARY_ASSET_NOT_FOUND",
            f"Map library asset {payload.asset_id} not found",
        )

    storage = _storage(request)
    try:
        picture_bytes = storage.read_bytes(asset.storage_key)
    except (FileNotFoundError, InvalidObjectKeyError) as exc:
        raise ApiError(
            404,
            "MAP_LIBRARY_ASSET_FILE_MISSING",
            f"Map library asset {asset.id} file is missing",
        ) from exc

    key = base_image_object_key(id, asset.content_sha256, asset.mime_type)
    try:
        committed, _ = storage.put_bytes_atomic(key, picture_bytes, overwrite=False)
    except FileExistsError:
        committed = key

    image = base_image(db, id)
    mode = asset.render_mode
    changed = (
        image is None
        or image.content_sha256 != asset.content_sha256
        or image.render_mode != mode
        or image.width_px != asset.width_px
        or image.height_px != asset.height_px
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
        require_draft(get_event(db, id))
        raise ApiError(409, "EVENT_UPDATE_CONFLICT", "Event changed concurrently, retry the import")

    previous_key = image.storage_key if image is not None else None
    now = utc_now_ms()
    if image is None:
        image = BaseImage(
            event_id=id,
            storage_key=committed,
            original_filename=asset.original_filename[:255],
            mime_type=asset.mime_type,
            render_mode=mode,
            size_bytes=asset.size_bytes,
            content_sha256=asset.content_sha256,
            width_px=asset.width_px,
            height_px=asset.height_px,
            exif_orientation=asset.exif_orientation,
            created_at=now,
        )
        db.add(image)
    elif changed:
        image.storage_key = committed
        image.original_filename = asset.original_filename[:255]
        image.mime_type = asset.mime_type
        image.render_mode = mode
        image.size_bytes = asset.size_bytes
        image.content_sha256 = asset.content_sha256
        image.width_px = asset.width_px
        image.height_px = asset.height_px
        image.exif_orientation = asset.exif_orientation
        image.created_at = now
    db.commit()

    if previous_key is not None and previous_key != committed:
        try:
            storage.delete(previous_key)
        except (InvalidObjectKeyError, OSError):
            pass
    return image_map_meta(id, image)
