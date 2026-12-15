"""Complex scoring scenarios: greedy chain, re-shoots, boots and monotonic time."""

from __future__ import annotations

import pytest

from app.domain.scoring import (
    ABANDONED,
    FINISHED,
    Attempt,
    ClockPoint,
    score_run,
)

START = ClockPoint("boot-a", 1_000)
FINISH = ClockPoint("boot-a", 100_000)


def attempt(
    attempt_id: str,
    seq: int,
    attempt_seq: int,
    elapsed: int,
    *,
    gps: bool = False,
    ocr: bool = False,
    boot: str = "boot-a",
    wall: int | None = None,
) -> Attempt:
    return Attempt(
        attempt_id=attempt_id,
        seq=seq,
        attempt_seq=attempt_seq,
        captured_boot_id=boot,
        captured_elapsed_ms=elapsed,
        gps_pass=gps,
        ocr_pass=ocr,
        captured_at_device=wall,
    )


def test_gps_pass_skips_ocr_and_yields_valid_duration() -> None:
    result = score_run(
        n=2,
        started=START,
        finished=FINISH,
        attempts=[attempt("a1", 1, 1, 5_000, gps=True), attempt("a2", 2, 2, 30_000, gps=True)],
    )

    assert result.outcome == "VALID"
    assert result.valid
    assert result.duration_ms == 99_000
    assert result.clock_anomaly is False
    assert result.adopted_attempt_ids == ("a1", "a2")


def test_gps_drift_with_ocr_pass_still_counts() -> None:
    result = score_run(
        n=1,
        started=START,
        finished=FINISH,
        attempts=[attempt("a1", 1, 1, 5_000, gps=False, ocr=True)],
    )

    assert result.valid
    assert result.duration_ms == 99_000
    assert result.control(1).adopted is not None


def test_both_gps_and_ocr_failure_is_invalid() -> None:
    result = score_run(
        n=1,
        started=START,
        finished=FINISH,
        attempts=[attempt("a1", 1, 1, 5_000), attempt("a2", 1, 2, 6_000)],
    )

    control = result.control(1)
    assert result.outcome == "INVALID"
    assert control.passed is False
    assert control.failure_reason == "NOT_PASSED"
    assert control.adopted is None
    assert control.latest is not None and control.latest.attempt_id == "a2"


def test_missing_control_is_reported_separately() -> None:
    result = score_run(
        n=3,
        started=START,
        finished=FINISH,
        attempts=[attempt("a1", 1, 1, 5_000, gps=True), attempt("a3", 3, 2, 7_000, gps=True)],
    )

    assert result.outcome == "INVALID"
    assert result.control(1).passed
    assert result.control(2).failure_reason == "MISSING"
    assert result.control(3).passed


def test_one_three_two_remains_invalid_even_after_reshooting_two() -> None:
    result = score_run(
        n=3,
        started=START,
        finished=FINISH,
        attempts=[
            attempt("seq1", 1, 1, 5_000, gps=True),
            attempt("seq3_first", 3, 2, 9_000, gps=True),
            attempt("seq2_first", 2, 3, 10_000, gps=True),
            attempt("seq2_reshot", 2, 4, 12_000, gps=True),
        ],
    )

    assert result.outcome == "INVALID"
    assert result.control(1).passed
    # The greedy chain adopts the first passing seq-2 attempt (attempt 3).
    assert result.control(2).adopted is not None
    assert result.control(2).adopted.attempt_id == "seq2_first"
    assert result.control(2).latest is not None
    assert result.control(2).latest.attempt_id == "seq2_reshot"
    # Attempt 2 (seq 3) is older than the adopted seq-2 attempt, so the chain
    # cannot be repaired by re-shooting seq 2 afterwards.
    assert result.control(3).failure_reason == "OUT_OF_ORDER"
    assert result.control(3).adopted is None


def test_reshooting_an_earlier_control_keeps_the_original_valid_chain() -> None:
    result = score_run(
        n=3,
        started=START,
        finished=FINISH,
        attempts=[
            attempt("s1", 1, 1, 5_000, gps=True),
            attempt("s2", 2, 2, 8_000, gps=True),
            attempt("s3", 3, 3, 11_000, gps=True),
            attempt("s2_reshot", 2, 4, 14_000, gps=True),
        ],
    )

    assert result.outcome == "VALID"
    assert result.duration_ms == 99_000
    assert result.control(2).adopted is not None
    assert result.control(2).adopted.attempt_id == "s2"
    assert result.control(2).latest is not None
    assert result.control(2).latest.attempt_id == "s2_reshot"


