"""A4 control-card layout, PDF output and input validation (M2-3)."""

from __future__ import annotations

import re

import pytest
from PIL import Image, ImageFont

from app.domain.codes import CodeValidationError
from app.services import render_cards
from app.services.render_cards import (
    BAR_BOTTOM_MARGIN_MM,
    BAR_HEIGHT_MM,
    BUNDLED_TEXT_FONT_PATH,
    CARD_DPI,
    EVENT_NAME_HEIGHT_MM,
    SIDE_MARGIN_MM,
    SYMBOL_HEIGHT_MM,
    SYMBOL_TOP_GAP_MM,
    TOP_MARGIN_MM,
    CardFontUnavailableError,
    render_card_pages,
    render_cards_pdf,
)

MM_PER_INCH = 25.4


def mm_px(value_mm: float, dpi: int = CARD_DPI) -> int:
    return round(value_mm * dpi / MM_PER_INCH)


def ink_bbox(image: Image.Image, box: tuple[int, int, int, int]) -> tuple[int, int, int, int] | None:
    """Bounding box of dark pixels inside ``box`` (relative to ``box`` origin)."""
    region = image.crop(box)
    return Image.eval(region, lambda value: 255 - value).getbbox()


def dark_fraction(image: Image.Image, row: int, x0: int, x1: int) -> float:
    values = list(image.crop((x0, row, x1, row + 1)).getdata())
    return sum(1 for value in values if value < 128) / len(values)


@pytest.fixture(scope="module")
def pages() -> list[Image.Image]:
    return render_card_pages("校园百米定向", ["A7", "3K", "T4"])


def test_pdf_is_a4_and_paginated_two_cards_per_page() -> None:
    pdf = render_cards_pdf("校园百米定向", ["A7", "3K", "T4"])
    assert pdf.startswith(b"%PDF-")
    assert len(re.findall(rb"/Type\s*/Page\b", pdf)) == 2

    media_boxes = re.findall(
        rb"/MediaBox\s*\[\s*0(?:\.0+)?\s+0(?:\.0+)?\s+([\d.]+)\s+([\d.]+)\s*\]", pdf
    )
    assert len(media_boxes) == 2
    width_pt, height_pt = (float(value) for value in media_boxes[0])
    assert width_pt == pytest.approx(210 / MM_PER_INCH * 72, abs=0.2)
    assert height_pt == pytest.approx(297 / MM_PER_INCH * 72, abs=0.2)

    single = render_cards_pdf("校园百米定向", ["A7"])
    assert len(re.findall(rb"/Type\s*/Page\b", single)) == 1


def test_symbol_is_about_sixty_millimetres_and_vertically_centred(
    pages: list[Image.Image],
) -> None:
    page = pages[0]
    page_width, page_height = page.size
    assert page.size == (mm_px(210), mm_px(297))
    assert page.mode == "L"

    # Region between the event-name line and the bar label, so only the control
    # code contributes ink.
    header_bottom_mm = TOP_MARGIN_MM + EVENT_NAME_HEIGHT_MM
    label_top_mm = 148.5 - BAR_BOTTOM_MARGIN_MM - BAR_HEIGHT_MM - 3.0 - 6.0
    box = (0, mm_px(header_bottom_mm + 2), page_width, mm_px(label_top_mm - 2))
    bbox = ink_bbox(page, box)
    assert bbox is not None
    x0, y0, x1, y1 = bbox

    assert (y1 - y0) == pytest.approx(mm_px(SYMBOL_HEIGHT_MM), abs=mm_px(2))
    assert (x0 + x1) / 2 == pytest.approx(page_width / 2, abs=mm_px(1))

    # A 60 mm symbol on a 186 mm wide face keeps large side margins instead of
    # stretching across the card.
    assert x0 > mm_px(30)
    assert page_width - (box[0] + x1) > mm_px(30)

    expected_center_y = (
        mm_px(header_bottom_mm + SYMBOL_TOP_GAP_MM) + mm_px(label_top_mm)
    ) / 2
    assert box[1] + (y0 + y1) / 2 == pytest.approx(expected_center_y, abs=mm_px(2))


