"""Record waiting-list cancellations on runs.

``runs.registration_cancelled_at`` (nullable UTC ms) marks a registration the
player cancelled before starting: the row keeps ``phase=CLOSED`` and
``outcome=None`` so no existing enum constraint changes, and the bib is never
reused. Existing rows stay ``NULL``.

Revision ID: 0006_run_registration_cancelled_at
Revises: 0005_event_rule_version
"""

from alembic import op
import sqlalchemy as sa

revision = "0006_run_registration_cancelled_at"
down_revision = "0005_event_rule_version"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A nullable column without a default is added in place; SQLite keeps the
    # table, its rows and every constraint untouched.
    op.add_column(
        "runs",
        sa.Column("registration_cancelled_at", sa.BigInteger(), nullable=True),
    )
    if op.get_bind().dialect.name == "sqlite":
        if op.get_bind().execute(sa.text("PRAGMA foreign_key_check")).fetchall():
            raise RuntimeError("Foreign key check failed after 0006")


def downgrade() -> None:
    with op.batch_alter_table("runs") as batch:
        batch.drop_column("registration_cancelled_at")
