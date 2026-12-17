"""Pydantic v2 request/response schemas for the frozen /api/v1 OpenAPI contract."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic_core import PydanticCustomError

ATTEMPT_ID_PATTERN = r"^[a-z0-9][a-z0-9._-]{0,127}$"
HEX_COLOR_PATTERN = r"^#[0-9A-Fa-f]{6}$"


AttemptId = Annotated[
    str,
    Field(strict=True, min_length=1, max_length=128, pattern=ATTEMPT_ID_PATTERN),
]

#: App-generated stable IDs of offline survey points. Re-collect / re-upload
#: keeps them, which is what pairs a reloaded point with its marked image centre.
SurveyPointId = Annotated[
    str,
    Field(strict=True, min_length=1, max_length=128, pattern=ATTEMPT_ID_PATTERN),
]

#: Idempotency key of one offline survey collection upload.
SurveyBatchId = Annotated[
    str,
    Field(strict=True, min_length=8, max_length=128, pattern=ATTEMPT_ID_PATTERN),
]


# ---------------------------------------------------------------------------
# Shared Enums & Error Contract
# ---------------------------------------------------------------------------


class RuleVersion(StrEnum):
    LEGACY = "LEGACY"
    RETAKE_V2 = "RETAKE_V2"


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


class ExitIntent(StrEnum):
    CANCEL_REGISTRATION = "CANCEL_REGISTRATION"
    ABANDON = "ABANDON"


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


class BaseImageMime(StrEnum):
    IMAGE_JPEG = "image/jpeg"
    IMAGE_PNG = "image/png"


class RenderMode(StrEnum):
    """How the uploaded picture becomes the printed map.

    ``BASE_MAP`` lets the renderer redraw control circles, codes and legs over
    the picture; ``FINISHED_MAP`` keeps the picture as drawn and only overlays
    leg distances. Persisted per uploaded picture so a reload or re-render can
    restore the admin's choice.
    """

    BASE_MAP = "BASE_MAP"
    FINISHED_MAP = "FINISHED_MAP"


class DistanceBackdrop(StrEnum):
    """Light/dark backing plate behind leg-distance labels."""

    LIGHT = "LIGHT"
    DARK = "DARK"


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


class ImageMapMeta(BaseModel):
    """Normalised metadata of the uploaded picture behind ``map_mode == "IMAGE"``.

    Deliberately decoupled from :class:`BasemapMeta`: zoom tiers, ``wm_zoom``,
    the GCJ-02 bbox and the AMap scale denominator do not exist for a locally
    printed picture, and ONLINE events never populate this schema.
    ``width_px``/``height_px`` are measured after EXIF orientation is applied,
    the same space :class:`ImageMarker` coordinates refer to.
    """

    width_px: int = Field(..., gt=0)
    height_px: int = Field(..., gt=0)
    mime_type: BaseImageMime
    #: Printed-map style of this picture. Pictures stored before v1.3 are
    #: backfilled to ``BASE_MAP``; IMG-2 makes the first upload choose
    #: explicitly and keeps the stored value when the picture is replaced,
    #: unless the admin explicitly changes it.
    render_mode: RenderMode = RenderMode.BASE_MAP
    image_url: str
    size_bytes: int = Field(..., gt=0)
    sha256: str = Field(..., min_length=64, max_length=64)
    uploaded_at: int


class ImageMarker(BaseModel):
    """Image-mode centre of one checkpoint plus its leg-label drag offset.

    ``x``/``y`` are normalised to 0..1 of the normalised image so the editor
    survives zooming and re-rendering. Offsets are printed millimetres added to
    the automatic leg-label position (drag-to-avoid), 0 meaning "auto".
    """

    x: float = Field(..., ge=0.0, le=1.0)
    y: float = Field(..., ge=0.0, le=1.0)
    label_dx_mm: float = Field(0.0, ge=-100.0, le=100.0)
    label_dy_mm: float = Field(0.0, ge=-100.0, le=100.0)


class DistanceStyle(BaseModel):
    """Leg-distance label style for IMAGE-mode maps.

    Any change here is a printable edit and must bump ``course_revision`` in the
    same transaction, so the published artifact revision keeps matching.
    """

    font_size_pt: float = Field(8.0, ge=6.0, le=24.0)
    color: str = Field("#111111", pattern=HEX_COLOR_PATTERN)
    stroke_color: str = Field("#FFFFFF", pattern=HEX_COLOR_PATTERN)
    stroke_width_px: float = Field(2.0, ge=0.0, le=8.0)
    backdrop: DistanceBackdrop = DistanceBackdrop.LIGHT
    show_leg_table: bool = True


class CheckpointResponse(BaseModel):
    id: int
    event_id: int
    kind: CheckpointKind
    seq: int
    #: IMAGE-mode draft points may exist with a canvas centre before a real
    #: coordinate is bound; both stay ``None`` until binding succeeds.
    lng_gcj02: float | None = None
    lat_gcj02: float | None = None
    code: str | None = None
    image_marker: ImageMarker | None = None
    bound_survey_point_id: int | None = None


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
    registration_cancelled_count: int = 0
    occupied_count: int = 0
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
    #: Chosen once at creation: ONLINE goes straight to AMap picking, IMAGE
    #: imports a base/finished picture first. Defaults to the legacy ONLINE mode.
    map_mode: MapMode = MapMode.ONLINE


class UpdateEventRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    gps_radius_m: int | None = Field(default=None, ge=5, le=100)
    admin_pin: str | None = Field(default=None, min_length=4, max_length=32)
    max_runners: int | None = Field(default=None, ge=1, le=50)


class EventDetailResponse(BaseModel):
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
    id: int
    name: str
    status: EventStatus
    join_code: str | None = None
    gps_radius_m: int
    map_mode: MapMode
    basemap_meta: BasemapMeta | None = None
    #: IMAGE-mode fields. They stay ``None`` for ONLINE events, which keeps the
    #: AMap response byte-for-byte additive-only (old clients ignore them).
    image_meta: ImageMapMeta | None = None
    distance_style: DistanceStyle | None = None
    total_distance_m: float | None = None
    course_revision: int
    artifact_revision: int | None = None
    artifacts: dict[ArtifactName, ArtifactDescriptor] = Field(default_factory=dict)
    state_version: int
    max_runners: int
    registered_count: int = 0
    registration_cancelled_count: int = 0
    occupied_count: int = 0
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
    #: Device start time (UTC ms); ``NULL`` for runs recorded before this field.
    started_at_device: int | None = None
    server_started_at: int | None = None


class EventHistoryResponse(BaseModel):
    event_id: int
    name: str
    status: EventStatus
    total_distance_m: float | None = None
    control_count: int
    published_at: int | None = None
    ended_at: int | None = None
    registered_count: int
    registration_cancelled_count: int = 0
    occupied_count: int = 0
    finished_count: int
    valid_count: int
    leaderboard: list[LeaderboardEntry] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 5.2 App Player Schemas
# ---------------------------------------------------------------------------


class EventByCodeResponse(BaseModel):
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
    event_id: int
    name: str
    status: EventStatus
    control_count: int


class JoinRunRequest(BaseModel):
    player_name: str = Field(..., min_length=1, max_length=100)
    device_id: str = Field(..., min_length=1, max_length=128)
    join_request_id: str = Field(..., min_length=8, max_length=128)


class JoinRunResponse(BaseModel):
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
    run_id: int
    run_token: str
    n: int
    bib: str


class ExitRunRequest(BaseModel):
    intent: ExitIntent


class StartRunRequest(BaseModel):
    started_at_device: int
    started_boot_id: str = Field(..., min_length=1, max_length=128)
    started_elapsed_ms: int = Field(..., ge=0)


class StartRunResponse(BaseModel):
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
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
    first_attempt: AttemptSummary | None = None
    seq: int
    expected_code: str | None = None
    passed: bool
    failure_reason: ControlFailureReason | None = None
    adopted_attempt: AttemptSummary | None = None
    latest_attempt: AttemptSummary | None = None
    status_text: str | None = None


class RunResultResponse(BaseModel):
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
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
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
    event_id: int
    run_id: int
    run_token: str
    n: int
    player_name: str
    bib: str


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
    registration_cancelled: int = 0
    occupied: int = 0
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
    # 实时态势摘要复用遥测聚合口径，旧客户端忽略新增字段保持兼容。
    telemetry: TelemetrySummary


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
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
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


# ---------------------------------------------------------------------------
# 5.4 IMAGE Mode: Offline Survey Collections
# ---------------------------------------------------------------------------


class SurveyPointInput(BaseModel):
    """One offline-collected point. The App stores WGS84 only."""

    client_point_id: SurveyPointId
    seq: int = Field(..., ge=0, le=200)
    lng_wgs84: float = Field(..., ge=-180.0, le=180.0)
    lat_wgs84: float = Field(..., ge=-90.0, le=90.0)
    accuracy_m: float | None = Field(default=None, ge=0.0, le=1000.0)
    captured_at_device: int | None = Field(default=None, ge=0)
    note: str | None = Field(default=None, max_length=500)


class SurveyCollectionUploadRequest(BaseModel):
    """Idempotent upload of one collection.

    Retrying the same ``batch_id`` with identical content returns the stored row
    (``deduplicated=true``); reusing that ``batch_id`` with different content
    answers ``409 SURVEY_BATCH_CONFLICT`` instead of overwriting collected data.
    """

    batch_id: SurveyBatchId
    name: str | None = Field(default=None, max_length=100)
    points: list[SurveyPointInput] = Field(..., min_length=1, max_length=64)

    @model_validator(mode="after")
    def _validate_points(self) -> SurveyCollectionUploadRequest:
        point_ids = [point.client_point_id for point in self.points]
        if len(set(point_ids)) != len(point_ids):
            raise PydanticCustomError(
                "duplicate_survey_point_id",
                "points must not repeat client_point_id",
            )
        seqs = [point.seq for point in self.points]
        if len(set(seqs)) != len(seqs):
            raise PydanticCustomError(
                "duplicate_survey_point_seq",
                "points must not repeat seq",
            )
        return self


class SurveyCollectionUploadResponse(BaseModel):
    collection_id: int
    event_id: int
    batch_id: str
    name: str | None = None
    point_count: int
    #: Server-computed digest of the normalised payload, the 409 basis.
    content_sha256: str
    created_at: int
    deduplicated: bool = False


class SurveyPointResponse(BaseModel):
    #: Server row ID used by the V1.7 route-point binding contract.
    id: int
    client_point_id: str
    seq: int
    lng_wgs84: float
    lat_wgs84: float
    accuracy_m: float | None = None
    captured_at_device: int | None = None
    note: str | None = None


class SurveyCollectionSummary(BaseModel):
    id: int
    event_id: int
    batch_id: str
    name: str | None = None
    point_count: int
    content_sha256: str
    created_at: int


class SurveyCollectionListResponse(BaseModel):
    event_id: int
    items: list[SurveyCollectionSummary] = Field(default_factory=list)


class SurveyCollectionDetailResponse(SurveyCollectionSummary):
    points: list[SurveyPointResponse] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 5.5 V1.7 Online Map Library
# ---------------------------------------------------------------------------


class MapLibraryAssetResponse(BaseModel):
    """Metadata of one picture stored in the shared online map library."""

    id: int
    name: str
    render_mode: RenderMode
    mime_type: BaseImageMime
    original_filename: str
    width_px: int
    height_px: int
    size_bytes: int
    sha256: str
    image_url: str
    created_at: int


class MapLibraryAssetListResponse(BaseModel):
    items: list[MapLibraryAssetResponse] = Field(default_factory=list)


class DeleteMapLibraryAssetResponse(BaseModel):
    deleted: bool = True
    asset_id: int


class ImportBaseImageFromLibraryRequest(BaseModel):
    asset_id: int = Field(..., ge=1)


# ---------------------------------------------------------------------------
# 5.6 V1.7 IMAGE-mode route points and GPS binding
# ---------------------------------------------------------------------------


class ImageCoursePointInput(BaseModel):
    """One route point placed on the picture, optionally bound to a survey point."""

    kind: CheckpointKind
    x: float = Field(..., ge=0.0, le=1.0)
    y: float = Field(..., ge=0.0, le=1.0)
    label_dx_mm: float = Field(0.0, ge=-100.0, le=100.0)
    label_dy_mm: float = Field(0.0, ge=-100.0, le=100.0)
    code: str | None = Field(default=None, min_length=2, max_length=2)
    #: One of this event's uploaded ``survey_points``; ``None`` keeps the point
    #: unbound in the draft so it can be bound later.
    survey_point_id: int | None = Field(default=None, ge=1)


class SaveImageCoursePointsRequest(BaseModel):
    points: list[ImageCoursePointInput] = Field(..., min_length=1, max_length=32)

    @model_validator(mode="after")
    def _validate_order(self) -> SaveImageCoursePointsRequest:
        kinds = [point.kind for point in self.points]
        seen: list[CheckpointKind] = []
        rank = {
            CheckpointKind.START: 0,
            CheckpointKind.CONTROL: 1,
            CheckpointKind.FINISH: 2,
        }
        for point, kind in zip(self.points, kinds):
            if kind in (CheckpointKind.START, CheckpointKind.FINISH) and kind in seen:
                raise PydanticCustomError(
                    "duplicate_endpoint_kind",
                    f"points must not repeat {kind.value}",
                )
            if point.code is not None and kind != CheckpointKind.CONTROL:
                raise PydanticCustomError(
                    "code_only_for_control",
                    "Only CONTROL points may carry a control code",
                )
            seen.append(kind)
        if kinds != sorted(kinds, key=lambda kind: rank[kind]):
            raise PydanticCustomError(
                "invalid_point_order",
                "points must be ordered START, then CONTROLs, then FINISH",
            )
        return self


class CheckpointBindingRequest(BaseModel):
    """Bind or rebind a route point; ``null`` unbinds it from real coordinates."""

    survey_point_id: int | None = Field(default=None, ge=1)


class ImageCourseResponse(BaseModel):
    event_id: int
    course_revision: int
    total_distance_m: float | None = None
    control_count: int
    bound_count: int
    unbound_count: int
    checkpoints: list[CheckpointResponse] = Field(default_factory=list)

class TelemetryEntry(BaseModel):
    id: str
    kind: Literal["finish"]
    occurred_at: int
    bib: str
    player_name: str
    elapsed_ms: int | None


class TelemetryFeed(BaseModel):
    entries: list[TelemetryEntry]
    next_cursor: str | None


class TelemetryPendingAppeal(BaseModel):
    run_id: int
    bib: str
    player_name: str


class TelemetrySummary(BaseModel):
    active_runners: int
    total_runners: int
    finished_runners: int
    verified_runners: int | None = None
    valid_runners: int | None = None
    finish_rate: float
    fastest_pace_sec_per_km: float | None
    leader_bib: str | None
    recent_10m_finishes: int
    pending_appeals_count: int
    pending_appeals: list[TelemetryPendingAppeal]
    pending_clock_reviews_count: int


# EventMonitorResponse references TelemetrySummary declared above; resolve the forward ref once.
EventMonitorResponse.model_rebuild()
