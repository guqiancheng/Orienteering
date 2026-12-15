"""State-machine transitions: confirm, appeal, clock review, force-end, ranking."""

from __future__ import annotations

import pytest

from app.domain.state import (
    ABANDON,
    ABANDONED,
    APPEAL_ACCEPTED,
    APPEAL_APPEALED,
    APPEAL_AUTO_LOCKED,
    APPEAL_CONFIRMED,
    APPEAL_NONE,
    APPEAL_REJECTED,
    CANCEL_REGISTRATION,
    CLOCK_APPROVED,
    CLOCK_NONE,
    CLOCK_PENDING,
    CLOCK_REJECTED,
    INCOMPLETE_UPLOAD,
    SUBMITTED,
    TransitionNotAllowed,
    LeaderboardCandidate,
    RunState,
    apply_clock_review,
    apply_exit,
    apply_force_end,
    auto_lock,
    can_appeal,
    can_confirm,
    confirm_run,
    effective_duration_ms,
    is_registration_cancelled,
    mark_clock_pending_if_needed,
    needs_clock_review,
    rank_leaderboard,
    reject_pending_clock_review,
    resolve_appeal,
    submit_appeal,
)

APPEAL_NONE = "NONE"
VALID = "VALID"
INVALID = "INVALID"
CLOSED = "CLOSED"


def submitted_valid(**overrides: object) -> RunState:
    values: dict[str, object] = {
        "phase": SUBMITTED,
        "outcome": VALID,
        "duration_ms": 60_000,
    }
    values.update(overrides)
    return RunState(**values)  # type: ignore[arg-type]


def test_confirm_is_allowed_only_without_pending_clock_review_or_appeal() -> None:
    state = submitted_valid()
    assert can_confirm(state)
    confirmed = confirm_run(state)
    assert confirmed.phase == CLOSED
    assert confirmed.appeal_state == APPEAL_CONFIRMED
    assert confirmed.outcome == VALID
    assert not can_appeal(confirmed)

    assert not can_confirm(submitted_valid(clock_review_state=CLOCK_PENDING))
    assert not can_confirm(submitted_valid(appeal_state=APPEAL_APPEALED))
    assert not can_confirm(RunState(phase="RUNNING", outcome=VALID))

    with pytest.raises(TransitionNotAllowed):
        confirm_run(submitted_valid(clock_review_state=CLOCK_PENDING))


def test_only_ordinary_invalid_results_can_appeal_once() -> None:
    appealable = RunState(phase=SUBMITTED, outcome=INVALID, duration_ms=30_000)
    assert can_appeal(appealable)
    appealed = submit_appeal(appealable, "  符号拍糊了  ")
    assert appealed.appeal_state == APPEAL_APPEALED
    assert appealed.appeal_reason == "符号拍糊了"

    assert not can_appeal(RunState(phase=SUBMITTED, outcome="ABANDONED"))
    assert not can_appeal(RunState(phase=SUBMITTED, outcome="DNF"))
    assert not can_appeal(submitted_valid())
    assert not can_appeal(RunState(phase="RUNNING", outcome=INVALID))
    assert not can_appeal(
        RunState(phase=SUBMITTED, outcome=INVALID, appeal_state=APPEAL_APPEALED)
    )

    with pytest.raises(TransitionNotAllowed):
        submit_appeal(appealable, "   ")
    with pytest.raises(TransitionNotAllowed):
        submit_appeal(submitted_valid(), "想要申诉")


def test_accept_appeal_turns_invalid_valid_and_closes_without_clock_anomaly() -> None:
    appealed = RunState(phase=SUBMITTED, outcome=INVALID, appeal_state=APPEAL_APPEALED)
    resolved = resolve_appeal(appealed, "ACCEPT", note="管理员核实通过")

    assert resolved.outcome == VALID
    assert resolved.appeal_state == APPEAL_ACCEPTED
    assert resolved.phase == CLOSED
    assert resolved.resolve_note == "管理员核实通过"
    assert not can_confirm(resolved)


def test_accept_appeal_with_clock_anomaly_waits_for_clock_review() -> None:
    appealed = RunState(
        phase=SUBMITTED,
        outcome=INVALID,
        appeal_state=APPEAL_APPEALED,
        clock_anomaly=True,
    )
    resolved = resolve_appeal(appealed, "ACCEPT")

    assert resolved.outcome == VALID
    assert resolved.clock_review_state == CLOCK_PENDING
    assert resolved.phase == SUBMITTED
    assert not can_confirm(resolved)

    reviewed = apply_clock_review(
        resolved,
        CLOCK_APPROVED,
        approved_duration_ms=45_000,
        reviewed_by="admin-1",
    )
    assert reviewed.clock_review_state == CLOCK_APPROVED
    assert reviewed.approved_duration_ms == 45_000
    # Already judged through an appeal -> closes once the clock review ends.
    assert reviewed.phase == CLOSED
    assert reviewed.outcome == VALID


