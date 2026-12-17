"""Read-only race telemetry derived from existing admin-visible records."""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Path, Query
from sqlalchemy import and_, case, func, literal, or_, select, union_all
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.db import get_db, utc_now_ms
from app.models import PunchAttempt, Run
from app.schemas import ErrorResponse, TelemetryEntry, TelemetryFeed, TelemetryRecentDelta, TelemetrySummary
from app.services.run_helpers import get_event

router = APIRouter(
    prefix="/admin/events/{event_id}/telemetry",
    tags=["admin-telemetry"],
    dependencies=[Depends(require_admin)],
    responses=ADMIN_ERROR_RESPONSES,
)
EventId = Annotated[int, Path(ge=1, le=2**31 - 1)]
Db = Annotated[Session, Depends(get_db)]

punch_elapsed = case(
    (
        (PunchAttempt.captured_boot_id == Run.started_boot_id)
        & (PunchAttempt.captured_elapsed_ms >= Run.started_elapsed_ms)
        & or_(
            Run.finished_boot_id.is_distinct_from(PunchAttempt.captured_boot_id),
            Run.finished_elapsed_ms.is_(None),
            PunchAttempt.captured_elapsed_ms <= Run.finished_elapsed_ms,
        ),
        PunchAttempt.captured_elapsed_ms - Run.started_elapsed_ms,
    ),
)
duration = func.coalesce(Run.approved_duration_ms, Run.duration_ms)
finished = (Run.finish_type == "FINISHED") & Run.finish_received_at.is_not(None)
appealed = Run.appeal_state == "APPEALED"


@router.get("/feed", response_model=TelemetryFeed, responses={400: {"model": ErrorResponse}})
def telemetry_feed(
    event_id: EventId,
    db: Db,
    cursor: Annotated[str | None, Query(max_length=64)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    kind: Literal["punch"] | None = None,
) -> TelemetryFeed:
    get_event(db, event_id)
    runners = Run.event_id == event_id
    identity = (Run.bib, Run.player_name)
    punches = select(
        literal(0).label("sort_at"), literal(1).label("source"),
        PunchAttempt.id.label("row_id"), *identity,
        PunchAttempt.seq.label("checkpoint_seq"), punch_elapsed.label("elapsed_ms"),
    ).join(Run, Run.id == PunchAttempt.run_id).where(runners)
    if kind == "punch":
        stream = punches.subquery()
    else:
        stream = union_all(
            punches,
            select(Run.finish_received_at, literal(2), Run.id, *identity, literal(None), duration)
            .where(runners, finished),
            # Existing submissions carry a state but no appeal creation timestamp.
            select(func.coalesce(Run.result_ready_at, Run.finish_received_at, 0), literal(3),
                   Run.id, *identity, literal(None), literal(None)).where(runners, appealed),
        ).subquery()
    key = stream.c
    query = select(stream)
    if cursor is not None:
        try:
            event, stamp, source, row_id = map(int, cursor.split("."))
            if not (event == event_id and 0 <= stamp < 2**63 and source in (1, 2, 3)
                    and 0 < row_id <= 2**31 - 1
                    and (kind is None or (stamp == 0 and source == 1))):
                raise ValueError
        except ValueError as exc:
            raise ApiError(400, "INVALID_TELEMETRY_CURSOR", "Invalid telemetry cursor") from exc
        query = query.where(or_(
            key.sort_at < stamp,
            and_(key.sort_at == stamp, key.source < source),
            and_(key.sort_at == stamp, key.source == source, key.row_id < row_id),
        ))
    rows = db.execute(query.order_by(key.sort_at.desc(), key.source.desc(), key.row_id.desc())
                      .limit(limit + 1)).all()
    entries = [
        TelemetryEntry(
            id=f"{row.source}.{row.row_id}",
            kind={1: "punch", 2: "finish", 3: "appeal"}[row.source],
            occurred_at=row.sort_at if row.source == 2 else None,
            bib=row.bib, player_name=row.player_name, group=None,
            checkpoint_seq=row.checkpoint_seq, elapsed_ms=row.elapsed_ms,
            status="pending_review" if row.source == 3 else None,
        )
        for row in rows[:limit]
    ]
    next_cursor = None
    if len(rows) > limit:
        last = rows[limit - 1]
        next_cursor = f"{event_id}.{last.sort_at}.{last.source}.{last.row_id}"
    return TelemetryFeed(entries=entries, next_cursor=next_cursor)


@router.get("/summary", response_model=TelemetrySummary)
def telemetry_summary(event_id: EventId, db: Db) -> TelemetrySummary:
    event = get_event(db, event_id)
    now = utc_now_ms()
    since = now - 600_000
    enrolled = (Run.event_id == event_id) & Run.registration_cancelled_at.is_(None)
    total, active, finish_count, recent_finishes, pending = db.execute(
        select(
            func.count(),
            func.count().filter((Run.phase == "RUNNING") & Run.finish_received_at.is_(None)),
            func.count().filter(finished),
            func.count().filter(finished & Run.finish_received_at.between(since, now)),
            func.count().filter(appealed),
        ).select_from(Run).where(enrolled)
    ).one()
    # Existing punches lack a trusted occurrence timestamp.
    has_punches = db.scalar(
        select(select(PunchAttempt.id).join(Run).where(enrolled).exists())
    )
    leader = None
    if event.total_distance_m and event.total_distance_m > 0:
        leader = db.execute(
            select(Run.bib, duration.label("elapsed")).where(
                enrolled, finished, Run.outcome == "VALID",
                Run.clock_review_state.in_(("NONE", "APPROVED")), duration > 0,
            ).order_by(duration, Run.id).limit(1)
        ).first()
    return TelemetrySummary(
        active_runners=active, total_runners=total, finished_runners=finish_count,
        finish_rate=finish_count / total if total else 0,
        fastest_pace_sec_per_km=leader.elapsed / event.total_distance_m if leader else None,
        leader_bib=leader.bib if leader else None,
        recent_10m_delta=TelemetryRecentDelta(punches=None if has_punches else 0, finishes=recent_finishes),
        pending_appeals_count=pending,
    )
