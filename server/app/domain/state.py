"""Pure run/appeal/clock-review state machine and leaderboard ranking.

The functions operate on an immutable :class:`RunState` so services can map it
to ORM rows inside a transaction without hidden IO.  A transition that the
frozen contract forbids raises :class:`TransitionNotAllowed`; callers translate
that into the appropriate ``409``/``410`` response.  Idempotent retries are a
service-level concern: check the current state first and replay the original
result instead of invoking an already-applied transition again.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, replace

VALID = "VALID"
INVALID = "INVALID"
ABANDONED = "ABANDONED"
DNF = "DNF"
INCOMPLETE_UPLOAD = "INCOMPLETE_UPLOAD"

REGISTERED = "REGISTERED"
RUNNING = "RUNNING"
FINISHING = "FINISHING"
SUBMITTED = "SUBMITTED"
CLOSED = "CLOSED"

APPEAL_NONE = "NONE"
APPEAL_CONFIRMED = "CONFIRMED"
APPEAL_APPEALED = "APPEALED"
APPEAL_ACCEPTED = "ACCEPTED"
APPEAL_REJECTED = "REJECTED"
APPEAL_AUTO_LOCKED = "AUTO_LOCKED"

CLOCK_NONE = "NONE"
CLOCK_PENDING = "PENDING"
CLOCK_APPROVED = "APPROVED"
CLOCK_REJECTED = "REJECTED"

DECISION_ACCEPT = "ACCEPT"
DECISION_REJECT = "REJECT"

CANCEL_REGISTRATION = "CANCEL_REGISTRATION"
ABANDON = "ABANDON"
EXIT_INTENTS = (CANCEL_REGISTRATION, ABANDON)


class TransitionNotAllowed(ValueError):
    """Raised when a state transition violates the frozen contract."""


@dataclass(frozen=True)
class RunState:
    phase: str = REGISTERED
    outcome: str | None = None
    appeal_state: str = APPEAL_NONE
    appeal_reason: str | None = None
    resolve_note: str | None = None
    clock_review_state: str = CLOCK_NONE
    clock_anomaly: bool = False
    approved_duration_ms: int | None = None
    duration_ms: int | None = None
    clock_review_note: str | None = None
    clock_reviewed_by: str | None = None
    upload_state: str = "NONE"
    finish_type: str | None = None
    expected_count: int = 0
    uploaded_count: int = 0
    incomplete_upload_reason: str | None = None
    registration_cancelled_at: int | None = None


def is_registration_cancelled(state: RunState) -> bool:
    """A cancelled waiting-list registration is a terminal record without outcome."""

    return state.registration_cancelled_at is not None


def apply_exit(
    state: RunState,
    intent: str,
    *,
    now: int,
    started_boot_id: str | None,
) -> tuple[RunState, bool]:
    """Apply an explicit player exit; returns ``(new_state, changed)``.

    - ``CANCEL_REGISTRATION`` only closes a run that never started. A run the
      server already sees as started (or in any later phase) is returned
      unchanged, so a late start report can never be downgraded to a
      cancellation.
    - ``ABANDON`` closes REGISTERED / RUNNING / FINISHING as ``ABANDONED``
      with ``upload_state=READY``, so a pending verification is dropped
      instead of blocking the event end.
    - SUBMITTED / CLOSED records keep their stored result; the caller answers
      idempotently without bumping the state version (``changed=False``).
    """

    if intent not in EXIT_INTENTS:
        raise TransitionNotAllowed(f"unknown exit intent: {intent!r}")
    if state.phase in (SUBMITTED, CLOSED):
        return state, False

    if intent == CANCEL_REGISTRATION:
        if state.phase != REGISTERED or started_boot_id is not None:
            return state, False
        return (
            replace(
                state,
                phase=CLOSED,
                outcome=None,
                finish_type=None,
                registration_cancelled_at=now,
            ),
            True,
        )

    return (
        replace(
            state,
            phase=CLOSED,
            outcome=ABANDONED,
            finish_type=ABANDONED,
            upload_state="READY",
            registration_cancelled_at=None,
        ),
        True,
    )


def can_confirm(state: RunState) -> bool:
    """Confirm is allowed on SUBMITTED + NONE appeal unless a clock review waits."""

    return (
        state.phase == SUBMITTED
        and state.appeal_state == APPEAL_NONE
        and state.clock_review_state != CLOCK_PENDING
    )


def can_appeal(state: RunState) -> bool:
    """Only ordinary (non-clock) INVALID results may appeal, once."""

    return (
        state.phase == SUBMITTED
        and state.outcome == INVALID
        and state.appeal_state == APPEAL_NONE
        and state.clock_review_state not in (CLOCK_PENDING, CLOCK_REJECTED)
    )


def needs_clock_review(state: RunState) -> bool:
    """A valid run with a clock anomaly starts in PENDING clock review."""

    return (
        state.outcome == VALID
        and state.clock_anomaly
        and state.clock_review_state == CLOCK_NONE
    )


def mark_clock_pending_if_needed(state: RunState) -> RunState:
    """Apply the automatic ``VALID + clock_anomaly -> PENDING`` rule."""

    if needs_clock_review(state):
        return replace(state, clock_review_state=CLOCK_PENDING)
    return state


def confirm_run(state: RunState) -> RunState:
    if not can_confirm(state):
        raise TransitionNotAllowed(
            f"cannot confirm run in phase={state.phase} appeal={state.appeal_state} "
            f"clock={state.clock_review_state}"
        )
    return replace(state, phase=CLOSED, appeal_state=APPEAL_CONFIRMED)


def submit_appeal(state: RunState, reason: str) -> RunState:
    if not can_appeal(state):
        raise TransitionNotAllowed(
            f"cannot appeal run in phase={state.phase} outcome={state.outcome} "
            f"appeal={state.appeal_state}"
        )
    if not reason or not reason.strip():
        raise TransitionNotAllowed("appeal reason must not be empty")
    return replace(state, appeal_state=APPEAL_APPEALED, appeal_reason=reason.strip())


def resolve_appeal(state: RunState, decision: str, note: str = "") -> RunState:
    if state.appeal_state != APPEAL_APPEALED:
        raise TransitionNotAllowed(f"no pending appeal (appeal_state={state.appeal_state})")
    if decision not in (DECISION_ACCEPT, DECISION_REJECT):
        raise TransitionNotAllowed(f"unknown appeal decision: {decision!r}")

    if decision == DECISION_ACCEPT:
        state = replace(
            state,
            outcome=VALID,
            appeal_state=APPEAL_ACCEPTED,
            phase=SUBMITTED,
            resolve_note=note,
        )
        if state.clock_anomaly and state.clock_review_state in (CLOCK_NONE, CLOCK_PENDING):
            return replace(state, clock_review_state=CLOCK_PENDING)
        return replace(state, phase=CLOSED)

    return replace(
        state,
        outcome=INVALID,
        appeal_state=APPEAL_REJECTED,
        phase=CLOSED,
        resolve_note=note,
    )


def apply_clock_review(
    state: RunState,
    decision: str,
    *,
    approved_duration_ms: int | None = None,
    note: str | None = None,
    reviewed_by: str | None = None,
) -> RunState:
    """Approve (keep VALID) or finally reject (INVALID + CLOSED) a clock review."""

    if state.clock_review_state != CLOCK_PENDING or state.outcome != VALID:
        raise TransitionNotAllowed(
            f"no pending clock review (outcome={state.outcome} clock={state.clock_review_state})"
        )

    if decision == CLOCK_APPROVED:
        # The frozen DTO allows approved_duration_ms >= 0, so an approved
        # zero-millisecond duration must be accepted and stay distinct from
        # "no approved duration" on the leaderboard.
        if approved_duration_ms is None or approved_duration_ms < 0:
            raise TransitionNotAllowed("approved_duration_ms must be non-negative")
        return replace(
            state,
            clock_review_state=CLOCK_APPROVED,
            approved_duration_ms=approved_duration_ms,
            clock_review_note=note,
            clock_reviewed_by=reviewed_by,
            phase=SUBMITTED if state.appeal_state == APPEAL_NONE else CLOSED,
        )

    if decision == CLOCK_REJECTED:
        if not note or not note.strip():
            raise TransitionNotAllowed("clock rejection requires a note")
        return replace(
            state,
            clock_review_state=CLOCK_REJECTED,
            outcome=INVALID,
            phase=CLOSED,
            appeal_state=APPEAL_REJECTED,
            clock_review_note=note.strip(),
            clock_reviewed_by=reviewed_by,
        )

    raise TransitionNotAllowed(f"unknown clock review decision: {decision!r}")


def reject_pending_clock_review(state: RunState, note: str) -> RunState:
    """Force-end bulk disposition for a still-pending clock review."""

    if state.clock_review_state != CLOCK_PENDING:
        raise TransitionNotAllowed(f"no pending clock review (clock={state.clock_review_state})")
    if not note or not note.strip():
        raise TransitionNotAllowed("bulk clock rejection requires a note")
    return replace(
        state,
        clock_review_state=CLOCK_REJECTED,
        outcome=INVALID,
        phase=CLOSED,
        appeal_state=APPEAL_REJECTED,
        clock_review_note=note.strip(),
    )


def apply_force_end(state: RunState, *, reason: str | None = None) -> RunState:
    """Disposition for one record during force-end.

    - ``REGISTERED`` / ``RUNNING`` -> ``DNF``;
    - finished but missing uploads -> ``INCOMPLETE_UPLOAD`` keeping the receipt;
    - everything else is left to the explicit per-list confirmations.

    A cancelled registration is already terminal and is never re-dispositioned.
    """

    if is_registration_cancelled(state):
        return state
    if state.phase in (REGISTERED, RUNNING):
        return replace(state, outcome=DNF, phase=CLOSED)

    if (
        state.phase in (FINISHING, SUBMITTED)
        and state.finish_type is not None
        and state.uploaded_count < state.expected_count
    ):
        return replace(
            state,
            outcome=INCOMPLETE_UPLOAD,
            phase=CLOSED,
            incomplete_upload_reason=reason
            or "finish receipt received but not all expected attempts were uploaded",
        )

    return state


def auto_lock(state: RunState) -> RunState:
    """At event end, silence unexpressed appeals (``NONE -> AUTO_LOCKED``).

    Records that still need an explicit disposition are left untouched:
    a pending clock review must be rejected through
    :func:`reject_pending_clock_review`, and unscored / missing-upload records
    must first pass through :func:`apply_force_end`.

    A cancelled registration is a legal terminal record and stays as stored.
    """

    if is_registration_cancelled(state):
        return state
    if state.appeal_state != APPEAL_NONE:
        return state
    if state.clock_review_state == CLOCK_PENDING:
        return state
    if state.outcome is None:
        return state
    return replace(state, appeal_state=APPEAL_AUTO_LOCKED, phase=CLOSED)


def effective_duration_ms(approved_duration_ms: int | None, duration_ms: int | None) -> int | None:
    return approved_duration_ms if approved_duration_ms is not None else duration_ms


@dataclass(frozen=True)
class LeaderboardCandidate:
    run_id: int
    outcome: str | None
    clock_review_state: str = CLOCK_NONE
    duration_ms: int | None = None
    approved_duration_ms: int | None = None
    bib: str = ""


@dataclass(frozen=True)
class LeaderboardRow:
    rank: int
    run_id: int
    effective_duration_ms: int
    tied: bool
    bib: str = ""


def is_rankable(candidate: LeaderboardCandidate) -> bool:
    """Only VALID results without a pending/rejected clock review are ranked."""

    return (
        candidate.outcome == VALID
        and candidate.clock_review_state in (CLOCK_NONE, CLOCK_APPROVED)
        and effective_duration_ms(candidate.approved_duration_ms, candidate.duration_ms) is not None
    )


def rank_leaderboard(candidates: Iterable[LeaderboardCandidate]) -> tuple[LeaderboardRow, ...]:
    """Filter, order and rank; equal times share a rank (1, 1, 3)."""

    scored: list[tuple[int, LeaderboardCandidate]] = []
    for candidate in candidates:
        if not is_rankable(candidate):
            continue
        duration = effective_duration_ms(candidate.approved_duration_ms, candidate.duration_ms)
        assert duration is not None  # guarded by is_rankable
        scored.append((duration, candidate))

    scored.sort(key=lambda item: (item[0], item[1].bib, item[1].run_id))

    rows: list[LeaderboardRow] = []
    index = 0
    while index < len(scored):
        duration = scored[index][0]
        group_end = index + 1
        while group_end < len(scored) and scored[group_end][0] == duration:
            group_end += 1

        tied = group_end - index > 1
        rank = index + 1
        for position in range(index, group_end):
            candidate = scored[position][1]
            rows.append(
                LeaderboardRow(
                    rank=rank,
                    run_id=candidate.run_id,
                    effective_duration_ms=duration,
                    tied=tied,
                    bib=candidate.bib,
                )
            )
        index = group_end
    return tuple(rows)
