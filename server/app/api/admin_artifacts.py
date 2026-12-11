"""Web admin artifact rendering, publishing, and download router (handlers replaced in M2-2)."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import Response

from app.api.errors import COMMON_ERROR_RESPONSES, not_implemented
from app.schemas import (
    ArtifactName,
    PublishEventResponse,
    RenderArtifactsResponse,
    UnpublishEventResponse,
)

router = APIRouter(tags=["admin-artifacts"], responses=COMMON_ERROR_RESPONSES)


@router.post(
    "/admin/events/{id}/render",
    response_model=RenderArtifactsResponse,
    operation_id="renderEventArtifacts",
    summary="Render player map, staff map, and control cards for current course revision",
)
def render_event_artifacts(id: int) -> RenderArtifactsResponse:
    del id
    raise not_implemented("M2-2", "POST /api/v1/admin/events/{id}/render")


@router.post(
    "/admin/events/{id}/publish",
    response_model=PublishEventResponse,
    operation_id="publishEvent",
    summary="Publish event and generate join code and QR",
)
def publish_event(id: int) -> PublishEventResponse:
    del id
    raise not_implemented("M2-2", "POST /api/v1/admin/events/{id}/publish")


@router.post(
    "/admin/events/{id}/unpublish",
    response_model=UnpublishEventResponse,
    operation_id="unpublishEvent",
    summary="Revert a published event with zero runners back to draft",
)
def unpublish_event(id: int) -> UnpublishEventResponse:
    del id
    raise not_implemented("M2-2", "POST /api/v1/admin/events/{id}/unpublish")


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
def download_event_artifact(id: int, name: ArtifactName) -> Response:
    del id, name
    raise not_implemented("M2-2", "GET /api/v1/admin/events/{id}/artifacts/{name}")
