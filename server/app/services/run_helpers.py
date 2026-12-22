"""Shared run lookups, seat occupancy and manifest helpers.

``player.py``, ``event_admin.py`` and ``admin_events.py`` all need the same
run/event lookups and registration-seat rules; these live here instead of one
API module importing another's private helpers.
"""

from __future__ import annotations

from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement

from app.api.errors import ApiError
from app.models import Checkpoint, Event, PunchAttempt, Run

#: A record counts as active for takeover while the player may still work on it.
ACTIVE_PHASES: tuple[str, ...] = ("REGISTERED", "RUNNING", "FINISHING", "SUBMITTED")

#: Phases that occupy one ``max_runners`` seat. Scored (SUBMITTED) and every
#: CLOSED record (waiting-list cancellation, abandonment, force-end) free it.
_OCCUPYING_PHASES: tuple[str, ...] = ("REGISTERED", "RUNNING", "FINISHING")


def occupied_run_clause() -> ColumnElement[bool]:
    """Seats currently taken: an occupying phase, or a verification in flight.

    SUBMITTED results and every CLOSED record (waiting-list cancellation,
    abandonment, force-end) never occupy a seat, even if a stale upload state
    still says VERIFYING.
    """

    return or_(
        Run.phase.in_(_OCCUPYING_PHASES),
        and_(Run.upload_state == "VERIFYING", Run.phase.notin_(("SUBMITTED", "CLOSED"))),
    )


def is_occupied(*, phase: str, upload_state: str) -> bool:
    """Python mirror of :func:`occupied_run_clause` for loaded rows."""

    return phase in _OCCUPYING_PHASES or (
        upload_state == "VERIFYING" and phase not in ("SUBMITTED", "CLOSED")
    )


def get_run(db: Session, run_id: int) -> Run:
    run = db.get(Run, run_id)
    if run is None:
        raise ApiError(404, "RUN_NOT_FOUND", f"Run {run_id} not found")
    return run


def get_event(db: Session, event_id: int, *, include_deleted: bool = False) -> Event:
    event = db.get(Event, event_id)
    if event is None or (not include_deleted and event.deleted_at is not None):
        raise ApiError(404, "EVENT_NOT_FOUND", f"Event {event_id} not found")
    return event


def bump_state_version(db: Session, event_id: int) -> None:
    db.execute(
        update(Event)
        .where(Event.id == event_id)
        .values(state_version=Event.state_version + 1)
        .execution_options(synchronize_session=False)
    )


def control_rows(db: Session, event_id: int) -> list[Checkpoint]:
    return list(
        db.scalars(
            select(Checkpoint)
            .where(Checkpoint.event_id == event_id, Checkpoint.kind == "CONTROL")
            .order_by(Checkpoint.seq)
        ).all()
    )


def control_count(db: Session, event_id: int) -> int:
    return int(
        db.scalar(
            select(func.count(Checkpoint.id)).where(
                Checkpoint.event_id == event_id, Checkpoint.kind == "CONTROL"
            )
        )
        or 0
    )


def uploaded_ids(db: Session, run_id: int) -> set[str]:
    return set(
        db.scalars(select(PunchAttempt.client_attempt_id).where(PunchAttempt.run_id == run_id)).all()
    )


def missing_ids(run: Run, uploaded: set[str]) -> list[str]:
    expected = run.expected_attempt_ids or []
    return [attempt_id for attempt_id in expected if attempt_id not in uploaded]
