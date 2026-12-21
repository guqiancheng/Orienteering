"""Web-admin athlete management: accounts, CSV import, history and track purge (P2)."""

from __future__ import annotations

import csv
import io
from typing import Annotated

from fastapi import APIRouter, Depends, File, Request, Response, UploadFile, status
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.db import get_db, utc_now_ms
from app.domain import state
from app.models import Athlete, Event, Run, RunTrack, TrainingRun
from app.schemas import (
    AdminAthleteRecordDetailResponse,
    AthleteAdminResponse,
    AthleteHistoryResponse,
    AthleteImportResponse,
    AthleteImportRow,
    AthleteImportRowStatus,
    AthleteListResponse,
    CreateAthleteRequest,
    DeleteAthleteTracksResponse,
    TrackOwnerType,
    UpdateAthleteRequest,
)
from app.services.athlete_auth import (
    athlete_admin_response,
    hash_pin,
    is_valid_member_code,
    normalize_member_code,
)
from app.services.athlete_history import (
    build_athlete_history,
    build_athlete_record_detail,
)
from app.services.db_locking import write_transaction as _write_transaction
from app.services.poster import PosterControlRow, render_athlete_run_poster

router = APIRouter(tags=["admin-athletes"], responses=ADMIN_ERROR_RESPONSES)
Db = Annotated[Session, Depends(get_db)]

_CSV_REQUIRED_COLUMNS: tuple[str, ...] = ("member_code", "name", "group_name", "pin")
_FAILURE_REASON_LABELS = {
    "MISSING": "缺件",
    "NOT_PASSED": "未通过",
    "OUT_OF_ORDER": "顺序错误",
}


def _get_athlete(db: Session, athlete_id: int) -> Athlete:
    athlete = db.get(Athlete, athlete_id)
    if athlete is None:
        raise ApiError(404, "ATHLETE_NOT_FOUND", f"Athlete {athlete_id} not found")
    return athlete