def test_failed_reshoot_does_not_replace_the_passing_attempt() -> None:
    result = score_run(
        n=1,
        started=START,
        finished=FINISH,
        attempts=[attempt("s1", 1, 1, 5_000, gps=True), attempt("s1_retry", 1, 2, 6_000)],
    )

    assert result.outcome == "VALID"
    assert result.control(1).adopted is not None
    assert result.control(1).adopted.attempt_id == "s1"
    assert result.control(1).latest is not None
    assert result.control(1).latest.attempt_id == "s1_retry"


def test_wall_clock_jumps_do_not_affect_monotonic_timing() -> None:
    result = score_run(
        n=2,
        started=START,
        finished=FINISH,
        attempts=[
            attempt("a1", 1, 1, 5_000, gps=True, wall=100),
            attempt("a2", 2, 2, 30_000, gps=True, wall=9_999_999),
        ],
    )

    assert result.valid
    assert result.clock_anomaly is False
    assert result.duration_ms == 99_000


def test_cross_boot_attempts_stay_valid_but_wait_for_clock_review() -> None:
    started = ClockPoint("boot-a", 1_000)
    finished = ClockPoint("boot-b", 50_000)
    result = score_run(
        n=2,
        started=started,
        finished=finished,
        attempts=[
            attempt("a1", 1, 1, 2_000, gps=True, boot="boot-b"),
            attempt("a2", 2, 2, 3_000, gps=True, boot="boot-b"),
        ],
    )

    assert result.outcome == "VALID"
    assert result.clock_anomaly is True
    assert result.duration_ms is None


def test_single_cross_boot_attempt_flags_the_whole_run() -> None:
    result = score_run(
        n=2,
        started=START,
        finished=FINISH,
        attempts=[
            attempt("a1", 1, 1, 5_000, gps=True, boot="boot-b"),
            attempt("a2", 2, 2, 6_000, gps=True),
        ],
    )

    assert result.valid
    assert result.clock_anomaly is True
    assert result.duration_ms is None


def test_cross_boot_bridge_cannot_hide_same_boot_reversal() -> None:
    started = ClockPoint("boot-a", 1_000)
    finished = ClockPoint("boot-a", 9_000)
    result = score_run(
        n=3,
        started=started,
        finished=finished,
        attempts=[
            attempt("s1", 1, 1, 5_000, gps=True),
            # A different boot in the middle must not reset the monotonic
            # history of boot-a.
            attempt("s2_on_b", 2, 2, 2_000, gps=True, boot="boot-b"),
            attempt("s3_too_early", 3, 3, 4_000, gps=True),
        ],
    )

    assert result.outcome == "INVALID"
    assert result.clock_anomaly is True
    assert result.duration_ms is None
    assert result.control(1).passed
    assert result.control(2).passed
    assert result.control(2).adopted is not None
    assert result.control(2).adopted.attempt_id == "s2_on_b"
    assert result.control(3).failure_reason == "OUT_OF_ORDER"
    assert result.control(3).adopted is None


def test_cross_boot_bridge_accepts_a_later_reshoot_of_the_reversed_control() -> None:
    started = ClockPoint("boot-a", 1_000)
    finished = ClockPoint("boot-a", 9_000)
    result = score_run(
        n=3,
        started=started,
        finished=finished,
        attempts=[
            attempt("s1", 1, 1, 5_000, gps=True),
            attempt("s2_on_b", 2, 2, 2_000, gps=True, boot="boot-b"),
            attempt("s3_too_early", 3, 3, 4_000, gps=True),
            attempt("s3_reshot", 3, 4, 6_000, gps=True),
        ],
    )

    assert result.outcome == "VALID"
    assert result.clock_anomaly is True
    assert result.duration_ms is None
    assert result.control(3).adopted is not None
    assert result.control(3).adopted.attempt_id == "s3_reshot"
    assert result.control(3).latest is not None
    assert result.control(3).latest.attempt_id == "s3_reshot"


def test_attempt_before_start_is_not_adopted_and_flags_anomaly() -> None:
    result = score_run(
        n=1,
        started=START,
        finished=FINISH,
        attempts=[attempt("early", 1, 1, 500, gps=True)],
    )

    assert result.outcome == "INVALID"
    assert result.clock_anomaly is True
    assert result.duration_ms is None
    assert result.control(1).failure_reason == "NOT_PASSED"


def test_decreasing_monotonic_readings_are_out_of_order() -> None:
    result = score_run(
        n=2,
        started=START,
        finished=FINISH,
        attempts=[
            attempt("a1", 1, 1, 5_000, gps=True),
            attempt("a2", 2, 2, 4_000, gps=True),
        ],
    )

    assert result.outcome == "INVALID"
    assert result.clock_anomaly is True
    assert result.duration_ms is None
    assert result.control(1).passed
    assert result.control(2).failure_reason == "OUT_OF_ORDER"