def test_rejecting_an_appeal_is_terminal_and_keeps_the_note() -> None:
    appealed = RunState(phase=SUBMITTED, outcome=INVALID, appeal_state=APPEAL_APPEALED)
    resolved = resolve_appeal(appealed, "REJECT", note="照片显示错点")

    assert resolved.outcome == INVALID
    assert resolved.appeal_state == APPEAL_REJECTED
    assert resolved.phase == CLOSED
    assert resolved.resolve_note == "照片显示错点"
    assert not can_appeal(resolved)

    with pytest.raises(TransitionNotAllowed):
        resolve_appeal(appealed, "MAYBE")
    with pytest.raises(TransitionNotAllowed):
        resolve_appeal(submitted_valid(), "ACCEPT")


def test_valid_clock_anomaly_automatically_enters_pending_review() -> None:
    state = submitted_valid(clock_anomaly=True)
    assert needs_clock_review(state)
    pending = mark_clock_pending_if_needed(state)
    assert pending.clock_review_state == CLOCK_PENDING
    assert not can_confirm(pending)

    assert not needs_clock_review(submitted_valid())
    assert not needs_clock_review(pending)
    assert mark_clock_pending_if_needed(pending) is pending


def test_clock_approval_keeps_valid_and_allows_player_confirmation() -> None:
    pending = submitted_valid(clock_anomaly=True, clock_review_state=CLOCK_PENDING)
    approved = apply_clock_review(
        pending,
        CLOCK_APPROVED,
        approved_duration_ms=88_000,
        note="核时通过",
        reviewed_by="admin-7",
    )

    assert approved.outcome == VALID
    assert approved.clock_review_state == CLOCK_APPROVED
    assert approved.approved_duration_ms == 88_000
    assert approved.clock_reviewed_by == "admin-7"
    assert approved.phase == SUBMITTED
    assert can_confirm(approved)

    closed = confirm_run(approved)
    assert closed.phase == CLOSED
    assert closed.appeal_state == APPEAL_CONFIRMED


def test_clock_rejection_is_a_final_invalid_verdict() -> None:
    pending = submitted_valid(clock_anomaly=True, clock_review_state=CLOCK_PENDING)
    rejected = apply_clock_review(pending, CLOCK_REJECTED, note="跨周期无法核实")

    assert rejected.clock_review_state == CLOCK_REJECTED
    assert rejected.outcome == INVALID
    assert rejected.phase == CLOSED
    assert rejected.appeal_state == APPEAL_REJECTED
    assert rejected.clock_review_note == "跨周期无法核实"
    assert not can_appeal(rejected)
    assert not can_confirm(rejected)


def test_clock_review_inputs_are_validated() -> None:
    pending = submitted_valid(clock_anomaly=True, clock_review_state=CLOCK_PENDING)

    with pytest.raises(TransitionNotAllowed):
        apply_clock_review(submitted_valid(), CLOCK_APPROVED, approved_duration_ms=1)
    with pytest.raises(TransitionNotAllowed):
        apply_clock_review(pending, CLOCK_APPROVED, approved_duration_ms=None)
    with pytest.raises(TransitionNotAllowed):
        apply_clock_review(pending, CLOCK_APPROVED, approved_duration_ms=-1)
    with pytest.raises(TransitionNotAllowed):
        apply_clock_review(pending, CLOCK_REJECTED, note="  ")
    with pytest.raises(TransitionNotAllowed):
        apply_clock_review(pending, "PENDING")

    # The frozen DTO uses ge=0, so a zero-millisecond approval is valid.
    zero = apply_clock_review(pending, CLOCK_APPROVED, approved_duration_ms=0)
    assert zero.clock_review_state == CLOCK_APPROVED
    assert zero.approved_duration_ms == 0
    assert zero.outcome == VALID


def test_zero_approved_duration_is_ranked_instead_of_falling_back() -> None:
    zero = apply_clock_review(
        submitted_valid(clock_anomaly=True, clock_review_state=CLOCK_PENDING),
        CLOCK_APPROVED,
        approved_duration_ms=0,
    )
    assert zero.approved_duration_ms == 0
    assert effective_duration_ms(zero.approved_duration_ms, zero.duration_ms) == 0

    rows = rank_leaderboard(
        [
            LeaderboardCandidate(
                1,
                VALID,
                CLOCK_APPROVED,
                duration_ms=60_000,
                approved_duration_ms=0,
                bib="a",
            ),
            LeaderboardCandidate(2, VALID, CLOCK_NONE, duration_ms=5_000, bib="b"),
        ]
    )
    assert [row.run_id for row in rows] == [1, 2]
    assert rows[0].effective_duration_ms == 0
    assert rows[0].rank == 1


