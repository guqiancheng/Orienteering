"""Enforce same-event composite foreign key on takeover_codes.

Revision ID: 0002_takeover_same_event_fk
Revises: 0001_initial_schema
Create Date: 2026-12-11
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0002_takeover_same_event_fk"
down_revision: str | None = "0001_initial_schema"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAMING_CONVENTION = {
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
}


def _assert_no_cross_event_takeover_codes(bind: sa.Connection) -> None:
    dirty_rows = bind.execute(
        sa.text(
            "SELECT tc.id, tc.event_id, tc.run_id, r.event_id AS run_event_id "
            "FROM takeover_codes tc "
            "LEFT JOIN runs r ON r.id = tc.run_id "
            "WHERE r.id IS NULL OR r.event_id != tc.event_id "
            "ORDER BY tc.id"
        )
    ).fetchall()
    if dirty_rows:
        details = ", ".join(
            f"id={row[0]}(event_id={row[1]},run_id={row[2]},run_event_id={row[3]})"
            for row in dirty_rows
        )
        raise RuntimeError(
            "Cannot enforce same-event takeover_codes foreign key; "
            f"resolve inconsistent rows first: {details}"
        )


def _sqlite_toggle_fk(bind: sa.Connection, enabled: bool) -> None:
    flag = "ON" if enabled else "OFF"
    with op.get_context().autocommit_block():
        bind.execute(sa.text(f"PRAGMA foreign_keys = {flag}"))


def upgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    _assert_no_cross_event_takeover_codes(bind)

    inspector = sa.inspect(bind)
    run_uqs = {uq.get("name") for uq in inspector.get_unique_constraints("runs")}
    tc_fks = inspector.get_foreign_keys("takeover_codes")
    has_composite_fk = any(
        fk.get("referred_table") == "runs"
        and fk.get("constrained_columns") == ["run_id", "event_id"]
        and fk.get("referred_columns") == ["id", "event_id"]
        for fk in tc_fks
    )
    single_run_fk = next(
        (
            fk
            for fk in tc_fks
            if fk.get("referred_table") == "runs"
            and fk.get("constrained_columns") == ["run_id"]
            and fk.get("referred_columns") == ["id"]
        ),
        None,
    )

    if is_sqlite:
        _sqlite_toggle_fk(bind, False)
    try:
        if "uq_runs_id_event" not in run_uqs:
            with op.batch_alter_table("runs", recreate="always" if is_sqlite else "auto") as batch_op:
                batch_op.create_unique_constraint("uq_runs_id_event", ["id", "event_id"])

        if single_run_fk is not None or not has_composite_fk:
            with op.batch_alter_table(
                "takeover_codes",
                recreate="always" if is_sqlite else "auto",
                naming_convention=_NAMING_CONVENTION,
            ) as batch_op:
                if single_run_fk is not None:
                    fk_name = single_run_fk.get("name") or "fk_takeover_codes_run_id_runs"
                    batch_op.drop_constraint(fk_name, type_="foreignkey")
                if not has_composite_fk:
                    batch_op.create_foreign_key(
                        "fk_takeover_codes_run_event",
                        "runs",
                        ["run_id", "event_id"],
                        ["id", "event_id"],
                        ondelete="CASCADE",
                    )
    finally:
        if is_sqlite:
            _sqlite_toggle_fk(bind, True)

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(f"SQLite foreign_key_check failed after 0002 upgrade: {violations}")


def downgrade() -> None:
    bind = op.get_bind()
    is_sqlite = bind.dialect.name == "sqlite"

    inspector = sa.inspect(bind)
    run_uqs = {uq.get("name") for uq in inspector.get_unique_constraints("runs")}
    tc_fks = inspector.get_foreign_keys("takeover_codes")
    composite_fk = next(
        (
            fk
            for fk in tc_fks
            if fk.get("referred_table") == "runs"
            and fk.get("constrained_columns") == ["run_id", "event_id"]
            and fk.get("referred_columns") == ["id", "event_id"]
        ),
        None,
    )
    has_single_run_fk = any(
        fk.get("referred_table") == "runs"
        and fk.get("constrained_columns") == ["run_id"]
        and fk.get("referred_columns") == ["id"]
        for fk in tc_fks
    )

    if is_sqlite:
        _sqlite_toggle_fk(bind, False)
    try:
        if composite_fk is not None or not has_single_run_fk:
            with op.batch_alter_table(
                "takeover_codes",
                recreate="always" if is_sqlite else "auto",
                naming_convention=_NAMING_CONVENTION,
            ) as batch_op:
                if composite_fk is not None:
                    fk_name = composite_fk.get("name") or "fk_takeover_codes_run_event"
                    batch_op.drop_constraint(fk_name, type_="foreignkey")
                if not has_single_run_fk:
                    batch_op.create_foreign_key(
                        "fk_takeover_codes_run_id_runs",
                        "runs",
                        ["run_id"],
                        ["id"],
                        ondelete="CASCADE",
                    )

        if "uq_runs_id_event" in run_uqs:
            with op.batch_alter_table("runs", recreate="always" if is_sqlite else "auto") as batch_op:
                batch_op.drop_constraint("uq_runs_id_event", type_="unique")
    finally:
        if is_sqlite:
            _sqlite_toggle_fk(bind, True)

    if is_sqlite:
        violations = bind.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
        if violations:
            raise RuntimeError(f"SQLite foreign_key_check failed after 0002 downgrade: {violations}")
