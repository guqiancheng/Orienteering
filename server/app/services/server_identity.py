"""Stable per-server instance identity persisted under ``DATA_DIR``.

Clients key member history caches and active-run credentials by the
``server_instance_id`` returned from ``GET /api/v1/health`` so two LAN servers
never collide. The identifier is a UUID4 generated once, persisted next to the
app secret and kept across restarts and database re-creations of the same data
directory.
"""

from __future__ import annotations

import contextlib
import os
import time
import uuid
from pathlib import Path

_IDENTITY_FILE_NAME = ".server_instance_id"
_LOCK_SUFFIX = ".recovery.lock"
_ATTEMPT_LIMIT = 50
_RETRY_DELAY_SECONDS = 0.02
_REPLACE_ATTEMPTS = 25
_LOCK_STALE_SECONDS = 5.0


def _identity_path(data_dir: Path) -> Path:
    return data_dir / _IDENTITY_FILE_NAME


def _read_existing(path: Path) -> str | None:
    """Return the persisted UUID when the file exists and holds a valid value."""
    try:
        raw = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw:
        return None
    try:
        uuid.UUID(raw)
    except ValueError:
        return None
    return raw


def _remove_stale_lock(lock_path: Path) -> None:
    """Drop a recovery lock left behind by a crashed holder."""
    try:
        age = time.time() - lock_path.stat().st_mtime
        if age >= _LOCK_STALE_SECONDS:
            lock_path.unlink(missing_ok=True)
    except OSError:
        return


def _write_atomically(path: Path, value: str) -> bool:
    """Persist ``value`` via an atomic replace, retrying transient OS errors."""
    temp_path = path.parent / f"{path.name}.{uuid.uuid4().hex}.tmp"
    try:
        temp_path.write_text(value, encoding="utf-8")
        for _ in range(_REPLACE_ATTEMPTS):
            try:
                os.replace(temp_path, path)
            except OSError:
                time.sleep(_RETRY_DELAY_SECONDS)
                continue
            return True
        return False
    finally:
        temp_path.unlink(missing_ok=True)


def _recover_identity(path: Path) -> str | None:
    """Create or replace the identity file with a single cross-process winner.

    Callers race for an exclusive lock file. Only the holder writes the value
    atomically and reads it back; losers return ``None`` so the caller re-reads
    the persisted value on its next attempt instead of overwriting it.
    """
    lock_path = path.parent / f"{path.name}.{_LOCK_SUFFIX}"
    try:
        lock_fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        _remove_stale_lock(lock_path)
        return None
    os.close(lock_fd)
    try:
        existing = _read_existing(path)
        if existing:
            return existing
        if not _write_atomically(path, str(uuid.uuid4())):
            return None
        return _read_existing(path)
    finally:
        with contextlib.suppress(OSError):
            lock_path.unlink(missing_ok=True)


def get_server_instance_id(data_dir: Path | str) -> str:
    """Return the persistent server instance UUID for ``data_dir``.

    Generates and persists a UUID4 on first use. Creation and recovery of an
    empty or malformed leftover file are serialised across threads and
    processes by an exclusive lock file with an atomic replace, and every
    caller returns the value read back from disk.
    """
    directory = Path(data_dir)
    directory.mkdir(parents=True, exist_ok=True)
    path = _identity_path(directory)

    existing = _read_existing(path)
    if existing:
        return existing

    for _ in range(_ATTEMPT_LIMIT):
        rebuilt = _recover_identity(path)
        if rebuilt:
            return rebuilt
        existing = _read_existing(path)
        if existing:
            return existing
        time.sleep(_RETRY_DELAY_SECONDS)

    existing = _read_existing(path)
    if existing:
        return existing
    raise RuntimeError(f"Unable to persist server instance id under {directory}")