def test_force_end_distinguishes_dnf_from_incomplete_upload() -> None:
    assert apply_force_end(RunState(phase="REGISTERED")).outcome == "DNF"
    assert apply_force_end(RunState(phase="RUNNING")).outcome == "DNF"
    assert apply_force_end(RunState(phase="REGISTERED")).phase == CLOSED

    finished_but_missing = RunState(
        phase="FINISHING",
        finish_type="FINISHED",
        expected_count=3,
        uploaded_count=1,
        upload_state="FINISHING",
    )
    incomplete = apply_force_end(finished_but_missing)
    assert incomplete.outcome == INCOMPLETE_UPLOAD
    assert incomplete.phase == CLOSED
    assert incomplete.finish_type == "FINISHED"
    assert incomplete.expected_count == 3
    assert incomplete.incomplete_upload_reason

    explicit = apply_force_end(finished_but_missing, reason="选手手机损坏")
    assert explicit.incomplete_upload_reason == "选手手机损坏"

    complete = RunState(
        phase=SUBMITTED,
        finish_type="FINISHED",
        expected_count=2,
        uploaded_count=2,
        upload_state="READY",
    )
    assert apply_force_end(complete) == complete

    abandoned = RunState(
        phase=SUBMITTED,
        outcome="ABANDONED",
        finish_type="ABANDONED",
        expected_count=0,
        uploaded_count=0,
    )
    assert apply_force_end(abandoned) == abandoned


def test_unexpressed_appeals_are_auto_locked_at_event_end() -> None:
    locked = auto_lock(RunState(phase=SUBMITTED, outcome=VALID))
    assert locked.appeal_state == APPEAL_AUTO_LOCKED
    assert locked.phase == CLOSED

    appealed = RunState(phase=SUBMITTED, outcome=INVALID, appeal_state=APPEAL_APPEALED)
    assert auto_lock(appealed) == appealed
    confirmed = RunState(phase=CLOSED, outcome=VALID, appeal_state=APPEAL_CONFIRMED)
    assert auto_lock(confirmed) == confirmed

    # A pending clock review still needs its explicit reject transition.
    pending = submitted_valid(clock_anomaly=True, clock_review_state=CLOCK_PENDING)
    assert auto_lock(pending) == pending

    # Unscored or missing-upload records must be dispositioned by force-end
    # before an appeal can be auto-locked.
    missing_upload = RunState(
        phase="FINISHING",
        finish_type="FINISHED",
        expected_count=2,
        uploaded_count=1,
        upload_state="FINISHING",
    )
    assert auto_lock(missing_upload) == missing_upload
    assert auto_lock(RunState(phase="RUNNING")) == RunState(phase="RUNNING")

    # Once force-end writes the outcome, the same record can be auto-locked.
    locked = auto_lock(apply_force_end(missing_upload))
    assert locked.outcome == INCOMPLETE_UPLOAD
    assert locked.appeal_state == APPEAL_AUTO_LOCKED
    assert locked.phase == CLOSED


def test_bulk_rejection_of_pending_clock_reviews_matches_the_state_diagram() -> None:
    pending = submitted_valid(clock_anomaly=True, clock_review_state=CLOCK_PENDING)
    rejected = reject_pending_clock_review(pending, "关赛统一驳回")

    assert rejected.clock_review_state == CLOCK_REJECTED
    assert rejected.outcome == INVALID
    assert rejected.phase == CLOSED
    assert rejected.appeal_state == APPEAL_REJECTED
    assert rejected.clock_review_note == "关赛统一驳回"

    with pytest.raises(TransitionNotAllowed):
        reject_pending_clock_review(submitted_valid(), "没有待核时")
    with pytest.raises(TransitionNotAllowed):
        reject_pending_clock_review(pending, "")


def test_approved_duration_overrides_the_raw_duration() -> None:
    assert effective_duration_ms(None, 5_000) == 5_000
    assert effective_duration_ms(4_500, 5_000) == 4_500


def test_leaderboard_filters_unrankable_runs_and_ranks_ties() -> None:
    rows = rank_leaderboard(
        [
            LeaderboardCandidate(1, VALID, CLOCK_NONE, duration_ms=5_000, bib="b"),
            LeaderboardCandidate(
                2,
                VALID,
                CLOCK_APPROVED,
                duration_ms=6_000,
                approved_duration_ms=4_000,
                bib="a",
            ),
            LeaderboardCandidate(3, VALID, CLOCK_NONE, duration_ms=5_000, bib="a"),
            LeaderboardCandidate(4, VALID, CLOCK_PENDING, duration_ms=3_000, bib="c"),
            LeaderboardCandidate(5, INVALID, CLOCK_NONE, duration_ms=1_000, bib="d"),
            LeaderboardCandidate(6, VALID, CLOCK_REJECTED, duration_ms=2_000, bib="e"),
            LeaderboardCandidate(7, VALID, CLOCK_NONE, duration_ms=None, bib="f"),
        ]
    )

    assert [row.run_id for row in rows] == [2, 3, 1]
    assert [row.effective_duration_ms for row in rows] == [4_000, 5_000, 5_000]
    assert [row.rank for row in rows] == [1, 2, 2]
    assert [row.tied for row in rows] == [False, True, True]
    assert [row.bib for row in rows] == ["a", "a", "b"]


