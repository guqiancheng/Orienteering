"""App member-mode endpoints: login, profile, personal history and poster (P2)."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import COMMON_ERROR_RESPONSES, ApiError
from app.config import Settings
from app.db import get_db
from app.domain import state
from app.models import PunchAttempt, Run
from app.schemas import (
    AthleteLoginRequest,
    AthleteLoginResponse,
    AthleteResponse,
    AthleteRunDetailResponse,
    AthleteRunListResponse,
    ControlResultItem,
    ErrorResponse,
)
from app.services.athlete_auth import (
    athlete_response,
    authenticate_login,
    issue_athlete_token,
    require_athlete,
)
from app.services.athlete_history import build_athlete_history
from app.services.poster import PosterControlRow, render_athlete_run_poster
from app.services.run_helpers import get_event as _get_event
from app.services.run_helpers import get_run as _get_run
from app.services.run_helpers import missing_ids as _missing_ids
from app.services.server_identity import get_server_instance_id

router = APIRouter(
    tags=["athlete"],
    responses={code: spec for code, spec in COMMON_ERROR_RESPONSES.items() if code != 501},
)
Db = Annotated[Session, Depends(get_db)]
_RATE_LIMIT_RESPONSE = {429: {"model": ErrorResponse, "description": "Too many login attempts"}}
_FAILURE_REASON_LABELS = {
    "MISSING": "缺件",
    "NOT_PASSED": "未通过",
    "OUT_OF_ORDER": "顺序错误",
}


def _owned_run(db: Session, athlete_id: int, run_id: int) -> Run:
    run = _get_run(db, run_id)
    if run.athlete_id != athlete_id:
        raise ApiError(403, "FORBIDDEN", "Run does not belong to the current athlete")
    return run


def _run_controls(run: Run) -> list[ControlResultItem]:
    if not run.result_ready_at:
        return []
    controls: list[ControlResultItem] = []
    detail = run.result_detail if isinstance(run.result_detail, dict) else {}
    for raw in detail.get("controls") or []:
        try:
            controls.append(ControlResultItem.model_validate(raw))
        except ValidationError:
            continue
    return controls


@router.post(
    "/athlete/login",
    response_model=AthleteLoginResponse,
    operation_id="athleteLogin",
    summary="Log in as a member-mode athlete with member code and PIN",
    responses=_RATE_LIMIT_RESPONSE,
)
def athlete_login(
    payload: AthleteLoginRequest, request: Request, db: Db
) -> AthleteLoginResponse:
    athlete = authenticate_login(request, db, payload.member_code, payload.pin)
    if athlete is None:
        raise ApiError(
            401, "INVALID_CREDENTIALS", "Member code or PIN is incorrect"
        )
    settings: Settings = request.app.state.settings
    token, expires_at = issue_athlete_token(settings, athlete)
    return AthleteLoginResponse(
        token=token,
        expires_at=expires_at,
        server_instance_id=get_server_instance_id(settings.data_dir),
        athlete=athlete_response(athlete),
    )


@router.get(
    "/athlete/me",
    response_model=AthleteResponse,
    operation_id="getAthleteMe",
    summary="Get the logged-in athlete's profile",
)
def get_athlete_me(request: Request, db: Db) -> AthleteResponse:
    athlete = require_athlete(request, db)
    return athlete_response(athlete)


@router.get(
    "/athlete/runs",
    response_model=AthleteRunListResponse,
    operation_id="listAthleteRuns",
    summary="List the athlete's formal race and training history summaries",
)
def list_athlete_runs(request: Request, db: Db) -> AthleteRunListResponse:
    athlete = require_athlete(request, db)
    return AthleteRunListResponse(items=build_athlete_history(db, athlete))


@router.get(
    "/athlete/runs/{run_id}",
    response_model=AthleteRunDetailResponse,
    operation_id="getAthleteRun",
    summary="Get one owned formal race run detail for the athlete",
)
def get_athlete_run(
    run_id: int, request: Request, db: Db
) -> AthleteRunDetailResponse:
    athlete = require_athlete(request, db)
    run = _owned_run(db, athlete.id, run_id)
    event = _get_event(db, run.event_id)
    expected = list(run.expected_attempt_ids or [])
    uploaded = set(
        db.scalars(
            select(PunchAttempt.client_attempt_id).where(PunchAttempt.run_id == run.id)
        ).all()
    )
    hide_duration = run.clock_review_state in ("PENDING", "REJECTED")
    duration_ms = None if hide_duration else run.duration_ms
    approved_duration_ms = (
        run.approved_duration_ms if run.clock_review_state == "APPROVED" else None
    )
    return AthleteRunDetailResponse(
        rule_version=event.rule_version,
        run_id=run.id,
        event_id=run.event_id,
        player_name=run.player_name,
        bib=run.bib,
        phase=run.phase,
        upload_state=run.upload_state,
        finish_type=run.finish_type,
        outcome=run.outcome if run.result_ready_at else None,
        appeal_state=run.appeal_state,
        appeal_reason=run.appeal_reason,
        resolve_note=run.resolve_note,
        clock_anomaly=run.clock_anomaly,
        clock_review_state=run.clock_review_state,
        clock_review_note=run.clock_review_note,
        duration_ms=duration_ms,
        approved_duration_ms=approved_duration_ms,
        result_ready_at=run.result_ready_at,
        incomplete_upload_reason=run.incomplete_upload_reason,
        missing=_missing_ids(run, uploaded),
        uploaded_count=len([item for item in expected if item in uploaded]),
        expected_count=len(expected),
        controls=_run_controls(run),
        event_name=event.name,
        event_status=event.status,
        event_ended_at=event.ended_at,
        entry_mode=run.entry_mode,
        group_name_snapshot=run.group_name_snapshot,
        athlete_id=run.athlete_id,
        track_status=run.track_status,
    )


@router.get(
    "/athlete/runs/{run_id}/poster.png",
    operation_id="generateAthleteRunPoster",
    summary="Render one owned race run as a personal poster PNG on demand",
    responses={
        200: {
            "description": "Rendered personal poster PNG (never stored under media/)",
            "content": {"image/png": {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
def generate_athlete_run_poster(
    run_id: int, request: Request, db: Db
) -> Response:
    athlete = require_athlete(request, db)
    run = _owned_run(db, athlete.id, run_id)
    event = _get_event(db, run.event_id)

    event_runs = list(db.scalars(select(Run).where(Run.event_id == run.event_id)))
    ranked = {
        row.run_id: row
        for row in state.rank_leaderboard(
            state.LeaderboardCandidate(
                run_id=item.id,
                outcome=item.outcome,
                clock_review_state=item.clock_review_state,
                duration_ms=item.duration_ms,
                approved_duration_ms=item.approved_duration_ms,
                bib=item.bib,
            )
            for item in event_runs
        )
    }
    rank_row = ranked.get(run.id)

    hide_duration = run.clock_review_state in ("PENDING", "REJECTED")
    duration_ms = (
        None
        if hide_duration
        else state.effective_duration_ms(
            run.approved_duration_ms, run.duration_ms
        )
    )
    controls: list[PosterControlRow] = []
    detail = run.result_detail if isinstance(run.result_detail, dict) else {}
    if run.result_ready_at:
        for raw in detail.get("controls") or []:
            if not isinstance(raw, dict):
                continue
            seq = raw.get("seq")
            if isinstance(seq, bool) or not isinstance(seq, int):
                continue
            expected_code = raw.get("expected_code")
            failure_reason = raw.get("failure_reason")
            controls.append(
                PosterControlRow(
                    seq=seq,
                    code=expected_code if isinstance(expected_code, str) else None,
                    passed=raw.get("passed") is True,
                    status_text=(
                        _FAILURE_REASON_LABELS.get(str(failure_reason))
                        if failure_reason is not None
                        else None
                    ),
                )
            )
    png = render_athlete_run_poster(
        event_name=event.name,
        status=event.status,
        player_name=run.player_name,
        bib=run.bib,
        entry_mode=run.entry_mode,
        group_name=run.group_name_snapshot,
        outcome=run.outcome if run.result_ready_at else None,
        duration_ms=duration_ms,
        rank=rank_row.rank if rank_row is not None else None,
        control_count=sum(
            1 for raw in detail.get("controls") or [] if isinstance(raw, dict)
        ),
        controls=controls,
        ended_at=event.ended_at,
        member_code=athlete.member_code,
    )
    return Response(content=png, media_type="image/png")
