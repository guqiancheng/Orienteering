"""App event admin, takeover redemption, and ended-event history router (handlers replaced in M4-1)."""

from __future__ import annotations

from fastapi import APIRouter, status

from app.api.errors import COMMON_ERROR_RESPONSES, not_implemented
from app.schemas import (
    AppealsListResponse,
    ClockReviewDecisionRequest,
    ClockReviewDecisionResponse,
    ClockReviewsListResponse,
    EndEventPreviewResponse,
    EndEventRequest,
    EndEventResponse,
    EventAdminSessionRequest,
    EventAdminSessionResponse,
    EventHistoryResponse,
    EventMonitorResponse,
    IssueTakeoverCodeRequest,
    IssueTakeoverCodeResponse,
    LeaderboardResponse,
    RedeemTakeoverRequest,
    RedeemTakeoverResponse,
    ResolveAppealRequest,
    ResolveAppealResponse,
    RunOcrRerunResponse,
    RunReviewResponse,
)

router = APIRouter(tags=["event-admin"], responses=COMMON_ERROR_RESPONSES)


@router.get(
    "/admin/events/{id}/history",
    response_model=EventHistoryResponse,
    operation_id="getAdminEventHistory",
    summary="Get read-only final leaderboard summary for an ended event (web admin)",
)
def get_admin_event_history(id: int) -> EventHistoryResponse:
    del id
    raise not_implemented("M4-1", "GET /api/v1/admin/events/{id}/history")


@router.post(
    "/takeover/redeem",
    response_model=RedeemTakeoverResponse,
    operation_id="redeemTakeoverCode",
    summary="Redeem one-time 6-digit takeover code and rotate player token",
)
def redeem_takeover_code(payload: RedeemTakeoverRequest) -> RedeemTakeoverResponse:
    del payload
    raise not_implemented("M4-1", "POST /api/v1/takeover/redeem")


@router.post(
    "/events/{id}/admin-session",
    response_model=EventAdminSessionResponse,
    operation_id="createEventAdminSession",
    summary="Authenticate event admin via event PIN",
)
def create_event_admin_session(
    id: int,
    payload: EventAdminSessionRequest,
) -> EventAdminSessionResponse:
    del id, payload
    raise not_implemented("M4-1", "POST /api/v1/events/{id}/admin-session")


@router.get(
    "/events/{id}/monitor",
    response_model=EventMonitorResponse,
    operation_id="getEventMonitor",
    summary="Poll observable field monitor status for an event",
)
def get_event_monitor(id: int) -> EventMonitorResponse:
    del id
    raise not_implemented("M4-1", "GET /api/v1/events/{id}/monitor")


@router.get(
    "/events/{id}/appeals",
    response_model=AppealsListResponse,
    operation_id="listEventAppeals",
    summary="List pending appeals for an event",
)
def list_event_appeals(id: int) -> AppealsListResponse:
    del id
    raise not_implemented("M4-1", "GET /api/v1/events/{id}/appeals")


@router.get(
    "/runs/{id}/review",
    response_model=RunReviewResponse,
    operation_id="getRunReview",
    summary="Inspect detailed arbitration evidence for a run",
)
def get_run_review(id: int) -> RunReviewResponse:
    del id
    raise not_implemented("M4-1", "GET /api/v1/runs/{id}/review")


@router.post(
    "/runs/{id}/appeal/resolve",
    response_model=ResolveAppealResponse,
    operation_id="resolveRunAppeal",
    summary="Accept or reject a player appeal",
)
def resolve_run_appeal(id: int, payload: ResolveAppealRequest) -> ResolveAppealResponse:
    del id, payload
    raise not_implemented("M4-1", "POST /api/v1/runs/{id}/appeal/resolve")


@router.post(
    "/runs/{id}/attempts/{attempt_id}/run-ocr",
    response_model=RunOcrRerunResponse,
    status_code=status.HTTP_202_ACCEPTED,
    operation_id="rerunAttemptOcr",
    summary="Queue an on-demand OCR rerun for an attempt during arbitration",
)
def rerun_attempt_ocr(id: int, attempt_id: int) -> RunOcrRerunResponse:
    del id, attempt_id
    raise not_implemented("M4-1", "POST /api/v1/runs/{id}/attempts/{attempt_id}/run-ocr")


@router.get(
    "/events/{id}/clock-reviews",
    response_model=ClockReviewsListResponse,
    operation_id="listClockReviews",
    summary="List valid runs awaiting manual clock review",
)
def list_clock_reviews(id: int) -> ClockReviewsListResponse:
    del id
    raise not_implemented("M4-1", "GET /api/v1/events/{id}/clock-reviews")


@router.post(
    "/runs/{id}/clock-review",
    response_model=ClockReviewDecisionResponse,
    operation_id="submitClockReviewDecision",
    summary="Approve or reject a run in pending clock review",
)
def submit_clock_review_decision(
    id: int,
    payload: ClockReviewDecisionRequest,
) -> ClockReviewDecisionResponse:
    del id, payload
    raise not_implemented("M4-1", "POST /api/v1/runs/{id}/clock-review")


@router.post(
    "/events/{id}/runs/{run_id}/takeover-code",
    response_model=IssueTakeoverCodeResponse,
    operation_id="issueTakeoverCode",
    summary="Issue an idempotent one-time 6-digit device takeover code",
)
def issue_takeover_code(
    id: int,
    run_id: int,
    payload: IssueTakeoverCodeRequest,
) -> IssueTakeoverCodeResponse:
    del id, run_id, payload
    raise not_implemented("M4-1", "POST /api/v1/events/{id}/runs/{run_id}/takeover-code")


@router.get(
    "/events/{id}/end-preview",
    response_model=EndEventPreviewResponse,
    operation_id="getEndEventPreview",
    summary="Preview affected runners, state_version, and pending_reruns before ending event",
)
def get_end_event_preview(id: int) -> EndEventPreviewResponse:
    del id
    raise not_implemented("M4-1", "GET /api/v1/events/{id}/end-preview")


@router.post(
    "/events/{id}/end",
    response_model=EndEventResponse,
    operation_id="endEvent",
    summary="Atomically end an event in normal or force mode",
)
def end_event(id: int, payload: EndEventRequest) -> EndEventResponse:
    del id, payload
    raise not_implemented("M4-1", "POST /api/v1/events/{id}/end")


@router.get(
    "/events/{id}/leaderboard",
    response_model=LeaderboardResponse,
    operation_id="getEventLeaderboard",
    summary="Get event leaderboard (locked once event has ended)",
)
def get_event_leaderboard(id: int) -> LeaderboardResponse:
    del id
    raise not_implemented("M4-1", "GET /api/v1/events/{id}/leaderboard")
