"""Aggregated /api/v1 router freezing all modular route registrations."""

from __future__ import annotations

from fastapi import APIRouter

from app.api import (
    admin_analysis,
    admin_artifacts,
    admin_athletes,
    admin_auth,
    admin_events,
    admin_image_course,
    admin_map_library,
    admin_telemetry,
    athlete,
    event_admin,
    media,
    player,
    tracks,
    training,
)

api_v1_router = APIRouter(prefix="/api/v1")
api_v1_router.include_router(admin_auth.router)
api_v1_router.include_router(admin_athletes.router)
api_v1_router.include_router(athlete.router)
api_v1_router.include_router(training.router)
api_v1_router.include_router(admin_events.router)
api_v1_router.include_router(admin_artifacts.router)
api_v1_router.include_router(admin_map_library.router)
api_v1_router.include_router(admin_image_course.router)
api_v1_router.include_router(player.router)
api_v1_router.include_router(tracks.router)
api_v1_router.include_router(media.router)
api_v1_router.include_router(event_admin.router)

api_v1_router.include_router(admin_telemetry.router)
api_v1_router.include_router(admin_analysis.router)

__all__ = ["api_v1_router"]