def test_window_boundaries_are_inclusive() -> None:
    started = ClockPoint("boot-a", 1_000)
    finished = ClockPoint("boot-a", 50_000)
    result = score_run(
        n=2,
        started=started,
        finished=finished,
        attempts=[
            attempt("a1", 1, 1, 1_000, gps=True),
            attempt("a2", 2, 2, 50_000, gps=True),
        ],
    )

    assert result.valid
    assert result.duration_ms == 49_000
    assert result.clock_anomaly is False


def test_abandoned_run_has_no_duration_or_ranking_data() -> None:
    result = score_run(
        n=2,
        started=START,
        finished=FINISH,
        attempts=[attempt("a1", 1, 1, 5_000, gps=True)],
        finish_type=ABANDONED,
    )

    assert result.outcome == "ABANDONED"
    assert result.valid is False
    assert result.duration_ms is None
    assert result.controls == ()


def test_scoring_inputs_are_validated() -> None:
    with pytest.raises(ValueError):
        score_run(n=0, started=START, finished=FINISH, attempts=[])
    with pytest.raises(ValueError):
        score_run(
            n=1,
            started=START,
            finished=FINISH,
            attempts=[attempt("bad", 2, 1, 5_000, gps=True)],
        )
    with pytest.raises(ValueError, match="duplicate attempt_seq"):
        score_run(
            n=2,
            started=START,
            finished=FINISH,
            attempts=[
                attempt("a1", 1, 1, 5_000, gps=True),
                attempt("a2", 2, 1, 6_000, gps=True),
            ],
        )
    with pytest.raises(ValueError):
        score_run(n=1, started=START, finished=FINISH, attempts=[], finish_type="OTHER")


def test_finished_with_n_controls_is_required_for_validity() -> None:
    result = score_run(n=1, started=START, finished=FINISH, attempts=[], finish_type=FINISHED)
    assert result.outcome == "INVALID"
    assert result.control(1).failure_reason == "MISSING"


@pytest.mark.parametrize("rule,valid", [("LEGACY", False), ("RETAKE_V2", True)])
def test_retake_evidence_does_not_move_first_visit(rule, valid):
    attempts = [attempt(str(i), i, i, i * 2000, gps=i != 3) for i in range(1, 5)]
    attempts += [attempt("retake3", 3, 5, 11000, ocr=True), attempt("5", 5, 6, 13000, gps=True)]
    result = score_run(n=5, started=START, finished=FINISH, attempts=attempts, rule_version=rule)
    assert result.valid is valid
    if valid:
        assert result.control(3).first.attempt_id == "3"
        assert result.control(3).adopted.attempt_id == "retake3"
        assert result.control(4).adopted.attempt_id == "4"
        assert result.duration_ms == 99000


@pytest.mark.parametrize("sequence", [[1, 3, 2, 2], [1, 3, 2, 3], [1, 3]])
def test_v2_cannot_repair_skipped_first_visits(sequence):
    result = score_run(n=3, started=START, finished=FINISH, rule_version="RETAKE_V2",
        attempts=[attempt(str(i), seq, i, i * 2000, gps=True) for i, seq in enumerate(sequence, 1)])
    assert not result.valid


@pytest.mark.parametrize("gps,ocr,valid", [(True, False, True), (False, True, True), (False, False, False)])
def test_v2_either_evidence_passes(gps, ocr, valid):
    result = score_run(n=1, started=START, finished=FINISH, rule_version="RETAKE_V2",
        attempts=[attempt("a", 1, 1, 2000, gps=gps, ocr=ocr)])
    assert result.valid is valid


def test_v2_retake_after_stop_is_not_adopted():
    result = score_run(n=1, started=START, finished=FINISH, rule_version="RETAKE_V2",
        attempts=[attempt("first", 1, 1, 2000), attempt("late", 1, 2, 100001, gps=True)])
    assert not result.valid
    assert result.control(1).failure_reason == "NOT_PASSED"
    assert result.clock_anomaly


def test_v2_cross_boot_and_monotonic_checks_remain():
    result = score_run(n=2, started=START, finished=FINISH, rule_version="RETAKE_V2",
        attempts=[attempt("1", 1, 1, 2000, gps=True), attempt("2", 2, 2, 10, boot="boot-b", ocr=True)])
    assert result.valid and result.clock_anomaly and result.duration_ms is None
    backwards = score_run(n=2, started=START, finished=FINISH, rule_version="RETAKE_V2",
        attempts=[attempt("1", 1, 1, 3000, gps=True), attempt("2", 2, 2, 2000, gps=True)])
    assert not backwards.valid and backwards.clock_anomaly
