"""Shared helpers for adopted per-leg run splits parsed from ``result_detail``."""

from __future__ import annotations

from typing import Any

from app.models import Run


def result_detail_controls(detail: object) -> list[dict[str, Any]] | None:
    """Return the control entries of a run's frozen ``result_detail``."""

    if not isinstance(detail, dict):
        return None
    controls = detail.get("controls")
    if not isinstance(controls, list):
        return None
    return [item for item in controls if isinstance(item, dict)]


def run_leg_durations(run: Run, control_count: int) -> dict[int, int] | None:
    """Return adopted per-leg durations (ms) for one chip-timed run.

    ``None`` means the run cannot contribute splits (clock anomaly, missing
    boot markers or result detail). An empty dict means the run was parseable
    but had no complete leg pair. Leg 1 runs from START to control 1 and the
    last leg runs from the final control to FINISH.
    """

    if run.clock_anomaly:
        return None
    if (
        run.started_boot_id is None
        or run.started_elapsed_ms is None
        or run.finished_boot_id is None
        or run.finished_elapsed_ms is None
    ):
        return None
    controls = result_detail_controls(run.result_detail)
    if controls is None:
        return None
    if control_count < 1:
        return {}
    adopted: dict[int, tuple[int, str]] = {}
    for raw in controls:
        seq = raw.get("seq")
        if isinstance(seq, bool) or not isinstance(seq, int) or not 1 <= seq <= control_count:
            continue
        if raw.get("passed") is not True:
            continue
        attempt = raw.get("adopted_attempt")
        if not isinstance(attempt, dict):
            continue
        elapsed = attempt.get("captured_elapsed_ms")
        boot = attempt.get("captured_boot_id")
        if (
            isinstance(elapsed, bool)
            or not isinstance(elapsed, int)
            or not isinstance(boot, str)
            or not boot
        ):
            continue
        adopted[seq] = (elapsed, boot)
    durations: dict[int, int] = {}
    for leg in range(1, control_count + 2):
        start_seq, end_seq = leg - 1, leg
        if start_seq == 0:
            start_elapsed, start_boot = run.started_elapsed_ms, run.started_boot_id
        else:
            start_point = adopted.get(start_seq)
            if start_point is None:
                continue
            start_elapsed, start_boot = start_point
        if end_seq == control_count + 1:
            end_elapsed, end_boot = run.finished_elapsed_ms, run.finished_boot_id
        else:
            end_point = adopted.get(end_seq)
            if end_point is None:
                continue
            end_elapsed, end_boot = end_point
        if start_boot != end_boot:
            continue
        duration = end_elapsed - start_elapsed
        if duration < 0:
            continue
        durations[leg] = duration
    return durations
