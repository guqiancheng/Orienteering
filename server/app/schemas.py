"""Pydantic v2 request/response schemas for the frozen /api/v1 OpenAPI contract."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator
from pydantic_core import PydanticCustomError

ATTEMPT_ID_PATTERN = r"^[A-Za-z0-9._-]+$"


def _reject_dot_attempt_id(value: str) -> str:
    if value in {".", ".."}:
        raise PydanticCustomError(
            "invalid_attempt_id",
            "client_attempt_id must not be '.' or '..'",
        )
    return value


AttemptId = Annotated[
    str,
    Field(min_length=1, max_length=128, pattern=ATTEMPT_ID_PATTERN),
    AfterValidator(_reject_dot_attempt_id),
]


# ---------------------------------------------------------------------------
# Shared Enums & Error Contract
# ---------------------------------------------------------------------------


class EventStatus(StrEnum):
    DRAFT = "DRAFT"
    PUBLISHED = "PUBLISHED"
    ENDED = "ENDED"


class MapMode(StrEnum):
    ONLINE = "ONLINE"
    IMAGE = "IMAGE"


class CheckpointKind(StrEnum):
    START = "START"
    CONTROL = "CONTROL"
    FINISH = "FINISH"


class RunPhase(StrEnum):
    REGISTERED = "REGISTERED"
    RUNNING = "RUNNING"
    FINISHING = "FINISHING"
    SUBMITTED = "SUBMITTED"
    CLOSED = "CLOSED"


class RunOutcome(StrEnum):
    VALID = "VALID"
    INVALID = "INVALID"
    ABANDONED = "ABANDONED"
    DNF = "DNF"
    INCOMPLETE_UPLOAD = "INCOMPLETE_UPLOAD"


class AppealState(StrEnum):
    NONE = "NONE"
    CONFIRMED = "CONFIRMED"
    APPEALED = "APPEALED"
    ACCEPTED = "ACCEPTED"
    REJECTED = "REJECTED"
    AUTO_LOCKED = "AUTO_LOCKED"


class ClockReviewState(StrEnum):
    NONE = "NONE"
    PENDING = "PENDING"
    APPROVED = "APPROVED"
    REJECTED = "REJECTED"


class UploadState(StrEnum):
    NONE = "NONE"
    FINISHING = "FINISHING"
    UPLOADING = "UPLOADING"
    VERIFYING = "VERIFYING"
    READY = "READY"


class FinishType(StrEnum):
    FINISHED = "FINISHED"
    ABANDONED = "ABANDONED"


class OcrStatus(StrEnum):
    SKIPPED_GPS_PASS = "SKIPPED_GPS_PASS"
    PENDING = "PENDING"
    DONE = "DONE"
    FAILED = "FAILED"


class AppealDecision(StrEnum):
    ACCEPT = "ACCEPT"
    REJECT = "REJECT"


class ClockReviewDecision(StrEnum):
    APPROVED = "APPROVED"
    REJECTED = "REJECTED"


class EndEventMode(StrEnum):
    NORMAL = "NORMAL"
    FORCE = "FORCE"


class ArtifactName(StrEnum):
    MAP_PLAYER_PNG = "map_player.png"
    MAP_PLAYER_PDF = "map_player.pdf"
    MAP_STAFF_PNG = "map_staff.png"
    MAP_STAFF_PDF = "map_staff.pdf"
    CARDS_PDF = "cards.pdf"
    JOIN_QR_PNG = "join_qr.png"


class ControlFailureReason(StrEnum):
    MISSING = "MISSING"
    NOT_PASSED = "NOT_PASSED"
    OUT_OF_ORDER = "OUT_OF_ORDER"


class ErrorResponse(BaseModel):
    """Unified error envelope matching TECH_PLAN.md section 5."""

    code: str
    message: str
    details: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------


class HealthResponse(BaseModel):
    status: str = "ok"


# ---------------------------------------------------------------------------
# 5.1 Web Admin Schemas
# ---------------------------------------------------------------------------


class AdminLoginRequest(BaseModel):
    password: str = Field(..., min_length=1)


class AdminLoginResponse(BaseModel):
    token: str
    expires_at: int | None = None


class BasemapMeta(BaseModel):
    model_config = ConfigDict(extra="allow")

    zoom: int
    scale: int = 2
    wm_zoom: float
    center_lng_gcj02: float
    center_lat_gcj02: float
    width_px: int
    height_px: int
    meters_per_px: float
    bbox_gcj02: list[float] = Field(..., min_length=4, max_length=4)
    dpi: int = 300
    scale_denominator: int


class ArtifactDescriptor(BaseModel):
    name: ArtifactName
    download_url: str
    status: str = "READY"
    revision: int
    sha256: str | None = None
    size_bytes: int | None = None


class CheckpointResponse(BaseModel):
    id: int
    event_id: int
    kind: CheckpointKind
    seq: int
    lng_gcj02: float
    lat_gcj02: float
    code: str | None = None


class AdminEventSummary(BaseModel):
    id: int
    name: str
    status: EventStatus
    join_code: str | None = None
    gps_radius_m: int
    map_mode: MapMode
    total_distance_m: float | None = None
    control_count: int = 0
    course_revision: int
    artifact_revision: int | None = None
    state_version: int
    max_runners: int
    registered_count: int = 0
    finished_count: int = 0
    valid_count: int = 0
    created_at: int
    published_at: int | None = None
    ended_at: int | None = None


class AdminEventListResponse(BaseModel):
    items: list[AdminEventSummary]


class CreateEventRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    gps_radius_m: int = Field(25, ge=5, le=100)
    admin_pin: str = Field(..., min_length=4, max_length=32)
    max_runners: int = Field(50, ge=1, le=50)


class UpdateEventRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    gps_radius_m: int | None = Field(default=None, ge=5, le=100)
    admin_pin: str | None = Field(default=None, min_length=4, max_length=32)
    max_runners: int | None = Field(default=None, ge=1, le=50)


class EventDetailResponse(BaseModel):
    id: int
    name: str
    status: EventStatus
    join_code: str | None = None
    gps_radius_m: int
    map_mode: MapMode
    basemap_meta: BasemapMeta | None = None
    total_distance_m: float | None = None
    course_revision: int
    artifact_revision: int | None = None
    artifacts: dict[ArtifactName, ArtifactDescriptor] = Field(default_factory=dict)
    state_version: int
    max_runners: int
    registered_count: int = 0
    created_at: int
    published_at: int | None = None
    ended_at: int | None = None
    checkpoints: list[CheckpointResponse] = Field(default_factory=list)


class DeleteEventResponse(BaseModel):
    deleted: bool = True
    event_id: int


class CoursePointInput(BaseModel):
    lng: float = Field(..., ge=-180.0, le=180.0)
    lat: float = Field(..., ge=-90.0, le=90.0)


class ControlPointInput(CoursePointInput):
    code: str = Field(..., min_length=2, max_length=2)


class UpdateCourseRequest(BaseModel):
    start: CoursePointInput | None = None
    controls: list[ControlPointInput] = Field(..., min_length=1, max_length=30)
    finish: CoursePointInput | None = None


class UpdateCourseResponse(BaseModel):
    event_id: int
    total_distance_m: float
    course_revision: int
    control_count: int
    checkpoints: list[CheckpointResponse]


class RenderArtifactsResponse(BaseModel):
    event_id: int
    course_revision: int
    artifact_revision: int
    artifacts: dict[ArtifactName, ArtifactDescriptor]
    basemap_meta: BasemapMeta


class PublishEventResponse(BaseModel):
    event_id: int
    status: EventStatus
    join_code: str
    join_url: str
    join_qr_url: str
    published_at: int
    artifact_revision: int


class UnpublishEventResponse(BaseModel):
    event_id: int
    status: EventStatus


class LeaderboardEntry(BaseModel):
    rank: int
    run_id: int
    player_name: str
    bib: str
    effective_duration_ms: int
    duration_ms: int | None = None
    approved_duration_ms: int | None = None
    clock_review_state: ClockReviewState
    tied: bool = False


class EventHistoryResponse(BaseModel):
    event_id: int
    name: str
    status: EventStatus
    total_distance_m: float | None = None
    control_count: int
    published_at: int | None = None
    ended_at: int | None = None
    registered_count: int
    finished_count: int
    valid_count: int
    leaderboard: list[LeaderboardEntry] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 5.2 App Player Schemas
# ---------------------------------------------------------------------------


class EventByCodeResponse(BaseModel):
    event_id: int
    name: str
    status: EventStatus
    control_count: int


class JoinRunRequest(BaseModel):
    player_name: str = Field(..., min_length=1, max_length=100)
    bib: str = Field(..., min_length=1, max_length=32)
    device_id: str = Field(..., min_length=1, max_length=128)
    join_request_id: str = Field(..., min_length=8, max_length=128)


class JoinRunResponse(BaseModel):
    run_id: int
    run_token: str
    n: int


class StartRunRequest(BaseModel):
    started_at_device: int
    started_boot_id: str = Field(..., min_length=1, max_length=128)
    started_elapsed_ms: int = Field(..., ge=0)


class StartRunResponse(BaseModel):
    run_id: int
    phase: RunPhase
    server_started_at: int


class FinishIntentRequest(BaseModel):
    type: FinishType
    started_at_device: int
    started_boot_id: str = Field(..., min_length=1, max_length=128)
    started_elapsed_ms: int = Field(..., ge=0)
    finished_at_device: int
    finished_boot_id: str = Field(..., min_length=1, max_length=128)
    finished_elapsed_ms: int = Field(..., ge=0)
    expected_attempt_ids: list[AttemptId] = Field(...)

    @model_validator(mode="after")
    def _validate_expected_attempt_ids(self) -> FinishIntentRequest:
        if len(set(self.expected_attempt_ids)) != len(self.expected_attempt_ids):
            raise PydanticCustomError(
                "duplicate_attempt_id",
                "expected_attempt_ids must not contain duplicate IDs",
            )
        if self.type == FinishType.FINISHED and len(self.expected_attempt_ids) == 0:
            raise PydanticCustomError(
                "empty_finished_attempt_ids",
                "expected_attempt_ids must not be empty when type is FINISHED",
            )
        return self


class FinishIntentResponse(BaseModel):
    run_id: int
    phase: RunPhase
    finish_type: FinishType
    finish_received_at: int
    upload_state: UploadState
    missing: list[str] = Field(default_factory=list)
    outcome: RunOutcome | None = None


class UploadAttemptResponse(BaseModel):
    run_id: int
    attempt_id: int
    client_attempt_id: str
    seq: int
    attempt_seq: int
    content_sha256: str
    upload_state: UploadState
    missing: list[str] = Field(default_factory=list)
    deduplicated: bool = False


class AttemptSummary(BaseModel):
    attempt_id: int
    client_attempt_id: str
    seq: int
    attempt_seq: int
    captured_at_device: int
    captured_boot_id: str
    captured_elapsed_ms: int
    distance_m: float | None = None
    gps_pass: bool
    ocr_status: OcrStatus
    ocr_code: str | None = None
    ocr_pass: bool
    photo_url: str


class ControlResultItem(BaseModel):
    seq: int
    expected_code: str | None = None
    passed: bool
    failure_reason: ControlFailureReason | None = None
    adopted_attempt: AttemptSummary | None = None
    latest_attempt: AttemptSummary | None = None
    status_text: str | None = None


class RunResultResponse(BaseModel):
    run_id: int
    event_id: int
    player_name: str
    bib: str
    phase: RunPhase
    upload_state: UploadState
    finish_type: FinishType | None = None
    outcome: RunOutcome | None = None
    appeal_state: AppealState
    appeal_reason: str | None = None
    resolve_note: str | None = None
    clock_anomaly: bool = False
    clock_review_state: ClockReviewState
    clock_review_note: str | None = None
    duration_ms: int | None = None
    approved_duration_ms: int | None = None
    result_ready_at: int | None = None
    incomplete_upload_reason: str | None = None
    missing: list[str] = Field(default_factory=list)
    uploaded_count: int = 0
    expected_count: int = 0
    controls: list[ControlResultItem] = Field(default_factory=list)


class RunActionResponse(BaseModel):
    run_id: int
    phase: RunPhase
    outcome: RunOutcome | None = None
    appeal_state: AppealState


class SubmitAppealRequest(BaseModel):
    reason: str = Field(..., min_length=1, max_length=1000)


class RedeemTakeoverRequest(BaseModel):
    code: str = Field(..., min_length=6, max_length=6)
    device_id: str = Field(..., min_length=1, max_length=128)


class RedeemTakeoverResponse(BaseModel):
    event_id: int
    run_id: int
    run_token: str
    n: int


# ---------------------------------------------------------------------------
# 5.3 App Event Admin Schemas
# ---------------------------------------------------------------------------


class EventAdminSessionRequest(BaseModel):
    pin: str = Field(..., min_length=1, max_length=32)


class EventAdminSessionResponse(BaseModel):
    admin_token: str
    event_id: int
    expires_at: int | None = None


class EventMonitorCounts(BaseModel):
    registered: int = 0
    started_reported: int = 0
    finishing_missing: int = 0
    verifying: int = 0
    ready: int = 0
    pending_clock_reviews: int = 0
    pending_appeals: int = 0


class MonitorRunnerItem(BaseModel):
    run_id: int
    player_name: str
    bib: str
    phase: RunPhase
    upload_state: UploadState
    finish_type: FinishType | None = None
    outcome: RunOutcome | None = None
    appeal_state: AppealState
    clock_anomaly: bool = False
    clock_review_state: ClockReviewState
    server_started_at: int | None = None
    last_contact_at: int | None = None
    finish_received_at: int | None = None
    uploaded_count: int = 0
    expected_count: int = 0
    result_ready_at: int | None = None


class EventMonitorResponse(BaseModel):
    event_id: int
    status: EventStatus
    state_version: int
    counts: EventMonitorCounts
    runners: list[MonitorRunnerItem] = Field(default_factory=list)


class AppealSummaryItem(BaseModel):
    run_id: int
    player_name: str
    bib: str
    phase: RunPhase
    outcome: RunOutcome | None = None
    appeal_state: AppealState
    appeal_reason: str | None = None
    clock_anomaly: bool = False
    clock_review_state: ClockReviewState
    result_ready_at: int | None = None


class AppealsListResponse(BaseModel):
    event_id: int
    items: list[AppealSummaryItem] = Field(default_factory=list)


class ReviewAttemptDetail(AttemptSummary):
    lng_wgs84: float | None = None
    lat_wgs84: float | None = None
    accuracy_m: float | None = None
    gps_fix_age_ms: int | None = None
    gps_provider: str | None = None
    lng_gcj02: float | None = None
    lat_gcj02: float | None = None
    ocr_raw: dict[str, Any] | list[Any] | None = None


class RunReviewResponse(BaseModel):
    run_id: int
    event_id: int
    player_name: str
    bib: str
    phase: RunPhase
    upload_state: UploadState
    finish_type: FinishType | None = None
    outcome: RunOutcome | None = None
    appeal_state: AppealState
    appeal_reason: str | None = None
    resolve_note: str | None = None
    started_at_device: int | None = None
    finished_at_device: int | None = None
    started_boot_id: str | None = None
    finished_boot_id: str | None = None
    started_elapsed_ms: int | None = None
    finished_elapsed_ms: int | None = None
    duration_ms: int | None = None
    server_started_at: int | None = None
    finish_received_at: int | None = None
    clock_anomaly: bool = False
    clock_review_state: ClockReviewState
    approved_duration_ms: int | None = None
    clock_review_note: str | None = None
    clock_reviewed_by: str | None = None
    controls: list[ControlResultItem] = Field(default_factory=list)
    attempts: list[ReviewAttemptDetail] = Field(default_factory=list)


class ResolveAppealRequest(BaseModel):
    decision: AppealDecision
    note: str = Field(default="", max_length=1000)


class ResolveAppealResponse(BaseModel):
    run_id: int
    phase: RunPhase
    outcome: RunOutcome | None = None
    appeal_state: AppealState
    clock_review_state: ClockReviewState
    resolve_note: str | None = None


class RunOcrRerunResponse(BaseModel):
    run_id: int
    attempt_id: int
    ocr_status: OcrStatus
    queued: bool = True


class ClockReviewItem(BaseModel):
    run_id: int
    player_name: str
    bib: str
    phase: RunPhase
    outcome: RunOutcome | None = None
    clock_anomaly: bool
    clock_review_state: ClockReviewState
    started_at_device: int | None = None
    finished_at_device: int | None = None
    started_boot_id: str | None = None
    finished_boot_id: str | None = None
    duration_ms: int | None = None
    server_started_at: int | None = None
    finish_received_at: int | None = None


class ClockReviewsListResponse(BaseModel):
    event_id: int
    items: list[ClockReviewItem] = Field(default_factory=list)


class ClockReviewDecisionRequest(BaseModel):
    decision: ClockReviewDecision
    approved_duration_ms: int | None = Field(default=None, ge=0)
    clock_review_note: str | None = Field(default=None, max_length=1000)
    reviewed_by: str | None = Field(default=None, max_length=128)


class ClockReviewDecisionResponse(BaseModel):
    run_id: int
    phase: RunPhase
    outcome: RunOutcome | None = None
    appeal_state: AppealState
    clock_review_state: ClockReviewState
    approved_duration_ms: int | None = None
    clock_review_note: str | None = None
    clock_reviewed_by: str | None = None


class IssueTakeoverCodeRequest(BaseModel):
    request_id: str = Field(..., min_length=1, max_length=128)


class IssueTakeoverCodeResponse(BaseModel):
    event_id: int
    run_id: int
    code: str
    qr_payload: str
    expires_at: int


class EndPreviewRunner(BaseModel):
    run_id: int
    player_name: str
    bib: str
    phase: RunPhase
    upload_state: UploadState
    outcome: RunOutcome | None = None
    appeal_state: AppealState
    clock_review_state: ClockReviewState
    uploaded_count: int = 0
    expected_count: int = 0
    result_ready_at: int | None = None


class EndEventPreviewResponse(BaseModel):
    event_id: int
    status: EventStatus
    state_version: int
    pending_reruns: int
    can_normal_end: bool
    can_force_end: bool
    review_window_seconds: int
    not_finished: list[EndPreviewRunner] = Field(default_factory=list)
    incomplete_upload: list[EndPreviewRunner] = Field(default_factory=list)
    verifying: list[EndPreviewRunner] = Field(default_factory=list)
    pending_clock_reviews: list[EndPreviewRunner] = Field(default_factory=list)
    pending_appeals: list[EndPreviewRunner] = Field(default_factory=list)
    in_review_window: list[EndPreviewRunner] = Field(default_factory=list)


class EndEventRequest(BaseModel):
    expected_state_version: int = Field(..., ge=0)
    mode: EndEventMode = EndEventMode.NORMAL
    confirm_dnf_run_ids: list[int] = Field(default_factory=list)
    confirm_incomplete_upload_run_ids: list[int] = Field(default_factory=list)
    confirm_keep_appealed_run_ids: list[int] = Field(default_factory=list)
    confirm_in_review_window_run_ids: list[int] = Field(default_factory=list)
    reject_pending_clock_reviews: bool = False
    reject_clock_review_note: str | None = Field(default=None, max_length=1000)


class EndEventResponse(BaseModel):
    event_id: int
    status: EventStatus
    ended_at: int
    state_version: int
    dnf_count: int
    incomplete_upload_count: int
    rejected_clock_review_count: int
    auto_locked_count: int


class LeaderboardResponse(BaseModel):
    event_id: int
    event_name: str
    status: EventStatus
    locked: bool
    ended_at: int | None = None
    entries: list[LeaderboardEntry] = Field(default_factory=list)
