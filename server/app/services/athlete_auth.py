"""Athlete account authentication, scrypt PIN hashing and login rate limiting (P2).

The athlete bearer token is an ``itsdangerous`` signed payload with an isolated
salt (``orienteering-athlete-auth``) so admin, event-admin and run tokens can
never be confused with it.  Every lookup revalidates the database
``token_version`` and active flag, which is how PIN resets and account
deactivation revoke previously issued tokens.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import threading
import time
from collections import OrderedDict
from collections.abc import Callable

from fastapi import Request
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ApiError
from app.config import Settings
from app.db import utc_now_ms
from app.models import Athlete
from app.schemas import AthleteAdminResponse, AthleteResponse

#: Athlete bearer lifetime; resets/deactivation also revoke via token_version.
ATHLETE_TOKEN_TTL_SECONDS = 12 * 60 * 60
_ATHLETE_TOKEN_SALT = "orienteering-athlete-auth"

_MEMBER_CODE_RE = re.compile(r"^[A-Z0-9_-]+$")

_PIN_SCRYPT_N = 2**14
_PIN_SCRYPT_R = 8
_PIN_SCRYPT_P = 1
_PIN_SCRYPT_MAXMEM = 64 * 1024 * 1024

#: Login limiter defaults frozen by the v2.3 design (P2 / G21).
LOGIN_LIMITER_CAPACITY = 4096
LOGIN_ACCOUNT_LIMIT = 5
LOGIN_ACCOUNT_WINDOW_SECONDS = 300.0
LOGIN_IP_LIMIT = 10
LOGIN_IP_WINDOW_SECONDS = 60.0

_LIMITER_INIT_LOCK = threading.Lock()
_dummy_hash_lock = threading.Lock()
_dummy_pin_hash: str | None = None


def normalize_member_code(value: str) -> str:
    """Canonical member code used for storage and login rate-limit keys."""

    return value.strip().upper()


def is_valid_member_code(value: str) -> bool:
    return 1 <= len(value) <= 64 and _MEMBER_CODE_RE.fullmatch(value) is not None


def hash_pin(pin: str) -> str:
    """Hash an athlete PIN with scrypt; plaintext is never persisted."""

    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        pin.encode("utf-8"),
        salt=salt,
        n=_PIN_SCRYPT_N,
        r=_PIN_SCRYPT_R,
        p=_PIN_SCRYPT_P,
        maxmem=_PIN_SCRYPT_MAXMEM,
        dklen=32,
    )
    return f"scrypt${_PIN_SCRYPT_N}${_PIN_SCRYPT_R}${_PIN_SCRYPT_P}${salt.hex()}${digest.hex()}"


def verify_pin(encoded: str, pin: str) -> bool:
    try:
        scheme, n, r, p, salt_hex, digest_hex = encoded.split("$")
        if (scheme, n, r, p) != (
            "scrypt",
            str(_PIN_SCRYPT_N),
            str(_PIN_SCRYPT_R),
            str(_PIN_SCRYPT_P),
        ):
            return False
        salt, digest = bytes.fromhex(salt_hex), bytes.fromhex(digest_hex)
        if len(salt) != 16 or len(digest) != 32:
            return False
        candidate = hashlib.scrypt(
            pin.encode("utf-8"),
            salt=salt,
            n=_PIN_SCRYPT_N,
            r=_PIN_SCRYPT_R,
            p=_PIN_SCRYPT_P,
            maxmem=_PIN_SCRYPT_MAXMEM,
            dklen=32,
        )
        return hmac.compare_digest(candidate, digest)
    except ValueError:
        return False


def _dummy_pin_hash_value() -> str:
    """A real scrypt hash used to keep unknown-account timing comparable."""

    global _dummy_pin_hash
    if _dummy_pin_hash is None:
        with _dummy_hash_lock:
            if _dummy_pin_hash is None:
                _dummy_pin_hash = hash_pin("invalid-pin-placeholder")
    return _dummy_pin_hash


class LoginRateLimiter:
    """Process-local two-dimension login limiter with a 4096-entry LRU cap.

    Each login attempt consumes one slot in its normalised ``member_code``
    bucket (5 per 300s) and in its client-IP bucket (10 per 60s).  Windows are
    fixed from the first consumed attempt; entries are evicted least-recently-
    used once the cap is reached.
    """

    def __init__(
        self,
        *,
        capacity: int = LOGIN_LIMITER_CAPACITY,
        account_limit: int = LOGIN_ACCOUNT_LIMIT,
        account_window_seconds: float = LOGIN_ACCOUNT_WINDOW_SECONDS,
        ip_limit: int = LOGIN_IP_LIMIT,
        ip_window_seconds: float = LOGIN_IP_WINDOW_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.capacity = max(1, capacity)
        self.account_limit = account_limit
        self.account_window_seconds = account_window_seconds
        self.ip_limit = ip_limit
        self.ip_window_seconds = ip_window_seconds
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: OrderedDict[tuple[str, str], tuple[float, int]] = OrderedDict()

    def reset(self) -> None:
        with self._lock:
            self._entries.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)

    def _current(
        self, key: tuple[str, str], now: float, window: float
    ) -> tuple[float, int] | None:
        entry = self._entries.get(key)
        if entry is not None and now - entry[0] >= window:
            self._entries.pop(key, None)
            return None
        return entry

    def _bump(
        self, key: tuple[str, str], entry: tuple[float, int] | None, now: float
    ) -> None:
        if entry is not None:
            self._entries[key] = (entry[0], entry[1] + 1)
            self._entries.move_to_end(key)
            return
        while len(self._entries) >= self.capacity:
            self._entries.popitem(last=False)
        self._entries[key] = (now, 1)
        self._entries.move_to_end(key)

    def check(self, member_code: str, ip: str) -> None:
        """Consume one attempt for both dimensions or raise 429 ATHLETE_LOCKED."""

        now = self._clock()
        account_key = ("account", member_code)
        ip_key = ("ip", ip)
        with self._lock:
            account_entry = self._current(
                account_key, now, self.account_window_seconds
            )
            ip_entry = self._current(ip_key, now, self.ip_window_seconds)
            if account_entry is not None and account_entry[1] >= self.account_limit:
                raise ApiError(
                    429,
                    "ATHLETE_LOCKED",
                    "Too many login attempts for this member code; try again later",
                )
            if ip_entry is not None and ip_entry[1] >= self.ip_limit:
                raise ApiError(
                    429,
                    "ATHLETE_LOCKED",
                    "Too many login attempts from this address; try again later",
                )
            self._bump(account_key, account_entry, now)
            self._bump(ip_key, ip_entry, now)


def get_login_limiter(request: Request) -> LoginRateLimiter:
    with _LIMITER_INIT_LOCK:
        limiter = getattr(request.app.state, "athlete_login_limiter", None)
        if limiter is None:
            limiter = LoginRateLimiter()
            request.app.state.athlete_login_limiter = limiter
        return limiter


def _serializer(settings: Settings) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(settings.app_secret_key, salt=_ATHLETE_TOKEN_SALT)


def issue_athlete_token(settings: Settings, athlete: Athlete) -> tuple[str, int]:
    """Sign an athlete bearer token bound to the athlete's current token_version."""

    token = _serializer(settings).dumps(
        {
            "role": "athlete",
            "athlete_id": athlete.id,
            "token_version": athlete.token_version,
        }
    )
    return token, utc_now_ms() + ATHLETE_TOKEN_TTL_SECONDS * 1000


