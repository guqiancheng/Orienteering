"""Shared API error types for /api/v1 routers."""

from __future__ import annotations

from typing import Any

from app.schemas import ErrorResponse


class ApiError(Exception):
    """Structured HTTP error serialized as ErrorResponse ({code, message, details})."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details or {}


COMMON_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    401: {"model": ErrorResponse, "description": "Authentication required or invalid token"},
    403: {"model": ErrorResponse, "description": "Forbidden for current role or event scope"},
    404: {"model": ErrorResponse, "description": "Resource not found"},
    409: {"model": ErrorResponse, "description": "State, version, or idempotency conflict"},
    410: {"model": ErrorResponse, "description": "Event ended or short-lived code expired"},
    422: {"model": ErrorResponse, "description": "Validation error"},
    501: {"model": ErrorResponse, "description": "Endpoint placeholder not yet implemented"},
}
