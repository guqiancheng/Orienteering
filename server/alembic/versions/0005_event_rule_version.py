"""Freeze scoring rules per event; existing events retain LEGACY.

Revision ID: 0005_event_rule_version
Revises: 0004_image_render_mode
"""
from alembic import op
import sqlalchemy as sa

revision = "0005_event_rule_version"
down_revision = "0004_image_render_mode"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("events") as batch:
        batch.add_column(sa.Column("rule_version", sa.String(16), nullable=False, server_default="LEGACY"))
        batch.create_check_constraint("ck_events_rule_version", "rule_version IN ('LEGACY', 'RETAKE_V2')")
    if op.get_bind().dialect.name == "sqlite":
        if op.get_bind().execute(sa.text("PRAGMA foreign_key_check")).fetchall():
            raise RuntimeError("Foreign key check failed after 0005")


def downgrade() -> None:
    with op.batch_alter_table("events") as batch:
        batch.drop_constraint("ck_events_rule_version", type_="check")
        batch.drop_column("rule_version")
