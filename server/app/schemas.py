"""Pydantic v2 request/response schemas for the frozen /api/v1 OpenAPI contract."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, model_validator
from pydantic_core import PydanticCustomError

ATTEMPT_ID_PATTERN = r"^[a-z0-9][a-z0-9._-]{0,127}$"
HEX_COLOR_PATTERN = r"^#[0-9A-Fa-f]{6}$"
MEMBER_CODE_PATTERN = r"^[A-Z0-9_-]+$"
SHA256_PATTERN = r"^[0-9a-fA-F]{64}$"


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

#: Member number: normalised with ``strip().upper()`` before the ASCII pattern check.
def _normalise_member_code(value: Any) -> Any:
    return value.strip().upper() if isinstance(value, str) else value


MemberCode = Annotated[
    str,
    Field(min_length=1, max_length=64, pattern=MEMBER_CODE_PATTERN),
    BeforeValidator(_normalise_member_code),
]

#: Lowercase/uppercase 64-char hex digest (SHA-256).
Sha256Hex = Annotated[
    str,
    Field(strict=True, min_length=64, max_length=64, pattern=SHA256_PATTERN),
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


class EventFormatTag(StrEnum):
    STANDARD = "STANDARD"
    MICRO = "MICRO"
    SCORE = "SCORE"
    NIGHT = "NIGHT"


class CheckpointFrictionLevel(StrEnum):
    OK = "OK"
    WARNING = "WARNING"
    HIGH = "HIGH"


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


class EntryMode(StrEnum):
    """How a race run was registered: anonymous lightweight or logged-in member."""

    LIGHTWEIGHT = "LIGHTWEIGHT"
    MEMBER = "MEMBER"


class TrackStatus(StrEnum):
    """Lifecycle of the continuous track attached to a race or training run."""

    NONE = "NONE"
    RECORDING = "RECORDING"
    PARTIAL = "PARTIAL"
    UPLOADED = "UPLOADED"
    FAILED = "FAILED"


class TrackOwnerType(StrEnum):
    """Whether a track segment belongs to a race ``runs`` row or a training run."""

    RACE = "RACE"
    TRAINING = "TRAINING"


class TrainingRunStatus(StrEnum):
    """Lifecycle of one post-event reuse training run."""

    IN_PROGRESS = "IN_PROGRESS"
    SUBMITTED = "SUBMITTED"
    ABANDONED = "ABANDONED"


class TrainingOutcome(StrEnum):
    """Scoring outcome of a submitted training run (``None`` while in progress)."""

    VALID = "VALID"
    INVALID = "INVALID"
    ABANDONED = "ABANDONED"


class AthleteImportRowStatus(StrEnum):
    """Per-row disposition of one CSV import line."""

    CREATED = "CREATED"
    UPDATED = "UPDATED"
    SKIPPED = "SKIPPED"
    ERROR = "ERROR"


class V2ErrorCode(StrEnum):
    """Business error codes frozen by the v2.3 contract (returned in ``ErrorResponse.code``)."""

    INVALID_CREDENTIALS = "INVALID_CREDENTIALS"
    ATHLETE_LOCKED = "ATHLETE_LOCKED"
    ATHLETE_INACTIVE = "ATHLETE_INACTIVE"
    JOIN_CONFLICT = "JOIN_CONFLICT"
    TRACK_NOT_ALLOWED = "TRACK_NOT_ALLOWED"
    TRACK_WINDOW_CLOSED = "TRACK_WINDOW_CLOSED"
    TRACK_TOO_LARGE = "TRACK_TOO_LARGE"
    TRACK_CONFLICT = "TRACK_CONFLICT"
    TRAINING_CONFLICT = "TRAINING_CONFLICT"
    TRAINING_DISABLED = "TRAINING_DISABLED"
    TRAINING_WINDOW_CLOSED = "TRAINING_WINDOW_CLOSED"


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
    #: Stable UUID4 persisted in DATA_DIR; clients isolate local history by it.
    server_instance_id: str = Field(..., min_length=1)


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


class EventStatusCounts(BaseModel):
    active_total: int = 0
    published: int = 0
    draft: int = 0
    ended: int = 0
    deleted: int = 0


class AdminEventSummary(BaseModel):
    id: int
    name: str
    status: EventStatus
    join_code: str | None = None
    gps_radius_m: int
    map_mode: MapMode
    format_tag: EventFormatTag = Field(default_factory=lambda: EventFormatTag.STANDARD)
    cloned_from_event_id: int | None = None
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
    deleted_at: int | None = None


class AdminEventListResponse(BaseModel):
    items: list[AdminEventSummary]
    counts: EventStatusCounts = Field(default_factory=EventStatusCounts)


class CreateEventRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    gps_radius_m: int = Field(25, ge=5, le=100)
    admin_pin: str = Field(..., min_length=4, max_length=32)
    max_runners: int = Field(50, ge=1, le=50)
    #: Chosen once at creation: ONLINE goes straight to AMap picking, IMAGE
    #: imports a base/finished picture first. Defaults to the legacy ONLINE mode.
    map_mode: MapMode = MapMode.ONLINE
    format_tag: EventFormatTag = Field(default_factory=lambda: EventFormatTag.STANDARD)


class UpdateEventRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    gps_radius_m: int | None = Field(default=None, ge=5, le=100)
    admin_pin: str | None = Field(default=None, min_length=4, max_length=32)
    max_runners: int | None = Field(default=None, ge=1, le=50)
    format_tag: EventFormatTag | None = None


class EventDetailResponse(BaseModel):
    rule_version: RuleVersion = Field(default_factory=lambda: RuleVersion.LEGACY)
    id: int
    name: str
    status: EventStatus
    join_code: str | None = None
    gps_radius_m: int
    map_mode: MapMode
    format_tag: EventFormatTag = Field(default_factory=lambda: EventFormatTag.STANDARD)
    cloned_from_event_id: int | None = None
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
    deleted_at: int | None = None
    checkpoints: list[CheckpointResponse] = Field(default_factory=list)


class CheckpointFrictionItem(BaseModel):
    seq: int
    code: str | None = None
    total_attempts: int = 0
    gps_fail_rate: float = 0.0
    retake_count: int = 0
    missing_rate: float = 0.0
    appeal_count: int = 0
    level: CheckpointFrictionLevel = CheckpointFrictionLevel.OK
    advice: str | None = None


class CheckpointFrictionResponse(BaseModel):
    event_id: int
    source_event_id: int | None = None
    items: list[CheckpointFrictionItem] = Field(default_factory=list)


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
    #: v2 mode badge data; legacy runs are lightweight and keep NULL group snapshots.
    entry_mode: EntryMode = Field(default_factory=lambda: EntryMode.LIGHTWEIGHT)
    group_name_snapshot: str | None = None


class HistoryRunItem(BaseModel):
    """One row of the full participation table (every outcome, not only valid runs).

    Covers valid / invalid / abandoned / DNF / incomplete-upload / waiting-list
    cancelled runs so the Web history page can show every registered runner.
    """

    run_id: int
    event_id: int
    bib: str
    player_name: str
    athlete_id: int | None = None
    entry_mode: EntryMode = EntryMode.LIGHTWEIGHT
    group_name_snapshot: str | None = None
    phase: RunPhase
    outcome: RunOutcome | None = None
    finish_type: FinishType | None = None
    appeal_state: AppealState
    upload_state: UploadState
    clock_review_state: ClockReviewState
    clock_anomaly: bool = False
    duration_ms: int | None = None
    approved_duration_ms: int | None = None
    effective_duration_ms: int | None = None
    #: Same rank as ``leaderboard`` for ranked runs; ``None`` for unranked rows.
    rank: int | None = None
    tied: bool = False
    started_at_device: int | None = None
    server_started_at: int | None = None
    finished_at_device: int | None = None
    finish_received_at: int | None = None
    result_ready_at: int | None = None
    registration_cancelled_at: int | None = None
    uploaded_count: int = 0
    expected_count: int = 0
    missing: list[str] = Field(default_factory=list)
    track_status: TrackStatus = Field(default_factory=lambda: TrackStatus.NONE)


class ControlStatItem(BaseModel):
    """Per-control pass statistics aggregated strictly from ``runs.result_detail``.

    One item per control seq present in any run's ``result_detail.controls``.
    ``total`` counts runs whose result_detail lists that seq, ``passed`` counts
    ``passed == True`` (LEGACY first-attempt and RETAKE_V2 adopted decisions are
    both already materialised in result_detail), ``failed = total - passed`` and
    ``missing`` is the subset whose ``failure_reason == "MISSING"``. Runs without
    result_detail (not yet finished) are excluded from every denominator.
    """

    seq: int
    expected_code: str | None = None
    #: Runs whose result_detail lists this control seq.
    total: int = 0
    passed: int = 0
    failed: int = 0
    #: Subset of ``failed`` whose failure_reason is ``MISSING``.
    missing: int = 0
    #: ``passed / total`` in 0..1 (0.0 when ``total`` is zero).
    pass_rate: float = 0.0


class LegStatItem(BaseModel):
    """Per-leg duration statistics aggregated from run result details.

    ``leg_index`` is 1-based; leg 1 runs from START (``from_seq=0``) to control
    1, the last leg runs from the final control to FINISH (``to_seq=n+1``).
    Samples come from result_detail's adopted attempts: neighbour split
    duration = ``captured_elapsed_ms`` difference (first leg measured from the
    run's ``started_elapsed_ms``, last leg up to ``finished_elapsed_ms``);
    runs with ``clock_anomaly`` or a boot change inside the leg are skipped.
    ``avg_pace_sec_per_km`` / ``distance_m`` stay optional so a legacy course
    without distance data still exposes duration statistics.
    """

    leg_index: int
    from_seq: int
    to_seq: int
    sample_count: int = 0
    avg_duration_ms: float | None = None
    min_duration_ms: int | None = None
    max_duration_ms: int | None = None
    avg_pace_sec_per_km: float | None = None
    distance_m: float | None = None


class RunSplitLeg(BaseModel):
    """One runner's adopted duration for a single leg (``leg_index`` is 1-based)."""

    leg_index: int
    from_seq: int
    to_seq: int
    duration_ms: int


class RunSplitRow(BaseModel):
    """Per-runner leg split row for the history split matrix and mistake radar."""

    run_id: int
    bib: str
    player_name: str
    athlete_id: int | None = None
    entry_mode: EntryMode = EntryMode.LIGHTWEIGHT
    group_name_snapshot: str | None = None
    outcome: RunOutcome | None = None
    rank: int | None = None
    effective_duration_ms: int | None = None
    legs: list[RunSplitLeg] = Field(default_factory=list)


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
    #: v2 additions: media/training policy plus full-table and aggregate views.
    photo_purged_at: int | None = None
    allow_post_event_training: bool = Field(default_factory=lambda: True)
    all_runs: list[HistoryRunItem] = Field(default_factory=list)
    control_stats: list[ControlStatItem] = Field(default_factory=list)
    leg_stats: list[LegStatItem] = Field(default_factory=list)
    per_run_splits: list[RunSplitRow] = Field(default_factory=list)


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
    #: v2: client-sealed list of track segment keys expected for this run.
    #: Stored in ``runs.expected_track_segments``; ignored by lightweight runs.
    #: Replaying finish-intent with a different non-null list is a conflict; a
    #: later track upload may only confirm the same list (different -> 409
    #: ``TRACK_CONFLICT``).
    expected_segment_keys: list[str] = Field(default_factory=list)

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
    #: v2 additive: sealed track list / current track status (lightweight stays NONE).
    track_status: TrackStatus = Field(default_factory=lambda: TrackStatus.NONE)
    expected_track_segments: list[str] | None = None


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
    #: v2: a takeover inherits the mode recorded on the original run.
    entry_mode: EntryMode = Field(default_factory=lambda: EntryMode.LIGHTWEIGHT)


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


# ---------------------------------------------------------------------------
# 5.7 V2 Member accounts (P2)
# ---------------------------------------------------------------------------


class AthleteLoginRequest(BaseModel):
    """Member login body; normalisation happens server-side before rate limiting.

    The service applies ``strip().upper()``, checks the per-account and per-IP
    limits *before* scrypt, and answers 401 ``INVALID_CREDENTIALS`` for a malformed
    code, unknown account, wrong PIN or inactive account alike (no enumeration).
    """

    member_code: str = Field(..., min_length=1, max_length=64)
    pin: str = Field(..., min_length=1, max_length=128)


class AthleteResponse(BaseModel):
    """Public athlete profile returned to the App (never includes the PIN hash)."""

    id: int
    member_code: str
    name: str
    group_name: str | None = None
    is_active: bool = True
    created_at: int
    updated_at: int


class AthleteAdminResponse(AthleteResponse):
    """Web-admin athlete row; exposes the token version so resets can bump it."""

    token_version: int = 1


class AthleteLoginResponse(BaseModel):
    token: str
    expires_at: int
    server_instance_id: str
    athlete: AthleteResponse


class AthleteListResponse(BaseModel):
    items: list[AthleteAdminResponse] = Field(default_factory=list)


class CreateAthleteRequest(BaseModel):
    member_code: MemberCode
    name: str = Field(..., min_length=1, max_length=100)
    group_name: str | None = Field(default=None, max_length=64)
    pin: str = Field(..., min_length=4, max_length=32)


class UpdateAthleteRequest(BaseModel):
    """Partial update; only fields present in the request body are applied.

    An explicit ``"group_name": null`` clears the group. Setting ``pin`` or
    ``is_active`` increments ``token_version`` and invalidates old athlete tokens.
    """

    name: str | None = Field(default=None, min_length=1, max_length=100)
    group_name: str | None = Field(default=None, max_length=64)
    is_active: bool | None = None
    pin: str | None = Field(default=None, min_length=4, max_length=32)


class AthleteImportRow(BaseModel):
    """Per-row result of a CSV athlete import (``row`` is the 1-based data row)."""

    row: int
    member_code: str | None = None
    name: str | None = None
    group_name: str | None = None
    status: AthleteImportRowStatus
    message: str | None = None


class AthleteImportResponse(BaseModel):
    """Result of a per-row validated CSV import.

    CSV columns: ``member_code,name,group_name,pin`` (header required; order
    insensitive). Each data row is validated independently: a valid new code is
    ``CREATED``, an existing code is ``SKIPPED`` (message explains), and an
    invalid/duplicate row is ``ERROR`` with its ``message``. Valid rows are still
    imported when other rows fail (partial import); counts always match
    ``rows``. ``row`` is the 1-based data row (header excluded).
    """

    total_rows: int
    created_count: int = 0
    updated_count: int = 0
    skipped_count: int = 0
    error_count: int = 0
    rows: list[AthleteImportRow] = Field(default_factory=list)


class DeleteAthleteTracksResponse(BaseModel):
    """Deletes every ``run_tracks`` row owned by the athlete's races and trainings.

    Run/training rows, punch photos and results stay untouched; the affected
    runs' ``track_status`` is reset to ``NONE`` and ``expected_track_segments``
    cleared. Repeated calls are idempotent (200, ``deleted_segments=0``).
    """

    athlete_id: int
    deleted: bool = True
    #: Number of run_tracks segments removed for this athlete's races and trainings.
    deleted_segments: int = 0


# ---------------------------------------------------------------------------
# 5.8 V2 Personal history (P2)
# ---------------------------------------------------------------------------


class AthleteRunSummary(BaseModel):
    """One entry of the athlete's combined race + training history.

    ``kind=RACE`` fills ``phase``/``finish_type``/``outcome`` from ``runs``;
    ``kind=TRAINING`` fills ``training_status``/``outcome`` from ``training_runs``.
    ``provisional`` marks an unclosed race whose result may still change;
    ``expired`` marks a training run still ``IN_PROGRESS`` after ``expires_at``
    (kept for audit, excluded from valid training statistics).
    """

    kind: TrackOwnerType
    id: int
    event_id: int
    event_name: str
    event_status: EventStatus
    rule_version: RuleVersion
    entry_mode: EntryMode = EntryMode.MEMBER
    group_name_snapshot: str | None = None
    outcome: RunOutcome | TrainingOutcome | None = None
    phase: RunPhase | None = None
    finish_type: FinishType | None = None
    training_status: TrainingRunStatus | None = None
    duration_ms: int | None = None
    effective_duration_ms: int | None = None
    track_status: TrackStatus = TrackStatus.NONE
    provisional: bool = False
    expired: bool = Field(default_factory=lambda: False)
    #: Race bib (RACE only; ``None`` for training entries).
    bib: str | None = None
    #: Rank among the event's ranked race entries when available.
    rank: int | None = None
    started_at_device: int | None = None
    finished_at_device: int | None = None
    result_ready_at: int | None = None
    prepared_at: int | None = None
    expires_at: int | None = None


class AthleteRunListResponse(BaseModel):
    items: list[AthleteRunSummary] = Field(default_factory=list)


class AthleteRunDetailResponse(RunResultResponse):
    """Personal race detail; only returned when ``run.athlete_id`` matches the token."""

    event_name: str
    event_status: EventStatus | None = None
    event_ended_at: int | None = None
    entry_mode: EntryMode = EntryMode.MEMBER
    group_name_snapshot: str | None = None
    athlete_id: int | None = None
    track_status: TrackStatus = TrackStatus.NONE


class AthleteHistoryResponse(BaseModel):
    """Web-admin view of one athlete's race + training history."""

    athlete_id: int
    member_code: str
    name: str
    group_name: str | None = None
    is_active: bool = Field(default_factory=lambda: True)
    items: list[AthleteRunSummary] = Field(default_factory=list)


class AthleteBadge(BaseModel):
    """Automatic honor badge derived from a season leaderboard aggregation."""

    code: str
    label: str
    description: str


class AthleteLeaderboardEntry(BaseModel):
    """One ranked athlete row with season points, style profile and badges.

    Badges are only granted when ``valid_race_count >= 3``.
    """

    rank: int
    athlete_id: int
    member_code: str
    name: str
    group_name: str | None = None
    is_active: bool = True
    score: int = 0
    valid_race_count: int = 0
    training_count: int = 0
    total_distance_m: float = 0.0
    avg_pace_sec_per_km: float | None = None
    top3_count: int = 0
    zero_mistake_streak: int = 0
    fastest_leg_count: int = 0
    badges: list[AthleteBadge] = Field(default_factory=list)
    style_code: str = "ROOKIE"
    style_label: str = "待启航"
    style_description: str = "完成至少 3 场有效正式赛后生成战术风格画像。"


class AthleteLeaderboardResponse(BaseModel):
    generated_at: int
    start_at: int | None = None
    end_at: int | None = None
    group_name: str | None = None
    entries: list[AthleteLeaderboardEntry] = Field(default_factory=list)


class AdminAthleteRecordAthlete(BaseModel):
    """Minimal athlete profile embedded in the single-record review detail."""

    id: int
    member_code: str
    name: str
    group_name: str | None = None
    is_active: bool = True


class AdminAthleteRecordCheckpoint(BaseModel):
    """Course point exposed with the record detail for map/track playback."""

    kind: CheckpointKind
    seq: int
    code: str | None = None
    lng_gcj02: float | None = None
    lat_gcj02: float | None = None
    image_x: float | None = None
    image_y: float | None = None


class AdminAthleteRecordEvent(BaseModel):
    """Event and course metadata for one reviewed record."""

    id: int
    name: str
    status: EventStatus
    map_mode: MapMode
    rule_version: RuleVersion
    total_distance_m: float | None = None
    gps_radius_m: int
    checkpoints: list[AdminAthleteRecordCheckpoint] = Field(default_factory=list)


class AdminAthleteRecordControl(BaseModel):
    """One per-control punch row for either a race run or a training run.

    ``verify_method`` is ``GPS_PASS`` / ``OCR_PASS`` / ``MISSED`` (``PASSED``
    only for a passed attempt without either flag); ``leg_duration_ms`` is the
    monotonic elapsed delta since the previous passed control (or start);
    ``distance_m`` is the GPS distance carried by the punch attempt.
    """

    seq: int
    code: str | None = None
    passed: bool = False
    #: ``PASSED`` / failure reason (``MISSING`` / ``NOT_PASSED`` / ``OUT_OF_ORDER``) / ``MISSED``.
    status: str | None = None
    failure_reason: str | None = None
    verify_method: str | None = None
    captured_at_device: int | None = None
    captured_elapsed_ms: int | None = None
    leg_duration_ms: int | None = None
    distance_m: float | None = None
    gps_pass: bool = False
    ocr_pass: bool = False


class AdminAthleteRecordComparison(BaseModel):
    """Cross-run comparison metrics for the reviewed record.

    RACE fills the leaderboard metrics (valid finishers, champion, event and
    same-group averages, personal rank); TRAINING fills the athlete's latest
    visible valid formal race duration on the same event plus the training
    delta (training duration minus race duration, ms).
    """

    valid_finisher_count: int | None = None
    champion_duration_ms: int | None = None
    average_duration_ms: int | None = None
    group_average_duration_ms: int | None = None
    rank: int | None = None
    latest_valid_race_duration_ms: int | None = None
    delta_ms: int | None = None


class AdminAthleteRecordReview(BaseModel):
    """Clock-review, appeal and poster state for one formal race record."""

    clock_anomaly: bool = False
    clock_review_state: ClockReviewState
    clock_review_note: str | None = None
    appeal_state: AppealState
    appeal_reason: str | None = None
    resolve_note: str | None = None
    poster_available: bool = False


class AdminAthleteRecordDetailResponse(BaseModel):
    """Web-admin single-record review detail; strictly read-only."""

    athlete: AdminAthleteRecordAthlete
    summary: AthleteRunSummary
    event: AdminAthleteRecordEvent
    controls: list[AdminAthleteRecordControl] = Field(default_factory=list)
    comparison: AdminAthleteRecordComparison
    #: ``None`` for training records; populated for every formal race record.
    review: AdminAthleteRecordReview | None = None


# ---------------------------------------------------------------------------
# 5.9 V2 Post-event training and track segments (P4/P5)
# ---------------------------------------------------------------------------


class TrainingCourseItem(BaseModel):
    """One reusable ENDED event. Deliberately carries no map image URL."""

    event_id: int
    name: str
    status: EventStatus
    rule_version: RuleVersion
    control_count: int
    total_distance_m: float | None = None
    ended_at: int | None = None
    allow_post_event_training: bool = True


class TrainingCourseListResponse(BaseModel):
    items: list[TrainingCourseItem] = Field(default_factory=list)


class PrepareTrainingRunRequest(BaseModel):
    event_id: int = Field(..., ge=1)
    #: App-generated idempotency key, unique per athlete.
    client_training_id: str = Field(..., min_length=1, max_length=128)


class PrepareTrainingRunResponse(BaseModel):
    training_run_id: int
    event_id: int
    event_name: str | None = None
    athlete_id: int
    status: TrainingRunStatus = TrainingRunStatus.IN_PROGRESS
    rule_version: RuleVersion
    control_count: int = Field(default_factory=lambda: 0)
    total_distance_m: float | None = None
    group_name_snapshot: str | None = None
    #: Frozen by the first successful prepare; replays never extend the 72h window.
    prepared_at: int
    expires_at: int
    #: Credential bound to (athlete_id, training_run_id) until ``expires_at``;
    #: sent as ``Authorization: Bearer <training_upload_token>``.
    training_upload_token: str
    #: True when this response is an idempotent replay of an existing run.
    replayed: bool = False


class TrainingPunchInput(BaseModel):
    """One GPS punch attempt inside the training finish payload (no photos/OCR)."""

    model_config = ConfigDict(allow_inf_nan=False)

    seq: int = Field(..., ge=1, le=30)
    attempt_seq: int = Field(..., ge=1)
    captured_at_device: int = Field(..., ge=0)
    captured_boot_id: str = Field(..., min_length=1, max_length=128)
    captured_elapsed_ms: int = Field(..., ge=0)
    lng_wgs84: float | None = Field(default=None, ge=-180.0, le=180.0)
    lat_wgs84: float | None = Field(default=None, ge=-90.0, le=90.0)
    accuracy_m: float | None = Field(default=None, ge=0.0, le=1000.0)
    gps_fix_age_ms: int | None = Field(default=None, ge=0)
    gps_provider: str | None = Field(default=None, max_length=32)
    #: Emulator / mocked provider. Any True value forces gps_pass=False.
    is_mock_location: bool = Field(default_factory=lambda: False)

    @model_validator(mode="after")
    def _validate_coordinate_pair(self) -> TrainingPunchInput:
        if (self.lng_wgs84 is None) != (self.lat_wgs84 is None):
            raise PydanticCustomError(
                "incomplete_coordinates",
                "lng_wgs84 and lat_wgs84 must both be present or both be null",
            )
        return self


class TrainingFinishRequest(BaseModel):
    """Step 1 of training submission: payload hash, clocks, GPS punches and track seal.

    ``payload_sha256`` is the client's lowercase hex SHA-256 of the canonical
    UTF-8 JSON of this body with ``payload_sha256`` omitted, keys sorted and
    separators ``(",", ":")`` (``ensure_ascii=False``). Replaying the same hash
    is idempotent (200); the same run with a different hash answers 409
    ``TRAINING_CONFLICT``.
    """

    payload_sha256: Sha256Hex
    started_at_device: int = Field(..., ge=0)
    started_boot_id: str = Field(..., min_length=1, max_length=128)
    started_elapsed_ms: int = Field(..., ge=0)
    finished_at_device: int = Field(..., ge=0)
    finished_boot_id: str = Field(..., min_length=1, max_length=128)
    finished_elapsed_ms: int = Field(..., ge=0)
    #: Client-sealed list of expected track segment keys for this training run.
    #: It seeds ``training_runs.expected_track_segments``; a later track upload
    #: may only confirm the same list (different non-null list -> 409
    #: ``TRACK_CONFLICT``).
    expected_segment_keys: list[str] = Field(default_factory=list)
    punches: list[TrainingPunchInput] = Field(default_factory=list)


class TrainingPunchAttemptResult(BaseModel):
    """Server-scored view of one training punch attempt."""

    attempt_seq: int
    captured_at_device: int
    captured_boot_id: str
    captured_elapsed_ms: int
    lng_wgs84: float | None = None
    lat_wgs84: float | None = None
    accuracy_m: float | None = None
    gps_fix_age_ms: int | None = None
    gps_provider: str | None = None
    is_mock_location: bool = False
    gps_pass: bool = False


class TrainingPunchResultItem(BaseModel):
    """Per-control scoring detail persisted in ``training_runs.punch_detail``."""

    seq: int
    expected_code: str | None = None
    passed: bool = False
    failure_reason: ControlFailureReason | None = None
    adopted_attempt_seq: int | None = None
    attempts: list[TrainingPunchAttemptResult] = Field(default_factory=list)


class TrainingRunResponse(BaseModel):
    """Detailed state of one training run for ``GET /athlete/training-runs/{id}``."""

    training_run_id: int
    event_id: int
    event_name: str | None = None
    control_count: int = Field(default_factory=lambda: 0)
    athlete_id: int
    client_training_id: str
    status: TrainingRunStatus
    rule_version: RuleVersion
    group_name_snapshot: str | None = None
    payload_sha256: str | None = None
    started_at_device: int | None = None
    started_boot_id: str | None = None
    started_elapsed_ms: int | None = None
    server_started_at: int | None = None
    finished_at_device: int | None = None
    finished_boot_id: str | None = None
    finished_elapsed_ms: int | None = None
    duration_ms: int | None = None
    clock_anomaly: bool = False
    outcome: TrainingOutcome | None = None
    track_status: TrackStatus = TrackStatus.NONE
    expected_track_segments: list[str] | None = None
    #: True when the run is still IN_PROGRESS after its frozen 72h window.
    expired: bool = Field(default_factory=lambda: False)
    prepared_at: int
    expires_at: int
    finished_received_at: int | None = None
    punch_detail: list[TrainingPunchResultItem] | None = None


class TrainingFinishResponse(TrainingRunResponse):
    """Result of ``POST /athlete/training-runs/{id}/finish`` (idempotent replay included)."""

    deduplicated: bool = False


class TrackPoint(BaseModel):
    """One normalised WGS84 track point; each NDJSON line of the gzip payload."""

    model_config = ConfigDict(allow_inf_nan=False)

    lng_wgs84: float = Field(..., ge=-180.0, le=180.0)
    lat_wgs84: float = Field(..., ge=-90.0, le=90.0)
    accuracy_m: float | None = Field(default=None, ge=0.0, le=1000.0)
    elapsed_ms: int = Field(..., ge=0)
    captured_at_device: int | None = Field(default=None, ge=0)


class TrackUploadRequest(BaseModel):
    """One segment upload for ``PUT /runs/{id}/track`` and the training twin.

    ``segment_key`` follows ``<device_id>:<boot_seq>:<seg_index>``.
    ``points_gzip_base64`` is standard base64(gzip(NDJSON)) where every NDJSON
    line is a :class:`TrackPoint`. The server enforces compressed <= 2 MiB
    (2*1024*1024 bytes), decompressed <= 10 MiB and <= 30,000 points (413
    ``TRACK_TOO_LARGE``), rejects NaN / out-of-range values (422), then cleans
    points and computes ``content_sha256`` (lowercase SHA-256 of the decompressed
    NDJSON bytes), point counts and ``total_distance_m`` (haversine over cleaned
    WGS84 points) outside the short write transaction.
    Re-uploading the same ``segment_key`` with identical content is idempotent
    (``deduplicated=true``); different content answers 409 ``TRACK_CONFLICT``.
    The server assigns ``segment_seq`` as the current max + 1; ``client_segment_seq``
    is only a client hint and is never persisted as the server sequence.
    """

    segment_key: str = Field(..., min_length=1, max_length=255)
    client_segment_seq: int | None = Field(default=None, ge=0)
    start_boot_id: str = Field(..., min_length=1, max_length=128)
    start_elapsed_ms: int = Field(..., ge=0)
    points_gzip_base64: str = Field(..., min_length=1)
    #: Client-sealed list of expected segment keys; when non-null it is stored
    #: in runs.expected_track_segments / training_runs.expected_track_segments.
    #: It must equal the list already sealed by finish-intent / finish; the first
    #: non-null list wins and a conflicting non-null list is 409 ``TRACK_CONFLICT``.
    expected_segment_keys: list[str] | None = None


class TrackUploadResponse(BaseModel):
    owner_type: TrackOwnerType
    owner_id: int
    event_id: int
    segment_id: int
    segment_key: str
    segment_seq: int
    content_sha256: str
    point_count: int
    cleaned_point_count: int
    total_distance_m: float
    track_status: TrackStatus
    expected_track_segments: list[str] | None = None
    #: Expected keys not yet received; empty once track_status is UPLOADED.
    missing_segment_keys: list[str] = Field(default_factory=list)
    uploaded_at: int
    deduplicated: bool = False


class TrackSegmentSummary(BaseModel):
    id: int
    owner_type: TrackOwnerType
    owner_id: int
    event_id: int
    segment_key: str
    segment_seq: int
    start_boot_id: str
    start_elapsed_ms: int
    content_sha256: str
    point_count: int
    cleaned_point_count: int
    total_distance_m: float
    uploaded_at: int
    #: True when stitching sees a new boot/device gap right before this segment.
    break_before: bool = Field(default_factory=lambda: False)
    #: Optional reason for the gap (e.g. ``BOOT_CHANGE``, ``DEVICE_CHANGE``).
    break_reason: str | None = None


class TrackSegmentDetail(TrackSegmentSummary):
    points: list[TrackPoint] = Field(default_factory=list)


class TrackSegmentsResponse(BaseModel):
    """Segments for one owner, ordered by ``(start_boot_id, start_elapsed_ms,
    segment_seq)`` for stitching; ``break_before`` marks each boot/device gap.
    """

    owner_type: TrackOwnerType
    owner_id: int
    event_id: int
    track_status: TrackStatus = TrackStatus.NONE
    expected_track_segments: list[str] | None = None
    #: Cache key basis for analysis: max(uploaded_at) across the segments.
    max_uploaded_at: int | None = None
    segments: list[TrackSegmentDetail] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 5.10 V2 Admin history, media purge, poster and training setting (P1)
# ---------------------------------------------------------------------------


class PurgeMediaResponse(BaseModel):
    """Result of the ENDED-only punch-photo purge.

    Only this event's ``PunchAttempt.photo_path`` files and per-punch
    coordinates are removed; ``BaseImage``/``MapLibraryAsset``/``run_tracks``
    stay untouched and the 72h track grace window is not blocked. Repeating
    the call is idempotent: it returns the first ``photo_purged_at`` with zero
    counts.
    """

    event_id: int
    photo_purged_at: int
    #: Number of PunchAttempt photos deleted from disk / detached from their rows.
    purged_photo_count: int = 0
    #: Number of PunchAttempt rows whose per-punch coordinates were cleared.
    cleared_location_count: int = 0


class UpdateTrainingSettingRequest(BaseModel):
    allow_post_event_training: bool


class TrainingSettingResponse(BaseModel):
    """Result of PATCH ``.../training-setting``; only PUBLISHED/ENDED events may
    be changed (DRAFT answers 409). The switch does not bump ``state_version``.
    """

    event_id: int
    status: EventStatus
    allow_post_event_training: bool


class EventPosterRequest(BaseModel):
    """Optional body for the poster endpoint; P6 may add the heat thumbnail."""

    include_track_heatmap: bool = Field(default_factory=lambda: False)


# ---------------------------------------------------------------------------
# 5.11 V2 Coach analysis and arbitration track reference (P6)
# ---------------------------------------------------------------------------


class RegistrationMode(StrEnum):
    """IMAGE pixel-plane registration branch chosen for the point set."""

    SIMILARITY = "SIMILARITY"
    AFFINE = "AFFINE"
    DEGRADED = "DEGRADED"


class AnalysisScope(StrEnum):
    """Which track owners an analysis request aggregates."""

    RACE = "RACE"
    TRAINING = "TRAINING"
    COMPARE = "COMPARE"


class HeatmapGrid(BaseModel):
    """Server-side aggregated heat grid; ``values`` is row-major ``rows x cols``."""

    cols: int = Field(..., ge=1)
    rows: int = Field(..., ge=1)
    max_value: float = 0.0
    values: list[float] = Field(default_factory=list)
    #: [min_lng_gcj02, min_lat_gcj02, max_lng_gcj02, max_lat_gcj02]
    bbox_gcj02: list[float] | None = None


class ImageRegistrationResult(BaseModel):
    """IMAGE-mode pixel-plane registration summary for track overlays."""

    mode: RegistrationMode
    point_count: int = 0
    #: 2x3 pixel-plane matrix rows; empty when ``mode == DEGRADED``.
    matrix: list[list[float]] = Field(default_factory=list)
    rms_m: float | None = None
    condition_number: float | None = None
    rank: int | None = None
    coverage_ratio: float | None = None
    degraded_reason: str | None = None


class LegDetourStat(BaseModel):
    """Per-leg detour coefficient (track distance / direct distance)."""

    leg_index: int
    from_seq: int
    to_seq: int
    sample_count: int = 0
    direct_distance_m: float | None = None
    avg_track_distance_m: float | None = None
    max_track_distance_m: float | None = None
    detour_ratio: float | None = None


class StopHotspot(BaseModel):
    lng_gcj02: float
    lat_gcj02: float
    count: int = 1
    avg_pause_ms: int | None = None


class TrackPreview(BaseModel):
    """Decimated track preview for the analysis view."""

    owner_type: TrackOwnerType
    owner_id: int
    segment_count: int = 0
    point_count: int = 0
    decimation_step: int = 1
    points: list[TrackPoint] = Field(default_factory=list)


class EventAnalysisResponse(BaseModel):
    """Aggregated coach analysis for one event.

    ``scope`` mirrors the request filter: ``RACE`` aggregates only race runs,
    ``TRAINING`` only training runs, and ``COMPARE`` both (the per-owner
    ``previews``/``leg_detours`` carry both kinds while ``entry_modes`` lists
    every included mode). ``cache_key`` is bound to ``max(uploaded_at)`` so a
    new/updated segment invalidates it.
    """

    event_id: int
    scope: AnalysisScope = AnalysisScope.RACE
    generated_at: int
    #: Server cache key bound to max(run_tracks.uploaded_at).
    cache_key: str
    entry_modes: list[EntryMode] = Field(default_factory=list)
    track_count: int = 0
    segment_count: int = 0
    point_count: int = 0
    max_uploaded_at: int | None = None
    heatmap: HeatmapGrid | None = None
    registration: ImageRegistrationResult | None = None
    leg_detours: list[LegDetourStat] = Field(default_factory=list)
    stop_hotspots: list[StopHotspot] = Field(default_factory=list)
    previews: list[TrackPreview] = Field(default_factory=list)


class TrackReferenceResponse(BaseModel):
    """Arbitration-only track reference for one race run (single-event access)."""

    run_id: int
    event_id: int
    athlete_id: int | None = None
    entry_mode: EntryMode = EntryMode.LIGHTWEIGHT
    track_status: TrackStatus = TrackStatus.NONE
    expected_track_segments: list[str] | None = None
    segments: list[TrackSegmentDetail] = Field(default_factory=list)
    registration: ImageRegistrationResult | None = None
