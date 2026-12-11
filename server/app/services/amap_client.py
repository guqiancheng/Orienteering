"""AMap static-map client with personal-key pacing and rate-limit backoff (M2-2).

The AMap Web-Service personal key is limited to 3 QPS (TECH_PLAN section 4.2),
so every request first waits for a free slot in the process-wide pacer shared by
all clients of the same key, and a rejected request is retried with exponential
backoff instead of failing the whole render.  Request/response shapes follow the
M0-3 calibration spike (``server/scripts/spike_amap.py``): ``size`` is the
logical size and ``scale=2`` doubles the returned pixel grid.

The client never writes files and never touches the database; M2-2 commits the
returned image through ``services.storage``.
"""

from __future__ import annotations

import io
import threading
import time
from dataclasses import dataclass
from typing import Callable

import httpx
from PIL import Image

from app.domain.render_math import wm_zoom

AMAP_STATIC_URL = "https://restapi.amap.com/v3/staticmap"

#: Personal Web-Service keys are limited to 3 queries per second.
PERSONAL_KEY_QPS = 3.0
#: ``size`` is capped at 1024x1024 logical pixels; ``scale=2`` returns 2048 px.
MAX_LOGICAL_SIZE_PX = 1024
#: One in-flight render plus a short retry budget for QPS rejections.
MAX_ATTEMPTS = 4
BACKOFF_BASE_SECONDS = 0.5
BACKOFF_MAX_SECONDS = 4.0
DEFAULT_TIMEOUT_SECONDS = 20.0

#: AMap infocode for "CUQPS_HAS_EXCEEDED_THE_LIMIT".
_QPS_INFOCODES = frozenset({"10004", "10021", "10029"})
_QPS_INFO_MARKER = "CUQPS"


