"""A4 control-card sheet rendering (§4.3 of docs/TECH_PLAN.md, task M2-3).

Layout contract:

- A4 portrait page, two A5 landscape cards per page, thin cut marks at the page
  and card corners.
- Each card shows exactly one 2-character control code in the bundled bold
  sans font at roughly 90 mm glyph height, pure black on white.
- The bottom edge carries an 8 mm black bar plus a small "此边朝下" label so an
  upside-down card is obvious to the staff member who posts it.
- A small ``No.k`` sits at the top-left and the (tiny) event name at the
  top-right; the card face contains no other letter/digit combination.

Chinese text uses the bundled Noto Sans SC Bold (SIL OFL 1.1, see
``assets/fonts/LICENSE_NOTO.txt``); when that font is missing the renderer
raises ``CardFontUnavailableError`` instead of printing tofu or English.

``render_cards_pdf`` returns the raw PDF bytes so M2-2 can commit them through
``services.storage`` without this module touching the database or files.
"""

from __future__ import annotations

import io
from collections.abc import Callable, Sequence
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from app.config import BUNDLED_FONT_BOLD_PATH, FONTS_DIR
from app.domain.codes import validate_codes

CARD_DPI = 300
CARDS_PER_PAGE = 2

A4_WIDTH_MM = 210.0
A4_HEIGHT_MM = 297.0
SIDE_MARGIN_MM = 12.0
TOP_MARGIN_MM = 10.0
SEQUENCE_TEXT_HEIGHT_MM = 8.0
EVENT_NAME_HEIGHT_MM = 4.5
EVENT_NAME_MAX_WIDTH_MM = 70.0
SYMBOL_HEIGHT_MM = 90.0
SYMBOL_TOP_GAP_MM = 4.0
BAR_HEIGHT_MM = 8.0
BAR_BOTTOM_MARGIN_MM = 10.0
BAR_LABEL_HEIGHT_MM = 6.0
BAR_LABEL_GAP_MM = 3.0
CUT_MARK_LENGTH_MM = 8.0
CUT_MARK_WIDTH_MM = 0.3

UPSIDE_DOWN_LABEL = "此边朝下"

MM_PER_INCH = 25.4

#: Bundled CJK font used for the tiny event name and the bar label, so Chinese
#: text never depends on fonts installed on the host. The control code itself
#: keeps using ``BUNDLED_FONT_BOLD_PATH``.
BUNDLED_TEXT_FONT_PATH = FONTS_DIR / "NotoSansSC-Bold.otf"

#: Development fallbacks only; a deployment without the bundled font is a
#: packaging error, not something to paper over with tofu glyphs.
_TEXT_FONT_CANDIDATES: tuple[Path, ...] = (
    BUNDLED_TEXT_FONT_PATH,
    FONTS_DIR / "NotoSansCJKsc-Bold.otf",
    Path("C:/Windows/Fonts/msyhbd.ttc"),
    Path("C:/Windows/Fonts/msyh.ttc"),
    Path("C:/Windows/Fonts/simhei.ttf"),
    Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"),
    Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
)

_PROBE_SIZE = 200
_ELLIPSIS = "…"


class CardFontUnavailableError(ValueError):
    """Raised when no CJK-capable font is available for the card text."""


def _mm_to_px(value_mm: float, dpi: int) -> int:
    return int(round(value_mm * dpi / MM_PER_INCH))


def _page_pixels(dpi: int) -> tuple[int, int]:
    return (_mm_to_px(A4_WIDTH_MM, dpi), _mm_to_px(A4_HEIGHT_MM, dpi))


@lru_cache(maxsize=1)
def _require_text_font_path() -> Path:
    """Return a usable CJK font path or fail loudly instead of drawing tofu."""
    for candidate in _TEXT_FONT_CANDIDATES:
        try:
            if candidate.is_file():
                ImageFont.truetype(str(candidate), 32)
                return candidate
        except OSError:
            continue
    raise CardFontUnavailableError(
        "No CJK-capable font found for card text; bundle "
        f"{BUNDLED_TEXT_FONT_PATH.name} under {FONTS_DIR} instead of relying on "
        "fonts installed on the host"
    )


