"""Add event soft-delete, format_tag and cloned_from_event_id columns.

Revision ID: 0009_event_soft_delete_format_clone
Revises: 0008_v2_contracts_and_member_mode
Create Date: 2026-12-22
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0009_event_soft_delete_format_clone"
down_revision: str | None = "0008_v2_contracts_and_member_mode"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _assert_foreign_keys_clean(bind: sa.Connection, step: str) -> None:
    if bind.dialect.name != "sqlite":
        return
    violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
    if violations:
        raise RuntimeError(f"SQLite foreign_key_check failed after 0009 {step}: {violations}")


def upgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table("events") as batch_op:
        batch_op.add_column(sa.Column("deleted_at", sa.BigInteger(), nullable=True))
        batch_op.add_column(
            sa.Column(
                "format_tag",
                sa.String(length=32),
                nullable=False,
                server_default="STANDARD",
            )
        )
        batch_op.add_column(sa.Column("cloned_from_event_id", sa.Integer(), nullable=True))
        batch_op.create_check_constraint(
            "ck_events_format_tag",
            "format_tag IN ('STANDARD', 'MICRO', 'SCORE', 'NIGHT')",
        )
        batch_op.create_foreign_key(
            "fk_events_cloned_from_event_id",
            "events",
            ["cloned_from_event_id"],
            ["id"],
            ondelete="SET NULL",
        )
        batch_op.create_index("ix_events_deleted_at", ["deleted_at"], unique=False)
    _assert_foreign_keys_clean(bind, "upgrade")


def downgrade() -> None:
    bind = op.get_bind()
    with op.batch_alter_table("events") as batch_op:
        batch_op.drop_index("ix_events_deleted_at")
        batch_op.drop_constraint("fk_events_cloned_from_event_id", type_="foreignkey")
        batch_op.drop_constraint("ck_events_format_tag", type_="check")
        batch_op.drop_column("cloned_from_event_id")
        batch_op.drop_column("format_tag")
        batch_op.drop_column("deleted_at")
    _assert_foreign_keys_clean(bind, "downgrade")
