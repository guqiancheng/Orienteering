"""Event join code and join QR generation (§4.3 of docs/TECH_PLAN.md, task M2-2).

The join code uses the same confusable-free alphabet as the control codes
(``0/O``, ``1/I/L``, ``2/Z``, ``5/S``, ``6/9``, ``8/B``, ``Q/W/M`` removed) so a
staff member can read it aloud and a player can type it.  The QR payload is
``{PUBLIC_BASE_URL}/join?code=XXXXXX``; the browser landing page asks the player
to scan with the App (``app/main.py``).
"""

from __future__ import annotations

import io
import random
import re

import qrcode
from qrcode.constants import ERROR_CORRECT_M

#: Same exclusion rules as ``app.domain.codes``: 17 letters plus the digits 3/4/7.
JOIN_CODE_ALPHABET = "ACDEFGHJKNPRTUVXY347"
JOIN_CODE_LENGTH = 6
JOIN_CODE_PATTERN = rf"^[{JOIN_CODE_ALPHABET}]{{{JOIN_CODE_LENGTH}}}$"
_JOIN_CODE_RE = re.compile(JOIN_CODE_PATTERN)

QR_BOX_SIZE = 10
QR_BORDER = 4


def normalize_join_code(join_code: str) -> str:
    """Upper-case and validate a 6-character join code."""
    if not isinstance(join_code, str):
        raise TypeError(f"join_code must be a str, got {type(join_code).__name__}")
    normalized = join_code.strip().upper()
    if not _JOIN_CODE_RE.fullmatch(normalized):
        raise ValueError(f"invalid join code {join_code!r}; expected {JOIN_CODE_PATTERN}")
    return normalized


def generate_join_code(rng: random.Random | None = None) -> str:
    """Draw a random 6-character join code from the confusable-free alphabet."""
    picker = rng or random.SystemRandom()
    return "".join(picker.choice(JOIN_CODE_ALPHABET) for _ in range(JOIN_CODE_LENGTH))


def join_url(public_base_url: str, join_code: str) -> str:
    """Absolute or root-relative ``/join?code=...`` URL for the event QR payload."""
    code = normalize_join_code(join_code)
    base = (public_base_url or "").strip().rstrip("/")
    return f"{base}/join?code={code}"


def render_join_qr_png(
    payload: str,
    *,
    box_size: int = QR_BOX_SIZE,
    border: int = QR_BORDER,
) -> bytes:
    """Render ``payload`` as a PNG QR image (medium error correction)."""
    if not isinstance(payload, str) or not payload.strip():
        raise ValueError("QR payload must be a non-empty string")
    if isinstance(box_size, bool) or not isinstance(box_size, int) or box_size <= 0:
        raise ValueError(f"box_size must be a positive int, got {box_size!r}")
    if isinstance(border, bool) or not isinstance(border, int) or border < 0:
        raise ValueError(f"border must be a non-negative int, got {border!r}")

    code = qrcode.QRCode(
        version=None,
        error_correction=ERROR_CORRECT_M,
        box_size=box_size,
        border=border,
    )
    code.add_data(payload)
    code.make(fit=True)
    image = code.make_image(fill_color="black", back_color="white").convert("RGB")

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()
