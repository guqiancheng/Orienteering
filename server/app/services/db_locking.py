"""Shared SQLite-safe write locks for short read-then-write transactions.

Player and event-admin routes each guard a read-then-write sequence against
concurrent writers. Keeping the lock primitives in one place prevents the two
modules from importing or re-implementing each other's transaction helpers.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import text
from sqlalchemy.orm import Session

#: Serialise event-row writes without SELECT-then-UPDATE races on SQLite, which
#: has no row locks and runs plain reads in autocommit mode.
_WRITE_LOCK_STATEMENT = text("UPDATE events SET id = id WHERE id = :event_id")


@contextmanager
def write_transaction(db: Session) -> Iterator[None]:
    """Run read-then-write checks inside one serialized short write transaction.

    SQLite only emits ``BEGIN`` before DML, so a preceding SELECT leaves the
    connection in autocommit and two writers can both pass capacity, receipt,
    or PUBLISHED checks on stale reads. ``BEGIN IMMEDIATE`` takes the reserved
    write lock up front (waiting up to ``busy_timeout``), and ``expire_all``
    forces the following reads to come from the database after that lock is
    held, so the checks and the write commit atomically.
    """

    if db.get_bind().dialect.name == "sqlite":
        db.execute(text("BEGIN IMMEDIATE"))
    db.expire_all()
    try:
        yield
    except BaseException:
        db.rollback()
        raise
    finally:
        # Replay paths return without committing; release the write lock now
        # instead of holding it until the request session closes.
        if db.in_transaction():
            db.rollback()


def lock_event_row(db: Session, event_id: int) -> None:
    """Start the write transaction and drop stale reads of the event row."""

    db.execute(_WRITE_LOCK_STATEMENT, {"event_id": event_id})
    db.expire_all()