def _clean_name(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ApiError(422, "VALIDATION_ERROR", "Athlete name must not be blank")
    if len(cleaned) > 100:
        raise ApiError(422, "VALIDATION_ERROR", "Athlete name must be at most 100 characters")
    return cleaned


def _clean_group(value: str | None) -> str | None:
    cleaned = (value or "").strip()
    if not cleaned:
        return None
    if len(cleaned) > 64:
        raise ApiError(422, "VALIDATION_ERROR", "Group name must be at most 64 characters")
    return cleaned


@router.get(
    "/admin/athletes",
    response_model=AthleteListResponse,
    operation_id="listAdminAthletes",
    summary="List all archived member-mode athletes (web admin)",
)
def list_admin_athletes(request: Request, db: Db) -> AthleteListResponse:
    require_admin(request)
    athletes = list(
        db.scalars(select(Athlete).order_by(Athlete.member_code, Athlete.id))
    )
    return AthleteListResponse(
        items=[athlete_admin_response(athlete) for athlete in athletes]
    )


@router.post(
    "/admin/athletes",
    response_model=AthleteAdminResponse,
    status_code=status.HTTP_201_CREATED,
    operation_id="createAdminAthlete",
    summary="Create one member-mode athlete account (web admin)",
)
def create_admin_athlete(
    payload: CreateAthleteRequest, request: Request, db: Db
) -> AthleteAdminResponse:
    require_admin(request)
    name = _clean_name(payload.name)
    group_name = _clean_group(payload.group_name)
    pin_hash = hash_pin(payload.pin)
    now = utc_now_ms()
    with _write_transaction(db):
        existing = db.scalar(
            select(Athlete.id).where(Athlete.member_code == payload.member_code)
        )
        if existing is not None:
            raise ApiError(
                409,
                "ATHLETE_EXISTS",
                f"Member code {payload.member_code!r} already exists",
                {"member_code": payload.member_code},
            )
        athlete = Athlete(
            member_code=payload.member_code,
            name=name,
            group_name=group_name,
            pin_hash=pin_hash,
            token_version=1,
            is_active=True,
            created_at=now,
            updated_at=now,
        )
        db.add(athlete)
        db.commit()
    return athlete_admin_response(athlete)


def _decode_csv(raw: bytes) -> str:
    if not raw:
        raise ApiError(422, "INVALID_CSV", "CSV upload is empty")
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise ApiError(422, "INVALID_CSV", "CSV must be UTF-8 or GB18030 encoded")


def _cell(row: list[str], index: int) -> str:
    return row[index].strip() if index < len(row) else ""


@router.post(
    "/admin/athletes/import",
    response_model=AthleteImportResponse,
    operation_id="importAdminAthletes",
    summary="Import athletes from CSV with per-row validation (web admin)",
)
def import_admin_athletes(
    request: Request,
    db: Db,
    file: UploadFile = File(..., description="CSV with member_code,name,group_name,pin"),
) -> AthleteImportResponse:
    require_admin(request)
    raw_bytes = file.file.read() if file.file is not None else b""
    if isinstance(raw_bytes, str):  # defensive: UploadFile always yields bytes
        raw_bytes = raw_bytes.encode("utf-8")
    text = _decode_csv(raw_bytes)
    parsed = list(csv.reader(io.StringIO(text, newline="")))
    if not parsed:
        raise ApiError(422, "INVALID_CSV", "CSV header is missing")
    header = [column.strip().lower() for column in parsed[0]]
    if len(header) != len(set(header)):
        raise ApiError(422, "INVALID_CSV", "CSV header contains duplicate columns")
    missing_columns = [
        column for column in _CSV_REQUIRED_COLUMNS if column not in header
    ]
    if missing_columns:
        raise ApiError(
            422,
            "INVALID_CSV",
            "CSV header must include member_code,name,group_name,pin",
            {"missing_columns": missing_columns},
        )
    column_index = {column: header.index(column) for column in _CSV_REQUIRED_COLUMNS}

    data_rows = [
        row for row in parsed[1:] if any(cell.strip() for cell in row)
    ]

    # First pass: per-row validation and in-CSV duplicate detection.
    prepared: list[dict[str, object]] = []
    seen_codes: set[str] = set()
    expected_width = len(header)
    for row_number, row in enumerate(data_rows, start=1):
        member_raw = _cell(row, column_index["member_code"])
        name_raw = _cell(row, column_index["name"])
        group_raw = _cell(row, column_index["group_name"])
        pin_raw = _cell(row, column_index["pin"])
        normalized_code = normalize_member_code(member_raw)
        entry: dict[str, object] = {
            "row": row_number,
            "member_code": normalized_code or None,
            "name": name_raw or None,
            "group_name": group_raw or None,
            "status": AthleteImportRowStatus.ERROR,
            "message": None,
            "pin": pin_raw,
        }
        if len(row) != expected_width:
            entry["message"] = (
                f"expected {expected_width} columns, got {len(row)}"
            )
            prepared.append(entry)
            continue
        if not is_valid_member_code(normalized_code):
            entry["message"] = "member_code must match ^[A-Z0-9_-]+$"
            prepared.append(entry)
            continue
        if not name_raw or len(name_raw) > 100:
            entry["message"] = "name is required and must be at most 100 characters"
            prepared.append(entry)
            continue
        if len(group_raw) > 64:
            entry["message"] = "group_name must be at most 64 characters"
            prepared.append(entry)
            continue
        if not 4 <= len(pin_raw) <= 32:
            entry["message"] = "pin must be between 4 and 32 characters"
            prepared.append(entry)
            continue
        if normalized_code in seen_codes:
            entry["message"] = "duplicate member_code in CSV"
            prepared.append(entry)
            continue
        seen_codes.add(normalized_code)
        entry["status"] = AthleteImportRowStatus.SKIPPED  # resolved below
        entry["valid"] = True
        prepared.append(entry)

    now = utc_now_ms()
    with _write_transaction(db):
        valid_codes = [
            str(entry["member_code"])
            for entry in prepared
            if entry.get("valid") is True
        ]
        existing_codes: set[str] = set()
        if valid_codes:
            existing_codes = set(
                db.scalars(
                    select(Athlete.member_code).where(
                        Athlete.member_code.in_(valid_codes)
                    )
                )
            )
        for entry in prepared:
            if entry.get("valid") is not True:
                continue
            code = str(entry["member_code"])
            if code in existing_codes:
                entry["status"] = AthleteImportRowStatus.SKIPPED
                entry["message"] = "member_code already exists; skipped"
                continue
            db.add(
                Athlete(
                    member_code=code,
                    name=str(entry["name"]).strip(),
                    group_name=(
                        str(entry["group_name"]).strip() if entry["group_name"] else None
                    ),
                    pin_hash=hash_pin(str(entry["pin"])),
                    token_version=1,
                    is_active=True,
                    created_at=now,
                    updated_at=now,
                )
            )
            entry["status"] = AthleteImportRowStatus.CREATED
            entry["message"] = None
        db.commit()

    rows = [
        AthleteImportRow(
            row=int(entry["row"]),
            member_code=entry["member_code"],  # type: ignore[arg-type]
            name=entry["name"],  # type: ignore[arg-type]
            group_name=entry["group_name"],  # type: ignore[arg-type]
            status=entry["status"],  # type: ignore[arg-type]
            message=entry["message"],  # type: ignore[arg-type]
        )
        for entry in prepared
    ]
    return AthleteImportResponse(
        total_rows=len(rows),
        created_count=sum(
            row.status == AthleteImportRowStatus.CREATED for row in rows
        ),
        updated_count=0,
        skipped_count=sum(
            row.status == AthleteImportRowStatus.SKIPPED for row in rows
        ),
        error_count=sum(row.status == AthleteImportRowStatus.ERROR for row in rows),
        rows=rows,
    )


@router.patch(
    "/admin/athletes/{id}",
    response_model=AthleteAdminResponse,
    operation_id="updateAdminAthlete",
    summary="Update group, name, active flag or reset PIN; bumps token_version (web admin)",
)
def update_admin_athlete(
    id: int, payload: UpdateAthleteRequest, request: Request, db: Db
) -> AthleteAdminResponse:
    require_admin(request)
    fields = payload.model_fields_set
    new_name: str | None = None
    if "name" in fields:
        if payload.name is None:
            raise ApiError(422, "VALIDATION_ERROR", "name must not be null")
        new_name = _clean_name(payload.name)
    new_group = _clean_group(payload.group_name) if "group_name" in fields else None
    new_pin_hash = (
        hash_pin(payload.pin)
        if "pin" in fields and payload.pin is not None
        else None
    )
    with _write_transaction(db):
        athlete = _get_athlete(db, id)
        bump_token_version = False
        if "name" in fields and athlete.name != new_name:
            athlete.name = new_name or athlete.name
        if "group_name" in fields and athlete.group_name != new_group:
            athlete.group_name = new_group
        if "is_active" in fields and payload.is_active is not None:
            athlete.is_active = payload.is_active
            bump_token_version = True
        if new_pin_hash is not None:
            athlete.pin_hash = new_pin_hash
            bump_token_version = True
        if bump_token_version:
            athlete.token_version += 1
        athlete.updated_at = utc_now_ms()
        db.commit()
    return athlete_admin_response(athlete)


@router.delete(
    "/admin/athletes/{id}/tracks",
    response_model=DeleteAthleteTracksResponse,
    operation_id="deleteAdminAthleteTracks",
    summary="Delete every track segment owned by an athlete (web admin)",
)
def delete_admin_athlete_tracks(
    id: int, request: Request, db: Db
) -> DeleteAthleteTracksResponse:
    import hmac

    require_admin(request)
    settings = request.app.state.settings
    provided_password = request.headers.get("X-Admin-Password") or ""
    if not provided_password or not hmac.compare_digest(provided_password, settings.admin_password):
        raise ApiError(403, "ADMIN_PASSWORD_INVALID", "管理员密码错误或未填写，已取消删除轨迹")
    with _write_transaction(db):
        _get_athlete(db, id)
        race_runs = list(db.scalars(select(Run).where(Run.athlete_id == id)))
        training_runs = list(
            db.scalars(select(TrainingRun).where(TrainingRun.athlete_id == id))
        )
        race_ids = [run.id for run in race_runs]
        training_ids = [training.id for training in training_runs]
        deleted = 0
        if race_ids:
            deleted += int(
                db.scalar(
                    select(func.count(RunTrack.id)).where(
                        RunTrack.owner_type == "RACE",
                        RunTrack.run_id.in_(race_ids),
                    )
                )
                or 0
            )
            db.execute(
                delete(RunTrack).where(
                    RunTrack.owner_type == "RACE",
                    RunTrack.run_id.in_(race_ids),
                )
            )
        if training_ids:
            deleted += int(
                db.scalar(
                    select(func.count(RunTrack.id)).where(
                        RunTrack.owner_type == "TRAINING",
                        RunTrack.training_run_id.in_(training_ids),
                    )
                )
                or 0
            )
            db.execute(
                delete(RunTrack).where(
                    RunTrack.owner_type == "TRAINING",
                    RunTrack.training_run_id.in_(training_ids),
                )
            )
        for run in race_runs:
            run.track_status = "NONE"
            run.expected_track_segments = None
        for training in training_runs:
            training.track_status = "NONE"
            training.expected_track_segments = None
        db.commit()
    return DeleteAthleteTracksResponse(
        athlete_id=id, deleted=True, deleted_segments=deleted
    )


@router.get(
    "/admin/athletes/{id}/history",
    response_model=AthleteHistoryResponse,
    operation_id="getAdminAthleteHistory",
    summary="View one athlete's formal race and training history (web admin)",
)
def get_admin_athlete_history(
    id: int, request: Request, db: Db
) -> AthleteHistoryResponse:
    require_admin(request)
    athlete = _get_athlete(db, id)
    return AthleteHistoryResponse(
        athlete_id=athlete.id,
        member_code=athlete.member_code,
        name=athlete.name,
        group_name=athlete.group_name,
        is_active=athlete.is_active,
        items=build_athlete_history(db, athlete),
    )


@router.get(
    "/admin/athletes/{athlete_id}/records/{kind}/{record_id}",
    response_model=AdminAthleteRecordDetailResponse,
    operation_id="getAdminAthleteRecordDetail",
    summary="View one athlete's single race/training record detail for review (web admin)",
)
def get_admin_athlete_record_detail(
    athlete_id: int,
    kind: TrackOwnerType,
    record_id: int,
    request: Request,
    db: Db,
) -> AdminAthleteRecordDetailResponse:
    require_admin(request)
    athlete = _get_athlete(db, athlete_id)
    detail = build_athlete_record_detail(db, athlete, kind, record_id)
    if detail is None:
        raise ApiError(
            404,
            "RECORD_NOT_FOUND",
            f"{kind.value} record {record_id} not found for athlete {athlete_id}",
        )
    return detail


def _record_poster_controls(run: Run) -> tuple[list[PosterControlRow], int]:
    controls: list[PosterControlRow] = []
    detail = run.result_detail if isinstance(run.result_detail, dict) else {}
    raw_controls = detail.get("controls") or []
    if not isinstance(raw_controls, list):
        return controls, 0
    control_count = sum(1 for raw in raw_controls if isinstance(raw, dict))
    if run.result_ready_at:
        for raw in raw_controls:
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
    return controls, control_count


@router.get(
    "/admin/athletes/{athlete_id}/records/RACE/{record_id}/poster.png",
    operation_id="generateAdminAthleteRecordPoster",
    summary="Render one athlete's single formal race record as a poster PNG on demand (web admin)",
    responses={
        200: {
            "description": "Rendered personal race poster PNG (never stored under media/)",
            "content": {"image/png": {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
def generate_admin_athlete_record_poster(
    athlete_id: int, record_id: int, request: Request, db: Db
) -> Response:
    require_admin(request)
    athlete = _get_athlete(db, athlete_id)
    run = db.get(Run, record_id)
    if run is None or run.athlete_id != athlete_id:
        raise ApiError(
            404,
            "RECORD_NOT_FOUND",
            f"RACE record {record_id} not found for athlete {athlete_id}",
        )
    event = db.get(Event, run.event_id)
    if event is None:
        raise ApiError(
            404,
            "RECORD_NOT_FOUND",
            f"Event for RACE record {record_id} not found",
        )
    hidden = run.clock_review_state in (state.CLOCK_PENDING, state.CLOCK_REJECTED)
    if run.outcome != state.VALID or hidden:
        raise ApiError(
            409,
            "POSTER_UNAVAILABLE",
            "Poster is only available for a visible valid race record",
        )
    event_runs = list(db.scalars(select(Run).where(Run.event_id == run.event_id)))
    rows = state.rank_leaderboard(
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
    rank = next((row.rank for row in rows if row.run_id == run.id), None)
    duration_ms = state.effective_duration_ms(run.approved_duration_ms, run.duration_ms)
    controls, control_count = _record_poster_controls(run)
    try:
        png = render_athlete_run_poster(
            event_name=event.name,
            status=event.status,
            player_name=run.player_name,
            bib=run.bib,
            entry_mode=run.entry_mode,
            group_name=run.group_name_snapshot,
            outcome=run.outcome if run.result_ready_at else None,
            duration_ms=duration_ms,
            rank=rank,
            control_count=control_count,
            controls=controls,
            ended_at=event.ended_at,
            member_code=athlete.member_code,
        )
    except ValueError as exc:
        raise ApiError(409, "POSTER_UNAVAILABLE", str(exc)) from exc
    return Response(content=png, media_type="image/png")
