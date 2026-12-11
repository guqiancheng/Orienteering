"""Control-code alphabet: size, charset, generation and course validation."""

from __future__ import annotations

import random
import re

import pytest

from app.domain.codes import (
    ALL_CODES,
    CODE_COUNT,
    CODE_DIGITS,
    CODE_LETTERS,
    CodeValidationError,
    generate_codes,
    is_valid_code,
    validate_codes,
)

FORBIDDEN_CHARACTERS = set("01IL2Z5689OBQWM")
CODE_PATTERN = re.compile(r"^(?:[A-Z][0-9]|[0-9][A-Z])$")


def test_alphabet_is_exactly_the_frozen_102_combinations() -> None:
    assert CODE_LETTERS == "ACDEFGHJKNPRTUVXY"
    assert CODE_DIGITS == "347"
    assert CODE_COUNT == 102
    assert len(ALL_CODES) == 102
    assert len(set(ALL_CODES)) == 102

    expected = {
        f"{letter}{digit}" for letter in CODE_LETTERS for digit in CODE_DIGITS
    } | {f"{digit}{letter}" for letter in CODE_LETTERS for digit in CODE_DIGITS}
    assert set(ALL_CODES) == expected


def test_every_code_avoids_confusable_characters() -> None:
    for code in ALL_CODES:
        assert CODE_PATTERN.match(code), code
        assert set(code) <= (set(CODE_LETTERS) | set(CODE_DIGITS)), code
        assert not (set(code) & FORBIDDEN_CHARACTERS), code


def test_generation_is_unique_valid_and_deterministic_with_seeded_rng() -> None:
    first = generate_codes(30, random.Random(20261211))
    second = generate_codes(30, random.Random(20261211))

    assert first == second
    assert len(first) == len(set(first)) == 30
    assert all(is_valid_code(code) for code in first)

    everything = generate_codes(102, random.Random(7))
    assert sorted(everything) == sorted(ALL_CODES)


@pytest.mark.parametrize("count", [-1, 103, 1.5, True, "30"])
def test_generation_rejects_invalid_counts(count: object) -> None:
    with pytest.raises((TypeError, ValueError)):
        generate_codes(count)  # type: ignore[arg-type]


def test_validation_accepts_a_full_course_and_exact_counts() -> None:
    course = generate_codes(30, random.Random(11))
    validate_codes(course, expected_count=30)
    validate_codes(ALL_CODES, expected_count=102)
    validate_codes([])
    validate_codes(generate_codes(0))


@pytest.mark.parametrize(
    "bad_code",
    ["A1", "G0", "O3", "3O", "Q3", "W3", "M3", "S3", "B3", "Z2", "a3", "3a", "A 3", "", "A34"],
)
def test_validation_rejects_confusable_or_malformed_codes(bad_code: str) -> None:
    assert not is_valid_code(bad_code)
    with pytest.raises(CodeValidationError):
        validate_codes([bad_code])


def test_validation_rejects_duplicates_and_wrong_counts() -> None:
    with pytest.raises(CodeValidationError, match="duplicate"):
        validate_codes(["A3", "3A", "A3"])
    with pytest.raises(CodeValidationError, match="expected 3 codes, got 2"):
        validate_codes(["A3", "3A"], expected_count=3)
    with pytest.raises(CodeValidationError):
        validate_codes(["A3", "3A"], expected_count=30)
    with pytest.raises(CodeValidationError):
        validate_codes([123])  # type: ignore[list-item]
