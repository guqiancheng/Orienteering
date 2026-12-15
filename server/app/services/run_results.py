"""Result-view projections shared by player and event-admin handlers."""

from __future__ import annotations

from typing import Any

from app.domain.scoring import Attempt as ScoringAttempt
from app.domain.scoring import ScoreResult
from app.models import PunchAttempt
from app.schemas import AttemptSummary, ControlResultItem


def attempt_summary(attempt: PunchAttempt) -> AttemptSummary:
    return AttemptSummary(
        attempt_id=attempt.id,
        client_attempt_id=attempt.client_attempt_id,
        seq=attempt.seq,
        attempt_seq=attempt.attempt_seq,
        captured_at_device=attempt.captured_at_device,
        captured_boot_id=attempt.captured_boot_id,
        captured_elapsed_ms=attempt.captured_elapsed_ms,
        distance_m=attempt.distance_m,
        gps_pass=attempt.gps_pass,
        ocr_status=attempt.ocr_status,
        ocr_code=attempt.ocr_code,
        ocr_pass=attempt.ocr_pass,
        photo_url=f"/api/v1/runs/{attempt.run_id}/attempts/{attempt.id}/photo",
    )


def _status_text(attempt: ScoringAttempt | None) -> str | None:
    if attempt is None:
        return None
    if attempt.gps_pass:
        return "GPS 已通过，未执行 OCR"
    if attempt.ocr_pass:
        return "OCR 识别通过"
    return None


def build_result_detail(
    score: ScoreResult,
    attempts_by_id: dict[int, PunchAttempt],
    codes: dict[int, str | None],
    *,
    expected_count: int,
    uploaded_count: int,
    finish_type: str,
) -> dict[str, Any]:
    controls: list[dict[str, Any]] = []
    for control in score.controls:
        first = attempts_by_id.get(int(control.first.attempt_id)) if control.first else None
        adopted = (
            attempts_by_id.get(int(control.adopted.attempt_id)) if control.adopted else None
        )
        latest = attempts_by_id.get(int(control.latest.attempt_id)) if control.latest else None
        item = ControlResultItem(
            seq=control.seq,
            first_attempt=attempt_summary(first) if first else None,
            expected_code=codes.get(control.seq),
            passed=control.passed,
            failure_reason=control.failure_reason,
            adopted_attempt=attempt_summary(adopted) if adopted else None,
            latest_attempt=attempt_summary(latest) if latest else None,
            status_text=_status_text(control.adopted),
        )
        controls.append(item.model_dump(mode="json"))
    return {
        "finish_type": finish_type,
        "expected_count": expected_count,
        "uploaded_count": uploaded_count,
        "controls": controls,
    }
