"""Add the online map library and optional route-point survey binding.

``map_library_assets`` stores pictures shared across events. IMAGE-mode draft
route points may now keep a canvas centre (``image_x/image_y``) before a real
GPS coordinate exists: ``checkpoints.lng_gcj02/lat_gcj02`` become nullable and
``bound_survey_point_id`` links a point to one of the event's survey points.

Revision ID: 0007_map_library_point_binding
Revises: 0006_run_registration_cancelled_at
Create Date: 2026-12-16
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0007_map_library_point_binding"
down_revision: str | None = "0006_run_registration_cancelled_at"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAMING_CONVENTION = {
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
}


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    op.create_table(
        "map_library_assets",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("storage_key", sa.Text(), nullable=False),
        sa.Column("original_filename", sa.String(length=255), nullable=False),
        sa.Column("mime_type", sa.String(length=32), nullable=False),
        sa.Column("render_mode", sa.String(length=32), server_default="BASE_MAP", nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("content_sha256", sa.String(length=64), nullable=False),
        sa.Column("width_px", sa.Integer(), nullable=False),
        sa.Column("height_px", sa.Integer(), nullable=False),
        sa.Column("exif_orientation", sa.Integer(), server_default="1", nullable=False),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("name", name="uq_map_library_assets_name"),
        sa.CheckConstraint(
            "mime_type IN ('image/jpeg', 'image/png')",
            name="ck_map_library_assets_mime_type",
        ),
        sa.CheckConstraint(
            "render_mode IN ('BASE_MAP', 'FINISHED_MAP')",
            name="ck_map_library_assets_render_mode",
        ),
        sa.CheckConstraint("size_bytes > 0", name="ck_map_library_assets_size_bytes"),
        sa.CheckConstraint("width_px > 0 AND height_px > 0", name="ck_map_library_assets_size_px"),
        sa.CheckConstraint(
            "exif_orientation >= 1 AND exif_orientation <= 8",
            name="ck_map_library_assets_exif_orientation",
        ),
    )
    op.create_index(
        "ix_map_library_assets_render_mode",
        "map_library_assets",
        ["render_mode"],
        unique=False,
    )

    with op.batch_alter_table(
        "checkpoints",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.alter_column("lng_gcj02", existing_type=sa.Float(), nullable=True)
        batch_op.alter_column("lat_gcj02", existing_type=sa.Float(), nullable=True)
        batch_op.add_column(sa.Column("bound_survey_point_id", sa.Integer(), nullable=True))
        batch_op.create_foreign_key(
            "fk_checkpoints_bound_survey_point",
            "survey_points",
            ["bound_survey_point_id"],
            ["id"],
            ondelete="SET NULL",
        )
        batch_op.create_unique_constraint(
            "uq_checkpoints_bound_survey_point", ["bound_survey_point_id"]
        )
        batch_op.create_check_constraint(
            "ck_checkpoints_coordinates_pair",
            "(lng_gcj02 IS NULL AND lat_gcj02 IS NULL) OR "
            "(lng_gcj02 IS NOT NULL AND lat_gcj02 IS NOT NULL)",
        )

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(
                f"SQLite foreign_key_check failed after 0007 upgrade: {violations}"
            )


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    with op.batch_alter_table(
        "checkpoints",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.drop_constraint("ck_checkpoints_coordinates_pair", type_="check")
        batch_op.drop_constraint("uq_checkpoints_bound_survey_point", type_="unique")
        batch_op.drop_constraint("fk_checkpoints_bound_survey_point", type_="foreignkey")
        batch_op.drop_column("bound_survey_point_id")
        batch_op.alter_column("lng_gcj02", existing_type=sa.Float(), nullable=False)
        batch_op.alter_column("lat_gcj02", existing_type=sa.Float(), nullable=False)

    op.drop_index("ix_map_library_assets_render_mode", table_name="map_library_assets")
    op.drop_table("map_library_assets")

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(
                f"SQLite foreign_key_check failed after 0007 downgrade: {violations}"
            )
