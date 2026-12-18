"""Stable per-server instance identity persisted under ``DATA_DIR``.

Clients key member history caches and active-run credentials by the
``server_instance_id`` returned from ``GET /api/v1/health`` so two LAN servers
never collide. The identifier is a UUID4 generated once, persisted next to the
app secret and kept across restarts and database re-creations of the same data
directory.
"""

from __future__ import annotations

import os
import time
import uuid
from pathlib import Path

_IDENTITY_FILE_NAME = ".server_instance_id"
_READ_RETRY_ATTEMPTS = 25
_READ_RETRY_DELAY_SECONDS = 0.02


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


def get_server_instance_id(data_dir: Path | str) -> str:
    """Return the persistent server instance UUID for ``data_dir``.

    Generates and persists a UUID4 on first use. Concurrent first callers are
    serialised by ``O_EXCL`` creation so all of them observe the same value;
    an empty or malformed leftover file is replaced atomically.
    """
    directory = Path(data_dir)
    directory.mkdir(parents=True, exist_ok=True)
    path = _identity_path(directory)

    existing = _read_existing(path)
    if existing:
        return existing

    candidate = str(uuid.uuid4())
    for _ in range(_READ_RETRY_ATTEMPTS):
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            # Another caller created the file first; wait for it to be written.
            existing = _read_existing(path)
            if existing:
                return existing
            time.sleep(_READ_RETRY_DELAY_SECONDS)
            continue
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(candidate)
        except BaseException:
            # Never leave an empty file behind that a later caller would treat
            # as an existing identity.
            path.unlink(missing_ok=True)
            raise
        return candidate

    # The file exists but never became readable (crash/truncation): replace it.
    temp_path = directory / f"{path.name}.{uuid.uuid4().hex}.tmp"
    temp_path.write_text(candidate, encoding="utf-8")
    try:
        os.replace(temp_path, path)
    finally:
        temp_path.unlink(missing_ok=True)
    return candidate
