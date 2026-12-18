"""Unified v2.3 P0 migration: member athletes, training reuse and track segments.

Creates ``athletes``, ``training_runs`` and ``run_tracks``; adds the event
media/training policy columns; extends ``runs`` with member binding, entry mode,
track status and sealed track segments. Every existing run is backfilled as a
legacy lightweight run (``LIGHTWEIGHT`` / ``NULL`` / ``NONE`` / ``NULL``), and
every existing event keeps post-event training enabled.

Revision ID: 0008_v2_contracts_and_member_mode
Revises: 0007_map_library_point_binding
Create Date: 2026-12-18
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0008_v2_contracts_and_member_mode"
down_revision: str | None = "0007_map_library_point_binding"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAMING_CONVENTION = {
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
}


def _assert_foreign_keys_clean(bind: sa.Connection, step: str) -> None:
    if bind.dialect.name != "sqlite":
        return
    violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
    if violations:
        raise RuntimeError(f"SQLite foreign_key_check failed after 0008 {step}: {violations}")


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    op.create_table(
        "athletes",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("member_code", sa.String(length=64), nullable=False),
        sa.Column("name", sa.String(length=100), nullable=False),
        sa.Column("group_name", sa.String(length=64), nullable=True),
        sa.Column("pin_hash", sa.Text(), nullable=False),
        sa.Column("token_version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("is_active", sa.Boolean(), server_default="1", nullable=False),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.Column("updated_at", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("member_code", name="uq_athletes_member_code"),
        sa.CheckConstraint("token_version >= 1", name="ck_athletes_token_version"),
        sa.CheckConstraint(
            "length(member_code) > 0 AND member_code NOT GLOB '*[^A-Z0-9_-]*'",
            name="ck_athletes_member_code",
        ),
    )

    op.create_table(
        "training_runs",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.Integer(), nullable=False),
        sa.Column("athlete_id", sa.Integer(), nullable=False),
        sa.Column("client_training_id", sa.String(length=128), nullable=False),
        sa.Column("status", sa.String(length=16), server_default="IN_PROGRESS", nullable=False),
        sa.Column("rule_version", sa.String(length=16), server_default="RETAKE_V2", nullable=False),
        sa.Column("group_name_snapshot", sa.String(length=64), nullable=True),
        sa.Column("payload_sha256", sa.String(length=64), nullable=True),
        sa.Column("started_at_device", sa.BigInteger(), nullable=True),
        sa.Column("started_boot_id", sa.String(length=128), nullable=True),
        sa.Column("started_elapsed_ms", sa.BigInteger(), nullable=True),
        sa.Column("server_started_at", sa.BigInteger(), nullable=True),
        sa.Column("finished_at_device", sa.BigInteger(), nullable=True),
        sa.Column("finished_boot_id", sa.String(length=128), nullable=True),
        sa.Column("finished_elapsed_ms", sa.BigInteger(), nullable=True),
        sa.Column("duration_ms", sa.BigInteger(), nullable=True),
        sa.Column("clock_anomaly", sa.Boolean(), server_default="0", nullable=False),
        sa.Column("outcome", sa.String(length=16), nullable=True),
        sa.Column("punch_detail", sa.JSON(), nullable=True),
        sa.Column("track_status", sa.String(length=16), server_default="NONE", nullable=False),
        sa.Column("expected_track_segments", sa.JSON(), nullable=True),
        sa.Column("prepared_at", sa.BigInteger(), nullable=False),
        sa.Column("expires_at", sa.BigInteger(), nullable=False),
        sa.Column("finished_received_at", sa.BigInteger(), nullable=True),
        sa.PrimaryKeyConstraint("id"),
        sa.ForeignKeyConstraint(
            ["event_id"], ["events.id"], ondelete="CASCADE", name="fk_training_runs_event_id_events"
        ),
        sa.ForeignKeyConstraint(
            ["athlete_id"],
            ["athletes.id"],
            ondelete="RESTRICT",
            name="fk_training_runs_athlete_id_athletes",
        ),
        sa.UniqueConstraint(
            "athlete_id",
            "client_training_id",
            name="uq_training_runs_athlete_client_training",
        ),
        sa.CheckConstraint(
            "status IN ('IN_PROGRESS', 'SUBMITTED', 'ABANDONED')",
            name="ck_training_runs_status",
        ),
        sa.CheckConstraint(
            "rule_version IN ('LEGACY', 'RETAKE_V2')",
            name="ck_training_runs_rule_version",
        ),
        sa.CheckConstraint(
            "outcome IS NULL OR outcome IN ('VALID', 'INVALID', 'ABANDONED')",
            name="ck_training_runs_outcome",
        ),
        sa.CheckConstraint(
            "track_status IN ('NONE', 'RECORDING', 'PARTIAL', 'UPLOADED', 'FAILED')",
            name="ck_training_runs_track_status",
        ),
    )
    op.create_index("ix_training_runs_event_id", "training_runs", ["event_id"], unique=False)
    op.create_index("ix_training_runs_athlete_id", "training_runs", ["athlete_id"], unique=False)

    op.create_table(
        "run_tracks",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("owner_type", sa.String(length=16), nullable=False),
        sa.Column("run_id", sa.Integer(), nullable=True),
        sa.Column("event_id", sa.Integer(), nullable=True),
        sa.Column("training_run_id", sa.Integer(), nullable=True),
        sa.Column("segment_key", sa.String(length=255), nullable=False),
        sa.Column("segment_seq", sa.Integer(), nullable=False),
        sa.Column("start_boot_id", sa.String(length=128), nullable=False),
        sa.Column("start_elapsed_ms", sa.BigInteger(), nullable=False),
        sa.Column("content_sha256", sa.String(length=64), nullable=False),
        sa.Column("point_count", sa.Integer(), nullable=False),
        sa.Column("cleaned_point_count", sa.Integer(), nullable=False),
        sa.Column("total_distance_m", sa.Float(), nullable=False),
        sa.Column("points_blob", sa.LargeBinary(), nullable=False),
        sa.Column("uploaded_at", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.ForeignKeyConstraint(
            ["run_id", "event_id"],
            ["runs.id", "runs.event_id"],
            ondelete="CASCADE",
            name="fk_run_tracks_run_event",
        ),
        sa.ForeignKeyConstraint(
            ["training_run_id"],
            ["training_runs.id"],
            ondelete="CASCADE",
            name="fk_run_tracks_training_run_id_training_runs",
        ),
        sa.CheckConstraint("owner_type IN ('RACE', 'TRAINING')", name="ck_run_tracks_owner_type"),
        sa.CheckConstraint(
            "(owner_type = 'RACE' AND run_id IS NOT NULL AND event_id IS NOT NULL "
            "AND training_run_id IS NULL) OR "
            "(owner_type = 'TRAINING' AND run_id IS NULL AND event_id IS NULL "
            "AND training_run_id IS NOT NULL)",
            name="ck_run_tracks_ownership",
        ),
        sa.CheckConstraint("segment_seq >= 1", name="ck_run_tracks_segment_seq"),
        sa.CheckConstraint("point_count >= 0", name="ck_run_tracks_point_count"),
        sa.CheckConstraint(
            "cleaned_point_count >= 0 AND cleaned_point_count <= point_count",
            name="ck_run_tracks_cleaned_point_count",
        ),
        sa.CheckConstraint("total_distance_m >= 0", name="ck_run_tracks_total_distance_m"),
    )
    op.create_index("ix_run_tracks_event_id", "run_tracks", ["event_id"], unique=False)
    op.create_index(
        "uq_run_tracks_run_segment",
        "run_tracks",
        ["run_id", "segment_key"],
        unique=True,
        sqlite_where=sa.text("run_id IS NOT NULL"),
    )
    op.create_index(
        "uq_run_tracks_training_segment",
        "run_tracks",
        ["training_run_id", "segment_key"],
        unique=True,
        sqlite_where=sa.text("training_run_id IS NOT NULL"),
    )

    # Events: photo-purge timestamp and the post-event training switch. Existing
    # events keep training enabled by the NOT NULL server default.
    op.add_column("events", sa.Column("photo_purged_at", sa.BigInteger(), nullable=True))
    op.add_column(
        "events",
        sa.Column(
            "allow_post_event_training",
            sa.Boolean(),
            server_default="1",
            nullable=False,
        ),
    )

    # Runs: one batch rebuild adds the member binding, entry mode, track status,
    # sealed track segments and group snapshot plus the three new constraints.
    with op.batch_alter_table(
        "runs",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.add_column(sa.Column("athlete_id", sa.Integer(), nullable=True))
        batch_op.add_column(
            sa.Column("entry_mode", sa.String(length=16), server_default="LIGHTWEIGHT", nullable=False)
        )
        batch_op.add_column(
            sa.Column("track_status", sa.String(length=16), server_default="NONE", nullable=False)
        )
        batch_op.add_column(sa.Column("expected_track_segments", sa.JSON(), nullable=True))
        batch_op.add_column(sa.Column("group_name_snapshot", sa.String(length=64), nullable=True))
        batch_op.create_foreign_key(
            "fk_runs_athlete_id_athletes",
            "athletes",
            ["athlete_id"],
            ["id"],
            ondelete="RESTRICT",
        )
        batch_op.create_check_constraint(
            "ck_runs_entry_mode_athlete",
            "(entry_mode = 'MEMBER' AND athlete_id IS NOT NULL) OR "
            "(entry_mode = 'LIGHTWEIGHT' AND athlete_id IS NULL)",
        )
        batch_op.create_check_constraint(
            "ck_runs_lightweight_no_track",
            "entry_mode != 'LIGHTWEIGHT' OR track_status = 'NONE'",
        )
        batch_op.create_check_constraint(
            "ck_runs_track_status",
            "track_status IN ('NONE', 'RECORDING', 'PARTIAL', 'UPLOADED', 'FAILED')",
        )
    op.create_index("ix_runs_athlete_id", "runs", ["athlete_id"], unique=False)

    # Explicit backfill: every pre-0008 run is a legacy lightweight run with no
    # athlete, no track and no sealed segment list. Events default to allowing
    # post-event training.
    op.execute(
        sa.text(
            "UPDATE runs SET entry_mode = 'LIGHTWEIGHT', athlete_id = NULL, "
            "track_status = 'NONE', expected_track_segments = NULL, "
            "group_name_snapshot = NULL"
        )
    )
    op.execute(sa.text("UPDATE events SET allow_post_event_training = 1"))

    _assert_foreign_keys_clean(bind, "upgrade")


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    op.drop_index("uq_run_tracks_training_segment", table_name="run_tracks")
    op.drop_index("uq_run_tracks_run_segment", table_name="run_tracks")
    op.drop_index("ix_run_tracks_event_id", table_name="run_tracks")
    op.drop_table("run_tracks")

    op.drop_index("ix_training_runs_athlete_id", table_name="training_runs")
    op.drop_index("ix_training_runs_event_id", table_name="training_runs")
    op.drop_table("training_runs")

    op.drop_index("ix_runs_athlete_id", table_name="runs")
    with op.batch_alter_table(
        "runs",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.drop_constraint("ck_runs_entry_mode_athlete", type_="check")
        batch_op.drop_constraint("ck_runs_lightweight_no_track", type_="check")
        batch_op.drop_constraint("ck_runs_track_status", type_="check")
        batch_op.drop_constraint("fk_runs_athlete_id_athletes", type_="foreignkey")
        batch_op.drop_column("group_name_snapshot")
        batch_op.drop_column("expected_track_segments")
        batch_op.drop_column("track_status")
        batch_op.drop_column("entry_mode")
        batch_op.drop_column("athlete_id")

    with op.batch_alter_table("events", recreate="always" if is_sqlite else "auto") as batch_op:
        batch_op.drop_column("allow_post_event_training")
        batch_op.drop_column("photo_purged_at")

    op.drop_table("athletes")

    _assert_foreign_keys_clean(bind, "downgrade")