def test_card_has_no_sequence_number_at_the_top_left(pages: list[Image.Image]) -> None:
    page = pages[0]
    # Top-left area of the card face, clear of cut marks (page edge) and of the
    # right-aligned event name; the old layout printed "No.k" here.
    box = (
        mm_px(SIDE_MARGIN_MM),
        mm_px(TOP_MARGIN_MM),
        mm_px(60),
        mm_px(TOP_MARGIN_MM + 20),
    )
    assert ink_bbox(page, box) is None


def test_bottom_black_bar_with_no_mirrored_bar_at_the_card_top(
    pages: list[Image.Image],
) -> None:
    page = pages[0]
    page_width, page_height = page.size
    card_height = page_height // 2
    side = mm_px(SIDE_MARGIN_MM)
    bar_middle = card_height - mm_px(BAR_BOTTOM_MARGIN_MM + BAR_HEIGHT_MM / 2)

    assert dark_fraction(page, bar_middle, side, page_width - side) > 0.95

    column = [page.getpixel((page_width // 2, y)) for y in range(card_height)]
    top = bar_middle
    while top > 0 and column[top - 1] < 128:
        top -= 1
    bottom = bar_middle
    while bottom + 1 < card_height and column[bottom + 1] < 128:
        bottom += 1
    assert (bottom - top + 1) == pytest.approx(mm_px(BAR_HEIGHT_MM), abs=mm_px(1.5))

    # Mirroring the bar to the top of the card must not reproduce a solid bar,
    # otherwise the "this side down" cue would be ambiguous.
    mirrored_row = card_height - bar_middle
    assert dark_fraction(page, mirrored_row, side, page_width - side) < 0.2


def test_third_card_keeps_the_last_half_page_blank(pages: list[Image.Image]) -> None:
    assert len(pages) == 2
    page = pages[1]
    page_width, page_height = page.size
    card_height = page_height // 2
    inset = mm_px(20)

    top_bar_row = card_height - mm_px(BAR_BOTTOM_MARGIN_MM + BAR_HEIGHT_MM / 2)
    assert dark_fraction(page, top_bar_row, mm_px(SIDE_MARGIN_MM), page_width - mm_px(SIDE_MARGIN_MM)) > 0.95

    blank_half = (inset, card_height + mm_px(5), page_width - inset, page_height - mm_px(5))
    assert ink_bbox(page, blank_half) is None


def test_bundled_cjk_font_is_used_and_contains_chinese_glyphs() -> None:
    font_path = render_cards._require_text_font_path()
    assert font_path == BUNDLED_TEXT_FONT_PATH

    font = ImageFont.truetype(str(font_path), 64)
    school = font.getmask("校", mode="L")
    garden = font.getmask("园", mode="L")
    assert school.getbbox() is not None
    # Tofu glyphs render every missing character identically, so distinct masks
    # prove the event name will not be printed as placeholder boxes.
    assert bytes(school) != bytes(garden)


def test_missing_text_font_raises_instead_of_printing_tofu(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(render_cards, "_TEXT_FONT_CANDIDATES", ())
    render_cards._require_text_font_path.cache_clear()
    try:
        with pytest.raises(CardFontUnavailableError):
            render_card_pages("校园百米定向", ["A7"])
    finally:
        render_cards._require_text_font_path.cache_clear()


def test_empty_code_list_is_rejected() -> None:
    with pytest.raises(ValueError):
        render_cards_pdf("校园百米定向", [])


@pytest.mark.parametrize("codes", [["AA"], ["A1"], ["A7", "A7"], ["A7", "B3"]])
def test_illegal_or_duplicate_codes_are_rejected(codes: list[str]) -> None:
    with pytest.raises(CodeValidationError):
        render_cards_pdf("校园百米定向", codes)


def test_argument_types_are_checked() -> None:
    with pytest.raises(TypeError):
        render_cards_pdf("校园百米定向", "A7")  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        render_cards_pdf(b"event", ["A7"])  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        render_cards_pdf("校园百米定向", ["A7"], dpi=0)