class AmapError(RuntimeError):
    """Base error for static-map acquisition failures."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class AmapKeyMissingError(AmapError):
    """Raised when ``AMAP_WEB_SERVICE_KEY`` is not configured."""


class AmapRateLimitError(AmapError):
    """Raised when AMap rejects a request because of the personal-key QPS cap."""


class QpsRateLimiter:
    """Spaces successive requests at least ``1 / qps`` seconds apart.

    ``clock`` and ``sleep`` are injectable so unit tests can verify the pacing
    without waiting for real time.
    """

    def __init__(
        self,
        qps: float = PERSONAL_KEY_QPS,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if qps <= 0:
            raise ValueError(f"qps must be positive, got {qps}")
        self._interval = 1.0 / qps
        self._clock = clock
        self._sleep = sleep
        self._next_at: float | None = None
        self._lock = threading.Lock()

    @property
    def interval_seconds(self) -> float:
        return self._interval

    def acquire(self) -> float:
        """Block until this caller may issue a request; returns the waited time."""
        with self._lock:
            now = self._clock()
            if self._next_at is None:
                self._next_at = now + self._interval
                return 0.0
            wait = max(0.0, self._next_at - now)
            self._next_at = max(now, self._next_at) + self._interval
        if wait > 0:
            self._sleep(wait)
        return wait


@dataclass(frozen=True)
class StaticMapImage:
    """A validated static-map response plus the parameters that produced it."""

    image: Image.Image
    zoom: int
    scale: int
    wm_zoom: int

    @property
    def width_px(self) -> int:
        return int(self.image.width)

    @property
    def height_px(self) -> int:
        return int(self.image.height)


def _amap_json_error(response: httpx.Response) -> tuple[str, str] | None:
    """Return ``(info, infocode)`` when AMap answered with a JSON error body."""
    if "json" not in response.headers.get("content-type", "").lower():
        return None
    try:
        payload = response.json()
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    return str(payload.get("info", "")), str(payload.get("infocode", ""))


_SHARED_LIMITERS: dict[str, QpsRateLimiter] = {}
_SHARED_LIMITERS_LOCK = threading.Lock()


def shared_rate_limiter(
    key: str,
    *,
    qps: float = PERSONAL_KEY_QPS,
    clock: Callable[[], float] | None = None,
    sleep: Callable[[float], None] | None = None,
) -> QpsRateLimiter:
    """Process-wide limiter for ``key`` so *all* renders share the 3 QPS budget.

    One render builds one client, so a per-client limiter would let every new
    render take its first slot immediately.  The registry is keyed by the AMap
    key and created on first use; ``clock``/``sleep`` only seed a new entry so
    tests can install a fake timeline before the first client is built.
    """
    with _SHARED_LIMITERS_LOCK:
        limiter = _SHARED_LIMITERS.get(key)
        if limiter is None:
            limiter = QpsRateLimiter(
                qps,
                clock=clock or time.monotonic,
                sleep=sleep or time.sleep,
            )
            _SHARED_LIMITERS[key] = limiter
        return limiter


class AmapStaticMapClient:
    """Fetch one static-map image per call with 3 QPS pacing and backoff."""

    def __init__(
        self,
        key: str,
        *,
        qps: float = PERSONAL_KEY_QPS,
        max_attempts: int = MAX_ATTEMPTS,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        client: httpx.Client | None = None,
        limiter: QpsRateLimiter | None = None,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self._key = (key or "").strip()
        self._max_attempts = max(1, max_attempts)

        self._clock = clock
        self._sleep = sleep
        self._owns_client = client is None
        self._client = client or httpx.Client(timeout=timeout)
        self._limiter = limiter or shared_rate_limiter(self._key, qps=qps)

    def __enter__(self) -> "AmapStaticMapClient":
        return self

    def __exit__(self, *_exc_info: object) -> None:
        self.close()

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    @property
    def limiter(self) -> QpsRateLimiter:
        return self._limiter

    def fetch(
        self,
        center_lng: float,
        center_lat: float,
        *,
        zoom: int,
        scale: int = 2,
        size: int = MAX_LOGICAL_SIZE_PX,
    ) -> StaticMapImage:
        """Return the RGB static-map image for a GCJ-02 centre point."""
        if not self._key:
            raise AmapKeyMissingError(
                "AMAP_KEY_MISSING",
                "AMAP_WEB_SERVICE_KEY is not configured; static maps cannot be rendered",
            )
        if size <= 0 or size > MAX_LOGICAL_SIZE_PX:
            raise ValueError(f"size must be within 1..{MAX_LOGICAL_SIZE_PX}, got {size}")
        level = wm_zoom(zoom, scale)
        params = {
            "location": f"{center_lng:.6f},{center_lat:.6f}",
            "zoom": str(zoom),
            "size": f"{size}*{size}",
            "scale": str(scale),
            "key": self._key,
        }

        last_error: AmapError | None = None
        for attempt in range(1, self._max_attempts + 1):
            self._limiter.acquire()
            try:
                response = self._client.get(AMAP_STATIC_URL, params=params)
            except httpx.HTTPError as exc:
                last_error = AmapError("AMAP_NETWORK", f"static map request failed: {exc}")
                self._backoff(attempt)
                continue

            json_error = _amap_json_error(response)
            if response.status_code == 429 or (
                json_error is not None
                and (
                    json_error[1] in _QPS_INFOCODES
                    or _QPS_INFO_MARKER in json_error[0].upper()
                )
            ):
                info = json_error[0] if json_error else "HTTP 429"
                last_error = AmapRateLimitError(
                    "AMAP_RATE_LIMITED", f"static map QPS limit hit: {info}"
                )
                self._backoff(attempt)
                continue

            if response.status_code >= 500:
                last_error = AmapError(
                    "AMAP_SERVER_ERROR",
                    f"static map upstream error HTTP {response.status_code}",
                )
                self._backoff(attempt)
                continue

            if json_error is not None:
                raise AmapError(
                    "AMAP_REJECTED",
                    f"static map rejected: {json_error[0] or 'unknown error'} "
                    f"(infocode {json_error[1] or 'n/a'})",
                )

            if response.status_code != 200:
                raise AmapError(
                    "AMAP_HTTP_ERROR",
                    f"static map returned HTTP {response.status_code}",
                )

            if "image" not in response.headers.get("content-type", "").lower():
                raise AmapError(
                    "AMAP_INVALID_BODY",
                    f"static map returned no image: {response.text[:200]}",
                )

            try:
                image = Image.open(io.BytesIO(response.content))
                image.load()
            except OSError as exc:
                raise AmapError(
                    "AMAP_INVALID_IMAGE", f"static map image is unreadable: {exc}"
                ) from exc

            return StaticMapImage(
                image=image.convert("RGB"),
                zoom=zoom,
                scale=scale,
                wm_zoom=level,
            )

        if last_error is not None:
            raise last_error
        raise AmapError("AMAP_REJECTED", "static map request failed")

    def _backoff(self, attempt: int) -> None:
        delay = min(BACKOFF_MAX_SECONDS, BACKOFF_BASE_SECONDS * (2 ** (attempt - 1)))
        self._sleep(delay)
