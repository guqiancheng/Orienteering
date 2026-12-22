"""SQLAlchemy 2.0 ORM models matching TECH_PLAN.md section 2."""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Float,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    event as sqlalchemy_event,
    text,
)
from sqlalchemy.orm import Mapped, Session, mapped_column, relationship, validates

from app.db import Base, utc_now_ms

_MEMBER_CODE_RE = re.compile(r"^[A-Z0-9_-]+$")


class Event(Base):
    __tablename__ = "events"
    __table_args__ = (
        CheckConstraint("rule_version IN ('LEGACY', 'RETAKE_V2')", name="ck_events_rule_version"),
        CheckConstraint("status IN ('DRAFT', 'PUBLISHED', 'ENDED')", name="ck_events_status"),
        CheckConstraint("gps_radius_m >= 5 AND gps_radius_m <= 100", name="ck_events_gps_radius_m"),
        CheckConstraint("map_mode IN ('ONLINE', 'IMAGE')", name="ck_events_map_mode"),
        CheckConstraint("max_runners >= 1", name="ck_events_max_runners"),
        CheckConstraint("course_revision >= 1", name="ck_events_course_revision"),
        CheckConstraint("state_version >= 0", name="ck_events_state_version"),
        CheckConstraint(
            "format_tag IN ('STANDARD', 'MICRO', 'SCORE', 'NIGHT')",
            name="ck_events_format_tag",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="DRAFT", server_default="DRAFT")
    rule_version: Mapped[str] = mapped_column(String(16), nullable=False, default="LEGACY", server_default="LEGACY")
    join_code: Mapped[str | None] = mapped_column(String(16), unique=True, nullable=True)
    gps_radius_m: Mapped[int] = mapped_column(Integer, nullable=False, default=25, server_default="25")
    admin_pin_hash: Mapped[str] = mapped_column(Text, nullable=False)
    map_mode: Mapped[str] = mapped_column(String(32), nullable=False, default="ONLINE", server_default="ONLINE")
    #: Static basemap parameters for ``map_mode == "ONLINE"``. ``IMAGE`` events
    #: keep their own :class:`BaseImage` metadata so this column stays untouched.
    basemap_meta: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    #: Image-mode leg-distance label style (font size, colours, backdrop, table).
    #: Every change is a printable edit and bumps ``course_revision``.
    distance_style: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    total_distance_m: Mapped[float | None] = mapped_column(Float, nullable=True)
    course_revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    artifact_revision: Mapped[int | None] = mapped_column(Integer, nullable=True)
    artifacts_meta: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    state_version: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    max_runners: Mapped[int] = mapped_column(Integer, nullable=False, default=50, server_default="50")
    created_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)
    published_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    ended_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: UTC ms when the 7-day punch-photo / lightweight location purge finished.
    photo_purged_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: Whether an ENDED event may still be reused for post-event training.
    allow_post_event_training: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1"
    )
    #: Soft-delete timestamp (UTC ms). ``NULL`` means active / visible.
    deleted_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True, index=True)
    #: Format classification metadata (no change to core scoring/rules engine).
    format_tag: Mapped[str] = mapped_column(
        String(32), nullable=False, default="STANDARD", server_default="STANDARD"
    )
    #: Optional source event id when created via one-click clone.
    cloned_from_event_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("events.id", ondelete="SET NULL", name="fk_events_cloned_from_event_id"),
        nullable=True,
    )

    checkpoints: Mapped[list[Checkpoint]] = relationship(
        back_populates="event",
        cascade="all, delete-orphan",
        order_by="Checkpoint.seq",
    )
    runs: Mapped[list[Run]] = relationship(
        back_populates="event",
        cascade="all, delete-orphan",
    )
    takeover_codes: Mapped[list[TakeoverCode]] = relationship(
        back_populates="event",
        cascade="all, delete-orphan",
        overlaps="run,takeover_codes",
    )
    base_image: Mapped[BaseImage | None] = relationship(
        back_populates="event",
        cascade="all, delete-orphan",
        uselist=False,
    )
    survey_collections: Mapped[list[SurveyCollection]] = relationship(
        back_populates="event",
        cascade="all, delete-orphan",
        order_by="SurveyCollection.created_at",
    )
    training_runs: Mapped[list[TrainingRun]] = relationship(
        back_populates="event",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )


