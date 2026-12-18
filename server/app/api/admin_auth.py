"""Web admin authentication router: single-admin password login and bearer tokens (M2-1)."""

from __future__ import annotations

import hmac
from typing import Any

from fastapi import APIRouter, Request
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer

from app.api.errors import ApiError, COMMON_ERROR_RESPONSES
from app.config import Settings
from app.db import utc_now_ms
from app.schemas import AdminLoginRequest, AdminLoginResponse

#: Web admin bearer lifetime from TECH_PLAN section 5: 12 hours.
ADMIN_TOKEN_TTL_SECONDS = 12 * 60 * 60
_TOKEN_SALT = "orienteering-admin-auth"

#: 501 is dropped because M2-1 replaces this router's placeholder handlers.
ADMIN_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status_code: spec
    for status_code, spec in COMMON_ERROR_RESPONSES.items()
    if status_code != 501
}

router = APIRouter(tags=["admin-auth"], responses=ADMIN_ERROR_RESPONSES)


def _serializer(settings: Settings) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(settings.app_secret_key, salt=_TOKEN_SALT)


def issue_admin_token(settings: Settings) -> tuple[str, int]:
    """Return a signed 12h admin bearer token and its expiry in UTC milliseconds."""
    token = _serializer(settings).dumps({"role": "admin"})
    return token, utc_now_ms() + ADMIN_TOKEN_TTL_SECONDS * 1000


def require_admin(request: Request) -> None:
    """Reject a missing, expired, or tampered admin bearer token with 401."""
    authorization = request.headers.get("authorization")
    if not authorization or not authorization.startswith("Bearer "):
        raise ApiError(401, "UNAUTHORIZED", "Admin bearer token is required")
    token = authorization[len("Bearer ") :].strip()
    settings: Settings = request.app.state.settings
    try:
        claims = _serializer(settings).loads(token, max_age=ADMIN_TOKEN_TTL_SECONDS)
    except SignatureExpired as exc:
        raise ApiError(401, "TOKEN_EXPIRED", "Admin token has expired, log in again") from exc
    except BadSignature as exc:
        raise ApiError(401, "INVALID_TOKEN", "Admin token is invalid") from exc
    if not isinstance(claims, dict) or claims.get("role") != "admin":
        raise ApiError(401, "INVALID_TOKEN", "Admin token is invalid")


@router.post(
    "/admin/login",
    response_model=AdminLoginResponse,
    operation_id="adminLogin",
    summary="Web admin login",
)
def admin_login(payload: AdminLoginRequest, request: Request) -> AdminLoginResponse:
    settings: Settings = request.app.state.settings
    configured = settings.admin_password.encode("utf-8")
    if not configured or not hmac.compare_digest(payload.password.encode("utf-8"), configured):
        raise ApiError(401, "INVALID_CREDENTIALS", "Admin password is incorrect")
    token, expires_at = issue_admin_token(settings)
    return AdminLoginResponse(token=token, expires_at=expires_at)
