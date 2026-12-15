"""Deterministic player bearer-token derivation and digest helpers (TECH_PLAN §2.3)."""

from __future__ import annotations

import hashlib
import hmac

from app.config import Settings


def derive_run_token(
    settings: Settings,
    event_id: int,
    run_id: int,
    token_version: int,
) -> str:
    """Deterministic player bearer token (TECH_PLAN §2.3)."""

    message = f"run:{event_id}:{run_id}:{token_version}".encode("utf-8")
    return hmac.new(settings.app_secret_key.encode("utf-8"), message, hashlib.sha256).hexdigest()


def token_digest(token: str) -> str:
    """Digest persisted in ``Run.token_hash``; the raw token is never stored.

    Rotation is the M4-1 takeover contract: bump ``token_version``, derive the
    new token from the bumped version, and store its digest here. Every other
    digest then fails authentication, and the superseded join request keeps
    answering ``409 TOKEN_REISSUED``.
    """

    return hashlib.sha256(token.encode("utf-8")).hexdigest()
