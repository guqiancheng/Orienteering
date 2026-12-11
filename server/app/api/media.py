"""Authenticated media access router (handler replaced in M3-1)."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import Response

from app.api.errors import COMMON_ERROR_RESPONSES, not_implemented

router = APIRouter(tags=["media"], responses=COMMON_ERROR_RESPONSES)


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
def get_attempt_photo(id: int, attempt_id: int) -> Response:
    del id, attempt_id
    raise not_implemented("M3-1", "GET /api/v1/runs/{id}/attempts/{attempt_id}/photo")
