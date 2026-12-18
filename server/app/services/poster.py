"""On-demand event poster (战报长图) renderer for the Web history page.

Pure Pillow rendering: no database access and no storage writes. The PNG bytes
are returned straight to the HTTP response, so nothing is persisted under
``media/``. P1 renders the event summary and the final leaderboard with mode
badges; the track heat thumbnail is layered in by P6.
"""

from __future__ import annotations

import io
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from PIL import Image, ImageDraw, ImageFont

from app.services import render_primitives as primitives

POSTER_WIDTH = 1080
#: Hard cap on rendered pixels; the row count is trimmed to stay below it.
MAX_POSTER_PIXELS = 12_000_000
MAX_POSTER_HEIGHT = MAX_POSTER_PIXELS // POSTER_WIDTH

PAD = 56
CONTENT_WIDTH = POSTER_WIDTH - 2 * PAD
ROW_HEIGHT = 66
ROW_STEP = 78
TILE_HEIGHT = 118
TILE_GAP = 16
EMPTY_AREA_HEIGHT = 120
OVERFLOW_NOTE_HEIGHT = 42
FOOTER_HEIGHT = 86
HEATMAP_HEIGHT = 300
HEATMAP_CARD_PAD = 22
HEATMAP_MAX_COLS = 128
HEATMAP_MAX_ROWS = 128

BACKGROUND = (11, 18, 32)
CARD = (17, 26, 46)
CARD_BORDER = (36, 48, 74)
TEXT = (226, 232, 240)
MUTED = (148, 163, 184)
ACCENT = (166, 38, 170)
GOLD = (245, 158, 11)
SILVER = (203, 213, 225)
BRONZE = (217, 119, 6)

STATUS_LABELS = {"DRAFT": "草稿", "PUBLISHED": "进行中", "ENDED": "已结束"}
MODE_LABELS = {"MEMBER": "队员", "LIGHTWEIGHT": "轻量"}
MODE_BADGE_COLORS = {
    "MEMBER": (56, 189, 248),
    "LIGHTWEIGHT": (148, 163, 184),
}
BADGE_TEXT = (11, 18, 32)
PASS_COLOR = (34, 197, 94)
FAIL_COLOR = (248, 113, 113)

_CST = timezone(timedelta(hours=8))


@dataclass(frozen=True)
class PosterRow:
    """One ranked leaderboard row shown on the poster."""

    rank: int
    player_name: str
    bib: str
    entry_mode: str = "LIGHTWEIGHT"
    group_name: str | None = None
    time_ms: int | None = None
    tied: bool = False
    clock_approved: bool = False


@dataclass(frozen=True)
class PosterHeatmap:
    """Optional aggregated track heat grid overlaid on the event poster.

    ``values`` is row-major ``rows x cols`` (row 0 = minimum latitude); the
    renderer draws a rounded thumbnail card between the summary tiles and the
    leaderboard. ``max_value`` defaults to the largest cell value when omitted.
    """

    cols: int
    rows: int
    values: Sequence[float]
    max_value: float = 0.0


def _normalise_heatmap(
    heatmap: PosterHeatmap | None,
) -> tuple[int, int, list[float], float] | None:
    if heatmap is None:
        return None
    cols = int(heatmap.cols)
    rows = int(heatmap.rows)
    if not 1 <= cols <= HEATMAP_MAX_COLS or not 1 <= rows <= HEATMAP_MAX_ROWS:
        return None
    values = [float(value) for value in heatmap.values]
    if len(values) != cols * rows:
        return None
    max_value = float(heatmap.max_value)
    if max_value <= 0.0:
        max_value = max(values) if values else 0.0
    if max_value <= 0.0:
        return None
    return cols, rows, values, max_value


