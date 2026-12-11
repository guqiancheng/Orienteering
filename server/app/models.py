"""SQLAlchemy 2.0 ORM models matching TECH_PLAN.md section 2."""

from __future__ import annotations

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
    String,
    Text,
    UniqueConstraint,
    event as sqlalchemy_event,
)
from sqlalchemy.orm import Mapped, Session, mapped_column, relationship, validates

from app.db import Base, utc_now_ms


class Event(Base):
    __tablename__ = "events"
    __table_args__ = (
        CheckConstraint("status IN ('DRAFT', 'PUBLISHED', 'ENDED')", name="ck_events_status"),
        CheckConstraint("gps_radius_m >= 5 AND gps_radius_m <= 100", name="ck_events_gps_radius_m"),
        CheckConstraint("map_mode IN ('ONLINE', 'IMAGE')", name="ck_events_map_mode"),
        CheckConstraint("max_runners >= 1", name="ck_events_max_runners"),
        CheckConstraint("course_revision >= 1", name="ck_events_course_revision"),
        CheckConstraint("state_version >= 0", name="ck_events_state_version"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="DRAFT", server_default="DRAFT")
    join_code: Mapped[str | None] = mapped_column(String(16), unique=True, nullable=True)
    gps_radius_m: Mapped[int] = mapped_column(Integer, nullable=False, default=25, server_default="25")
    admin_pin_hash: Mapped[str] = mapped_column(Text, nullable=False)
    map_mode: Mapped[str] = mapped_column(String(32), nullable=False, default="ONLINE", server_default="ONLINE")
    basemap_meta: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    total_distance_m: Mapped[float | None] = mapped_column(Float, nullable=True)
    course_revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    artifact_revision: Mapped[int | None] = mapped_column(Integer, nullable=True)
    artifacts_meta: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    state_version: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    max_runners: Mapped[int] = mapped_column(Integer, nullable=False, default=50, server_default="50")
    created_at: Mapped[int] = mapped_column(BigInteger, nullable=False, default=utc_now_ms)
    published_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    ended_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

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


class Checkpoint(Base):
    __tablename__ = "checkpoints"
    __table_args__ = (
        UniqueConstraint("event_id", "seq", name="uq_checkpoints_event_seq"),
        UniqueConstraint("event_id", "code", name="uq_checkpoints_event_code"),
        CheckConstraint("kind IN ('START', 'CONTROL', 'FINISH')", name="ck_checkpoints_kind"),
        CheckConstraint("(kind != 'CONTROL') OR (code IS NOT NULL)", name="ck_checkpoints_control_code"),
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
    lng_gcj02: Mapped[float] = mapped_column(Float, nullable=False)
    lat_gcj02: Mapped[float] = mapped_column(Float, nullable=False)
    code: Mapped[str | None] = mapped_column(String(16), nullable=True)

    event: Mapped[Event] = relationship(back_populates="checkpoints")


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

    event: Mapped[Event] = relationship(back_populates="runs")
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


@sqlalchemy_event.listens_for(Session, "before_flush")
def _validate_takeover_codes_before_flush(session: Session, _flush_context: Any, _instances: Any) -> None:
    # Run.event / Run.event_id can be assigned after the code's attribute validators run.
    for code in session.new.union(session.dirty).difference(session.deleted):
        if isinstance(code, TakeoverCode):
            code._check_event_run_consistency(
                code.__dict__.get("event"), code.__dict__.get("run"), code.event_id
            )
