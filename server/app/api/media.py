"""Authenticated media access router (M3-1A).

Photos are only served to the owning player's run token or to an event admin
token scoped to the same event. Storage paths never leave the server.
"""

from __future__ import annotations

import hmac
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from sqlalchemy.orm import Session

from app.api.errors import ApiError, COMMON_ERROR_RESPONSES
from app.api.player import derive_run_token, token_digest
from app.config import Settings
from app.db import get_db, utc_now_ms
from app.models import PunchAttempt, Run
from app.services.storage import (
    InvalidObjectKeyError,
    LocalDiskStorage,
)

#: Event admin bearer contract shared with M4-1's admin-session endpoint.
EVENT_ADMIN_TOKEN_TTL_SECONDS = 12 * 60 * 60
_EVENT_ADMIN_TOKEN_SALT = "orienteering-event-admin-auth"

#: Implemented handlers drop the M1-1 501 placeholder documentation.
MEDIA_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}

router = APIRouter(tags=["media"], responses=MEDIA_ERROR_RESPONSES)

_MEDIA_TYPES = {
    "png": "image/png",
    "webp": "image/webp",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
}


def _event_admin_serializer(settings: Settings) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(settings.app_secret_key, salt=_EVENT_ADMIN_TOKEN_SALT)


def issue_event_admin_token(settings: Settings, event_id: int) -> tuple[str, int]:
    """Issue the signed event-scope browser token; M4-1 calls this on PIN login."""

    token = _event_admin_serializer(settings).dumps({"role": "event_admin", "event_id": event_id})
    return token, utc_now_ms() + EVENT_ADMIN_TOKEN_TTL_SECONDS * 1000


def _bearer_token(request: Request) -> str:
    authorization = request.headers.get("authorization")
    if not authorization or not authorization.startswith("Bearer "):
        raise ApiError(401, "UNAUTHORIZED", "A bearer token is required to read attempt photos")
    token = authorization[len("Bearer ") :].strip()
    if not token:
        raise ApiError(401, "UNAUTHORIZED", "A bearer token is required to read attempt photos")
    return token


def _require_media_access(request: Request, run: Run) -> None:
    settings: Settings = request.app.state.settings
    token = _bearer_token(request)

    expected = derive_run_token(settings, run.event_id, run.id, run.token_version)
    if hmac.compare_digest(token_digest(token), run.token_hash) and hmac.compare_digest(
        run.token_hash, token_digest(expected)
    ):
        return

    try:
        payload = _event_admin_serializer(settings).loads(
            token, max_age=EVENT_ADMIN_TOKEN_TTL_SECONDS
        )
    except SignatureExpired as exc:
        raise ApiError(401, "TOKEN_EXPIRED", "Admin token has expired, authenticate again") from exc
    except BadSignature as exc:
        raise ApiError(401, "INVALID_TOKEN", "Player or admin token is invalid") from exc

    if not isinstance(payload, dict) or payload.get("role") != "event_admin":
        raise ApiError(401, "INVALID_TOKEN", "Token does not grant media access")
    if int(payload.get("event_id", -1)) != run.event_id:
        raise ApiError(403, "FORBIDDEN", "Admin token is scoped to a different event")


def _media_type(photo_path: str) -> str:
    suffix = photo_path.rsplit(".", 1)[-1].lower() if "." in photo_path else "jpg"
    return _MEDIA_TYPES.get(suffix, "image/jpeg")


@router.get(
    "/runs/{id}/attempts/{attempt_id}/photo",
    operation_id="getAttemptPhoto",
    summary="Fetch authenticated punch attempt photo for player or event admin",
    responses={
        200: {
            "description": "Punch attempt image",
            "content": {
                "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                "image/png": {"schema": {"type": "string", "format": "binary"}},
                "image/webp": {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
def get_attempt_photo(
    id: int,
    attempt_id: int,
    request: Request,
    db: Session = Depends(get_db),
) -> FileResponse:
    run = db.get(Run, id)
    if run is None:
        raise ApiError(404, "RUN_NOT_FOUND", f"Run {id} not found")
    attempt = db.get(PunchAttempt, attempt_id)
    if attempt is None or attempt.run_id != run.id:
        raise ApiError(404, "ATTEMPT_NOT_FOUND", f"Attempt {attempt_id} not found for run {id}")

    _require_media_access(request, run)

    settings: Settings = request.app.state.settings
    storage = LocalDiskStorage(settings.data_dir)
    try:
        path = storage.resolve_existing_path(attempt.photo_path)
    except (FileNotFoundError, InvalidObjectKeyError) as exc:
        raise ApiError(404, "PHOTO_NOT_FOUND", "Attempt photo has been cleaned up") from exc

    return FileResponse(path, media_type=_media_type(attempt.photo_path))
