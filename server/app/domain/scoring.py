"""Pure run scoring: frozen event rules plus per-boot monotonic clock checks.

Key rules (TECH_PLAN sections 4.4 and 3.2):

- LEGACY retains the original greedy passing chain described below;
- RETAKE_V2 fixes visit order with first confirmations, then independently
  adopts each point's earliest passing evidence without moving other points;

- every attempt is kept; the chain runs over controls ``1..n``;
- for each control adopt the *earliest* passing attempt whose ``attempt_seq`` is
  strictly after the previously adopted attempt (so taking a later control
  first cannot be repaired by shooting that control later -- 1 -> 3 -> 2 stays
  invalid even after re-shooting 2);
- re-shooting an earlier control does not invalidate an already valid chain:
  the original attempt is still adopted, the re-shoot is only the "latest";
- an attempt passes when GPS or OCR passes;
- when start, the attempt and finish share one ``boot_id`` the monotonic
  readings must satisfy ``started <= captured <= finished``; attempts from a
  different boot are still ordered by ``attempt_seq`` but the run is flagged
  ``clock_anomaly`` and the duration is left for manual clock review;
- within one boot, every adopted reading must not go backwards relative to any
  earlier adopted reading from that same boot -- not merely the immediately
  preceding control.  Boots are never compared to each other in milliseconds;
- wall-clock fields are display-only and never affect the result.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass

MISSING = "MISSING"
NOT_PASSED = "NOT_PASSED"
OUT_OF_ORDER = "OUT_OF_ORDER"

FINISHED = "FINISHED"
ABANDONED = "ABANDONED"


@dataclass(frozen=True)
class ClockPoint:
    """A device clock reading: boot identifier plus monotonic milliseconds."""

    boot_id: str
    elapsed_ms: int


@dataclass(frozen=True)
class Attempt:
    """One captured punch attempt (a superset of the fields scoring needs)."""

    attempt_id: str
    seq: int
    attempt_seq: int
    captured_boot_id: str
    captured_elapsed_ms: int
    gps_pass: bool = False
    ocr_pass: bool = False
    captured_at_device: int | None = None

    @property
    def passed(self) -> bool:
        return self.gps_pass or self.ocr_pass


@dataclass(frozen=True)
class ControlScore:
    seq: int
    passed: bool
    failure_reason: str | None
    adopted: Attempt | None
    latest: Attempt | None
    first: Attempt | None = None


@dataclass(frozen=True)
class ScoreResult:
    outcome: str
    duration_ms: int | None
    clock_anomaly: bool
    controls: tuple[ControlScore, ...]

    @property
    def valid(self) -> bool:
        return self.outcome == "VALID"

    @property
    def adopted_attempt_ids(self) -> tuple[str, ...]:
        return tuple(control.adopted.attempt_id for control in self.controls if control.adopted)

    def control(self, seq: int) -> ControlScore:
        for control in self.controls:
            if control.seq == seq:
                return control
        raise KeyError(seq)


def score_run(
    *,
    n: int,
    started: ClockPoint,
    finished: ClockPoint,
    attempts: Sequence[Attempt],
    finish_type: str = FINISHED,
    rule_version: str = "LEGACY",
) -> ScoreResult:
    """Score one run from its frozen finish receipt and uploaded attempts."""

    if rule_version not in ("LEGACY", "RETAKE_V2"):
        raise ValueError(f"Unknown rule version: {rule_version!r}")
    if isinstance(n, bool) or not isinstance(n, int) or n < 1:
        raise ValueError(f"n must be a positive int, got {n!r}")
    if finish_type not in (FINISHED, ABANDONED):
        raise ValueError(f"finish_type must be FINISHED or ABANDONED, got {finish_type!r}")

    by_seq: dict[int, list[Attempt]] = defaultdict(list)
    seen_attempt_seqs: set[int] = set()
    for attempt in attempts:
        if not 1 <= attempt.seq <= n:
            raise ValueError(f"attempt {attempt.attempt_id!r} has seq {attempt.seq} outside 1..{n}")
        if attempt.attempt_seq < 1:
            raise ValueError(f"attempt {attempt.attempt_id!r} has non-positive attempt_seq")
        if attempt.attempt_seq in seen_attempt_seqs:
            raise ValueError(f"duplicate attempt_seq {attempt.attempt_seq}")
        seen_attempt_seqs.add(attempt.attempt_seq)
        by_seq[attempt.seq].append(attempt)

    for entries in by_seq.values():
        entries.sort(key=lambda item: item.attempt_seq)

    if finish_type == ABANDONED:
        # Abandoned runs never carry a duration or enter the ranking.
        return ScoreResult(outcome="ABANDONED", duration_ms=None, clock_anomaly=False, controls=())

    duration_ms, clock_anomaly = _evaluate_clock(started, finished, attempts)

    if rule_version == "RETAKE_V2":
        return _score_retake_v2(n, started, finished, by_seq, duration_ms, clock_anomaly)

    adopted_seq = 0
    last_adopted_elapsed_by_boot: dict[str, int] = {}
    controls: list[ControlScore] = []

    for seq in range(1, n + 1):
        candidates = by_seq.get(seq, [])
        latest = candidates[-1] if candidates else None
        adopted: Attempt | None = None

        for candidate in candidates:
            if candidate.attempt_seq <= adopted_seq:
                continue
            if not candidate.passed or not _time_eligible(candidate, started, finished):
                continue
            last_elapsed = last_adopted_elapsed_by_boot.get(candidate.captured_boot_id)
            if last_elapsed is not None and candidate.captured_elapsed_ms < last_elapsed:
                continue
            adopted = candidate
            break

        if adopted is not None:
            adopted_seq = adopted.attempt_seq
            last_adopted_elapsed_by_boot[adopted.captured_boot_id] = adopted.captured_elapsed_ms
            controls.append(ControlScore(seq, True, None, adopted, latest))
            continue

        if not candidates:
            reason = MISSING
        elif not any(candidate.passed and _time_eligible(candidate, started, finished) for candidate in candidates):
            reason = NOT_PASSED
        else:
            reason = OUT_OF_ORDER
        controls.append(ControlScore(seq, False, reason, None, latest))

    outcome = "VALID" if all(control.passed for control in controls) else "INVALID"
    if clock_anomaly:
        duration_ms = None
    return ScoreResult(
        outcome=outcome,
        duration_ms=duration_ms,
        clock_anomaly=clock_anomaly,
        controls=tuple(controls),
    )


def _score_retake_v2(
    n: int,
    started: ClockPoint,
    finished: ClockPoint,
    by_seq: dict[int, list[Attempt]],
    duration_ms: int | None,
    clock_anomaly: bool,
) -> ScoreResult:
    """First confirmations fix visit order; evidence can pass on a later retake.

    A missing or out-of-order first visit cannot be repaired by retaking it.
    Later evidence never moves another control's visit or adopted attempt.
    """
    previous_seq = 0
    first_elapsed_by_boot: dict[str, int] = {}
    controls: list[ControlScore] = []
    for seq in range(1, n + 1):
        candidates = by_seq.get(seq, [])
        first = candidates[0] if candidates else None
        latest = candidates[-1] if candidates else None
        evidence = next((a for a in candidates if a.passed and _time_eligible(a, started, finished)), None)
        reason = None
        if first is None:
            reason = MISSING
        else:
            last_elapsed = first_elapsed_by_boot.get(first.captured_boot_id)
            if (first.attempt_seq <= previous_seq
                    or not _time_eligible(first, started, finished)
                    or (last_elapsed is not None and first.captured_elapsed_ms < last_elapsed)):
                reason = OUT_OF_ORDER
            elif evidence is None:
                reason = NOT_PASSED
            previous_seq = max(previous_seq, first.attempt_seq)
            first_elapsed_by_boot[first.captured_boot_id] = max(
                first_elapsed_by_boot.get(first.captured_boot_id, first.captured_elapsed_ms),
                first.captured_elapsed_ms,
            )
        controls.append(ControlScore(seq, reason is None, reason, evidence if reason is None else None, latest, first))
    return ScoreResult(
        outcome="VALID" if all(c.passed for c in controls) else "INVALID",
        duration_ms=None if clock_anomaly else duration_ms,
        clock_anomaly=clock_anomaly,
        controls=tuple(controls),
    )


def _time_eligible(attempt: Attempt, started: ClockPoint, finished: ClockPoint) -> bool:
    """Whether the attempt's monotonic reading is inside the run window.

    The check only applies when start, attempt and finish come from the same
    boot; cross-boot attempts are judged by ``attempt_seq`` alone.
    """

    if not (started.boot_id == finished.boot_id == attempt.captured_boot_id):
        return True
    return started.elapsed_ms <= attempt.captured_elapsed_ms <= finished.elapsed_ms


def _evaluate_clock(
    started: ClockPoint,
    finished: ClockPoint,
    attempts: Sequence[Attempt],
) -> tuple[int | None, bool]:
    """Return ``(duration_ms_or_none, clock_anomaly)`` for a finished run."""

    anomaly = False
    duration: int | None = None

    if started.boot_id != finished.boot_id:
        anomaly = True
    elif finished.elapsed_ms < started.elapsed_ms:
        anomaly = True
    else:
        duration = finished.elapsed_ms - started.elapsed_ms

    previous_by_boot: dict[str, int] = {}
    for attempt in sorted(attempts, key=lambda item: item.attempt_seq):
        if attempt.captured_boot_id != started.boot_id:
            anomaly = True
        elif started.boot_id == finished.boot_id and not (
            started.elapsed_ms <= attempt.captured_elapsed_ms <= finished.elapsed_ms
        ):
            anomaly = True

        previous = previous_by_boot.get(attempt.captured_boot_id)
        if previous is not None and attempt.captured_elapsed_ms < previous:
            anomaly = True
        previous_by_boot[attempt.captured_boot_id] = attempt.captured_elapsed_ms

    if anomaly:
        duration = None
    return duration, anomaly
