"""Shared athlete personal-history projection (P2).

Combines a member's formal race runs (``runs``) and post-event training runs
(``training_runs``) into the frozen ``AthleteRunSummary`` list used by both the
App personal-history endpoints and the Web-admin athlete history view.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import utc_now_ms
from app.domain import state
from app.models import Athlete, Event, Run, TrainingRun
from app.schemas import AthleteRunSummary, EntryMode, TrackOwnerType


def _race_rank_map(db: Session, event_ids: set[int]) -> dict[tuple[int, int], int]:
    """Rank every race run per event with the shared leaderboard rules."""

    if not event_ids:
        return {}
    runs = list(db.scalars(select(Run).where(Run.event_id.in_(event_ids))))
    by_event: dict[int, list[Run]] = {}
    for run in runs:
        by_event.setdefault(run.event_id, []).append(run)
    ranks: dict[tuple[int, int], int] = {}
    for event_id, event_runs in by_event.items():
        rows = state.rank_leaderboard(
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
        for row in rows:
            ranks[(event_id, row.run_id)] = row.rank
    return ranks


def build_athlete_history(
    db: Session, athlete: Athlete, *, now: int | None = None
) -> list[AthleteRunSummary]:
    """Return race + training summaries ordered newest activity first."""

    current_time = utc_now_ms() if now is None else now
    race_runs = list(
        db.scalars(
            select(Run).where(Run.athlete_id == athlete.id).order_by(Run.id)
        )
    )
    training_runs = list(
        db.scalars(
            select(TrainingRun)
            .where(TrainingRun.athlete_id == athlete.id)
            .order_by(TrainingRun.id)
        )
    )
    event_ids = {run.event_id for run in race_runs} | {
        training.event_id for training in training_runs
    }
    events = {
        event.id: event
        for event in db.scalars(select(Event).where(Event.id.in_(event_ids)))
    } if event_ids else {}
    ranks = _race_rank_map(db, {run.event_id for run in race_runs})

    entries: list[tuple[int, int, AthleteRunSummary]] = []

    for run in race_runs:
        event = events[run.event_id]
        rank = ranks.get((run.event_id, run.id))
        hide_duration = run.clock_review_state in (
            state.CLOCK_PENDING,
            state.CLOCK_REJECTED,
        )
        if hide_duration:
            duration_ms = None
            effective_duration_ms = None
        else:
            duration_ms = run.duration_ms
            approved_duration_ms = (
                run.approved_duration_ms
                if run.clock_review_state == state.CLOCK_APPROVED
                else None
            )
            effective_duration_ms = state.effective_duration_ms(
                approved_duration_ms, duration_ms
            )
        timestamp = (
            run.result_ready_at
            or run.finished_at_device
            or run.started_at_device
            or run.server_started_at
            or 0
        )
        summary = AthleteRunSummary(
            kind=TrackOwnerType.RACE,
            id=run.id,
            event_id=run.event_id,
            event_name=event.name,
            event_status=event.status,
            rule_version=event.rule_version,
            entry_mode=run.entry_mode,
            group_name_snapshot=run.group_name_snapshot,
            outcome=run.outcome,
            phase=run.phase,
            finish_type=run.finish_type,
            training_status=None,
            duration_ms=duration_ms,
            effective_duration_ms=effective_duration_ms,
            track_status=run.track_status,
            provisional=event.status != "ENDED",
            expired=False,
            bib=run.bib,
            rank=rank,
            started_at_device=run.started_at_device,
            finished_at_device=run.finished_at_device,
            result_ready_at=run.result_ready_at,
            prepared_at=None,
            expires_at=None,
        )
        entries.append((timestamp, run.id, summary))

    for training in training_runs:
        event = events[training.event_id]
        expired = (
            training.status == "IN_PROGRESS" and current_time > training.expires_at
        )
        timestamp = (
            training.finished_at_device
            or training.started_at_device
            or training.prepared_at
        )
        summary = AthleteRunSummary(
            kind=TrackOwnerType.TRAINING,
            id=training.id,
            event_id=training.event_id,
            event_name=event.name,
            event_status=event.status,
            rule_version=training.rule_version,
            entry_mode=EntryMode.MEMBER,
            group_name_snapshot=training.group_name_snapshot,
            outcome=training.outcome,
            phase=None,
            finish_type=None,
            training_status=training.status,
            duration_ms=training.duration_ms,
            effective_duration_ms=state.effective_duration_ms(
                None, training.duration_ms
            ),
            track_status=training.track_status,
            provisional=False,
            expired=expired,
            bib=None,
            rank=None,
            started_at_device=training.started_at_device,
            finished_at_device=training.finished_at_device,
            result_ready_at=None,
            prepared_at=training.prepared_at,
            expires_at=training.expires_at,
        )
        entries.append((timestamp, training.id, summary))

    entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in entries]
