"""Structured errors shared by services and API handlers."""

from __future__ import annotations

from typing import Any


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