def test_leaderboard_all_tied_runs_share_rank_one_in_stable_order() -> None:
    rows = rank_leaderboard(
        [
            LeaderboardCandidate(
                run_id,
                VALID,
                CLOCK_NONE,
                duration_ms=6_000,
                bib=f"{run_id:02d}",
            )
            for run_id in range(1, 51)
        ]
    )

    assert len(rows) == 50
    assert {row.rank for row in rows} == {1}
    assert all(row.tied for row in rows)
    assert [row.run_id for row in rows] == list(range(1, 51))


def test_approved_clock_review_without_any_duration_is_not_rankable() -> None:
    rows = rank_leaderboard(
        [
            LeaderboardCandidate(1, VALID, CLOCK_APPROVED, duration_ms=None),
            LeaderboardCandidate(2, VALID, CLOCK_APPROVED, approved_duration_ms=7_000),
        ]
    )
    assert [row.run_id for row in rows] == [2]


def test_exit_cancels_only_an_unstarted_registration() -> None:
    registered = RunState(phase="REGISTERED")
    cancelled, changed = apply_exit(
        registered, CANCEL_REGISTRATION, now=123, started_boot_id=None
    )
    assert changed
    assert (cancelled.phase, cancelled.outcome, cancelled.finish_type) == ("CLOSED", None, None)
    assert cancelled.registration_cancelled_at == 123
    assert cancelled.upload_state == "NONE"
    assert is_registration_cancelled(cancelled)

    # A late start report prevents a downgrade to a waiting-list cancellation.
    started_but_unreported = registered
    unchanged, changed = apply_exit(
        started_but_unreported, CANCEL_REGISTRATION, now=123, started_boot_id="boot-1"
    )
    assert not changed and unchanged == registered

    running = RunState(phase="RUNNING")
    unchanged, changed = apply_exit(
        running, CANCEL_REGISTRATION, now=123, started_boot_id="boot-1"
    )
    assert not changed and unchanged == running

    # Replaying on a terminal record is a no-op for both intents.
    closed, changed = apply_exit(
        cancelled, CANCEL_REGISTRATION, now=456, started_boot_id=None
    )
    assert not changed and closed == cancelled
    closed, changed = apply_exit(closed, ABANDON, now=456, started_boot_id=None)
    assert not changed and closed == cancelled


def test_exit_abandon_closes_active_phases_and_keeps_submitted_results() -> None:
    for phase in ("REGISTERED", "RUNNING", "FINISHING"):
        state = RunState(
            phase=phase,
            upload_state="VERIFYING" if phase == "FINISHING" else "NONE",
            finish_type="FINISHED" if phase == "FINISHING" else None,
        )
        abandoned, changed = apply_exit(state, ABANDON, now=789, started_boot_id=None)
        assert changed
        assert (abandoned.phase, abandoned.outcome, abandoned.finish_type) == (
            "CLOSED", ABANDONED, ABANDONED,
        )
        assert abandoned.upload_state == "READY"
        assert abandoned.registration_cancelled_at is None

    submitted = submitted_valid()
    unchanged, changed = apply_exit(submitted, ABANDON, now=789, started_boot_id="boot-1")
    assert not changed and unchanged == submitted

    confirmed = RunState(
        phase="CLOSED", outcome=VALID, appeal_state=APPEAL_CONFIRMED, duration_ms=50_000
    )
    unchanged, changed = apply_exit(confirmed, ABANDON, now=789, started_boot_id="boot-1")
    assert not changed and unchanged == confirmed


def test_end_transitions_skip_waiting_list_cancellations() -> None:
    cancelled = RunState(
        phase="CLOSED",
        outcome=None,
        registration_cancelled_at=1_700_000_000_000,
        appeal_state=APPEAL_NONE,
    )
    assert apply_force_end(cancelled) == cancelled
    assert auto_lock(cancelled) == cancelled
    assert is_registration_cancelled(cancelled)

    with pytest.raises(TransitionNotAllowed):
        apply_exit(RunState(phase="REGISTERED"), "SOMETHING_ELSE", now=1, started_boot_id=None)
