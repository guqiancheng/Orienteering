"""Add image-map picture metadata, survey collections and checkpoint markers.

Image-mode data is stored beside the AMap columns instead of inside
``events.basemap_meta`` so ONLINE events keep exactly their previous shape.

Revision ID: 0003_image_map_survey
Revises: 0002_takeover_same_event_fk
Create Date: 2026-12-14
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0003_image_map_survey"
down_revision: str | None = "0002_takeover_same_event_fk"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAMING_CONVENTION = {
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
}


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    # NULL keeps every existing ONLINE event on the untouched AMap path.
    op.add_column("events", sa.Column("distance_style", sa.JSON(), nullable=True))

    with op.batch_alter_table(
        "checkpoints",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.add_column(sa.Column("image_x", sa.Float(), nullable=True))
        batch_op.add_column(sa.Column("image_y", sa.Float(), nullable=True))
        batch_op.add_column(
            sa.Column("label_dx_mm", sa.Float(), nullable=False, server_default="0")
        )
        batch_op.add_column(
            sa.Column("label_dy_mm", sa.Float(), nullable=False, server_default="0")
        )
        batch_op.add_column(sa.Column("survey_point_id", sa.String(length=128), nullable=True))
        batch_op.create_check_constraint(
            "ck_checkpoints_image_marker",
            "(image_x IS NULL AND image_y IS NULL) OR "
            "(image_x IS NOT NULL AND image_y IS NOT NULL "
            "AND image_x >= 0 AND image_x <= 1 AND image_y >= 0 AND image_y <= 1)",
        )

    op.create_table(
        "base_images",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.Integer(), nullable=False),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column("original_filename", sa.String(length=255), nullable=False),
        sa.Column("mime_type", sa.String(length=32), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("content_sha256", sa.String(length=64), nullable=False),
        sa.Column("width_px", sa.Integer(), nullable=False),
        sa.Column("height_px", sa.Integer(), nullable=False),
        sa.Column("exif_orientation", sa.Integer(), server_default="1", nullable=False),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.ForeignKeyConstraint(["event_id"], ["events.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("event_id", name="uq_base_images_event_id"),
        sa.CheckConstraint(
            "mime_type IN ('image/jpeg', 'image/png')",
            name="ck_base_images_mime_type",
        ),
        sa.CheckConstraint("size_bytes > 0", name="ck_base_images_size_bytes"),
        sa.CheckConstraint("width_px > 0 AND height_px > 0", name="ck_base_images_size_px"),
        sa.CheckConstraint(
            "exif_orientation >= 1 AND exif_orientation <= 8",
            name="ck_base_images_exif_orientation",
        ),
    )

    op.create_table(
        "survey_collections",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.Integer(), nullable=False),
        sa.Column("batch_id", sa.String(length=128), nullable=False),
        sa.Column("name", sa.String(length=100), nullable=True),
        sa.Column("content_sha256", sa.String(length=64), nullable=False),
        sa.Column("point_count", sa.Integer(), server_default="0", nullable=False),
        sa.Column("device_id", sa.String(length=128), nullable=True),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.ForeignKeyConstraint(["event_id"], ["events.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("event_id", "batch_id", name="uq_survey_collections_event_batch"),
        sa.CheckConstraint("point_count >= 0", name="ck_survey_collections_point_count"),
    )
    op.create_index(
        "ix_survey_collections_event_id", "survey_collections", ["event_id"], unique=False
    )

    op.create_table(
        "survey_points",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("collection_id", sa.Integer(), nullable=False),
        sa.Column("client_point_id", sa.String(length=128), nullable=False),
        sa.Column("seq", sa.Integer(), nullable=False),
        sa.Column("lng_wgs84", sa.Float(), nullable=False),
        sa.Column("lat_wgs84", sa.Float(), nullable=False),
        sa.Column("accuracy_m", sa.Float(), nullable=True),
        sa.Column("captured_at_device", sa.BigInteger(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.ForeignKeyConstraint(["collection_id"], ["survey_collections.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "collection_id",
            "client_point_id",
            name="uq_survey_points_collection_client_id",
        ),
        sa.UniqueConstraint("collection_id", "seq", name="uq_survey_points_collection_seq"),
        sa.CheckConstraint("lng_wgs84 >= -180 AND lng_wgs84 <= 180", name="ck_survey_points_lng"),
        sa.CheckConstraint("lat_wgs84 >= -90 AND lat_wgs84 <= 90", name="ck_survey_points_lat"),
        sa.CheckConstraint("accuracy_m IS NULL OR accuracy_m >= 0", name="ck_survey_points_accuracy"),
    )
    op.create_index("ix_survey_points_collection_id", "survey_points", ["collection_id"], unique=False)

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(f"SQLite foreign_key_check failed after 0003 upgrade: {violations}")


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    op.drop_index("ix_survey_points_collection_id", table_name="survey_points")
    op.drop_table("survey_points")

    op.drop_index("ix_survey_collections_event_id", table_name="survey_collections")
    op.drop_table("survey_collections")

    op.drop_table("base_images")

    with op.batch_alter_table(
        "checkpoints",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.drop_constraint("ck_checkpoints_image_marker", type_="check")
        batch_op.drop_column("survey_point_id")
        batch_op.drop_column("label_dy_mm")
        batch_op.drop_column("label_dx_mm")
        batch_op.drop_column("image_y")
        batch_op.drop_column("image_x")

    with op.batch_alter_table(
        "events",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.drop_column("distance_style")

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(f"SQLite foreign_key_check failed after 0003 downgrade: {violations}")