@lru_cache(maxsize=128)
def _sized_font(font_path: str, text: str, target_height_px: int) -> ImageFont.FreeTypeFont:
    """Load ``font_path`` resized so ``text`` ink height is close to the target."""
    probe = ImageFont.truetype(font_path, _PROBE_SIZE)
    bbox = probe.getbbox(text)
    mask_box = probe.getmask(text, mode="L").getbbox()
    ink_height = max(1, (mask_box[3] - mask_box[1]) if mask_box else (bbox[3] - bbox[1]))
    size = max(1, round(_PROBE_SIZE * target_height_px / ink_height))
    return ImageFont.truetype(font_path, size)


def _ink_box(font: ImageFont.FreeTypeFont, text: str) -> tuple[int, int, int, int]:
    """True ink box of ``text``; ``getbbox`` alone includes the trailing advance."""
    bbox = font.getbbox(text)
    mask_box = font.getmask(text, mode="L").getbbox()
    if mask_box is None:
        return bbox
    return (
        bbox[0] + mask_box[0],
        bbox[1] + mask_box[1],
        bbox[0] + mask_box[2],
        bbox[1] + mask_box[3],
    )


def _ink_height(font: ImageFont.FreeTypeFont, text: str) -> int:
    box = _ink_box(font, text)
    return max(0, box[3] - box[1])


def _draw_ink_at(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.FreeTypeFont,
    left: float,
    top: float,
) -> None:
    box = _ink_box(font, text)
    draw.text((left - box[0], top - box[1]), text, font=font, fill=0)


def _draw_ink_right(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.FreeTypeFont,
    right: float,
    top: float,
) -> None:
    box = _ink_box(font, text)
    _draw_ink_at(draw, text, font, right - (box[2] - box[0]), top)


def _draw_ink_centered(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.FreeTypeFont,
    center_x: float,
    center_y: float,
) -> None:
    box = _ink_box(font, text)
    width = box[2] - box[0]
    height = box[3] - box[1]
    _draw_ink_at(draw, text, font, center_x - width / 2, center_y - height / 2)


def _ellipsize(
    font: ImageFont.FreeTypeFont,
    text: str,
    max_width: float,
) -> str:
    """Trim ``text`` (adding an ellipsis when possible) so it fits in mm width."""
    if font.getlength(text) <= max_width:
        return text

    low, high = 0, len(text)
    while low < high:
        middle = (low + high + 1) // 2
        if font.getlength(text[:middle] + _ELLIPSIS) <= max_width:
            low = middle
        else:
            high = middle - 1
    if low > 0:
        return text[:low] + _ELLIPSIS
    return ""


def _draw_cut_marks(
    draw: ImageDraw.ImageDraw,
    page_width: int,
    page_height: int,
    card_height: int,
    dpi: int,
) -> None:
    """Draw corner crop marks along the page edges and the card split line."""
    length = _mm_to_px(CUT_MARK_LENGTH_MM, dpi)
    stroke = max(1, _mm_to_px(CUT_MARK_WIDTH_MM, dpi))
    half = stroke // 2

    def horizontal(x_left: int, x_right: int, y: int) -> None:
        draw.rectangle([x_left, y - half, x_right, y + half], fill=0)

    def vertical(x: int, y_top: int, y_bottom: int) -> None:
        draw.rectangle([x - half, y_top, x + half, y_bottom], fill=0)

    for y in (0, card_height, page_height):
        # Ticks point inward from the left and right page edges.
        horizontal(0, length, y)
        horizontal(page_width - length, page_width, y)

    for x in (0, page_width):
        # Top and bottom page edges, plus both sides of the card split line.
        vertical(x, 0, length)
        vertical(x, page_height - length, page_height)
        vertical(x, card_height - length, min(card_height + length, page_height))


