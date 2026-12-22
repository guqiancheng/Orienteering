"""Web-admin athlete management: accounts, CSV import, history and track purge (P2)."""

from __future__ import annotations

import csv
import io
from typing import Annotated

from fastapi import APIRouter, Depends, File, Query, Request, Response, UploadFile, status
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.api.run_splits import result_detail_controls, run_leg_durations
from app.db import get_db, utc_now_ms
from app.domain import state
from app.models import Athlete, Event, Run, RunTrack, TrainingRun
from app.schemas import (
    AdminAthleteRecordDetailResponse,
    AthleteAdminResponse,
    AthleteBadge,
    AthleteHistoryResponse,
    AthleteImportResponse,
    AthleteImportRow,
    AthleteImportRowStatus,
    AthleteLeaderboardEntry,
    AthleteLeaderboardResponse,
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


#: Formal race points by overall rank; any other ranked finish still earns 1.
_RANK_POINTS: dict[int, int] = {1: 10, 2: 8, 3: 6, 4: 5, 5: 4, 6: 3, 7: 2}


def _rank_points(rank: int) -> int:
    return _RANK_POINTS.get(rank, 1 if rank >= 1 else 0)


def _race_leaderboard_time():
    return func.coalesce(Event.ended_at, Event.published_at, Event.created_at)


def _training_leaderboard_time():
    return func.coalesce(
        TrainingRun.finished_at_device,
        TrainingRun.started_at_device,
        TrainingRun.prepared_at,
    )


def _is_zero_mistake(run: Run) -> bool:
    controls = result_detail_controls(run.result_detail)
    if not controls:
        return False
    return all(raw.get("passed") is True for raw in controls)


def _event_control_count(runs: list[Run]) -> int:
    best = 0
    for run in runs:
        for raw in result_detail_controls(run.result_detail) or []:
            seq = raw.get("seq")
            if isinstance(seq, int) and not isinstance(seq, bool) and seq > best:
                best = seq
    return best


def _leaderboard_badges(
    *,
    valid_count: int,
    wins: int,
    top3_count: int,
    zero_mistake_streak: int,
    fastest_leg_count: int,
    training_count: int,
) -> list[AthleteBadge]:
    if valid_count < 3:
        return []
    badges: list[AthleteBadge] = []
    if wins >= 1:
        badges.append(
            AthleteBadge(code="CHAMPION", label="冠军猎手", description="至少 1 次正式赛夺冠。")
        )
    if top3_count >= 3:
        badges.append(
            AthleteBadge(
                code="PODIUM",
                label="领奖台常客",
                description="累计 3 次及以上进入正式赛前三。",
            )
        )
    if fastest_leg_count >= 3:
        badges.append(
            AthleteBadge(
                code="SPEEDSTER",
                label="分段闪电",
                description="累计 3 次及以上跑出赛段最快分段。",
            )
        )
    if zero_mistake_streak >= 3:
        badges.append(
            AthleteBadge(
                code="ZERO_MISTAKE",
                label="零失误连胜",
                description="连续 3 场及以上有效正式赛零失误完赛。",
            )
        )
    if training_count >= 3:
        badges.append(
            AthleteBadge(
                code="IRON",
                label="训练标兵",
                description="完成 3 次及以上赛后复用训练。",
            )
        )
    if valid_count >= 5:
        badges.append(
            AthleteBadge(
                code="CONSISTENT",
                label="稳定完赛",
                description="累计 5 场及以上有效正式赛成绩。",
            )
        )
    if not badges:
        badges.append(
            AthleteBadge(
                code="FINISHER",
                label="完赛达人",
                description="累计 3 场及以上有效正式赛完赛。",
            )
        )
    return badges


def _style_profile(
    *,
    valid_count: int,
    top3_count: int,
    zero_mistake_streak: int,
    fastest_leg_count: int,
    training_count: int,
    clean_valid_count: int,
) -> tuple[str, str, str]:
    if valid_count < 3:
        return (
            "ROOKIE",
            "待启航",
            "有效正式赛不足 3 场，完成 3 场后解锁战术风格画像与荣誉勋章。",
        )
    top3_rate = top3_count / valid_count
    if top3_rate >= 0.5 or (fastest_leg_count >= 3 and fastest_leg_count >= valid_count):
        return (
            "SPEEDSTER",
            "速度爆发型",
            "多次进入前三并频繁跑出赛段最快分段，爆发力与选点速度突出。",
        )
    if zero_mistake_streak >= 3 or clean_valid_count / valid_count >= 0.8:
        return (
            "STEADY",
            "稳健控场型",
            "连续零失误完赛比例高，节奏稳定、失误控制出色。",
        )
    if training_count >= 3:
        return (
            "TRAINER",
            "勤训成长型",
            "赛后复用训练积极，持续通过路线复训打磨技术与体能。",
        )
    return (
        "BALANCED",
        "均衡战术型",
        "速度、稳定性与训练投入均衡，具备全面战术素养。",
    )


@router.get(
    "/admin/athletes/leaderboard",
    response_model=AthleteLeaderboardResponse,
    operation_id="getAdminAthletesLeaderboard",
    summary="Season leaderboard, honor badges and tactical style profiles (web admin)",
)
def get_admin_athletes_leaderboard(
    request: Request,
    db: Db,
    start_at: Annotated[
        int | None,
        Query(ge=0, description="Inclusive UTC ms lower bound on event/training time"),
    ] = None,
    end_at: Annotated[
        int | None,
        Query(ge=0, description="Inclusive UTC ms upper bound on event/training time"),
    ] = None,
    group_name: Annotated[str | None, Query()] = None,
) -> AthleteLeaderboardResponse:
    require_admin(request)
    if start_at is not None and end_at is not None and start_at > end_at:
        raise ApiError(422, "VALIDATION_ERROR", "start_at must not be greater than end_at")
    cleaned_group = group_name.strip() if group_name is not None else None

    athletes = list(db.scalars(select(Athlete).order_by(Athlete.member_code, Athlete.id)))
    if cleaned_group is not None:
        athletes = [athlete for athlete in athletes if (athlete.group_name or "") == cleaned_group]
    athlete_ids = {athlete.id for athlete in athletes}

    # Fixed queries (athletes, race runs + events, training runs + events) keep
    # aggregation independent of athlete count instead of per-athlete queries.
    run_conditions = [Event.deleted_at.is_(None)]
    if start_at is not None:
        run_conditions.append(_race_leaderboard_time() >= start_at)
    if end_at is not None:
        run_conditions.append(_race_leaderboard_time() <= end_at)
    run_rows = db.execute(
        select(Run, Event).join(Event, Event.id == Run.event_id).where(*run_conditions)
    ).all()
    runs_by_event: dict[int, list[Run]] = {}
    events_by_id: dict[int, Event] = {}
    for run, event in run_rows:
        runs_by_event.setdefault(event.id, []).append(run)
        events_by_id[event.id] = event

    event_time: dict[int, int] = {
        event_id: int(
            events_by_id[event_id].ended_at
            or events_by_id[event_id].published_at
            or events_by_id[event_id].created_at
            or 0
        )
        for event_id in events_by_id
    }
    ranked_by_run: dict[int, state.LeaderboardRow] = {}
    fastest_leg_counts: dict[int, int] = {}
    for event_runs in runs_by_event.values():
        ranked_rows = state.rank_leaderboard(
            state.LeaderboardCandidate(
                run_id=run.id,
                outcome=run.outcome,
                clock_review_state=run.clock_review_state,
                duration_ms=run.duration_ms,
                approved_duration_ms=run.approved_duration_ms,
                bib=run.bib,
            )
            for run in event_runs
        )
        for row in ranked_rows:
            ranked_by_run[row.run_id] = row
        control_count = _event_control_count(event_runs)
        if control_count < 1:
            continue
        fastest_by_leg: dict[int, int] = {}
        athlete_legs: list[tuple[int, dict[int, int]]] = []
        for run in event_runs:
            if run.id not in ranked_by_run or run.athlete_id not in athlete_ids:
                continue
            durations = run_leg_durations(run, control_count)
            if not durations:
                continue
            athlete_legs.append((run.athlete_id, durations))
            for leg, duration in durations.items():
                current = fastest_by_leg.get(leg)
                if current is None or duration < current:
                    fastest_by_leg[leg] = duration
        for athlete_id, durations in athlete_legs:
            for leg, duration in durations.items():
                if duration == fastest_by_leg.get(leg):
                    fastest_leg_counts[athlete_id] = fastest_leg_counts.get(athlete_id, 0) + 1

    training_conditions = [
        Event.deleted_at.is_(None),
        TrainingRun.status.in_(("SUBMITTED", "FINISHED")),
    ]
    if start_at is not None:
        training_conditions.append(_training_leaderboard_time() >= start_at)
    if end_at is not None:
        training_conditions.append(_training_leaderboard_time() <= end_at)
    training_rows = db.execute(
        select(TrainingRun, Event)
        .join(Event, Event.id == TrainingRun.event_id)
        .where(*training_conditions)
    ).all()

    metrics: dict[int, dict[str, float | int]] = {
        athlete.id: {
            "score": 0,
            "valid": 0,
            "training": 0,
            "distance_m": 0.0,
            "duration_ms": 0,
            "top3": 0,
            "wins": 0,
            "clean_valid": 0,
            "zero_streak": 0,
        }
        for athlete in athletes
    }
    athlete_runs: dict[int, list[Run]] = {}
    for run, _event in run_rows:
        if run.athlete_id in athlete_ids:
            athlete_runs.setdefault(run.athlete_id, []).append(run)

    for athlete_id, runs in athlete_runs.items():
        bucket = metrics[athlete_id]
        current_streak = 0
        for run in sorted(runs, key=lambda item: (event_time.get(item.event_id, 0), item.id)):
            rank_row = ranked_by_run.get(run.id)
            if rank_row is None:
                current_streak = 0
                continue
            bucket["valid"] += 1
            bucket["score"] += _rank_points(rank_row.rank)
            if rank_row.rank <= 3:
                bucket["top3"] += 1
            if rank_row.rank == 1:
                bucket["wins"] += 1
            if _is_zero_mistake(run):
                bucket["clean_valid"] += 1
                current_streak += 1
                if current_streak > bucket["zero_streak"]:
                    bucket["zero_streak"] = current_streak
            else:
                current_streak = 0
            distance = events_by_id[run.event_id].total_distance_m
            if distance is not None and distance > 0:
                bucket["distance_m"] += distance
                bucket["duration_ms"] += rank_row.effective_duration_ms

    for training, event in training_rows:
        bucket = metrics.get(training.athlete_id)
        if bucket is None:
            continue
        bucket["training"] += 1
        distance = event.total_distance_m
        if (
            training.outcome == state.VALID
            and training.duration_ms is not None
            and distance is not None
            and distance > 0
        ):
            bucket["distance_m"] += distance
            bucket["duration_ms"] += training.duration_ms

    entries: list[AthleteLeaderboardEntry] = []
    for athlete in athletes:
        bucket = metrics[athlete.id]
        valid_count = int(bucket["valid"])
        duration_total = float(bucket["duration_ms"])
        distance_total = float(bucket["distance_m"])
        avg_pace = (
            round(duration_total / distance_total, 1) if distance_total > 0 else None
        )
        zero_streak = int(bucket["zero_streak"])
        fastest_legs = fastest_leg_counts.get(athlete.id, 0)
        style_code, style_label, style_description = _style_profile(
            valid_count=valid_count,
            top3_count=int(bucket["top3"]),
            zero_mistake_streak=zero_streak,
            fastest_leg_count=fastest_legs,
            training_count=int(bucket["training"]),
            clean_valid_count=int(bucket["clean_valid"]),
        )
        entries.append(
            AthleteLeaderboardEntry(
                rank=0,
                athlete_id=athlete.id,
                member_code=athlete.member_code,
                name=athlete.name,
                group_name=athlete.group_name,
                is_active=athlete.is_active,
                score=int(bucket["score"]),
                valid_race_count=valid_count,
                training_count=int(bucket["training"]),
                total_distance_m=round(distance_total, 1),
                avg_pace_sec_per_km=avg_pace,
                top3_count=int(bucket["top3"]),
                zero_mistake_streak=zero_streak,
                fastest_leg_count=fastest_legs,
                badges=_leaderboard_badges(
                    valid_count=valid_count,
                    wins=int(bucket["wins"]),
                    top3_count=int(bucket["top3"]),
                    zero_mistake_streak=zero_streak,
                    fastest_leg_count=fastest_legs,
                    training_count=int(bucket["training"]),
                ),
                style_code=style_code,
                style_label=style_label,
                style_description=style_description,
            )
        )

    entries.sort(
        key=lambda entry: (
            -entry.score,
            entry.avg_pace_sec_per_km
            if entry.avg_pace_sec_per_km is not None
            else float("inf"),
            -entry.valid_race_count,
            -entry.top3_count,
            entry.name,
            entry.athlete_id,
        )
    )
    for index, entry in enumerate(entries, start=1):
        entry.rank = index

    return AthleteLeaderboardResponse(
        generated_at=utc_now_ms(),
        start_at=start_at,
        end_at=end_at,
        group_name=cleaned_group,
        entries=entries,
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
