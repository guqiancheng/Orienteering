"""Web admin event CRUD and course editor router (handlers replaced in M2-1)."""

from __future__ import annotations

from fastapi import APIRouter, Query, status

from app.api.errors import COMMON_ERROR_RESPONSES, not_implemented
from app.schemas import (
    AdminEventListResponse,
    CreateEventRequest,
    DeleteEventResponse,
    EventDetailResponse,
    EventStatus,
    UpdateCourseRequest,
    UpdateCourseResponse,
    UpdateEventRequest,
)

router = APIRouter(tags=["admin-events"], responses=COMMON_ERROR_RESPONSES)


@router.get(
    "/admin/events",
    response_model=AdminEventListResponse,
    operation_id="listAdminEvents",
    summary="List events for web admin",
)
def list_admin_events(
    event_status: EventStatus | None = Query(default=None, alias="status"),
) -> AdminEventListResponse:
    del event_status
    raise not_implemented("M2-1", "GET /api/v1/admin/events")


@router.post(
    "/admin/events",
    response_model=EventDetailResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="createAdminEvent",
    summary="Create a new draft event",
)
def create_admin_event(payload: CreateEventRequest) -> EventDetailResponse:
    del payload
    raise not_implemented("M2-1", "POST /api/v1/admin/events")


@router.get(
    "/admin/events/{id}",
    response_model=EventDetailResponse,
    operation_id="getAdminEvent",
    summary="Get event details and checkpoints",
)
def get_admin_event(id: int) -> EventDetailResponse:
    del id
    raise not_implemented("M2-1", "GET /api/v1/admin/events/{id}")


@router.patch(
    "/admin/events/{id}",
    response_model=EventDetailResponse,
    operation_id="updateAdminEvent",
    summary="Update draft event metadata",
)
def update_admin_event(id: int, payload: UpdateEventRequest) -> EventDetailResponse:
    del id, payload
    raise not_implemented("M2-1", "PATCH /api/v1/admin/events/{id}")


@router.delete(
    "/admin/events/{id}",
    response_model=DeleteEventResponse,
    operation_id="deleteAdminEvent",
    summary="Delete a draft event",
)
def delete_admin_event(id: int) -> DeleteEventResponse:
    del id
    raise not_implemented("M2-1", "DELETE /api/v1/admin/events/{id}")


@router.put(
    "/admin/events/{id}/course",
    response_model=UpdateCourseResponse,
    operation_id="updateEventCourse",
    summary="Replace draft event course checkpoints",
)
def update_event_course(id: int, payload: UpdateCourseRequest) -> UpdateCourseResponse:
    del id, payload
    raise not_implemented("M2-1", "PUT /api/v1/admin/events/{id}/course")