def _draw_heatmap(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    heatmap: tuple[int, int, list[float], float],
) -> None:
    cols, rows, values, max_value = heatmap
    draw.rounded_rectangle(box, radius=20, fill=CARD, outline=CARD_BORDER, width=2)
    left, top, right, bottom = box
    grid_left = left + HEATMAP_CARD_PAD
    grid_top = top + HEATMAP_CARD_PAD
    grid_right = right - HEATMAP_CARD_PAD
    grid_bottom = bottom - HEATMAP_CARD_PAD
    grid_width = max(1, grid_right - grid_left)
    grid_height = max(1, grid_bottom - grid_top)
    for row_index in range(rows):
        for col_index in range(cols):
            value = values[row_index * cols + col_index]
            if value <= 0.0:
                continue
            intensity = min(1.0, max(0.0, value / max_value))
            fill = (
                int(CARD[0] + (ACCENT[0] - CARD[0]) * intensity),
                int(CARD[1] + (ACCENT[1] - CARD[1]) * intensity),
                int(CARD[2] + (ACCENT[2] - CARD[2]) * intensity),
            )
            x0 = grid_left + int(round(col_index * grid_width / cols))
            x1 = grid_left + int(round((col_index + 1) * grid_width / cols))
            # Row 0 is the minimum latitude; draw it at the bottom (north up).
            y0 = grid_top + int(round((rows - 1 - row_index) * grid_height / rows))
            y1 = grid_top + int(round((rows - row_index) * grid_height / rows))
            if x1 > x0 and y1 > y0:
                draw.rectangle((x0, y0, x1 - 1, y1 - 1), fill=fill)


def _font(size_px: int) -> ImageFont.FreeTypeFont:
    """CJK-capable bold font (bundled NotoSansSC-Bold.otf first)."""

    return primitives._font(str(primitives._text_font_path()), size_px)