def _validate_athlete_token(request: Request, db: Session, token: str) -> Athlete:
    settings: Settings = request.app.state.settings
    try:
        claims = _serializer(settings).loads(token, max_age=ATHLETE_TOKEN_TTL_SECONDS)
    except SignatureExpired as exc:
        raise ApiError(401, "TOKEN_EXPIRED", "Athlete token has expired, log in again") from exc
    except BadSignature as exc:
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid") from exc
    if not isinstance(claims, dict) or claims.get("role") != "athlete":
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid")
    athlete_id = claims.get("athlete_id")
    token_version = claims.get("token_version")
    if (
        type(athlete_id) is not int
        or athlete_id < 1
        or type(token_version) is not int
        or token_version < 1
    ):
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid")
    athlete = db.get(Athlete, athlete_id)
    if athlete is None or athlete.token_version != token_version:
        raise ApiError(401, "INVALID_TOKEN", "Athlete token is invalid")
    if not athlete.is_active:
        raise ApiError(403, "ATHLETE_INACTIVE", "Athlete account is inactive")
    return athlete


def require_athlete(request: Request, db: Session) -> Athlete:
    """Validate an athlete bearer token against the database row."""

    authorization = request.headers.get("authorization")
    if not authorization or not authorization.startswith("Bearer "):
        raise ApiError(401, "UNAUTHORIZED", "Athlete bearer token is required")
    token = authorization[len("Bearer ") :].strip()
    if not token:
        raise ApiError(401, "UNAUTHORIZED", "Athlete bearer token is required")
    return _validate_athlete_token(request, db, token)


def resolve_optional_athlete(request: Request, db: Session) -> Athlete | None:
    """Resolve a supplied athlete bearer token, or ``None`` when no header is sent.

    A present header is always validated (never silently downgraded to
    lightweight), while a missing header keeps the lightweight join path.
    """

    authorization = request.headers.get("authorization")
    if not authorization:
        return None
    scheme, _, raw_token = authorization.partition(" ")
    token = raw_token.strip()
    if scheme.lower() != "bearer" or not token:
        raise ApiError(401, "UNAUTHORIZED", "Athlete bearer token is required")
    return _validate_athlete_token(request, db, token)


def authenticate_login(
    request: Request, db: Session, payload_member_code: str, pin: str
) -> Athlete | None:
    """Apply the dual-dimension limiter then verify the scrypt PIN.

    Returns the active athlete on success or ``None`` for every credential
    failure (malformed code, unknown account, wrong PIN or inactive account).
    """

    code = normalize_member_code(payload_member_code)
    peer = request.client.host if request.client else "unknown"
    get_login_limiter(request).check(code, peer)
    athlete: Athlete | None = None
    if is_valid_member_code(code):
        athlete = db.scalar(select(Athlete).where(Athlete.member_code == code))
    encoded_hash = athlete.pin_hash if athlete is not None else _dummy_pin_hash_value()
    verified = verify_pin(encoded_hash, pin)
    if athlete is None or not verified or not athlete.is_active:
        return None
    return athlete


def athlete_response(athlete: Athlete) -> AthleteResponse:
    return AthleteResponse(
        id=athlete.id,
        member_code=athlete.member_code,
        name=athlete.name,
        group_name=athlete.group_name,
        is_active=athlete.is_active,
        created_at=athlete.created_at,
        updated_at=athlete.updated_at,
    )


def athlete_admin_response(athlete: Athlete) -> AthleteAdminResponse:
    return AthleteAdminResponse(
        **athlete_response(athlete).model_dump(),
        token_version=athlete.token_version,
    )