class Checkpoint(Base):
    __tablename__ = "checkpoints"
    __table_args__ = (
        UniqueConstraint("event_id", "seq", name="uq_checkpoints_event_seq"),
        UniqueConstraint("event_id", "code", name="uq_checkpoints_event_code"),
        UniqueConstraint("bound_survey_point_id", name="uq_checkpoints_bound_survey_point"),
        CheckConstraint("kind IN ('START', 'CONTROL', 'FINISH')", name="ck_checkpoints_kind"),
        CheckConstraint("(kind != 'CONTROL') OR (code IS NOT NULL)", name="ck_checkpoints_control_code"),
        CheckConstraint(
            "(image_x IS NULL AND image_y IS NULL) OR "
            "(image_x IS NOT NULL AND image_y IS NOT NULL "
            "AND image_x >= 0 AND image_x <= 1 AND image_y >= 0 AND image_y <= 1)",
            name="ck_checkpoints_image_marker",
        ),
        CheckConstraint(
            "(lng_gcj02 IS NULL AND lat_gcj02 IS NULL) OR "
            "(lng_gcj02 IS NOT NULL AND lat_gcj02 IS NOT NULL)",
            name="ck_checkpoints_coordinates_pair",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("events.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    #: NULL only for IMAGE-mode draft points saved with a canvas centre before
    #: they are bound to a real survey point; ONLINE mode always writes both.
    lng_gcj02: Mapped[float | None] = mapped_column(Float, nullable=True)
    lat_gcj02: Mapped[float | None] = mapped_column(Float, nullable=True)
    code: Mapped[str | None] = mapped_column(String(16), nullable=True)
    #: Image-mode centre tapped on the uploaded picture, normalised to 0..1 of
    #: the *normalised* image (EXIF already applied). Both stay NULL until the
    #: admin marks the point; ONLINE events never write them.
    image_x: Mapped[float | None] = mapped_column(Float, nullable=True)
    image_y: Mapped[float | None] = mapped_column(Float, nullable=True)
    #: Drag-to-avoid offset of the leg-distance label, in printed millimetres.
    label_dx_mm: Mapped[float] = mapped_column(Float, nullable=False, default=0.0, server_default="0")
    label_dy_mm: Mapped[float] = mapped_column(Float, nullable=False, default=0.0, server_default="0")
    #: Stable client ID of the survey point this checkpoint was loaded from, so
    #: reloading a collection keeps already-marked centres for review.
    survey_point_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    #: The event's uploaded ``survey_points`` row this route point is bound to;
    #: its WGS84 coordinate was converted to ``lng_gcj02/lat_gcj02``. A survey
    #: point binds at most one checkpoint.
    bound_survey_point_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("survey_points.id", ondelete="SET NULL"),
        nullable=True,
    )

    event: Mapped[Event] = relationship(back_populates="checkpoints")


class BaseImage(Base):
    """Uploaded picture used by ``map_mode == "IMAGE"`` events.

    Deliberately decoupled from :class:`Event.basemap_meta`: AMap basemap
    parameters (zoom, ``wm_zoom``, bbox, scale denominator) do not apply to a
    locally printed picture, and ONLINE events keep ``basemap_meta`` untouched.
    """

    __tablename__ = "base_images"
    __table_args__ = (
        UniqueConstraint("event_id", name="uq_base_images_event_id"),
        CheckConstraint("mime_type IN ('image/jpeg', 'image/png')", name="ck_base_images_mime_type"),
        CheckConstraint(
            "render_mode IN ('BASE_MAP', 'FINISHED_MAP')",
            name="ck_base_images_render_mode",
        ),
        CheckConstraint("size_bytes > 0", name="ck_base_images_size_bytes"),
        CheckConstraint("width_px > 0 AND height_px > 0", name="ck_base_images_size_px"),
        CheckConstraint(
            "exif_orientation >= 1 AND exif_orientation <= 8",
            name="ck_base_images_exif_orientation",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("events.id", ondelete="CASCADE"),
        nullable=False,
    )
    storage_key: Mapped[str] = mapped_column(Text, nullable=False)
    original_filename: Mapped[str] = mapped_column(String(255), nullable=False)
    mime_type: Mapped[str] = mapped_column(String(32), nullable=False)
    #: How the renderer draws the printed map from this picture: ``BASE_MAP``
    #: redraws circles/codes/legs, ``FINISHED_MAP`` keeps the original picture
    #: and overlays leg distances. Rows stored before v1.3 default to BASE_MAP;
    #: IMG-2 keeps the value when a picture is replaced unless changed explicitly.
    render_mode: Mapped[str] = mapped_column(
        String(32), nullable=False, default="BASE_MAP", server_default="BASE_MAP"
    )
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    content_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    #: Pixel size *after* EXIF-orientation normalisation; this is the space the
    #: editor's normalised centre coordinates (``checkpoints.image_x/y``) refer to.
    width_px: Mapped[int] = mapped_column(Integer, nullable=False)
    height_px: Mapped[int] = mapped_column(Integer, nullable=False)
    #: Raw EXIF orientation value (1..8) that was applied, kept for auditing.
    exif_orientation: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    created_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)

    event: Mapped[Event] = relationship(back_populates="base_image")


class MapLibraryAsset(Base):
    """One picture saved to the shared online map library.

    Decoupled from any event: the Web map studio stores BASE_MAP (clean base)
    or FINISHED_MAP (course already drawn) exports here, and any IMAGE-mode
    draft event can import a copy as its ``BaseImage``.
    """

    __tablename__ = "map_library_assets"
    __table_args__ = (
        UniqueConstraint("name", name="uq_map_library_assets_name"),
        CheckConstraint("mime_type IN ('image/jpeg', 'image/png')", name="ck_map_library_assets_mime_type"),
        CheckConstraint(
            "render_mode IN ('BASE_MAP', 'FINISHED_MAP')",
            name="ck_map_library_assets_render_mode",
        ),
        CheckConstraint("size_bytes > 0", name="ck_map_library_assets_size_bytes"),
        CheckConstraint("width_px > 0 AND height_px > 0", name="ck_map_library_assets_size_px"),
        CheckConstraint(
            "exif_orientation >= 1 AND exif_orientation <= 8",
            name="ck_map_library_assets_exif_orientation",
        ),
        Index("ix_map_library_assets_render_mode", "render_mode"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    storage_key: Mapped[str] = mapped_column(Text, nullable=False)
    original_filename: Mapped[str] = mapped_column(String(255), nullable=False)
    mime_type: Mapped[str] = mapped_column(String(32), nullable=False)
    render_mode: Mapped[str] = mapped_column(
        String(32), nullable=False, default="BASE_MAP", server_default="BASE_MAP"
    )
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    content_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    width_px: Mapped[int] = mapped_column(Integer, nullable=False)
    height_px: Mapped[int] = mapped_column(Integer, nullable=False)
    exif_orientation: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    created_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)


class SurveyCollection(Base):
    """One offline survey batch uploaded from the App for a draft event.

    The row only exists once the App finished uploading, so membership is the
    server-side "uploaded / read-only" state. ``content_sha256`` is computed
    server-side from the normalised payload: retrying the same ``batch_id``
    with identical content returns the stored row (idempotent), while reusing
    the same ``batch_id`` with different content must answer ``409``.
    """

    __tablename__ = "survey_collections"
    __table_args__ = (
        UniqueConstraint("event_id", "batch_id", name="uq_survey_collections_event_batch"),
        CheckConstraint("point_count >= 0", name="ck_survey_collections_point_count"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("events.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    batch_id: Mapped[str] = mapped_column(String(128), nullable=False)
    name: Mapped[str | None] = mapped_column(String(100), nullable=True)
    content_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    point_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    device_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    created_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)

    event: Mapped[Event] = relationship(back_populates="survey_collections")
    points: Mapped[list[SurveyPoint]] = relationship(
        back_populates="collection",
        cascade="all, delete-orphan",
        order_by="SurveyPoint.seq",
    )


class SurveyPoint(Base):
    """One WGS84 point of a survey collection.

    The App only stores WGS84; the single GCJ-02 conversion happens when the
    web admin confirms a collection into ``checkpoints`` (IMG-2).
    """

    __tablename__ = "survey_points"
    __table_args__ = (
        UniqueConstraint(
            "collection_id",
            "client_point_id",
            name="uq_survey_points_collection_client_id",
        ),
        UniqueConstraint("collection_id", "seq", name="uq_survey_points_collection_seq"),
        CheckConstraint("lng_wgs84 >= -180 AND lng_wgs84 <= 180", name="ck_survey_points_lng"),
        CheckConstraint("lat_wgs84 >= -90 AND lat_wgs84 <= 90", name="ck_survey_points_lat"),
        CheckConstraint("accuracy_m IS NULL OR accuracy_m >= 0", name="ck_survey_points_accuracy"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    collection_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("survey_collections.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    #: App-generated stable ID: re-collecting or re-uploading keeps it, which is
    #: what lets a reload pair a point with its already-marked image centre.
    client_point_id: Mapped[str] = mapped_column(String(128), nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    lng_wgs84: Mapped[float] = mapped_column(Float, nullable=False)
    lat_wgs84: Mapped[float] = mapped_column(Float, nullable=False)
    accuracy_m: Mapped[float | None] = mapped_column(Float, nullable=True)
    captured_at_device: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)

    collection: Mapped[SurveyCollection] = relationship(back_populates="points")


class Athlete(Base):
    """A member-mode account identified by a normalised ``member_code``."""

    __tablename__ = "athletes"
    __table_args__ = (
        UniqueConstraint("member_code", name="uq_athletes_member_code"),
        CheckConstraint("token_version >= 1", name="ck_athletes_token_version"),
        CheckConstraint(
            "length(member_code) > 0 AND member_code NOT GLOB '*[^A-Z0-9_-]*'",
            name="ck_athletes_member_code",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    #: Stored already normalised: ``strip().upper()`` ASCII ``^[A-Z0-9_-]+$``.
    member_code: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    group_name: Mapped[str | None] = mapped_column(String(64), nullable=True)
    #: scrypt hash produced by the athlete auth service; plaintext is never stored.
    pin_hash: Mapped[str] = mapped_column(Text, nullable=False)
    token_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default="1")
    created_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)
    updated_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)

    runs: Mapped[list[Run]] = relationship(back_populates="athlete", passive_deletes="all")
    training_runs: Mapped[list[TrainingRun]] = relationship(
        back_populates="athlete", passive_deletes="all"
    )

    @validates("member_code")
    def _normalize_member_code(self, _key: str, value: Any) -> str:
        if not isinstance(value, str):
            raise ValueError("member_code must be a string")
        normalized = value.strip().upper()
        if not _MEMBER_CODE_RE.fullmatch(normalized):
            raise ValueError("member_code must match ^[A-Z0-9_-]+$ after strip().upper()")
        return normalized


class Run(Base):
    __tablename__ = "runs"
    __table_args__ = (
        UniqueConstraint("id", "event_id", name="uq_runs_id_event"),
        UniqueConstraint("event_id", "bib", name="uq_runs_event_bib"),
        UniqueConstraint("event_id", "join_request_id", name="uq_runs_event_join_request"),
        Index("ix_runs_event_device", "event_id", "device_id"),
        Index("ix_runs_event_phase", "event_id", "phase"),
        Index("ix_runs_upload_state", "upload_state"),
        CheckConstraint(
            "phase IN ('REGISTERED', 'RUNNING', 'FINISHING', 'SUBMITTED', 'CLOSED')",
            name="ck_runs_phase",
        ),
        CheckConstraint(
            "outcome IS NULL OR outcome IN ('VALID', 'INVALID', 'ABANDONED', 'DNF', 'INCOMPLETE_UPLOAD')",
            name="ck_runs_outcome",
        ),
        CheckConstraint(
            "appeal_state IN ('NONE', 'CONFIRMED', 'APPEALED', 'ACCEPTED', 'REJECTED', 'AUTO_LOCKED')",
            name="ck_runs_appeal_state",
        ),
        CheckConstraint(
            "clock_review_state IN ('NONE', 'PENDING', 'APPROVED', 'REJECTED')",
            name="ck_runs_clock_review_state",
        ),
        CheckConstraint(
            "upload_state IN ('NONE', 'FINISHING', 'UPLOADING', 'VERIFYING', 'READY')",
            name="ck_runs_upload_state",
        ),
        CheckConstraint(
            "finish_type IS NULL OR finish_type IN ('FINISHED', 'ABANDONED')",
            name="ck_runs_finish_type",
        ),
        CheckConstraint("token_version >= 1", name="ck_runs_token_version"),
        CheckConstraint(
            "track_status IN ('NONE', 'RECORDING', 'PARTIAL', 'UPLOADED', 'FAILED')",
            name="ck_runs_track_status",
        ),
        # A member run always names its athlete; a lightweight run never does.
        CheckConstraint(
            "(entry_mode = 'MEMBER' AND athlete_id IS NOT NULL) OR "
            "(entry_mode = 'LIGHTWEIGHT' AND athlete_id IS NULL)",
            name="ck_runs_entry_mode_athlete",
        ),
        # Lightweight mode records no continuous track at all.
        CheckConstraint(
            "entry_mode != 'LIGHTWEIGHT' OR track_status = 'NONE'",
            name="ck_runs_lightweight_no_track",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("events.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    player_name: Mapped[str] = mapped_column(String(100), nullable=False)
    bib: Mapped[str] = mapped_column(String(32), nullable=False)
    join_request_id: Mapped[str] = mapped_column(String(128), nullable=False)
    device_id: Mapped[str] = mapped_column(String(128), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(128), nullable=False)
    token_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    phase: Mapped[str] = mapped_column(String(32), nullable=False, default="REGISTERED", server_default="REGISTERED")
    outcome: Mapped[str | None] = mapped_column(String(32), nullable=True)
    appeal_state: Mapped[str] = mapped_column(String(32), nullable=False, default="NONE", server_default="NONE")
    appeal_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolve_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    started_at_device: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    finished_at_device: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    started_boot_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    finished_boot_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    started_elapsed_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    finished_elapsed_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    duration_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    server_started_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    last_contact_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    clock_anomaly: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    clock_review_state: Mapped[str] = mapped_column(
        String(32),
        nullable=False,
        default="NONE",
        server_default="NONE",
    )
    approved_duration_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    clock_review_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    clock_reviewed_by: Mapped[str | None] = mapped_column(String(128), nullable=True)
    upload_state: Mapped[str] = mapped_column(String(32), nullable=False, default="NONE", server_default="NONE")
    finish_type: Mapped[str | None] = mapped_column(String(32), nullable=True)
    expected_attempt_ids: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    finish_received_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    incomplete_upload_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    result_ready_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    result_detail: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    #: UTC ms of a waiting-list cancellation (``phase=CLOSED``, ``outcome=None``).
    #: The row and its bib are kept; ``NULL`` for every other record.
    registration_cancelled_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    #: Member-mode binding. ``RESTRICT`` keeps an athlete's race history alive.
    athlete_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey("athletes.id", ondelete="RESTRICT", name="fk_runs_athlete_id_athletes"),
        nullable=True,
        index=True,
    )
    entry_mode: Mapped[str] = mapped_column(
        String(16), nullable=False, default="LIGHTWEIGHT", server_default="LIGHTWEIGHT"
    )
    track_status: Mapped[str] = mapped_column(
        String(16), nullable=False, default="NONE", server_default="NONE"
    )
    #: Sealed list of ``segment_key`` values expected for this run's recording.
    expected_track_segments: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    #: Group snapshot captured at registration so later group edits do not rewrite history.
    group_name_snapshot: Mapped[str | None] = mapped_column(String(64), nullable=True)

    event: Mapped[Event] = relationship(back_populates="runs")
    athlete: Mapped[Athlete | None] = relationship(back_populates="runs")
    attempts: Mapped[list[PunchAttempt]] = relationship(
        back_populates="run",
        cascade="all, delete-orphan",
        order_by="PunchAttempt.attempt_seq",
    )
    takeover_codes: Mapped[list[TakeoverCode]] = relationship(
        back_populates="run",
        cascade="all, delete-orphan",
        overlaps="event,takeover_codes",
    )


class PunchAttempt(Base):
    __tablename__ = "punch_attempts"
    __table_args__ = (
        UniqueConstraint("run_id", "client_attempt_id", name="uq_punch_attempts_run_client_id"),
        UniqueConstraint("run_id", "attempt_seq", name="uq_punch_attempts_run_attempt_seq"),
        Index("ix_punch_attempts_ocr_status", "ocr_status"),
        CheckConstraint(
            "ocr_status IN ('SKIPPED_GPS_PASS', 'PENDING', 'DONE', 'FAILED')",
            name="ck_punch_attempts_ocr_status",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("runs.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    client_attempt_id: Mapped[str] = mapped_column(String(128), nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    attempt_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    captured_at_device: Mapped[int] = mapped_column(BigInteger, nullable=False)
    captured_boot_id: Mapped[str] = mapped_column(String(128), nullable=False)
    captured_elapsed_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    lng_wgs84: Mapped[float | None] = mapped_column(Float, nullable=True)
    lat_wgs84: Mapped[float | None] = mapped_column(Float, nullable=True)
    accuracy_m: Mapped[float | None] = mapped_column(Float, nullable=True)
    gps_fix_age_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    gps_provider: Mapped[str | None] = mapped_column(String(32), nullable=True)
    lng_gcj02: Mapped[float | None] = mapped_column(Float, nullable=True)
    lat_gcj02: Mapped[float | None] = mapped_column(Float, nullable=True)
    distance_m: Mapped[float | None] = mapped_column(Float, nullable=True)
    gps_pass: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    photo_path: Mapped[str] = mapped_column(Text, nullable=False)
    content_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    ocr_status: Mapped[str] = mapped_column(String(32), nullable=False, default="PENDING", server_default="PENDING")
    ocr_raw: Mapped[dict[str, Any] | list[Any] | None] = mapped_column(JSON, nullable=True)
    ocr_code: Mapped[str | None] = mapped_column(String(16), nullable=True)
    ocr_pass: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")

    run: Mapped[Run] = relationship(back_populates="attempts")


class TakeoverCode(Base):
    __tablename__ = "takeover_codes"
    __table_args__ = (
        UniqueConstraint("run_id", "request_id", name="uq_takeover_codes_run_request"),
        ForeignKeyConstraint(
            ["run_id", "event_id"],
            ["runs.id", "runs.event_id"],
            ondelete="CASCADE",
            name="fk_takeover_codes_run_event",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("events.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    run_id: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        index=True,
    )
    request_id: Mapped[str] = mapped_column(String(128), nullable=False)
    code_hash: Mapped[str] = mapped_column(String(128), unique=True, nullable=False)
    expires_at: Mapped[int] = mapped_column(BigInteger, nullable=False)
    consumed_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    created_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)

    event: Mapped[Event] = relationship(
        back_populates="takeover_codes",
        overlaps="run,takeover_codes",
    )
    run: Mapped[Run] = relationship(
        back_populates="takeover_codes",
        overlaps="event,takeover_codes",
    )

    @staticmethod
    def _check_event_run_consistency(
        current_event: Event | None,
        current_run: Run | None,
        current_event_id: int | None,
    ) -> None:
        run_event = current_run.__dict__.get("event") if current_run is not None else None
        # Until flush, the relationship can be the only source of a Run's event ID.
        events = [linked_event for linked_event in (current_event, run_event) if linked_event is not None]
        event_ids = {linked_event.id for linked_event in events if linked_event.id is not None}
        if current_event_id is not None:
            event_ids.add(current_event_id)
        if current_run is not None and current_run.event_id is not None:
            event_ids.add(current_run.event_id)

        unresolved = any(linked_event.id is None for linked_event in events)
        if len(event_ids) > 1 or (unresolved and (event_ids or len(set(events)) > 1)):
            raise ValueError("TakeoverCode and its run must refer to the same event")

    def __init__(self, **kwargs: Any) -> None:
        self._check_event_run_consistency(
            kwargs.get("event"),
            kwargs.get("run"),
            kwargs.get("event_id"),
        )
        super().__init__(**kwargs)

    @validates("event", "run", "event_id")
    def _validate_event_run_consistency(self, key: str, value: Any) -> Any:
        state = self.__dict__
        self._check_event_run_consistency(
            value if key == "event" else state.get("event"),
            value if key == "run" else state.get("run"),
            value if key == "event_id" else state.get("event_id"),
        )
        return value


class TrainingRun(Base):
    """One post-event reuse run. Physically isolated from race ``runs``."""

    __tablename__ = "training_runs"
    __table_args__ = (
        UniqueConstraint(
            "athlete_id", "client_training_id", name="uq_training_runs_athlete_client_training"
        ),
        CheckConstraint(
            "status IN ('IN_PROGRESS', 'SUBMITTED', 'ABANDONED')",
            name="ck_training_runs_status",
        ),
        CheckConstraint(
            "rule_version IN ('LEGACY', 'RETAKE_V2')", name="ck_training_runs_rule_version"
        ),
        CheckConstraint(
            "outcome IS NULL OR outcome IN ('VALID', 'INVALID', 'ABANDONED')",
            name="ck_training_runs_outcome",
        ),
        CheckConstraint(
            "track_status IN ('NONE', 'RECORDING', 'PARTIAL', 'UPLOADED', 'FAILED')",
            name="ck_training_runs_track_status",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("events.id", ondelete="CASCADE", name="fk_training_runs_event_id_events"),
        nullable=False,
        index=True,
    )
    athlete_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("athletes.id", ondelete="RESTRICT", name="fk_training_runs_athlete_id_athletes"),
        nullable=False,
        index=True,
    )
    #: App-generated idempotency key, unique per athlete.
    client_training_id: Mapped[str] = mapped_column(String(128), nullable=False)
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, default="IN_PROGRESS", server_default="IN_PROGRESS"
    )
    #: Rule snapshot used for out-of-order / retake scoring, copied from the event.
    rule_version: Mapped[str] = mapped_column(
        String(16), nullable=False, default="RETAKE_V2", server_default="RETAKE_V2"
    )
    group_name_snapshot: Mapped[str | None] = mapped_column(String(64), nullable=True)
    payload_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    started_at_device: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    started_boot_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    started_elapsed_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    server_started_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    finished_at_device: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    finished_boot_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    finished_elapsed_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    duration_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    clock_anomaly: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="0")
    outcome: Mapped[str | None] = mapped_column(String(16), nullable=True)
    #: Per-control scoring detail produced by the training finish step.
    punch_detail: Mapped[list[dict[str, Any]] | None] = mapped_column(JSON, nullable=True)
    track_status: Mapped[str] = mapped_column(
        String(16), nullable=False, default="NONE", server_default="NONE"
    )
    expected_track_segments: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    #: Fixed 72h window: both values are frozen by the first successful prepare.
    prepared_at: Mapped[int] = mapped_column(BigInteger, nullable=False)
    expires_at: Mapped[int] = mapped_column(BigInteger, nullable=False)
    finished_received_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    event: Mapped[Event] = relationship(back_populates="training_runs")
    athlete: Mapped[Athlete] = relationship(back_populates="training_runs")
    tracks: Mapped[list[RunTrack]] = relationship(
        back_populates="training_run",
        cascade="all, delete-orphan",
        order_by="RunTrack.segment_seq",
    )


class RunTrack(Base):
    """One gzip-compressed track segment owned by exactly one race or training run.

    ``RACE`` rows carry ``run_id`` + ``event_id`` and are guarded by the composite
    foreign key ``fk_run_tracks_run_event`` so a segment can never attach to a run
    of another event. ``TRAINING`` rows keep both race columns ``NULL`` and point at
    ``training_run_id`` instead. Partial unique indexes allow the same
    ``segment_key`` on different runs while rejecting duplicates within one owner.
    """

    __tablename__ = "run_tracks"
    __table_args__ = (
        CheckConstraint("owner_type IN ('RACE', 'TRAINING')", name="ck_run_tracks_owner_type"),
        CheckConstraint(
            "(owner_type = 'RACE' AND run_id IS NOT NULL AND event_id IS NOT NULL "
            "AND training_run_id IS NULL) OR "
            "(owner_type = 'TRAINING' AND run_id IS NULL AND event_id IS NULL "
            "AND training_run_id IS NOT NULL)",
            name="ck_run_tracks_ownership",
        ),
        CheckConstraint("segment_seq >= 1", name="ck_run_tracks_segment_seq"),
        CheckConstraint("point_count >= 0", name="ck_run_tracks_point_count"),
        CheckConstraint(
            "cleaned_point_count >= 0 AND cleaned_point_count <= point_count",
            name="ck_run_tracks_cleaned_point_count",
        ),
        CheckConstraint("total_distance_m >= 0", name="ck_run_tracks_total_distance_m"),
        ForeignKeyConstraint(
            ["run_id", "event_id"],
            ["runs.id", "runs.event_id"],
            ondelete="CASCADE",
            name="fk_run_tracks_run_event",
        ),
        Index("ix_run_tracks_event_id", "event_id"),
        Index(
            "uq_run_tracks_run_segment",
            "run_id",
            "segment_key",
            unique=True,
            sqlite_where=text("run_id IS NOT NULL"),
        ),
        Index(
            "uq_run_tracks_training_segment",
            "training_run_id",
            "segment_key",
            unique=True,
            sqlite_where=text("training_run_id IS NOT NULL"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    owner_type: Mapped[str] = mapped_column(String(16), nullable=False)
    #: Race ownership; both stay ``NULL`` for ``TRAINING`` rows.
    run_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    event_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    training_run_id: Mapped[int | None] = mapped_column(
        Integer,
        ForeignKey(
            "training_runs.id",
            ondelete="CASCADE",
            name="fk_run_tracks_training_run_id_training_runs",
        ),
        nullable=True,
    )
    segment_key: Mapped[str] = mapped_column(String(255), nullable=False)
    #: Server-assigned monotonically increasing order within the owning run.
    segment_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    start_boot_id: Mapped[str] = mapped_column(String(128), nullable=False)
    start_elapsed_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    content_sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    point_count: Mapped[int] = mapped_column(Integer, nullable=False)
    cleaned_point_count: Mapped[int] = mapped_column(Integer, nullable=False)
    total_distance_m: Mapped[float] = mapped_column(Float, nullable=False)
    #: gzip-compressed normalised NDJSON track points.
    points_blob: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    uploaded_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)

    training_run: Mapped[TrainingRun | None] = relationship(back_populates="tracks")


@sqlalchemy_event.listens_for(Session, "before_flush")
def _validate_takeover_codes_before_flush(session: Session, _flush_context: Any, _instances: Any) -> None:
    # Run.event / Run.event_id can be assigned after the code's attribute validators run.
    for code in session.new.union(session.dirty).difference(session.deleted):
        if isinstance(code, TakeoverCode):
            code._check_event_run_consistency(
                code.__dict__.get("event"), code.__dict__.get("run"), code.event_id
            )
