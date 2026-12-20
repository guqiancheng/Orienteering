"""Shared athlete personal-history projection (P2).

Combines a member's formal race runs (``runs``) and post-event training runs
(``training_runs``) into the frozen ``AthleteRunSummary`` list used by both the
App personal-history endpoints and the Web-admin athlete history view. Also
builds the read-only Web-admin single-record review detail.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import utc_now_ms
from app.domain import state
from app.models import Athlete, Event, Run, TrainingRun
from app.schemas import (
    AdminAthleteRecordAthlete,
    AdminAthleteRecordCheckpoint,
    AdminAthleteRecordComparison,
    AdminAthleteRecordControl,
    AdminAthleteRecordDetailResponse,
    AdminAthleteRecordEvent,
    AdminAthleteRecordReview,
    AthleteRunSummary,
    CheckpointKind,
    EntryMode,
    TrackOwnerType,
)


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


def _is_clock_hidden(run: Run) -> bool:
    return run.clock_review_state in (state.CLOCK_PENDING, state.CLOCK_REJECTED)


def _visible_race_duration(run: Run) -> int | None:
    if _is_clock_hidden(run):
        return None
    approved = run.approved_duration_ms if run.clock_review_state == state.CLOCK_APPROVED else None
    return state.effective_duration_ms(approved, run.duration_ms)


def _race_summary(run: Run, event: Event, rank: int | None) -> AthleteRunSummary:
    hide_duration = _is_clock_hidden(run)
    if hide_duration:
        duration_ms = None
        effective_duration_ms = None
    else:
        duration_ms = run.duration_ms
        approved_duration_ms = run.approved_duration_ms if run.clock_review_state == state.CLOCK_APPROVED else None
        effective_duration_ms = state.effective_duration_ms(approved_duration_ms, duration_ms)
    return AthleteRunSummary(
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


def _training_summary(
    training: TrainingRun, event: Event, current_time: int
) -> AthleteRunSummary:
    expired = training.status == "IN_PROGRESS" and current_time > training.expires_at
    return AthleteRunSummary(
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
        effective_duration_ms=state.effective_duration_ms(None, training.duration_ms),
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


def _race_timestamp(run: Run) -> int:
    return (
        run.result_ready_at
        or run.finished_at_device
        or run.started_at_device
        or run.server_started_at
        or 0
    )


def _training_timestamp(training: TrainingRun) -> int:
    return (
        training.finished_at_device
        or training.started_at_device
        or training.prepared_at
    )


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
        summary = _race_summary(run, event, ranks.get((run.event_id, run.id)))
        entries.append((_race_timestamp(run), run.id, summary))

    for training in training_runs:
        event = events[training.event_id]
        summary = _training_summary(training, event, current_time)
        entries.append((_training_timestamp(training), training.id, summary))

    entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in entries]


def _as_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def _as_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return float(value)


def _verify_method(passed: bool, gps_pass: bool, ocr_pass: bool) -> str:
    if not passed:
        return "MISSED"
    if gps_pass:
        return "GPS_PASS"
    if ocr_pass:
        return "OCR_PASS"
    return "PASSED"


def _advance_leg(
    passed: bool, elapsed: int | None, previous_elapsed: int
) -> tuple[int | None, int]:
    if not passed or elapsed is None:
        return None, previous_elapsed
    diff = elapsed - previous_elapsed
    return (diff if diff >= 0 else None), elapsed


def _record_event(event: Event) -> AdminAthleteRecordEvent:
    return AdminAthleteRecordEvent(
        id=event.id,
        name=event.name,
        status=event.status,
        map_mode=event.map_mode,
        rule_version=event.rule_version,
        total_distance_m=event.total_distance_m,
        gps_radius_m=event.gps_radius_m,
        checkpoints=[
            AdminAthleteRecordCheckpoint(
                kind=CheckpointKind(checkpoint.kind),
                seq=checkpoint.seq,
                code=checkpoint.code,
                lng_gcj02=checkpoint.lng_gcj02,
                lat_gcj02=checkpoint.lat_gcj02,
                image_x=checkpoint.image_x,
                image_y=checkpoint.image_y,
            )
            for checkpoint in event.checkpoints
        ],
    )


def _race_controls_from_attempts(
    run: Run, codes: dict[int, str]
) -> list[AdminAthleteRecordControl]:
    by_seq: dict[int, Any] = {}
    for attempt in run.attempts:
        by_seq[attempt.seq] = attempt
    if not by_seq:
        return []
    controls: list[AdminAthleteRecordControl] = []
    previous = _as_int(run.started_elapsed_ms) or 0
    for seq in sorted(by_seq):
        attempt = by_seq[seq]
        passed = bool(attempt.gps_pass or attempt.ocr_pass)
        elapsed = _as_int(attempt.captured_elapsed_ms)
        leg, previous = _advance_leg(passed, elapsed, previous)
        gps_pass = bool(attempt.gps_pass)
        ocr_pass = bool(attempt.ocr_pass)
        controls.append(
            AdminAthleteRecordControl(
                seq=seq,
                code=codes.get(seq),
                passed=passed,
                status="PASSED" if passed else "MISSED",
                failure_reason=None,
                verify_method=_verify_method(passed, gps_pass, ocr_pass),
                captured_at_device=_as_int(attempt.captured_at_device),
                captured_elapsed_ms=elapsed,
                leg_duration_ms=leg,
                distance_m=_as_float(attempt.distance_m),
                gps_pass=gps_pass,
                ocr_pass=ocr_pass,
            )
        )
    return controls


def _race_controls(run: Run, event: Event) -> list[AdminAthleteRecordControl]:
    codes = {checkpoint.seq: checkpoint.code for checkpoint in event.checkpoints if checkpoint.code}
    detail = run.result_detail if isinstance(run.result_detail, dict) else {}
    raw_controls = detail.get("controls")
    if not isinstance(raw_controls, list) or not raw_controls:
        return _race_controls_from_attempts(run, codes)
    controls: list[AdminAthleteRecordControl] = []
    previous = _as_int(run.started_elapsed_ms) or 0
    for raw in raw_controls:
        if not isinstance(raw, dict):
            continue
        seq = _as_int(raw.get("seq"))
        if seq is None:
            continue
        passed = raw.get("passed") is True
        raw_failure = raw.get("failure_reason")
        failure_reason = raw_failure if isinstance(raw_failure, str) else None
        attempt: dict[str, Any] | None = None
        adopted = raw.get("adopted_attempt")
        latest = raw.get("latest_attempt")
        if isinstance(adopted, dict):
            attempt = adopted
        elif isinstance(latest, dict):
            attempt = latest
        gps_pass = attempt.get("gps_pass") is True if attempt is not None else False
        ocr_pass = attempt.get("ocr_pass") is True if attempt is not None else False
        captured_at = _as_int(attempt.get("captured_at_device")) if attempt is not None else None
        elapsed = _as_int(attempt.get("captured_elapsed_ms")) if attempt is not None else None
        distance_m = _as_float(attempt.get("distance_m")) if attempt is not None else None
        leg, previous = _advance_leg(passed, elapsed, previous)
        raw_code = raw.get("expected_code")
        code = raw_code if isinstance(raw_code, str) else codes.get(seq)
        controls.append(
            AdminAthleteRecordControl(
                seq=seq,
                code=code,
                passed=passed,
                status="PASSED" if passed else (failure_reason or "MISSED"),
                failure_reason=failure_reason,
                verify_method=_verify_method(passed, gps_pass, ocr_pass),
                captured_at_device=captured_at,
                captured_elapsed_ms=elapsed,
                leg_duration_ms=leg,
                distance_m=distance_m,
                gps_pass=gps_pass,
                ocr_pass=ocr_pass,
            )
        )
    return controls


def _training_controls(training: TrainingRun) -> list[AdminAthleteRecordControl]:
    raw_items = training.punch_detail if isinstance(training.punch_detail, list) else []
    if not raw_items:
        return []
    controls: list[AdminAthleteRecordControl] = []
    previous = _as_int(training.started_elapsed_ms) or 0
    for raw in raw_items:
        if not isinstance(raw, dict):
            continue
        seq = _as_int(raw.get("seq"))
        if seq is None:
            continue
        passed = raw.get("passed") is True
        raw_failure = raw.get("failure_reason")
        failure_reason = raw_failure if isinstance(raw_failure, str) else None
        raw_code = raw.get("expected_code")
        code = raw_code if isinstance(raw_code, str) else None
        raw_attempts = raw.get("attempts")
        attempt_list = (
            [item for item in raw_attempts if isinstance(item, dict)]
            if isinstance(raw_attempts, list)
            else []
        )
        adopted_seq = _as_int(raw.get("adopted_attempt_seq"))
        adopted: dict[str, Any] | None = None
        if adopted_seq is not None:
            adopted = next(
                (
                    item
                    for item in attempt_list
                    if _as_int(item.get("attempt_seq")) == adopted_seq
                ),
                None,
            )
        if adopted is None and attempt_list:
            adopted = attempt_list[-1]
        gps_pass = adopted.get("gps_pass") is True if adopted is not None else False
        captured_at = _as_int(adopted.get("captured_at_device")) if adopted is not None else None
        elapsed = _as_int(adopted.get("captured_elapsed_ms")) if adopted is not None else None
        leg, previous = _advance_leg(passed, elapsed, previous)
        controls.append(
            AdminAthleteRecordControl(
                seq=seq,
                code=code,
                passed=passed,
                status="PASSED" if passed else (failure_reason or "MISSED"),
                failure_reason=failure_reason,
                verify_method="GPS_PASS" if passed else "MISSED",
                captured_at_device=captured_at,
                captured_elapsed_ms=elapsed,
                leg_duration_ms=leg,
                distance_m=None,
                gps_pass=gps_pass,
                ocr_pass=False,
            )
        )
    return controls


def _race_comparison(
    event_runs: list[Run], run: Run, rows: tuple[state.LeaderboardRow, ...]
) -> AdminAthleteRecordComparison:
    runs_by_id = {item.id: item for item in event_runs}
    durations = [row.effective_duration_ms for row in rows]
    count = len(durations)
    champion = min(durations) if durations else None
    average = round(sum(durations) / count) if count else None
    group_average = None
    group_name = run.group_name_snapshot
    if group_name is not None:
        group_durations = [
            row.effective_duration_ms
            for row in rows
            if runs_by_id[row.run_id].group_name_snapshot == group_name
        ]
        if group_durations:
            group_average = round(sum(group_durations) / len(group_durations))
    rank = next((row.rank for row in rows if row.run_id == run.id), None)
    return AdminAthleteRecordComparison(
        valid_finisher_count=count,
        champion_duration_ms=champion,
        average_duration_ms=average,
        group_average_duration_ms=group_average,
        rank=rank,
    )


def _training_comparison(
    db: Session, athlete: Athlete, training: TrainingRun
) -> AdminAthleteRecordComparison:
    race_runs = list(
        db.scalars(
            select(Run).where(
                Run.event_id == training.event_id,
                Run.athlete_id == athlete.id,
            )
        )
    )
    valid_runs = [
        item
        for item in race_runs
        if item.outcome == state.VALID and _visible_race_duration(item) is not None
    ]
    latest = max(valid_runs, key=lambda item: (_race_timestamp(item), item.id), default=None)
    if latest is None:
        return AdminAthleteRecordComparison()
    latest_duration = _visible_race_duration(latest)
    delta = (
        training.duration_ms - latest_duration
        if training.duration_ms is not None and latest_duration is not None
        else None
    )
    return AdminAthleteRecordComparison(
        latest_valid_race_duration_ms=latest_duration,
        delta_ms=delta,
    )


def build_athlete_record_detail(
    db: Session,
    athlete: Athlete,
    kind: TrackOwnerType,
    record_id: int,
    *,
    now: int | None = None,
) -> AdminAthleteRecordDetailResponse | None:
    """Build one athlete's single-record review detail, or ``None`` if not owned."""

    profile = AdminAthleteRecordAthlete(
        id=athlete.id,
        member_code=athlete.member_code,
        name=athlete.name,
        group_name=athlete.group_name,
        is_active=athlete.is_active,
    )
    if kind == TrackOwnerType.RACE:
        run = db.get(Run, record_id)
        if run is None or run.athlete_id != athlete.id:
            return None
        event = db.get(Event, run.event_id)
        if event is None:
            return None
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
        return AdminAthleteRecordDetailResponse(
            athlete=profile,
            summary=_race_summary(run, event, rank),
            event=_record_event(event),
            controls=_race_controls(run, event),
            comparison=_race_comparison(event_runs, run, rows),
            review=AdminAthleteRecordReview(
                clock_anomaly=run.clock_anomaly,
                clock_review_state=run.clock_review_state,
                clock_review_note=run.clock_review_note,
                appeal_state=run.appeal_state,
                appeal_reason=run.appeal_reason,
                resolve_note=run.resolve_note,
                poster_available=run.outcome == state.VALID and not _is_clock_hidden(run),
            ),
        )
    if kind == TrackOwnerType.TRAINING:
        training = db.get(TrainingRun, record_id)
        if training is None or training.athlete_id != athlete.id:
            return None
        event = db.get(Event, training.event_id)
        if event is None:
            return None
        current_time = utc_now_ms() if now is None else now
        return AdminAthleteRecordDetailResponse(
            athlete=profile,
            summary=_training_summary(training, event, current_time),
            event=_record_event(event),
            controls=_training_controls(training),
            comparison=_training_comparison(db, athlete, training),
            review=None,
        )
    return None
