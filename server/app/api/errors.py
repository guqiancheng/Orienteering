"""Shared API error types for /api/v1 routers."""

from __future__ import annotations

from typing import Any

from app.errors import ApiError as ApiError
from app.schemas import ErrorResponse

COMMON_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    401: {"model": ErrorResponse, "description": "Authentication required or invalid token"},
    403: {"model": ErrorResponse, "description": "Forbidden for current role or event scope"},
    404: {"model": ErrorResponse, "description": "Resource not found"},
    409: {"model": ErrorResponse, "description": "State, version, or idempotency conflict"},
    410: {"model": ErrorResponse, "description": "Event ended or short-lived code expired"},
    422: {"model": ErrorResponse, "description": "Validation error"},
    501: {"model": ErrorResponse, "description": "Endpoint placeholder not yet implemented"},
}
