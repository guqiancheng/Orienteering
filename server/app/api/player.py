"""Mobile player race lifecycle router (handlers replaced in M3-1)."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, File, Form, Path, UploadFile, status

from app.api.errors import COMMON_ERROR_RESPONSES, not_implemented
from app.schemas import (
    AttemptId,
    EventByCodeResponse,
    FinishIntentRequest,
    FinishIntentResponse,
    JoinRunRequest,
    JoinRunResponse,
    RunActionResponse,
    RunResultResponse,
    StartRunRequest,
    StartRunResponse,
    SubmitAppealRequest,
    UploadAttemptResponse,
)

router = APIRouter(tags=["player"], responses=COMMON_ERROR_RESPONSES)


@router.get(
    "/events/by-code/{join_code}",
    response_model=EventByCodeResponse,
    operation_id="getEventByCode",
    summary="Look up event summary by 6-character join code",
)
def get_event_by_code(join_code: str) -> EventByCodeResponse:
    del join_code
    raise not_implemented("M3-1", "GET /api/v1/events/by-code/{join_code}")


@router.post(
    "/events/{id}/runs",
    response_model=JoinRunResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="joinEventRun",
    summary="Register a player run for a published event",
)
def join_event_run(id: int, payload: JoinRunRequest) -> JoinRunResponse:
    del id, payload
    raise not_implemented("M3-1", "POST /api/v1/events/{id}/runs")


@router.post(
    "/runs/{id}/start",
    response_model=StartRunResponse,
    operation_id="startRun",
    summary="Report player start snapshot",
)
def start_run(id: int, payload: StartRunRequest) -> StartRunResponse:
    del id, payload
    raise not_implemented("M3-1", "POST /api/v1/runs/{id}/start")


@router.post(
    "/runs/{id}/finish-intent",
    response_model=FinishIntentResponse,
    operation_id="submitFinishIntent",
    summary="Submit stop-clock receipt and freeze expected attempt manifest",
)
def submit_finish_intent(id: int, payload: FinishIntentRequest) -> FinishIntentResponse:
    del id, payload
    raise not_implemented("M3-1", "POST /api/v1/runs/{id}/finish-intent")


@router.put(
    "/runs/{id}/attempts/{client_attempt_id}",
    response_model=UploadAttemptResponse,
    operation_id="uploadPunchAttempt",
    summary="Upload a punch attempt photo and metadata idempotently",
)
async def upload_punch_attempt(
    id: int,
    client_attempt_id: Annotated[AttemptId, Path()],
    seq: int = Form(...),
    attempt_seq: int = Form(...),
    captured_at_device: int = Form(...),
    captured_boot_id: str = Form(...),
    captured_elapsed_ms: int = Form(...),
    lng: float | None = Form(default=None),
    lat: float | None = Form(default=None),
    accuracy: float | None = Form(default=None),
    gps_fix_age_ms: int | None = Form(default=None),
    gps_provider: str | None = Form(default=None),
    photo: UploadFile = File(...),
) -> UploadAttemptResponse:
    del (
        id,
        client_attempt_id,
        seq,
        attempt_seq,
        captured_at_device,
        captured_boot_id,
        captured_elapsed_ms,
        lng,
        lat,
        accuracy,
        gps_fix_age_ms,
        gps_provider,
        photo,
    )
    raise not_implemented("M3-1", "PUT /api/v1/runs/{id}/attempts/{client_attempt_id}")


@router.get(
    "/runs/{id}/result",
    response_model=RunResultResponse,
    operation_id="getRunResult",
    summary="Get player run progress, scoring result, and per-control comparison",
)
def get_run_result(id: int) -> RunResultResponse:
    del id
    raise not_implemented("M3-1", "GET /api/v1/runs/{id}/result")


@router.post(
    "/runs/{id}/confirm",
    response_model=RunActionResponse,
    operation_id="confirmRunResult",
    summary="Confirm scored run result (irreversible)",
)
def confirm_run_result(id: int) -> RunActionResponse:
    del id
    raise not_implemented("M3-1", "POST /api/v1/runs/{id}/confirm")


@router.post(
    "/runs/{id}/appeal",
    response_model=RunActionResponse,
    operation_id="submitRunAppeal",
    summary="Submit appeal for an INVALID normal-scored run",
)
def submit_run_appeal(id: int, payload: SubmitAppealRequest) -> RunActionResponse:
    del id, payload
    raise not_implemented("M3-1", "POST /api/v1/runs/{id}/appeal")