def _draw_card(
    draw: ImageDraw.ImageDraw,
    *,
    px: Callable[[float], int],
    page_width: int,
    card_top: int,
    card_height: int,
    seq: int,
    code: str,
    event_name: str,
    text_font_path: Path,
    label_text: str,
) -> None:
    side = px(SIDE_MARGIN_MM)
    top_pad = px(TOP_MARGIN_MM)

    sequence_text = f"No.{seq}"
    sequence_font = _sized_font(
        str(BUNDLED_FONT_BOLD_PATH), sequence_text, px(SEQUENCE_TEXT_HEIGHT_MM)
    )
    _draw_ink_at(draw, sequence_text, sequence_font, side, card_top + top_pad)

    if event_name:
        name_font = _sized_font(str(text_font_path), event_name, px(EVENT_NAME_HEIGHT_MM))
        name = _ellipsize(name_font, event_name, px(EVENT_NAME_MAX_WIDTH_MM))
        if name:
            _draw_ink_right(draw, name, name_font, page_width - side, card_top + top_pad)

    bar_bottom = card_top + card_height - px(BAR_BOTTOM_MARGIN_MM)
    bar_top = bar_bottom - px(BAR_HEIGHT_MM)
    draw.rectangle([side, bar_top, page_width - side, bar_bottom], fill=0)

    label_font = _sized_font(str(text_font_path), label_text, px(BAR_LABEL_HEIGHT_MM))
    label_bottom = bar_top - px(BAR_LABEL_GAP_MM)
    label_height = _ink_height(label_font, label_text)
    _draw_ink_centered(
        draw,
        label_text,
        label_font,
        page_width / 2,
        label_bottom - label_height / 2,
    )

    symbol_font = _sized_font(str(BUNDLED_FONT_BOLD_PATH), code, px(SYMBOL_HEIGHT_MM))
    header_bottom = card_top + top_pad + _ink_height(sequence_font, sequence_text)
    symbol_area_top = header_bottom + px(SYMBOL_TOP_GAP_MM)
    label_top = label_bottom - label_height
    _draw_ink_centered(draw, code, symbol_font, page_width / 2, (symbol_area_top + label_top) / 2)


def render_card_pages(
    event_name: str,
    codes: Sequence[str],
    *,
    dpi: int = CARD_DPI,
) -> list[Image.Image]:
    """Render the A4 grayscale card pages for ``codes`` ordered by control seq."""
    if not isinstance(event_name, str):
        raise TypeError(f"event_name must be a str, got {type(event_name).__name__}")
    if isinstance(codes, str):
        raise TypeError("codes must be a sequence of control codes, not a single string")
    if isinstance(dpi, bool) or not isinstance(dpi, int):
        raise TypeError(f"dpi must be an int, got {type(dpi).__name__}")
    if dpi <= 0:
        raise ValueError(f"dpi must be > 0, got {dpi}")

    code_list = list(codes)
    if not code_list:
        raise ValueError("at least one control code is required to render cards")
    validate_codes(code_list)

    title = event_name.strip()
    text_font_path = _require_text_font_path()
    label_text = UPSIDE_DOWN_LABEL

    page_width, page_height = _page_pixels(dpi)
    card_height = page_height // CARDS_PER_PAGE
    px = lambda value_mm: _mm_to_px(value_mm, dpi)  # noqa: E731 - tiny local helper

    pages: list[Image.Image] = []
    for page_start in range(0, len(code_list), CARDS_PER_PAGE):
        image = Image.new("L", (page_width, page_height), 255)
        draw = ImageDraw.Draw(image)
        _draw_cut_marks(draw, page_width, page_height, card_height, dpi)

        for offset, code in enumerate(code_list[page_start : page_start + CARDS_PER_PAGE]):
            card_top = offset * card_height
            _draw_card(
                draw,
                px=px,
                page_width=page_width,
                card_top=card_top,
                card_height=page_height - card_top if offset else card_height,
                seq=page_start + offset + 1,
                code=code,
                event_name=title,
                text_font_path=text_font_path,
                label_text=label_text,
            )
        pages.append(image)
    return pages


def render_cards_pdf(
    event_name: str,
    codes: Sequence[str],
    *,
    dpi: int = CARD_DPI,
) -> bytes:
    """Render the control cards as an A4 PDF (one page per two cards)."""
    pages = render_card_pages(event_name, codes, dpi=dpi)
    buffer = io.BytesIO()
    pages[0].save(
        buffer,
        format="PDF",
        resolution=dpi,
        save_all=True,
        append_images=pages[1:],
        quality=95,
    )
    return buffer.getvalue()
