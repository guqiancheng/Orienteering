"""Persist the printed-map render mode of uploaded pictures.

``base_images.render_mode`` distinguishes the two v1.3 image workflows:
``BASE_MAP`` (system redraws circles, codes and legs) and ``FINISHED_MAP``
(keep the original picture, overlay leg distances). Pictures stored before
v1.3 are backfilled to ``BASE_MAP``; the first upload of a new picture must
choose explicitly (IMG-2), and replacing the picture keeps the stored value
unless the admin explicitly changes it.

Revision ID: 0004_image_render_mode
Revises: 0003_image_map_survey
Create Date: 2026-12-14
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0004_image_render_mode"
down_revision: str | None = "0003_image_map_survey"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAMING_CONVENTION = {
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
}


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    # ``server_default`` backfills every picture uploaded before v1.3.
    with op.batch_alter_table(
        "base_images",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.add_column(
            sa.Column(
                "render_mode",
                sa.String(length=32),
                nullable=False,
                server_default="BASE_MAP",
            )
        )
        batch_op.create_check_constraint(
            "ck_base_images_render_mode",
            "render_mode IN ('BASE_MAP', 'FINISHED_MAP')",
        )

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(f"SQLite foreign_key_check failed after 0004 upgrade: {violations}")


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    with op.batch_alter_table(
        "base_images",
        recreate="always" if is_sqlite else "auto",
        naming_convention=_NAMING_CONVENTION,
    ) as batch_op:
        batch_op.drop_constraint("ck_base_images_render_mode", type_="check")
        batch_op.drop_column("render_mode")

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(f"SQLite foreign_key_check failed after 0004 downgrade: {violations}")
