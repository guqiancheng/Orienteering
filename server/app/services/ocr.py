"""Synchronous point-card OCR for the background verification worker."""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import Any, TypedDict
from unicodedata import normalize

import numpy as np
from PIL import Image, ImageOps

from app.domain.codes import CODE_DIGITS, CODE_LETTERS, is_valid_code

_MIN_CONFIDENCE = 0.50
_MAX_SIDE = 1280
_ANGLES = (0, 90, 270, 180)
_CODE = rf"(?:[{CODE_LETTERS}][{CODE_DIGITS}]|[{CODE_DIGITS}][{CODE_LETTERS}])"
_CODE_TOKEN = re.compile(rf"(?<![A-Z0-9]){_CODE}(?![A-Z0-9])")
_SEPARATORS = re.compile(r"[\W_]+")
# Consume at least one digit from the label itself, e.g. NO.43D -> 3D,
# but NO.7Y cannot become 7Y. Card numbers have at most two digits.
_LABEL_PREFIX = r"(?<![A-Z0-9])NO\s*\.?\s*"
_GLUED_LABEL = re.compile(rf"{_LABEL_PREFIX}[0-9]{{1,2}}(?={_CODE}(?![A-Z0-9]))")
# A label whose digits run into further alphanumerics is not a trustworthy card
# label, so drop the whole run: NO.123A7 must not become a bare A7. A separator
# after the label still lets a later standalone code match: No.4 3D -> 3D.
_LABEL = re.compile(rf"{_LABEL_PREFIX}[0-9]+[A-Z0-9]*")

# RapidOCR returns ([box, text, confidence] rows, timings), or (None, None).
_Engine = Callable[[np.ndarray], tuple[Sequence[Sequence[Any]] | None, object]]
_engine: _Engine | None = None
_engine_lock = Lock()


class OCRItem(TypedDict):
    text: str
    score: float


class OCRRotation(TypedDict):
    angle: int
    items: list[OCRItem]


@dataclass(frozen=True)
class OCRResult:
    ocr_code: str | None
    ocr_raw: list[OCRRotation]

    @property
    def ocr_pass(self) -> bool:
        return self.ocr_code is not None


def _matches(text: str, expected: str) -> bool:
    normalized = normalize("NFKC", text).upper()
    if _SEPARATORS.sub("", normalized) == expected:
        return True

    without_labels = _LABEL.sub(" ", _GLUED_LABEL.sub(" ", normalized))
    return any(token.group() == expected for token in _CODE_TOKEN.finditer(without_labels))


def _infer(image: np.ndarray) -> tuple[Sequence[Sequence[Any]] | None, object]:
    global _engine
    # RapidOCR keeps mutable inference state. Serialize loading and calls.
    with _engine_lock:
        if _engine is None:
            from rapidocr_onnxruntime import RapidOCR

            # Keep low-confidence evidence and apply the pass threshold here in the adapter.
            _engine = RapidOCR(text_score=0.0)
        return _engine(image)


def recognize_control_code(
    image_path: str | Path,
    expected_code: str,
    *,
    engine: _Engine | None = None,
) -> OCRResult:
    """Return JSON-ready evidence and the first passing code, if any.

    Image decoding and inference errors propagate so the worker can distinguish
    a failed execution from a successful execution without a match.
    """
    expected = expected_code.upper()
    if not is_valid_code(expected):
        raise ValueError(f"Invalid expected control code: {expected_code!r}")

    with Image.open(image_path) as original:
        image = ImageOps.exif_transpose(original).convert("RGB")
    image.thumbnail((_MAX_SIDE, _MAX_SIDE), Image.Resampling.LANCZOS)

    infer = _infer if engine is None else engine
    rotations: list[OCRRotation] = []
    for angle in _ANGLES:
        candidate = image if angle == 0 else image.rotate(angle, expand=True)
        bgr = np.asarray(candidate)[:, :, ::-1].copy()
        rows, _ = infer(bgr)
        items: list[OCRItem] = []
        for _, text, confidence in rows or ():
            score = float(confidence)
            if not 0.0 <= score <= 1.0:
                raise ValueError(f"Invalid OCR confidence: {score!r}")
            items.append({"text": str(text), "score": score})
        rotations.append({"angle": angle, "items": items})
        if any(
            item["score"] >= _MIN_CONFIDENCE and _matches(item["text"], expected)
            for item in items
        ):
            return OCRResult(ocr_code=expected, ocr_raw=rotations)

    return OCRResult(ocr_code=None, ocr_raw=rotations)
