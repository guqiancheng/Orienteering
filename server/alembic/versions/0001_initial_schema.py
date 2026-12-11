"""Initial Orienteering MVP v1 schema.

Revision ID: 0001_initial_schema
Revises:
Create Date: 2026-12-11 00:00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0001_initial_schema"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "events",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("status", sa.String(length=32), server_default="DRAFT", nullable=False),
        sa.Column("join_code", sa.String(length=16), nullable=True),
        sa.Column("gps_radius_m", sa.Integer(), server_default="25", nullable=False),
        sa.Column("admin_pin_hash", sa.Text(), nullable=False),
        sa.Column("map_mode", sa.String(length=32), server_default="ONLINE", nullable=False),
        sa.Column("basemap_meta", sa.JSON(), nullable=True),
        sa.Column("total_distance_m", sa.Float(), nullable=True),
        sa.Column("course_revision", sa.Integer(), server_default="1", nullable=False),
        sa.Column("artifact_revision", sa.Integer(), nullable=True),
        sa.Column("artifacts_meta", sa.JSON(), nullable=True),
        sa.Column("state_version", sa.Integer(), server_default="0", nullable=False),
        sa.Column("max_runners", sa.Integer(), server_default="50", nullable=False),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.Column("published_at", sa.BigInteger(), nullable=True),
        sa.Column("ended_at", sa.BigInteger(), nullable=True),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("join_code"),
        sa.CheckConstraint("status IN ('DRAFT', 'PUBLISHED', 'ENDED')", name="ck_events_status"),
        sa.CheckConstraint("gps_radius_m >= 5 AND gps_radius_m <= 100", name="ck_events_gps_radius_m"),
        sa.CheckConstraint("map_mode IN ('ONLINE', 'IMAGE')", name="ck_events_map_mode"),
        sa.CheckConstraint("max_runners >= 1", name="ck_events_max_runners"),
        sa.CheckConstraint("course_revision >= 1", name="ck_events_course_revision"),
        sa.CheckConstraint("state_version >= 0", name="ck_events_state_version"),
    )

    op.create_table(
        "checkpoints",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("lng_gcj02", sa.Float(), nullable=False),
        sa.Column("lat_gcj02", sa.Float(), nullable=False),
        sa.Column("code", sa.String(length=16), nullable=True),
        sa.ForeignKeyConstraint(["event_id"], ["events.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("event_id", "seq", name="uq_checkpoints_event_seq"),
        sa.UniqueConstraint("event_id", "code", name="uq_checkpoints_event_code"),
        sa.CheckConstraint("kind IN ('START', 'CONTROL', 'FINISH')", name="ck_checkpoints_kind"),
        sa.CheckConstraint("(kind != 'CONTROL') OR (code IS NOT NULL)", name="ck_checkpoints_control_code"),
    )
    op.create_index("ix_checkpoints_event_id", "checkpoints", ["event_id"], unique=False)

    op.create_table(
        "runs",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.Integer(), nullable=False),
        sa.Column("player_name", sa.String(length=100), nullable=False),
        sa.Column("bib", sa.String(length=32), nullable=False),
        sa.Column("join_request_id", sa.String(length=128), nullable=False),
        sa.Column("device_id", sa.String(length=128), nullable=False),
        sa.Column("token_hash", sa.String(length=128), nullable=False),
        sa.Column("token_version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("phase", sa.String(length=32), server_default="REGISTERED", nullable=False),
        sa.Column("outcome", sa.String(length=32), nullable=True),
        sa.Column("appeal_state", sa.String(length=32), server_default="NONE", nullable=False),
        sa.Column("appeal_reason", sa.Text(), nullable=True),
        sa.Column("resolve_note", sa.Text(), nullable=True),
        sa.Column("started_at_device", sa.BigInteger(), nullable=True),
        sa.Column("finished_at_device", sa.BigInteger(), nullable=True),
        sa.Column("started_boot_id", sa.String(length=128), nullable=True),
        sa.Column("finished_boot_id", sa.String(length=128), nullable=True),
        sa.Column("started_elapsed_ms", sa.BigInteger(), nullable=True),
        sa.Column("finished_elapsed_ms", sa.BigInteger(), nullable=True),
        sa.Column("duration_ms", sa.BigInteger(), nullable=True),
        sa.Column("server_started_at", sa.BigInteger(), nullable=True),
        sa.Column("last_contact_at", sa.BigInteger(), nullable=True),
        sa.Column("clock_anomaly", sa.Boolean(), server_default="0", nullable=False),
        sa.Column("clock_review_state", sa.String(length=32), server_default="NONE", nullable=False),
        sa.Column("approved_duration_ms", sa.BigInteger(), nullable=True),
        sa.Column("clock_review_note", sa.Text(), nullable=True),
        sa.Column("clock_reviewed_by", sa.String(length=128), nullable=True),
        sa.Column("upload_state", sa.String(length=32), server_default="NONE", nullable=False),
        sa.Column("finish_type", sa.String(length=32), nullable=True),
        sa.Column("expected_attempt_ids", sa.JSON(), nullable=True),
        sa.Column("finish_received_at", sa.BigInteger(), nullable=True),
        sa.Column("incomplete_upload_reason", sa.Text(), nullable=True),
        sa.Column("result_ready_at", sa.BigInteger(), nullable=True),
        sa.Column("result_detail", sa.JSON(), nullable=True),
        sa.ForeignKeyConstraint(["event_id"], ["events.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("id", "event_id", name="uq_runs_id_event"),
        sa.UniqueConstraint("event_id", "bib", name="uq_runs_event_bib"),
        sa.UniqueConstraint("event_id", "join_request_id", name="uq_runs_event_join_request"),
        sa.CheckConstraint(
            "phase IN ('REGISTERED', 'RUNNING', 'FINISHING', 'SUBMITTED', 'CLOSED')",
            name="ck_runs_phase",
        ),
        sa.CheckConstraint(
            "outcome IS NULL OR outcome IN ('VALID', 'INVALID', 'ABANDONED', 'DNF', 'INCOMPLETE_UPLOAD')",
            name="ck_runs_outcome",
        ),
        sa.CheckConstraint(
            "appeal_state IN ('NONE', 'CONFIRMED', 'APPEALED', 'ACCEPTED', 'REJECTED', 'AUTO_LOCKED')",
            name="ck_runs_appeal_state",
        ),
        sa.CheckConstraint(
            "clock_review_state IN ('NONE', 'PENDING', 'APPROVED', 'REJECTED')",
            name="ck_runs_clock_review_state",
        ),
        sa.CheckConstraint(
            "upload_state IN ('NONE', 'FINISHING', 'UPLOADING', 'VERIFYING', 'READY')",
            name="ck_runs_upload_state",
        ),
        sa.CheckConstraint(
            "finish_type IS NULL OR finish_type IN ('FINISHED', 'ABANDONED')",
            name="ck_runs_finish_type",
        ),
        sa.CheckConstraint("token_version >= 1", name="ck_runs_token_version"),
    )
    op.create_index("ix_runs_event_id", "runs", ["event_id"], unique=False)
    op.create_index("ix_runs_event_device", "runs", ["event_id", "device_id"], unique=False)
    op.create_index("ix_runs_event_phase", "runs", ["event_id", "phase"], unique=False)
    op.create_index("ix_runs_upload_state", "runs", ["upload_state"], unique=False)

    op.create_table(
        "punch_attempts",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("run_id", sa.Integer(), nullable=False),
        sa.Column("client_attempt_id", sa.String(length=128), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("attempt_seq", sa.Integer(), nullable=False),
        sa.Column("captured_at_device", sa.BigInteger(), nullable=False),
        sa.Column("captured_boot_id", sa.String(length=128), nullable=False),
        sa.Column("captured_elapsed_ms", sa.BigInteger(), nullable=False),
        sa.Column("lng_wgs84", sa.Float(), nullable=True),
        sa.Column("lat_wgs84", sa.Float(), nullable=True),
        sa.Column("accuracy_m", sa.Float(), nullable=True),
        sa.Column("gps_fix_age_ms", sa.BigInteger(), nullable=True),
        sa.Column("gps_provider", sa.String(length=32), nullable=True),
        sa.Column("lng_gcj02", sa.Float(), nullable=True),
        sa.Column("lat_gcj02", sa.Float(), nullable=True),
        sa.Column("distance_m", sa.Float(), nullable=True),
        sa.Column("gps_pass", sa.Boolean(), server_default="0", nullable=False),
        sa.Column("photo_path", sa.Text(), nullable=False),
        sa.Column("content_sha256", sa.String(length=64), nullable=False),
        sa.Column("ocr_status", sa.String(length=32), server_default="PENDING", nullable=False),
        sa.Column("ocr_raw", sa.JSON(), nullable=True),
        sa.Column("ocr_code", sa.String(length=16), nullable=True),
        sa.Column("ocr_pass", sa.Boolean(), server_default="0", nullable=False),
        sa.ForeignKeyConstraint(["run_id"], ["runs.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("run_id", "client_attempt_id", name="uq_punch_attempts_run_client_id"),
        sa.UniqueConstraint("run_id", "attempt_seq", name="uq_punch_attempts_run_attempt_seq"),
        sa.CheckConstraint(
            "ocr_status IN ('SKIPPED_GPS_PASS', 'PENDING', 'DONE', 'FAILED')",
            name="ck_punch_attempts_ocr_status",
        ),
    )
    op.create_index("ix_punch_attempts_run_id", "punch_attempts", ["run_id"], unique=False)
    op.create_index("ix_punch_attempts_ocr_status", "punch_attempts", ["ocr_status"], unique=False)

    op.create_table(
        "takeover_codes",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.Integer(), nullable=False),
        sa.Column("run_id", sa.Integer(), nullable=False),
        sa.Column("request_id", sa.String(length=128), nullable=False),
        sa.Column("code_hash", sa.String(length=128), nullable=False),
        sa.Column("expires_at", sa.BigInteger(), nullable=False),
        sa.Column("consumed_at", sa.BigInteger(), nullable=True),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.ForeignKeyConstraint(["event_id"], ["events.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(
            ["run_id", "event_id"],
            ["runs.id", "runs.event_id"],
            ondelete="CASCADE",
            name="fk_takeover_codes_run_event",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("code_hash"),
        sa.UniqueConstraint("run_id", "request_id", name="uq_takeover_codes_run_request"),
    )
    op.create_index("ix_takeover_codes_event_id", "takeover_codes", ["event_id"], unique=False)
    op.create_index("ix_takeover_codes_run_id", "takeover_codes", ["run_id"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_takeover_codes_run_id", table_name="takeover_codes")
    op.drop_index("ix_takeover_codes_event_id", table_name="takeover_codes")
    op.drop_table("takeover_codes")

    op.drop_index("ix_punch_attempts_ocr_status", table_name="punch_attempts")
    op.drop_index("ix_punch_attempts_run_id", table_name="punch_attempts")
    op.drop_table("punch_attempts")

    op.drop_index("ix_runs_upload_state", table_name="runs")
    op.drop_index("ix_runs_event_phase", table_name="runs")
    op.drop_index("ix_runs_event_device", table_name="runs")
    op.drop_index("ix_runs_event_id", table_name="runs")
    op.drop_table("runs")

    op.drop_index("ix_checkpoints_event_id", table_name="checkpoints")
    op.drop_table("checkpoints")

    op.drop_table("events")
