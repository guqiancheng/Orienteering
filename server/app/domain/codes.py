"""Control-code alphabet: 17 letters x 3 digits x 2 orders = 102 combinations.

Characters that are easily confused (``0/O``, ``1/I/L``, ``2/Z``, ``5/S``,
``6/9``, ``8/B``, ``Q/W/M``) are excluded so the same two-character code can be
read by a human and by OCR.  The backend is the single source of truth; the
client mirrors these rules in ``client/src/shared/codes/index.ts``.
"""

from __future__ import annotations

import random
from collections.abc import Sequence

CODE_LETTERS = "ACDEFGHJKNPRTUVXY"
CODE_DIGITS = "347"

#: All 102 legal codes, letter-first then digit-first for each pair.
ALL_CODES: tuple[str, ...] = tuple(
    [f"{letter}{digit}" for letter in CODE_LETTERS for digit in CODE_DIGITS]
    + [f"{digit}{letter}" for letter in CODE_LETTERS for digit in CODE_DIGITS]
)

CODE_COUNT = len(ALL_CODES)  # 102
_CODE_SET = frozenset(ALL_CODES)


class CodeValidationError(ValueError):
    """Raised when a course code list violates the frozen code contract."""


def is_valid_code(code: object) -> bool:
    """Return True only for an exact ``letter+digit`` or ``digit+letter`` code."""

    return isinstance(code, str) and code in _CODE_SET


def generate_codes(count: int, rng: random.Random | None = None) -> list[str]:
    """Draw ``count`` distinct legal codes.

    ``rng`` accepts a seeded :class:`random.Random` so callers/tests can be
    deterministic.  A course has at most 30 controls, well below the 102 limit.
    """

    if isinstance(count, bool) or not isinstance(count, int):
        raise TypeError("count must be an int")
    if count < 0 or count > CODE_COUNT:
        raise ValueError(f"count must be between 0 and {CODE_COUNT}, got {count}")

    picker = rng or random.Random()
    return picker.sample(ALL_CODES, count)


def validate_codes(codes: Sequence[str], *, expected_count: int | None = None) -> None:
    """Validate format, charset and uniqueness, raising :class:`CodeValidationError`.

    ``expected_count`` additionally enforces the number of controls (1..30 for a
    published course).  The function is intentionally IO-free; database-level
    uniqueness remains the final guard.
    """

    if expected_count is not None and len(codes) != expected_count:
        raise CodeValidationError(f"expected {expected_count} codes, got {len(codes)}")

    seen: set[str] = set()
    for index, code in enumerate(codes):
        if not is_valid_code(code):
            raise CodeValidationError(
                f"invalid control code at position {index}: {code!r}; "
                f"allowed alphabet is {CODE_LETTERS} x {CODE_DIGITS} in either order"
            )
        if code in seen:
            raise CodeValidationError(f"duplicate control code at position {index}: {code!r}")
        seen.add(code)