def _format_duration(ms: int | None) -> str:
    if ms is None or ms < 0:
        return "—"
    total_tenths = int((ms + 50) // 100)
    tenths = total_tenths % 10
    total_seconds = total_tenths // 10
    seconds = total_seconds % 60
    minutes = (total_seconds // 60) % 60
    hours = total_seconds // 3600
    body = f"{minutes:02d}:{seconds:02d}.{tenths}"
    return f"{hours}:{body}" if hours > 0 else body


def _format_timestamp(ms: int | None) -> str:
    if ms is None:
        return "—"
    return datetime.fromtimestamp(ms / 1000.0, tz=_CST).strftime("%Y-%m-%d %H:%M")


def _format_distance(distance_m: float | None) -> str:
    if distance_m is None:
        return "—"
    return f"{distance_m:.0f} m"


def _draw_badge(
    draw: ImageDraw.ImageDraw,
    text: str,
    xy: tuple[float, float],
    *,
    fill: tuple[int, int, int],
    font_size: int = 22,
) -> float:
    """Draw a rounded mode badge anchored at its left-middle point; return width."""

    font = _font(font_size)
    text_width = font.getlength(text)
    width = text_width + 26
    height = font_size + 14
    left = xy[0]
    top = xy[1] - height / 2.0
    draw.rounded_rectangle(
        [left, top, left + width, top + height],
        radius=height / 2.0,
        fill=fill,
    )
    draw.text((left + width / 2.0, xy[1]), text, font=font, fill=BADGE_TEXT, anchor="mm")
    return width


def _draw_tile(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    label: str,
    value: str,
) -> None:
    draw.rounded_rectangle(box, radius=20, fill=CARD, outline=CARD_BORDER, width=2)
    left, top, right, bottom = box
    center_x = (left + right) / 2.0
    draw.text((center_x, top + 66), value, font=_font(38), fill=TEXT, anchor="mm")
    draw.text((center_x, bottom - 26), label, font=_font(22), fill=MUTED, anchor="mm")


def _row_plan(row: PosterRow) -> tuple[tuple[int, int, int], str, str, str]:
    mode = row.entry_mode if row.entry_mode in MODE_LABELS else "LIGHTWEIGHT"
    badge_color = MODE_BADGE_COLORS[mode]
    notes: list[str] = []
    if row.group_name:
        notes.append(row.group_name)
    if row.tied:
        notes.append("并列")
    if row.clock_approved:
        notes.append("已核准")
    return badge_color, MODE_LABELS[mode], " · ".join(notes), _format_duration(row.time_ms)


def _rank_color(rank: int) -> tuple[int, int, int]:
    if rank == 1:
        return GOLD
    if rank == 2:
        return SILVER
    if rank == 3:
        return BRONZE
    return TEXT


def render_event_poster(
    *,
    event_name: str,
    status: str,
    ended_at: int | None = None,
    published_at: int | None = None,
    total_distance_m: float | None = None,
    control_count: int = 0,
    registered_count: int = 0,
    finished_count: int = 0,
    valid_count: int = 0,
    rows: Sequence[PosterRow] = (),
    track_heatmap: PosterHeatmap | None = None,
) -> bytes:
    """Render the event summary and leaderboard as one 1080px wide PNG.

    ``track_heatmap`` optionally adds a bounded heat-grid thumbnail; omitting it
    keeps the P1 layout byte-for-byte compatible.
    """

    title_font = _font(52)
    label_font = _font(26)
    subtitle_font = _font(24)
    section_font = _font(34)
    name_font = _font(30)
    rank_font = _font(32)
    bib_font = _font(24)
    time_font = _font(30)
    note_font = _font(22)

    heatmap = _normalise_heatmap(track_heatmap)
    label_y = PAD
    title_y = label_y + 44
    subtitle_y = title_y + 74
    tiles_y = subtitle_y + 66
    if heatmap is not None:
        heat_title_y = tiles_y + TILE_HEIGHT + 34
        heat_box_top = heat_title_y + 60
        heat_box_bottom = heat_box_top + HEATMAP_HEIGHT
        section_y = heat_box_bottom + 34
    else:
        heat_title_y = 0
        heat_box_top = 0
        heat_box_bottom = 0
        section_y = tiles_y + TILE_HEIGHT + 34
    rows_top = section_y + 60

    # Fixed vertical space consumed by header, tiles, section title and footer.
    fixed_height = rows_top + FOOTER_HEIGHT
    if rows:
        available = MAX_POSTER_HEIGHT - fixed_height - OVERFLOW_NOTE_HEIGHT
        max_rows = max(0, available // ROW_STEP)
        shown = list(rows[:max_rows])
        overflow = len(rows) - len(shown)
    else:
        shown = []
        overflow = 0

    cursor = rows_top
    if shown:
        cursor += len(shown) * ROW_STEP
    else:
        cursor += 8 + EMPTY_AREA_HEIGHT
    if overflow > 0:
        cursor += OVERFLOW_NOTE_HEIGHT
    total_height = cursor + FOOTER_HEIGHT
    if total_height > MAX_POSTER_HEIGHT:
        total_height = MAX_POSTER_HEIGHT
    if POSTER_WIDTH * total_height > MAX_POSTER_PIXELS:
        raise ValueError("Poster exceeds the configured pixel cap")

    image = Image.new("RGB", (POSTER_WIDTH, total_height), BACKGROUND)
    draw = ImageDraw.Draw(image)

    # Header block
    draw.text((PAD, label_y), "赛事战报 · EVENT REPORT", font=label_font, fill=ACCENT, anchor="la")
    title = primitives._ellipsize(title_font, event_name or "未命名赛事", CONTENT_WIDTH)
    draw.text((PAD, title_y), title, font=title_font, fill=TEXT, anchor="la")

    status_label = STATUS_LABELS.get(status, status)
    time_source = ended_at if ended_at is not None else published_at
    subtitle = (
        f"{status_label} · 路线总长 {_format_distance(total_distance_m)} · "
        f"结束时间 {_format_timestamp(time_source)}"
    )
    subtitle = primitives._ellipsize(subtitle_font, subtitle, CONTENT_WIDTH)
    draw.text((PAD, subtitle_y), subtitle, font=subtitle_font, fill=MUTED, anchor="la")

    # Summary tiles
    tile_width = (CONTENT_WIDTH - 3 * TILE_GAP) // 4
    tiles = (
        ("累计报名", str(registered_count)),
        ("完赛人数", str(finished_count)),
        ("有效成绩", str(valid_count)),
        ("打卡点", str(control_count)),
    )
    for index, (label, value) in enumerate(tiles):
        left = PAD + index * (tile_width + TILE_GAP)
        _draw_tile(
            draw,
            (left, tiles_y, left + tile_width, tiles_y + TILE_HEIGHT),
            label,
            value,
        )

    if heatmap is not None:
        draw.text(
            (PAD, heat_title_y + 4),
            "轨迹热力缩略图",
            font=section_font,
            fill=TEXT,
            anchor="la",
        )
        _draw_heatmap(
            draw,
            (PAD, heat_box_top, POSTER_WIDTH - PAD, heat_box_bottom),
            heatmap,
        )

    # Section title + badge legend
    draw.text((PAD, section_y + 4), "最终排行榜", font=section_font, fill=TEXT, anchor="la")
    legend_x = POSTER_WIDTH - PAD
    for mode in ("LIGHTWEIGHT", "MEMBER"):
        text = MODE_LABELS[mode]
        font = _font(20)
        width = font.getlength(text) + 22
        legend_x -= width
        _draw_badge(
            draw,
            text,
            (legend_x, section_y + 24),
            fill=MODE_BADGE_COLORS[mode],
            font_size=20,
        )
        legend_x -= 12

    # Leaderboard rows
    if not shown:
        box = (PAD, rows_top + 8, POSTER_WIDTH - PAD, rows_top + 8 + EMPTY_AREA_HEIGHT)
        draw.rounded_rectangle(box, radius=20, fill=CARD, outline=CARD_BORDER, width=2)
        draw.text(
            (POSTER_WIDTH / 2.0, (box[1] + box[3]) / 2.0),
            "暂无有效成绩",
            font=_font(28),
            fill=MUTED,
            anchor="mm",
        )
    for index, row in enumerate(shown):
        top = rows_top + index * ROW_STEP
        bottom = top + ROW_HEIGHT
        middle = (top + bottom) / 2.0
        draw.rounded_rectangle(
            (PAD, top, POSTER_WIDTH - PAD, bottom),
            radius=18,
            fill=CARD,
            outline=CARD_BORDER,
            width=1,
        )
        rank_text = str(row.rank)
        draw.text(
            (PAD + 36, middle), rank_text, font=rank_font, fill=_rank_color(row.rank), anchor="lm"
        )
        name = primitives._ellipsize(name_font, row.player_name, 310)
        draw.text((PAD + 92, middle), name, font=name_font, fill=TEXT, anchor="lm")

        badge_color, badge_text, notes, time_text = _row_plan(row)
        _draw_badge(draw, badge_text, (PAD + 430, middle), fill=badge_color)
        if notes:
            note = primitives._ellipsize(note_font, notes, 130)
            draw.text((PAD + 530, middle), note, font=note_font, fill=MUTED, anchor="lm")
        draw.text((PAD + 668, middle), f"#{row.bib}", font=bib_font, fill=MUTED, anchor="lm")
        draw.text(
            (POSTER_WIDTH - PAD - 28, middle),
            time_text,
            font=time_font,
            fill=TEXT,
            anchor="rm",
        )

    if overflow > 0:
        draw.text(
            (PAD, rows_top + len(shown) * ROW_STEP + 8),
            f"另有 {overflow} 名选手未列入本图",
            font=note_font,
            fill=MUTED,
            anchor="la",
        )

    footer_y = cursor
    draw.line((PAD, footer_y + 18, POSTER_WIDTH - PAD, footer_y + 18), fill=CARD_BORDER, width=1)
    draw.text(
        (POSTER_WIDTH / 2.0, footer_y + 48),
        "定向越野 · 赛事战报长图",
        font=_font(22),
        fill=MUTED,
        anchor="mm",
    )

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


OUTCOME_LABELS = {
    "VALID": "有效",
    "INVALID": "无效",
    "ABANDONED": "弃权",
    "DNF": "未完赛",
    "INCOMPLETE_UPLOAD": "缺件",
}


@dataclass(frozen=True)
class PosterControlRow:
    """One control result shown on an athlete's personal poster."""

    seq: int
    code: str | None = None
    passed: bool = False
    status_text: str | None = None


def render_athlete_run_poster(
    *,
    event_name: str,
    status: str,
    player_name: str,
    bib: str,
    entry_mode: str = "MEMBER",
    group_name: str | None = None,
    outcome: str | None = None,
    duration_ms: int | None = None,
    rank: int | None = None,
    control_count: int = 0,
    controls: Sequence[PosterControlRow] = (),
    ended_at: int | None = None,
    member_code: str | None = None,
) -> bytes:
    """Render one member's personal race report as a 1080px wide PNG."""

    title_font = _font(52)
    label_font = _font(26)
    subtitle_font = _font(24)
    section_font = _font(34)
    name_font = _font(30)
    note_font = _font(22)
    row_font = _font(28)

    label_y = PAD
    title_y = label_y + 44
    subtitle_y = title_y + 74
    profile_y = subtitle_y + 58
    tiles_y = profile_y + 64 + 30
    section_y = tiles_y + TILE_HEIGHT + 34
    rows_top = section_y + 60
    row_height = 62
    row_step = 74

    max_controls_count = max(
        0, (MAX_POSTER_HEIGHT - rows_top - FOOTER_HEIGHT - OVERFLOW_NOTE_HEIGHT) // row_step
    )
    if controls:
        shown = list(controls[:max_controls_count])
        overflow = len(controls) - len(shown)
    else:
        shown = []
        overflow = 0

    cursor = rows_top
    if shown:
        cursor += len(shown) * row_step
    else:
        cursor += 8 + EMPTY_AREA_HEIGHT
    if overflow > 0:
        cursor += OVERFLOW_NOTE_HEIGHT
    total_height = min(cursor + FOOTER_HEIGHT, MAX_POSTER_HEIGHT)
    if POSTER_WIDTH * total_height > MAX_POSTER_PIXELS:
        raise ValueError("Poster exceeds the configured pixel cap")

    image = Image.new("RGB", (POSTER_WIDTH, total_height), BACKGROUND)
    draw = ImageDraw.Draw(image)

    draw.text(
        (PAD, label_y), "个人战报 · ATHLETE REPORT", font=label_font, fill=ACCENT, anchor="la"
    )
    title = primitives._ellipsize(title_font, event_name or "未命名赛事", CONTENT_WIDTH)
    draw.text((PAD, title_y), title, font=title_font, fill=TEXT, anchor="la")

    status_label = STATUS_LABELS.get(status, status)
    subtitle_parts = [status_label, f"结束时间 {_format_timestamp(ended_at)}"]
    if member_code:
        subtitle_parts.append(f"队员编号 {member_code}")
    subtitle = primitives._ellipsize(subtitle_font, " · ".join(subtitle_parts), CONTENT_WIDTH)
    draw.text((PAD, subtitle_y), subtitle, font=subtitle_font, fill=MUTED, anchor="la")

    # Profile strip: name, mode badge, group and bib.
    box = (PAD, profile_y, POSTER_WIDTH - PAD, profile_y + 64)
    draw.rounded_rectangle(box, radius=18, fill=CARD, outline=CARD_BORDER, width=2)
    middle = profile_y + 32
    name = primitives._ellipsize(name_font, player_name, 280)
    draw.text((PAD + 24, middle), name, font=name_font, fill=TEXT, anchor="lm")
    mode = entry_mode if entry_mode in MODE_LABELS else "MEMBER"
    badge_color = MODE_BADGE_COLORS[mode]
    _draw_badge(draw, MODE_LABELS[mode], (PAD + 320, middle), fill=badge_color)
    note = primitives._ellipsize(note_font, group_name or "", 220)
    if note:
        draw.text((PAD + 420, middle), note, font=note_font, fill=MUTED, anchor="lm")
    draw.text(
        (POSTER_WIDTH - PAD - 24, middle), f"#{bib}", font=_font(26), fill=MUTED, anchor="rm"
    )

    # Summary tiles.
    tile_width = (CONTENT_WIDTH - 3 * TILE_GAP) // 4
    passed_count = sum(1 for control in controls if control.passed)
    outcome_label = OUTCOME_LABELS.get(outcome or "", outcome or "未出分")
    tiles = (
        ("成绩", outcome_label),
        ("用时", _format_duration(duration_ms)),
        ("名次", f"第 {rank} 名" if rank else "—"),
        ("打卡点", f"{passed_count}/{control_count}" if control_count else str(passed_count)),
    )
    for index, (label, value) in enumerate(tiles):
        left = PAD + index * (tile_width + TILE_GAP)
        _draw_tile(
            draw,
            (left, tiles_y, left + tile_width, tiles_y + TILE_HEIGHT),
            label,
            value,
        )

    draw.text((PAD, section_y + 4), "打卡明细", font=section_font, fill=TEXT, anchor="la")

    if not shown:
        empty_box = (PAD, rows_top + 8, POSTER_WIDTH - PAD, rows_top + 8 + EMPTY_AREA_HEIGHT)
        draw.rounded_rectangle(empty_box, radius=20, fill=CARD, outline=CARD_BORDER, width=2)
        draw.text(
            (POSTER_WIDTH / 2.0, (empty_box[1] + empty_box[3]) / 2.0),
            "暂无打卡明细",
            font=_font(28),
            fill=MUTED,
            anchor="mm",
        )
    for index, control in enumerate(shown):
        top = rows_top + index * row_step
        bottom = top + row_height
        row_middle = (top + bottom) / 2.0
        draw.rounded_rectangle(
            (PAD, top, POSTER_WIDTH - PAD, bottom),
            radius=16,
            fill=CARD,
            outline=CARD_BORDER,
            width=1,
        )
        draw.text(
            (PAD + 32, row_middle),
            f"#{control.seq}",
            font=row_font,
            fill=TEXT,
            anchor="lm",
        )
        code_text = f"点标 {control.code}" if control.code else "点标 —"
        draw.text(
            (PAD + 120, row_middle), code_text, font=row_font, fill=TEXT, anchor="lm"
        )
        status_text = "通过" if control.passed else (control.status_text or "未通过")
        draw.text(
            (POSTER_WIDTH - PAD - 28, row_middle),
            status_text,
            font=row_font,
            fill=PASS_COLOR if control.passed else FAIL_COLOR,
            anchor="rm",
        )

    if overflow > 0:
        draw.text(
            (PAD, rows_top + len(shown) * row_step + 8),
            f"另有 {overflow} 个打卡点未列入本图",
            font=note_font,
            fill=MUTED,
            anchor="la",
        )

    footer_y = cursor
    draw.line((PAD, footer_y + 18, POSTER_WIDTH - PAD, footer_y + 18), fill=CARD_BORDER, width=1)
    draw.text(
        (POSTER_WIDTH / 2.0, footer_y + 48),
        "定向越野 · 个人战报长图",
        font=_font(22),
        fill=MUTED,
        anchor="mm",
    )

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


TRAINING_STATUS_LABELS = {
    "IN_PROGRESS": "进行中",
    "SUBMITTED": "已完赛",
    "ABANDONED": "已放弃",
}


def render_training_run_poster(
    *,
    event_name: str,
    player_name: str,
    member_code: str | None = None,
    group_name: str | None = None,
    status: str = "IN_PROGRESS",
    outcome: str | None = None,
    duration_ms: int | None = None,
    clock_anomaly: bool = False,
    control_count: int = 0,
    controls: Sequence[PosterControlRow] = (),
    prepared_at: int | None = None,
    finished_at: int | None = None,
    expired: bool = False,
) -> bytes:
    """Render one post-event training run as a 1080px wide PNG."""

    title_font = _font(52)
    label_font = _font(26)
    subtitle_font = _font(24)
    section_font = _font(34)
    name_font = _font(30)
    note_font = _font(22)
    row_font = _font(28)

    label_y = PAD
    title_y = label_y + 44
    subtitle_y = title_y + 74
    profile_y = subtitle_y + 58
    tiles_y = profile_y + 64 + 30
    section_y = tiles_y + TILE_HEIGHT + 34
    rows_top = section_y + 60
    row_height = 62
    row_step = 74

    max_controls_count = max(
        0, (MAX_POSTER_HEIGHT - rows_top - FOOTER_HEIGHT - OVERFLOW_NOTE_HEIGHT) // row_step
    )
    if controls:
        shown = list(controls[:max_controls_count])
        overflow = len(controls) - len(shown)
    else:
        shown = []
        overflow = 0

    cursor = rows_top
    if shown:
        cursor += len(shown) * row_step
    else:
        cursor += 8 + EMPTY_AREA_HEIGHT
    if overflow > 0:
        cursor += OVERFLOW_NOTE_HEIGHT
    total_height = min(cursor + FOOTER_HEIGHT, MAX_POSTER_HEIGHT)
    if POSTER_WIDTH * total_height > MAX_POSTER_PIXELS:
        raise ValueError("Poster exceeds the configured pixel cap")

    image = Image.new("RGB", (POSTER_WIDTH, total_height), BACKGROUND)
    draw = ImageDraw.Draw(image)

    draw.text(
        (PAD, label_y), "赛后训练战报 · TRAINING REPORT", font=label_font, fill=ACCENT, anchor="la"
    )
    title = primitives._ellipsize(title_font, event_name or "未命名赛事", CONTENT_WIDTH)
    draw.text((PAD, title_y), title, font=title_font, fill=TEXT, anchor="la")

    status_label = "已过期" if expired else TRAINING_STATUS_LABELS.get(status, status)
    time_source = finished_at if finished_at is not None else prepared_at
    subtitle_parts = [status_label, f"时间 {_format_timestamp(time_source)}"]
    if member_code:
        subtitle_parts.append(f"队员编号 {member_code}")
    subtitle = primitives._ellipsize(subtitle_font, " · ".join(subtitle_parts), CONTENT_WIDTH)
    draw.text((PAD, subtitle_y), subtitle, font=subtitle_font, fill=MUTED, anchor="la")

    box = (PAD, profile_y, POSTER_WIDTH - PAD, profile_y + 64)
    draw.rounded_rectangle(box, radius=18, fill=CARD, outline=CARD_BORDER, width=2)
    middle = profile_y + 32
    name = primitives._ellipsize(name_font, player_name, 280)
    draw.text((PAD + 24, middle), name, font=name_font, fill=TEXT, anchor="lm")
    _draw_badge(draw, "训练", (PAD + 320, middle), fill=MODE_BADGE_COLORS["MEMBER"])
    note = primitives._ellipsize(note_font, group_name or "", 260)
    if note:
        draw.text((PAD + 420, middle), note, font=note_font, fill=MUTED, anchor="lm")
    draw.text(
        (POSTER_WIDTH - PAD - 24, middle), "纸质图 · GPS", font=_font(24), fill=MUTED, anchor="rm"
    )

    tile_width = (CONTENT_WIDTH - 3 * TILE_GAP) // 4
    passed_count = sum(1 for control in controls if control.passed)
    outcome_label = (
        "已过期"
        if expired
        else OUTCOME_LABELS.get(outcome or "", outcome or "未交卷")
    )
    duration_label = "时钟异常" if clock_anomaly and duration_ms is None else _format_duration(duration_ms)
    tiles = (
        ("结果", outcome_label),
        ("用时", duration_label),
        ("状态", status_label),
        ("打卡点", f"{passed_count}/{control_count}" if control_count else str(passed_count)),
    )
    for index, (label, value) in enumerate(tiles):
        left = PAD + index * (tile_width + TILE_GAP)
        _draw_tile(
            draw,
            (left, tiles_y, left + tile_width, tiles_y + TILE_HEIGHT),
            label,
            value,
        )

    draw.text((PAD, section_y + 4), "打卡明细", font=section_font, fill=TEXT, anchor="la")

    if not shown:
        empty_box = (PAD, rows_top + 8, POSTER_WIDTH - PAD, rows_top + 8 + EMPTY_AREA_HEIGHT)
        draw.rounded_rectangle(empty_box, radius=20, fill=CARD, outline=CARD_BORDER, width=2)
        draw.text(
            (POSTER_WIDTH / 2.0, (empty_box[1] + empty_box[3]) / 2.0),
            "暂无打卡明细",
            font=_font(28),
            fill=MUTED,
            anchor="mm",
        )
    for index, control in enumerate(shown):
        top = rows_top + index * row_step
        bottom = top + row_height
        row_middle = (top + bottom) / 2.0
        draw.rounded_rectangle(
            (PAD, top, POSTER_WIDTH - PAD, bottom),
            radius=16,
            fill=CARD,
            outline=CARD_BORDER,
            width=1,
        )
        draw.text(
            (PAD + 32, row_middle),
            f"#{control.seq}",
            font=row_font,
            fill=TEXT,
            anchor="lm",
        )
        code_text = f"点标 {control.code}" if control.code else "点标 —"
        draw.text(
            (PAD + 120, row_middle), code_text, font=row_font, fill=TEXT, anchor="lm"
        )
        status_text = "通过" if control.passed else (control.status_text or "未通过")
        draw.text(
            (POSTER_WIDTH - PAD - 28, row_middle),
            status_text,
            font=row_font,
            fill=PASS_COLOR if control.passed else FAIL_COLOR,
            anchor="rm",
        )

    if overflow > 0:
        draw.text(
            (PAD, rows_top + len(shown) * row_step + 8),
            f"另有 {overflow} 个打卡点未列入本图",
            font=note_font,
            fill=MUTED,
            anchor="la",
        )

    footer_y = cursor
    draw.line((PAD, footer_y + 18, POSTER_WIDTH - PAD, footer_y + 18), fill=CARD_BORDER, width=1)
    draw.text(
        (POSTER_WIDTH / 2.0, footer_y + 48),
        "定向越野 · 赛后复用训练战报（非正式成绩）",
        font=_font(22),
        fill=MUTED,
        anchor="mm",
    )

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()
