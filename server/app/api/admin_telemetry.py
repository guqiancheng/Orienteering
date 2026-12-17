"""Read-only race telemetry derived from existing admin-visible records."""

from typing import Annotated

from fastapi import APIRouter, Depends, Path, Query
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.api.admin_auth import ADMIN_ERROR_RESPONSES, require_admin
from app.api.errors import ApiError
from app.db import get_db, utc_now_ms
from app.models import Run
from app.schemas import ErrorResponse, TelemetryEntry, TelemetryFeed, TelemetryPendingAppeal, TelemetrySummary
from app.services.run_helpers import get_event

router = APIRouter(
    prefix="/admin/events/{event_id}/telemetry",
    tags=["admin-telemetry"],
    dependencies=[Depends(require_admin)],
    responses=ADMIN_ERROR_RESPONSES,
)
EventId = Annotated[int, Path(ge=1, le=2**31 - 1)]
Db = Annotated[Session, Depends(get_db)]

duration = func.coalesce(Run.approved_duration_ms, Run.duration_ms)
finished = (Run.finish_type == "FINISHED") & Run.finish_received_at.is_not(None)
verified = finished & (Run.upload_state == "READY") & Run.result_ready_at.is_not(None)
appealed = Run.appeal_state == "APPEALED"


@router.get("/feed", response_model=TelemetryFeed, responses={400: {"model": ErrorResponse}})
def telemetry_feed(
    event_id: EventId,
    db: Db,
    cursor: Annotated[str | None, Query(max_length=64)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
) -> TelemetryFeed:
    get_event(db, event_id)
    query = select(Run).where(Run.event_id == event_id, finished)
    if cursor is not None:
        try:
            event, stamp, row_id = map(int, cursor.split("."))
            if not (event == event_id and 0 <= stamp < 2**63 and 0 < row_id <= 2**31 - 1):
                raise ValueError
        except ValueError as exc:
            raise ApiError(400, "INVALID_TELEMETRY_CURSOR", "Invalid telemetry cursor") from exc
        query = query.where(or_(
            Run.finish_received_at < stamp,
            and_(Run.finish_received_at == stamp, Run.id < row_id),
        ))
    rows = db.scalars(query.order_by(Run.finish_received_at.desc(), Run.id.desc())
                      .limit(limit + 1)).all()
    entries = [
        TelemetryEntry(
            id=f"2.{row.id}", kind="finish", occurred_at=row.finish_received_at,
            bib=row.bib, player_name=row.player_name,
            elapsed_ms=row.approved_duration_ms if row.approved_duration_ms is not None else row.duration_ms,
        )
        for row in rows[:limit]
    ]
    next_cursor = None
    if len(rows) > limit:
        last = rows[limit - 1]
        next_cursor = f"{event_id}.{last.finish_received_at}.{last.id}"
    return TelemetryFeed(entries=entries, next_cursor=next_cursor)


@router.get("/summary", response_model=TelemetrySummary)
def telemetry_summary(event_id: EventId, db: Db) -> TelemetrySummary:
    return build_telemetry_summary(db, get_event(db, event_id))


def build_telemetry_summary(db: Session, event) -> TelemetrySummary:
    """Aggregate the read-only race snapshot reused by telemetry and App monitor."""
    event_id = event.id
    now = utc_now_ms()
    since = now - 600_000
    enrolled = (Run.event_id == event_id) & Run.registration_cancelled_at.is_(None)
    total, active, finish_count, verified_count, valid_count, recent_finishes, pending_clock = db.execute(
        select(
            func.count(),
            func.count().filter((Run.phase == "RUNNING") & Run.finish_received_at.is_(None)),
            func.count().filter(finished),
            func.count().filter(verified),
            func.count().filter(verified & (Run.outcome == "VALID")),
            func.count().filter(finished & Run.finish_received_at.between(since, now)),
            func.count().filter(Run.clock_review_state == "PENDING"),
        ).select_from(Run).where(enrolled)
    ).one()
    pending_appeals = [
        TelemetryPendingAppeal(run_id=row.id, bib=row.bib, player_name=row.player_name)
        for row in db.scalars(select(Run).where(Run.event_id == event_id, appealed).order_by(Run.id))
    ]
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
        verified_runners=verified_count, valid_runners=valid_count,
        finish_rate=finish_count / total if total else 0,
        fastest_pace_sec_per_km=leader.elapsed / event.total_distance_m if leader else None,
        leader_bib=leader.bib if leader else None,
        recent_10m_finishes=recent_finishes,
        pending_appeals_count=len(pending_appeals), pending_appeals=pending_appeals,
        pending_clock_reviews_count=pending_clock,
    )
