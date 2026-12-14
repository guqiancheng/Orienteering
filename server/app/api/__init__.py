"""Aggregated /api/v1 router freezing all modular route registrations."""

from __future__ import annotations

from fastapi import APIRouter

from app.api import (
    admin_artifacts,
    admin_auth,
    admin_events,
    event_admin,
    media,
    player,
)

api_v1_router = APIRouter(prefix="/api/v1")
api_v1_router.include_router(admin_auth.router)
api_v1_router.include_router(admin_events.router)
api_v1_router.include_router(admin_artifacts.router)
api_v1_router.include_router(player.router)
api_v1_router.include_router(media.router)
api_v1_router.include_router(event_admin.router)

__all__ = ["api_v1_router"]
