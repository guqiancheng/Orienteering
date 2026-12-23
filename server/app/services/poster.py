"""On-demand event poster (战报长图) renderer for the Web history page.

Pure Pillow rendering: no database access and no storage writes. The PNG bytes
are returned straight to the HTTP response, so nothing is persisted under
``media/``. P1 renders the event summary and the final leaderboard with mode
badges; the track heat thumbnail is layered in by P6.
"""

from __future__ import annotations

import io
import math
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from PIL import Image, ImageDraw, ImageFont

from app.services import render_primitives as primitives

POSTER_WIDTH = 1080
#: Hard cap on rendered pixels; the row count is trimmed to stay below it.
MAX_POSTER_PIXELS = 12_000_000
MAX_POSTER_HEIGHT = MAX_POSTER_PIXELS // POSTER_WIDTH

PAD = 40
CONTENT_WIDTH = POSTER_WIDTH - 2 * PAD
ROW_HEIGHT = 128
ROW_STEP = 128
TILE_HEIGHT = 128
TILE_GAP = 16
EMPTY_AREA_HEIGHT = 180
OVERFLOW_NOTE_HEIGHT = 68
FOOTER_HEIGHT = 128
HEATMAP_HEIGHT = 360
HEATMAP_CARD_PAD = 24
HEATMAP_MAX_COLS = 128
HEATMAP_MAX_ROWS = 128

BACKGROUND = (9, 14, 24)
CARD = (16, 24, 40)
CARD_ALT = (20, 30, 49)
CARD_ELEVATED = (22, 33, 54)
CARD_BORDER = (38, 52, 78)
DIVIDER = (30, 42, 64)
TEXT = (226, 232, 240)
MUTED = (148, 163, 184)
SUBTLE = (100, 116, 139)
ACCENT = (166, 38, 170)
GOLD = (245, 190, 65)
SILVER = (203, 213, 225)
BRONZE = (196, 120, 74)

STATUS_LABELS = {"DRAFT": "草稿", "PUBLISHED": "进行中", "ENDED": "已结束"}
STATUS_COLORS = {
    "DRAFT": (245, 158, 11),
    "PUBLISHED": (34, 197, 94),
    "ENDED": (148, 163, 184),
}
MODE_LABELS = {"MEMBER": "队员", "LIGHTWEIGHT": "轻量"}
MODE_BADGE_COLORS = {
    "MEMBER": (56, 189, 248),
    "LIGHTWEIGHT": (148, 163, 184),
}
BADGE_TEXT = (9, 14, 24)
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


def _format_pace(ms: int | None, distance_m: float | None) -> str:
    """Format running pace as min'sec\"/km when both duration and distance are valid."""

    if ms is None or ms <= 0 or distance_m is None or distance_m <= 0:
        return "—"
    sec_per_km = (ms / 1000.0) / (distance_m / 1000.0)
    if sec_per_km <= 0 or sec_per_km > 36000:
        return "—"
    total_sec = int(round(sec_per_km))
    mins, secs = divmod(total_sec, 60)
    return f"{mins}'{secs:02d}\"/km"


def _median_ms(values: Sequence[int]) -> int | None:
    if not values:
        return None
    ordered = sorted(values)
    n = len(ordered)
    mid = n // 2
    if n % 2 == 1:
        return ordered[mid]
    return round((ordered[mid - 1] + ordered[mid]) / 2)


def _draw_badge(
    draw: ImageDraw.ImageDraw,
    text: str,
    xy: tuple[float, float],
    *,
    fill: tuple[int, int, int],
    font_size: int = 20,
    align_right: bool = False,
) -> float:
    """Draw a rounded mode badge anchored at its left-middle (or right-middle) point."""

    font = _font(font_size)
    text_width = font.getlength(text)
    width = text_width + 26
    height = font_size + 14
    left = (xy[0] - width) if align_right else xy[0]
    top = xy[1] - height / 2.0
    draw.rounded_rectangle(
        [left, top, left + width, top + height],
        radius=height / 2.0,
        fill=fill,
    )
    # Optical vertical tweak for NotoSansSC-Bold anchor="mm" (+3px baseline shift at 40px)
    draw.text((left + width / 2.0, xy[1] - 1.5), text, font=font, fill=BADGE_TEXT, anchor="mm")
    return width


def _draw_tile(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    label: str,
    value: str,
) -> None:
    """Draw a compact metric tile with guaranteed non-overlapping vertical rhythm."""

    draw.rounded_rectangle(box, radius=20, fill=CARD, outline=CARD_BORDER, width=2)
    left, top, right, bottom = box
    center_x = (left + right) / 2.0
    value_font = _font(36)
    label_font = _font(21)
    safe_value = primitives._ellipsize(value_font, value, right - left - 24)
    draw.text((center_x, top + 44), safe_value, font=value_font, fill=TEXT, anchor="mm")
    draw.text((center_x, bottom - 30), label, font=label_font, fill=MUTED, anchor="mm")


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
    return SUBTLE


def _format_gap(ms: int | None, best_ms: int | None) -> str:
    if ms is None or best_ms is None:
        return "—"
    diff = ms - best_ms
    if diff <= 0:
        return "领跑"
    return f"+{_format_duration(diff)}"


def _blend_rgb(
    base: tuple[int, int, int],
    target: tuple[int, int, int],
    alpha: float,
) -> tuple[int, int, int]:
    a = max(0.0, min(1.0, alpha))
    return (
        int(round(base[0] + (target[0] - base[0]) * a)),
        int(round(base[1] + (target[1] - base[1]) * a)),
        int(round(base[2] + (target[2] - base[2]) * a)),
    )


def _draw_dashed_line(
    draw: ImageDraw.ImageDraw,
    p0: tuple[float, float],
    p1: tuple[float, float],
    *,
    fill: tuple[int, int, int, int],
    width: int = 2,
    dash: float = 10.0,
    gap: float = 8.0,
) -> None:
    dx = p1[0] - p0[0]
    dy = p1[1] - p0[1]
    dist = math.hypot(dx, dy)
    if dist < 1e-3:
        return
    ux, uy = dx / dist, dy / dist
    pos = 0.0
    while pos < dist:
        end = min(dist, pos + dash)
        draw.line(
            (p0[0] + ux * pos, p0[1] + uy * pos, p0[0] + ux * end, p0[1] + uy * end),
            fill=fill,
            width=width,
        )
        pos += dash + gap


def _draw_hero_backdrop(image: Image.Image, hero_height: int) -> None:
    """Layer a subtle ambient glow, topographic contours and an orienteering route motif."""

    # 1. Soft vertical gradient tint behind the hero header
    glow_top = _blend_rgb(BACKGROUND, ACCENT, 0.14)
    glow_mid = _blend_rgb(BACKGROUND, (30, 58, 110), 0.16)
    strip = ImageDraw.Draw(image)
    for y in range(hero_height):
        t = y / max(1, hero_height - 1)
        if t < 0.45:
            color = _blend_rgb(glow_top, glow_mid, t / 0.45)
        else:
            color = _blend_rgb(glow_mid, BACKGROUND, (t - 0.45) / 0.55)
        strip.line((0, y, POSTER_WIDTH, y), fill=color)

    # 2. Translucent topographic contour overlay
    overlay = Image.new("RGBA", (POSTER_WIDTH, hero_height), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)

    # Organic concentric contour rings centered near top-right
    cx, cy = 890.0, 96.0
    for ring in range(1, 9):
        rx = ring * 68.0
        ry = ring * 38.0
        pts: list[tuple[float, float]] = []
        steps = 72
        for i in range(steps + 1):
            ang = (2.0 * math.pi * i) / steps
            wobble = (
                1.0
                + 0.11 * math.sin(ang * 2.0 + ring * 0.4)
                + 0.06 * math.cos(ang * 3.0 - ring * 0.3)
            )
            px = cx + math.cos(ang) * rx * wobble
            py = cy + math.sin(ang) * ry * wobble
            pts.append((px, py))
        alpha = max(12, 40 - ring * 3)
        od.line(pts, fill=(166, 38, 170, alpha) if ring <= 3 else (148, 163, 184, alpha), width=2)

    # Secondary gentle terrain contour arcs on bottom-left of hero
    for i in range(4):
        pts = []
        base_y = hero_height - 26 + i * 16
        for x in range(-20, 620, 24):
            y = base_y - 24 * math.sin(x / 170.0 + i * 0.55) - 10 * math.cos(x / 95.0)
            pts.append((float(x), float(y)))
        od.line(pts, fill=(148, 163, 184, 22 - i * 3), width=1)

    # 3. Subtle orienteering course motif on the right: Start triangle -> Controls -> Finish
    # Anchored dynamically to hero_height so 1-line and 2-line titles both frame cleanly.
    base_y = float(hero_height)
    start_pt = (776.0, base_y - 44.0)
    ctrl_1 = (852.0, base_y - 118.0)
    ctrl_2 = (940.0, base_y - 78.0)
    finish_pt = (1008.0, base_y - 148.0)
    route_color = (196, 98, 200, 96)
    route_dim = (196, 98, 200, 68)

    _draw_dashed_line(od, start_pt, ctrl_1, fill=route_dim, width=2, dash=8, gap=6)
    _draw_dashed_line(od, ctrl_1, ctrl_2, fill=route_dim, width=2, dash=8, gap=6)
    _draw_dashed_line(od, ctrl_2, finish_pt, fill=route_dim, width=2, dash=8, gap=6)

    # Start triangle
    sr = 13.0
    tri = [
        (start_pt[0], start_pt[1] - sr),
        (start_pt[0] - sr * 0.88, start_pt[1] + sr * 0.68),
        (start_pt[0] + sr * 0.88, start_pt[1] + sr * 0.68),
    ]
    od.polygon(tri, outline=route_color, width=2)

    # Control circles
    for pt in (ctrl_1, ctrl_2):
        r = 12.0
        od.ellipse((pt[0] - r, pt[1] - r, pt[0] + r, pt[1] + r), outline=route_color, width=2)
        od.ellipse((pt[0] - 3, pt[1] - 3, pt[0] + 3, pt[1] + 3), fill=route_color)

    # Finish double circle
    for r in (14.0, 9.0):
        od.ellipse(
            (finish_pt[0] - r, finish_pt[1] - r, finish_pt[0] + r, finish_pt[1] + r),
            outline=route_color,
            width=2,
        )

    # Top overprint hairline bar
    od.rectangle((0, 0, POSTER_WIDTH, 8), fill=(*ACCENT, 255))

    hero_region = image.crop((0, 0, POSTER_WIDTH, hero_height)).convert("RGBA")
    image.paste(Image.alpha_composite(hero_region, overlay).convert("RGB"), (0, 0))


def _wrap_text(
    font: ImageFont.FreeTypeFont,
    text: str,
    max_width: float,
    *,
    max_lines: int = 2,
) -> list[str]:
    """Greedy character wrap tailored for mixed CJK/ASCII titles with ellipsis on last line."""

    content = (text or "").strip()
    if not content:
        return ["未命名赛事"]
    if font.getlength(content) <= max_width or max_lines <= 1:
        return [primitives._ellipsize(font, content, max_width)]

    lines: list[str] = []
    remaining = content
    while remaining and len(lines) < max_lines - 1:
        if font.getlength(remaining) <= max_width:
            lines.append(remaining)
            remaining = ""
            break
        split = 0
        for idx in range(1, len(remaining) + 1):
            if font.getlength(remaining[:idx]) <= max_width:
                split = idx
            else:
                break
        if split == 0:
            split = 1
        # Prefer breaking cleanly on a space or middle-dot near the end (drop trailing dot)
        chunk = remaining[:split]
        cut_after_sep = None
        for sep in (" · ", "·", " "):
            pos = chunk.rfind(sep)
            if pos >= max(4, int(split * 0.5)):
                cut_after_sep = (pos, len(sep), sep)
                break
        if cut_after_sep is not None:
            pos, slen, sep = cut_after_sep
            if "·" in sep:
                lines.append(remaining[:pos].rstrip())
                remaining = remaining[pos + slen :].lstrip()
            else:
                lines.append(remaining[: pos + slen].rstrip())
                remaining = remaining[pos + slen :].lstrip()
        else:
            lines.append(remaining[:split].rstrip())
            remaining = remaining[split:].lstrip()
    if remaining:
        lines.append(primitives._ellipsize(font, remaining, max_width))
    return lines


def _draw_section_header(
    draw: ImageDraw.ImageDraw,
    y: int,
    title: str,
    kicker: str = "",
) -> None:
    """Draw a bold mobile-first section title with a vertical overprint accent bar."""

    bar_h = 38
    draw.rounded_rectangle((PAD, y + 8, PAD + 8, y + 8 + bar_h), radius=4, fill=ACCENT)
    title_font = _font(44)
    draw.text((PAD + 24, y + 25), title, font=title_font, fill=TEXT, anchor="lm")
    if kicker:
        title_w = title_font.getlength(title)
        draw.text(
            (PAD + 40 + title_w, y + 28),
            kicker,
            font=_font(26),
            fill=SUBTLE,
            anchor="lm",
        )


def _draw_diamond(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    radius: float,
    fill: tuple[int, int, int],
) -> None:
    """Small orienteering control prism / diamond emblem."""

    draw.polygon(
        [(cx, cy - radius), (cx + radius, cy), (cx, cy + radius), (cx - radius, cy)],
        fill=fill,
    )


def _layout_outcome_chips(
    outcome_counts: dict[str, int] | None,
    *,
    max_width: float,
) -> list[list[tuple[str, int, tuple[int, int, int], float]]]:
    """Pack outcome status chips into one or more wrapped rows that never clip."""

    if not outcome_counts:
        return []
    specs = (
        ("VALID", "有效", PASS_COLOR),
        ("INVALID", "无效", FAIL_COLOR),
        ("DNF", "未完赛", (245, 158, 11)),
        ("ABANDONED", "弃权", MUTED),
        ("INCOMPLETE_UPLOAD", "缺件", (167, 139, 250)),
    )
    chip_font = _font(27)
    gap = 14.0
    rows: list[list[tuple[str, int, tuple[int, int, int], float]]] = []
    current: list[tuple[str, int, tuple[int, int, int], float]] = []
    used = 0.0
    for key, label, color in specs:
        count = int(outcome_counts.get(key, 0))
        if count <= 0:
            continue
        cw = chip_font.getlength(f"{label} {count}") + 44.0
        needed = cw if not current else gap + cw
        if current and used + needed > max_width:
            rows.append(current)
            current = [(label, count, color, cw)]
            used = cw
        else:
            current.append((label, count, color, cw))
            used += needed
    if current:
        rows.append(current)
    return rows


def _metrics_section_height(outcome_rows: Sequence[Sequence[object]]) -> int:
    # 2x2 KPI tiles (172*2 + 16 = 360) + gap (22) + details card
    kpi_h = 172 * 2 + 16
    # Details card: 4 rows of 2x2 metrics (4 * 108 = 432) + padding + mode bar (168)
    details_h = 468 + 168
    if outcome_rows:
        details_h += 66 + len(outcome_rows) * 58 + 18
    return kpi_h + 22 + details_h


def _draw_metrics_panel(
    draw: ImageDraw.ImageDraw,
    top_y: int,
    *,
    registered_count: int,
    finished_count: int,
    valid_count: int,
    control_count: int,
    member_count: int,
    lightweight_count: int,
    best_ms: int | None,
    avg_ms: int | None,
    median_ms: int | None,
    runner_up_gap_ms: int | None,
    total_distance_m: float | None,
    outcome_rows: Sequence[Sequence[tuple[str, int, tuple[int, int, int], float]]] = (),
) -> int:
    """Draw mobile-first 2x2 monumental KPI tiles + spacious 2-col stats & mode card."""

    # 1. Monumental 2x2 KPI grid
    tile_gap = 16
    tile_w = (CONTENT_WIDTH - tile_gap) // 2
    tile_h = 172
    kpis = (
        ("累计报名", str(registered_count), TEXT, None),
        ("完赛人数", str(finished_count), TEXT, None),
        ("有效成绩", str(valid_count), PASS_COLOR if valid_count > 0 else TEXT, PASS_COLOR if valid_count > 0 else None),
        ("打卡点数", str(control_count), TEXT, None),
    )
    kpi_val_font = _font(74)
    kpi_lbl_font = _font(30)
    for i, (label, val, val_color, accent_tint) in enumerate(kpis):
        col = i % 2
        row = i // 2
        x0 = PAD + col * (tile_w + tile_gap)
        y0 = top_y + row * (tile_h + tile_gap)
        fill = _blend_rgb(CARD, accent_tint, 0.08) if accent_tint else CARD
        border = _blend_rgb(CARD_BORDER, accent_tint, 0.45) if accent_tint else CARD_BORDER
        draw.rounded_rectangle((x0, y0, x0 + tile_w, y0 + tile_h), radius=26, fill=fill, outline=border, width=2)
        if accent_tint:
            draw.rounded_rectangle((x0 + 36, y0, x0 + tile_w - 36, y0 + 6), radius=3, fill=accent_tint)
        cx = x0 + tile_w / 2.0
        draw.text((cx, y0 + 64), val, font=kpi_val_font, fill=val_color, anchor="mm")
        draw.text((cx, y0 + 132), label, font=kpi_lbl_font, fill=MUTED, anchor="mm")

    # 2. Secondary 2-column stats + Mode Distribution + Wrapped Outcome Chips
    card_y = top_y + 2 * tile_h + tile_gap + 22
    details_h = 468 + 168 + (66 + len(outcome_rows) * 58 + 18 if outcome_rows else 0)
    card_box = (PAD, card_y, POSTER_WIDTH - PAD, card_y + details_h)
    draw.rounded_rectangle(card_box, radius=28, fill=CARD, outline=CARD_BORDER, width=2)
    draw.line((PAD + 32, card_y + 1, POSTER_WIDTH - PAD - 32, card_y + 1), fill=(62, 82, 118), width=1)

    finish_rate = f"{round(finished_count * 100 / registered_count)}%" if registered_count > 0 else "—"
    valid_rate = f"{round(valid_count * 100 / registered_count)}%" if registered_count > 0 else "—"
    gap_12_label = _format_duration(runner_up_gap_ms) if runner_up_gap_ms is not None else "—"

    stat_pairs = (
        ("完赛率", finish_rate, "有效率", valid_rate),
        ("最快用时", _format_duration(best_ms), "平均用时", _format_duration(avg_ms)),
        ("冠军配速", _format_pace(best_ms, total_distance_m), "平均配速", _format_pace(avg_ms, total_distance_m)),
        ("中位用时", _format_duration(median_ms), "冠亚分差", gap_12_label),
    )
    half_w = CONTENT_WIDTH / 2.0
    lbl_font = _font(27)
    val_font = _font(42)
    row_h = 112
    grid_top = card_y + 18
    for r_idx, (l1, v1, l2, v2) in enumerate(stat_pairs):
        ry = grid_top + r_idx * row_h
        if r_idx > 0:
            draw.line((PAD + 32, ry, POSTER_WIDTH - PAD - 32, ry), fill=DIVIDER, width=1)
        # Left column
        cx1 = PAD + half_w * 0.5
        draw.text((cx1, ry + 32), l1, font=lbl_font, fill=SUBTLE, anchor="mm")
        draw.text((cx1, ry + 76), v1, font=val_font, fill=TEXT, anchor="mm")
        # Vertical divider
        vx = PAD + half_w
        draw.line((vx, ry + 18, vx, ry + row_h - 18), fill=DIVIDER, width=1)
        # Right column
        cx2 = PAD + half_w * 1.5
        draw.text((cx2, ry + 32), l2, font=lbl_font, fill=SUBTLE, anchor="mm")
        draw.text((cx2, ry + 76), v2, font=val_font, fill=TEXT, anchor="mm")

    div_mode_y = card_y + 468
    draw.line((PAD + 32, div_mode_y, POSTER_WIDTH - PAD - 32, div_mode_y), fill=CARD_BORDER, width=1)

    bar_x0 = PAD + 34
    bar_x1 = POSTER_WIDTH - PAD - 34
    bar_w = bar_x1 - bar_x0
    draw.text((bar_x0, div_mode_y + 38), "参赛模式分布", font=_font(30), fill=TEXT, anchor="lm")

    bar_y0 = div_mode_y + 70
    bar_y1 = bar_y0 + 26
    total_mode = member_count + lightweight_count
    member_pct = round(member_count * 100 / total_mode) if total_mode > 0 else 0
    lw_pct = 100 - member_pct if total_mode > 0 else 0

    draw.rounded_rectangle((bar_x0, bar_y0, bar_x1, bar_y1), radius=13, fill=(28, 39, 60))
    if total_mode > 0:
        member_ratio = member_count / total_mode
        if member_count > 0 and lightweight_count > 0:
            mw = max(30, min(bar_w - 34, int(round(bar_w * member_ratio))))
            draw.rounded_rectangle((bar_x0, bar_y0, bar_x0 + mw - 4, bar_y1), radius=13, fill=MODE_BADGE_COLORS["MEMBER"])
            draw.rounded_rectangle((bar_x0 + mw + 4, bar_y0, bar_x1, bar_y1), radius=13, fill=MODE_BADGE_COLORS["LIGHTWEIGHT"])
        elif member_count > 0:
            draw.rounded_rectangle((bar_x0, bar_y0, bar_x1, bar_y1), radius=13, fill=MODE_BADGE_COLORS["MEMBER"])
        else:
            draw.rounded_rectangle((bar_x0, bar_y0, bar_x1, bar_y1), radius=13, fill=MODE_BADGE_COLORS["LIGHTWEIGHT"])

    leg_y = bar_y1 + 36
    leg_font = _font(28)
    mem_text = f"队员 {member_count} 人 ({member_pct}%)" if total_mode > 0 else "队员 0 人"
    lw_text = f"轻量 {lightweight_count} 人 ({lw_pct}%)" if total_mode > 0 else "轻量 0 人"
    draw.ellipse((bar_x0, leg_y - 8, bar_x0 + 16, leg_y + 8), fill=MODE_BADGE_COLORS["MEMBER"])
    draw.text((bar_x0 + 26, leg_y - 1), mem_text, font=leg_font, fill=MODE_BADGE_COLORS["MEMBER"], anchor="lm")

    lw_w = leg_font.getlength(lw_text)
    draw.text((bar_x1, leg_y - 1), lw_text, font=leg_font, fill=MODE_BADGE_COLORS["LIGHTWEIGHT"], anchor="rm")
    dot_x = bar_x1 - lw_w - 18
    draw.ellipse((dot_x - 8, leg_y - 8, dot_x + 8, leg_y + 8), fill=MODE_BADGE_COLORS["LIGHTWEIGHT"])

    if outcome_rows:
        div_out_y = div_mode_y + 168
        draw.line((PAD + 32, div_out_y, POSTER_WIDTH - PAD - 32, div_out_y), fill=DIVIDER, width=1)
        draw.text((bar_x0, div_out_y + 34), "成绩构成", font=_font(28), fill=MUTED, anchor="lm")
        chip_font = _font(27)
        for r_idx, chip_row in enumerate(outcome_rows):
            cy = div_out_y + 86 + r_idx * 58
            cx_chip = bar_x0
            for label, count, color, cw in chip_row:
                draw.rounded_rectangle(
                    (cx_chip, cy - 22, cx_chip + cw, cy + 22),
                    radius=22,
                    fill=_blend_rgb(CARD_ELEVATED, color, 0.14),
                    outline=_blend_rgb(CARD_BORDER, color, 0.4),
                    width=1,
                )
                draw.ellipse((cx_chip + 14, cy - 6, cx_chip + 26, cy + 6), fill=color)
                draw.text((cx_chip + 34, cy - 1), f"{label} {count}", font=chip_font, fill=TEXT, anchor="lm")
                cx_chip += cw + 14

    return card_y + details_h


def _group_breakdown(rows: Sequence[PosterRow]) -> list[tuple[str, int, PosterRow]]:
    """Aggregate rows by group_name -> [(group, count, best_row)], sorted by count desc."""

    buckets: dict[str, list[PosterRow]] = {}
    for row in rows:
        name = (row.group_name or "").strip()
        if not name:
            continue
        buckets.setdefault(name, []).append(row)
    result: list[tuple[str, int, PosterRow]] = []
    for name, members in buckets.items():
        best = min(
            members,
            key=lambda r: (r.rank, r.time_ms if r.time_ms is not None else 10**12),
        )
        result.append((name, len(members), best))
    result.sort(key=lambda item: (-item[1], item[2].rank, item[0]))
    return result[:5]


def _time_histogram(times_ms: Sequence[int]) -> list[tuple[str, int]]:
    """Bucket valid finish times into 4-5 clean readable intervals."""

    if len(times_ms) < 4:
        return []
    lo = min(times_ms)
    hi = max(times_ms)
    if hi <= lo:
        return []
    span = hi - lo
    n_bins = 5 if len(times_ms) >= 10 else 4
    # Round step up to a clean 30s or 60s boundary when span is large enough
    raw_step = span / n_bins
    if raw_step >= 60_000:
        step = int(math.ceil(raw_step / 30_000.0) * 30_000)
    elif raw_step >= 10_000:
        step = int(math.ceil(raw_step / 10_000.0) * 10_000)
    else:
        step = max(1000, int(math.ceil(raw_step / 1000.0) * 1000))

    start = (lo // 10_000) * 10_000 if step >= 10_000 else (lo // 1000) * 1000
    counts = [0] * n_bins
    for t in times_ms:
        idx = min(n_bins - 1, max(0, (t - start) // step))
        counts[idx] += 1

    def _short_mmss(ms: int) -> str:
        total_sec = int(round(ms / 1000.0))
        mins, secs = divmod(total_sec, 60)
        hours, mins = divmod(mins, 60)
        return f"{hours}:{mins:02d}:{secs:02d}" if hours > 0 else f"{mins:02d}:{secs:02d}"

    bins: list[tuple[str, int]] = []
    for i in range(n_bins):
        b0 = start + i * step
        b1 = b0 + step
        label = f"{_short_mmss(b0)}+" if i == n_bins - 1 else f"{_short_mmss(b0)}-{_short_mmss(b1)}"
        bins.append((label, counts[i]))
    return bins


def _analytics_height(
    groups: Sequence[tuple[str, int, PosterRow]],
    histogram: Sequence[tuple[str, int]],
) -> int:
    """Compute height for bold, vertically stacked mobile-first analytics cards."""

    has_groups = len(groups) >= 2
    has_hist = bool(histogram)
    if not has_groups and not has_hist:
        return 0
    total = 0
    if has_groups:
        total += 102 + len(groups) * 114 + 22
    if has_hist:
        if total > 0:
            total += 24
        total += 102 + len(histogram) * 86 + 22
    return total


def _draw_analytics_section(
    draw: ImageDraw.ImageDraw,
    top_y: int,
    *,
    groups: Sequence[tuple[str, int, PosterRow]],
    histogram: Sequence[tuple[str, int]],
    total_rows: int,
) -> int:
    """Draw bold stacked Race Analytics cards (Group Breakdown + Finish Time Histogram)."""

    has_groups = len(groups) >= 2
    has_hist = bool(histogram)
    if not has_groups and not has_hist:
        return top_y

    cursor_y = top_y
    title_font = _font(34)
    sub_font = _font(26)

    if has_groups:
        g_h = 102 + len(groups) * 114 + 22
        g_box = (PAD, cursor_y, POSTER_WIDTH - PAD, cursor_y + g_h)
        draw.rounded_rectangle(g_box, radius=28, fill=CARD, outline=CARD_BORDER, width=2)
        gx0, gy0, gx1, _ = g_box
        inner_x0, inner_x1 = gx0 + 34, gx1 - 34
        inner_w = inner_x1 - inner_x0
        draw.text((inner_x0, gy0 + 44), "各组别表现", font=title_font, fill=TEXT, anchor="lm")
        draw.text((inner_x1, gy0 + 44), f"{len(groups)} 个组别", font=sub_font, fill=SUBTLE, anchor="rm")
        draw.line((inner_x0, gy0 + 80, inner_x1, gy0 + 80), fill=DIVIDER, width=1)

        max_cnt = max(item[1] for item in groups)
        name_font = _font(34)
        count_font = _font(30)
        winner_font = _font(27)
        for idx, (gname, cnt, best_row) in enumerate(groups):
            row_top = gy0 + 102 + idx * 114
            g_label = primitives._ellipsize(name_font, gname, int(inner_w * 0.62))
            draw.text((inner_x0, row_top + 22), g_label, font=name_font, fill=TEXT, anchor="lm")

            pct = round(cnt * 100 / max(1, total_rows))
            draw.text((inner_x1, row_top + 22), f"{cnt} 人 · {pct}%", font=count_font, fill=TEXT, anchor="rm")

            winner_txt = f"冠军 {best_row.player_name} · {_format_duration(best_row.time_ms)}"
            winner_txt = primitives._ellipsize(winner_font, winner_txt, inner_w)
            draw.text((inner_x0, row_top + 60), winner_txt, font=winner_font, fill=MUTED, anchor="lm")

            bar_y0 = row_top + 86
            bar_y1 = bar_y0 + 14
            draw.rounded_rectangle((inner_x0, bar_y0, inner_x1, bar_y1), radius=7, fill=(28, 39, 60))
            fill_w = max(24, int(round(inner_w * (cnt / max(1, max_cnt)))))
            bar_col = MODE_BADGE_COLORS["MEMBER"] if idx == 0 else _blend_rgb(ACCENT, MODE_BADGE_COLORS["MEMBER"], 0.45)
            draw.rounded_rectangle((inner_x0, bar_y0, inner_x0 + fill_w, bar_y1), radius=7, fill=bar_col)
        cursor_y += g_h

    if has_hist:
        if has_groups:
            cursor_y += 24
        h_h = 102 + len(histogram) * 86 + 22
        h_box = (PAD, cursor_y, POSTER_WIDTH - PAD, cursor_y + h_h)
        draw.rounded_rectangle(h_box, radius=28, fill=CARD, outline=CARD_BORDER, width=2)
        hx0, hy0, hx1, _ = h_box
        inner_x0, inner_x1 = hx0 + 34, hx1 - 34
        draw.text((inner_x0, hy0 + 44), "完赛用时分布", font=title_font, fill=TEXT, anchor="lm")
        draw.text((inner_x1, hy0 + 44), f"共 {total_rows} 人", font=sub_font, fill=SUBTLE, anchor="rm")
        draw.line((inner_x0, hy0 + 80, inner_x1, hy0 + 80), fill=DIVIDER, width=1)

        max_bin = max(cnt for _, cnt in histogram)
        range_font = _font(28)
        count_font = _font(29)
        for idx, (bucket_label, cnt) in enumerate(histogram):
            row_top = hy0 + 102 + idx * 86
            is_peak = cnt == max_bin and cnt > 0
            draw.text((inner_x0, row_top + 20), bucket_label, font=range_font, fill=TEXT if is_peak else MUTED, anchor="lm")
            pct = round(cnt * 100 / max(1, total_rows))
            draw.text(
                (inner_x1, row_top + 20),
                f"{cnt} 人 ({pct}%)",
                font=count_font,
                fill=TEXT if is_peak else MUTED,
                anchor="rm",
            )
            bar_y0 = row_top + 48
            bar_y1 = bar_y0 + 20
            draw.rounded_rectangle((inner_x0, bar_y0, inner_x1, bar_y1), radius=10, fill=(28, 39, 60))
            if cnt > 0:
                bw = max(24, int(round((inner_x1 - inner_x0) * (cnt / max(1, max_bin)))))
                bar_col = MODE_BADGE_COLORS["MEMBER"] if is_peak else _blend_rgb(CARD_BORDER, MODE_BADGE_COLORS["MEMBER"], 0.45)
                draw.rounded_rectangle((inner_x0, bar_y0, inner_x0 + bw, bar_y1), radius=10, fill=bar_col)
        cursor_y += h_h

    return cursor_y


def _podium_height(row_count: int) -> int:
    if row_count >= 3:
        return 364
    return 248


def _draw_pyramid_step(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    row: PosterRow,
    *,
    accent: tuple[int, int, int],
    rank_label: str,
    best_ms: int | None,
    total_distance_m: float | None = None,
    is_champion: bool = False,
) -> None:
    """Draw one step of the classic 2-1-3 pyramid podium with mobile-legible typography."""

    x0, y0, x1, y1 = box
    card_w = x1 - x0
    card_h = y1 - y0
    cx = (x0 + x1) / 2.0

    fill = _blend_rgb(CARD, accent, 0.10 if is_champion else 0.04)
    draw.rounded_rectangle(
        box,
        radius=26,
        fill=fill,
        outline=accent,
        width=3 if is_champion else 2,
    )
    bar_h = 9 if is_champion else 6
    draw.rounded_rectangle((x0 + 24, y0, x1 - 24, y0 + bar_h), radius=bar_h // 2, fill=accent)

    # Top rank pill
    pill_font = _font(24 if is_champion else 22)
    pw = pill_font.getlength(rank_label) + 32
    ph = 38 if is_champion else 34
    py0 = y0 + (26 if is_champion else 22)
    draw.rounded_rectangle(
        (cx - pw / 2.0, py0, cx + pw / 2.0, py0 + ph),
        radius=ph / 2.0,
        fill=_blend_rgb(CARD, accent, 0.22),
    )
    draw.text((cx, py0 + ph / 2.0 - 1), rank_label, font=pill_font, fill=accent, anchor="mm")

    # Athlete name + meta centered in upper half
    name_font = _font(44 if is_champion else 36)
    name_y = y0 + (116 if is_champion else 98 if card_h >= 305 else 90)
    draw.text(
        (cx, name_y),
        primitives._ellipsize(name_font, row.player_name, card_w - 24),
        font=name_font,
        fill=TEXT,
        anchor="mm",
    )

    meta_parts = [f"#{row.bib}"]
    if row.group_name:
        meta_parts.append(row.group_name)
    meta_font = _font(23 if is_champion else 22)
    meta_y = name_y + (48 if is_champion else 40)
    draw.text(
        (cx, meta_y),
        primitives._ellipsize(meta_font, " · ".join(meta_parts), card_w - 24),
        font=meta_font,
        fill=MUTED,
        anchor="mm",
    )

    # Hairline divider anchored from bottom so times line up rhythmically across the pyramid
    div_y = y1 - (132 if is_champion else 118)
    draw.line((x0 + 26, div_y, x1 - 26, div_y), fill=_blend_rgb(DIVIDER, accent, 0.28), width=1)

    # Bold finish time + gap/pace
    time_font = _font(44 if is_champion else 36)
    time_y = y1 - (86 if is_champion else 76)
    draw.text((cx, time_y), _format_duration(row.time_ms), font=time_font, fill=TEXT, anchor="mm")

    gap_str = _format_gap(row.time_ms, best_ms)
    pace_str = _format_pace(row.time_ms, total_distance_m)
    base_tag = "领跑" if (is_champion and row.time_ms == best_ms) else gap_str
    sub_txt = f"{base_tag} · {pace_str}" if pace_str != "—" else base_tag
    sub_font = _font(22 if is_champion else 21)
    draw.text(
        (cx, y1 - (34 if is_champion else 30)),
        primitives._ellipsize(sub_font, sub_txt, card_w - 20),
        font=sub_font,
        fill=PASS_COLOR if row.time_ms == best_ms else MUTED,
        anchor="mm",
    )


def _draw_podium(
    draw: ImageDraw.ImageDraw,
    top_y: int,
    rows: Sequence[PosterRow],
    *,
    best_ms: int | None,
    total_distance_m: float | None = None,
) -> int:
    """Draw a classic 2nd-1st-3rd pyramid podium (or 1st-2nd banner when only 2 rows)."""

    podium_rows = list(rows[:3])
    if len(podium_rows) >= 3:
        total_h = 364
        gap = 14
        center_w = 340
        side_w = (CONTENT_WIDTH - center_w - 2 * gap) // 2
        bottom_y = top_y + total_h

        # Classic stepped pyramid: 2nd (312px) < 1st (364px) > 3rd (288px)
        slots = (
            (podium_rows[1], SILVER, "02 · 亚军", (PAD, bottom_y - 312, PAD + side_w, bottom_y), False),
            (
                podium_rows[0],
                GOLD,
                "01 · 冠军",
                (PAD + side_w + gap, top_y, PAD + side_w + gap + center_w, bottom_y),
                True,
            ),
            (
                podium_rows[2],
                BRONZE,
                "03 · 季军",
                (POSTER_WIDTH - PAD - side_w, bottom_y - 288, POSTER_WIDTH - PAD, bottom_y),
                False,
            ),
        )
        for row, accent, label, box, is_champ in slots:
            _draw_pyramid_step(
                draw,
                box,
                row,
                accent=accent,
                rank_label=label,
                best_ms=best_ms,
                total_distance_m=total_distance_m,
                is_champion=is_champ,
            )
        return bottom_y

    # Fallback: 2-row wide side-by-side when only 2 runners exist
    gap = 16
    card_h = 248
    card_w = (CONTENT_WIDTH - gap) // 2
    for idx, (row, accent, label) in enumerate(
        zip(podium_rows, (GOLD, SILVER), ("01 · 冠军", "02 · 亚军"))
    ):
        x0 = PAD + idx * (card_w + gap)
        _draw_pyramid_step(
            draw,
            (x0, top_y, x0 + card_w, top_y + card_h),
            row,
            accent=accent,
            rank_label=label,
            best_ms=best_ms,
            total_distance_m=total_distance_m,
            is_champion=(idx == 0),
        )
    return top_y + card_h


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
    outcome_counts: dict[str, int] | None = None,
) -> bytes:
    """Render a bold, mobile-first event summary & leaderboard poster (1080px wide PNG)."""

    title_font = _font(68)
    kicker_font = _font(27)
    subtitle_font = _font(29)
    rank_font = _font(44)
    name_font = _font(40)
    meta_font = _font(27)
    time_font = _font(40)
    gap_font = _font(27)
    note_font = _font(28)

    member_count = sum(1 for r in rows if r.entry_mode == "MEMBER")
    lightweight_count = len(rows) - member_count
    valid_times = sorted(r.time_ms for r in rows if r.time_ms is not None and r.time_ms >= 0)
    best_ms = valid_times[0] if valid_times else None
    avg_ms = round(sum(valid_times) / len(valid_times)) if valid_times else None
    median_ms = _median_ms(valid_times)
    runner_up_gap_ms = (valid_times[1] - valid_times[0]) if len(valid_times) >= 2 else None

    outcome_rows = _layout_outcome_chips(outcome_counts, max_width=CONTENT_WIDTH - 68)
    heatmap = _normalise_heatmap(track_heatmap)
    has_podium = len(rows) >= 2
    podium_h = _podium_height(len(rows)) if has_podium else 0

    groups = _group_breakdown(rows)
    histogram = _time_histogram(valid_times)
    analytics_h = _analytics_height(groups, histogram)
    has_analytics = analytics_h > 0

    # Dynamic wrapped title height so long names never shrink or awkwardly truncate
    title_lines = _wrap_text(title_font, event_name or "未命名赛事", CONTENT_WIDTH - 16, max_lines=2)
    title_block_h = len(title_lines) * 86
    hero_height = 128 + title_block_h + 96

    metrics_y = hero_height + 24
    cursor_y = metrics_y + _metrics_section_height(outcome_rows)

    if has_podium:
        podium_section_y = cursor_y + 48
        podium_top_y = podium_section_y + 72
        cursor_y = podium_top_y + podium_h
    else:
        podium_section_y = 0
        podium_top_y = 0

    if has_analytics:
        analytics_section_y = cursor_y + 48
        analytics_top_y = analytics_section_y + 72
        cursor_y = analytics_top_y + analytics_h
    else:
        analytics_section_y = 0
        analytics_top_y = 0

    if heatmap is not None:
        heat_section_y = cursor_y + 48
        heat_box_top = heat_section_y + 72
        heat_box_bottom = heat_box_top + HEATMAP_HEIGHT
        cursor_y = heat_box_bottom
    else:
        heat_section_y = 0
        heat_box_top = 0
        heat_box_bottom = 0

    section_y = cursor_y + 52
    table_top = section_y + 74
    rows_top = table_top

    fixed_height = rows_top + FOOTER_HEIGHT
    if rows:
        available = MAX_POSTER_HEIGHT - fixed_height - OVERFLOW_NOTE_HEIGHT
        max_rows = max(0, available // ROW_STEP)
        shown = list(rows[:max_rows])
        overflow = len(rows) - len(shown)
    else:
        shown = []
        overflow = 0

    if shown:
        table_bottom = rows_top + len(shown) * ROW_STEP
    else:
        table_bottom = table_top + EMPTY_AREA_HEIGHT

    cursor = table_bottom
    if overflow > 0:
        cursor += OVERFLOW_NOTE_HEIGHT
    total_height = min(cursor + FOOTER_HEIGHT, MAX_POSTER_HEIGHT)
    if POSTER_WIDTH * total_height > MAX_POSTER_PIXELS:
        raise ValueError("Poster exceeds the configured pixel cap")

    image = Image.new("RGB", (POSTER_WIDTH, total_height), BACKGROUND)
    _draw_hero_backdrop(image, hero_height)
    draw = ImageDraw.Draw(image)

    # ---- Bold Mobile Hero Header ----
    eyebrow_y = 66
    _draw_diamond(draw, PAD + 10, eyebrow_y, 9.5, ACCENT)
    draw.text(
        (PAD + 32, eyebrow_y - 1),
        "EVENT REPORT · 赛事战报",
        font=kicker_font,
        fill=_blend_rgb(ACCENT, TEXT, 0.35),
        anchor="lm",
    )

    status_label = STATUS_LABELS.get(status, status)
    status_color = STATUS_COLORS.get(status, MUTED)
    sp_font = _font(26)
    sp_w = sp_font.getlength(status_label) + 60
    sp_h = 46
    sp_x1 = POSTER_WIDTH - PAD
    sp_x0 = sp_x1 - sp_w
    sp_y0 = eyebrow_y - sp_h / 2.0
    draw.rounded_rectangle(
        (sp_x0, sp_y0, sp_x1, sp_y0 + sp_h),
        radius=sp_h / 2.0,
        fill=_blend_rgb(CARD, status_color, 0.14),
        outline=_blend_rgb(CARD_BORDER, status_color, 0.45),
        width=2,
    )
    draw.ellipse((sp_x0 + 18, eyebrow_y - 6, sp_x0 + 30, eyebrow_y + 6), fill=status_color)
    draw.text((sp_x0 + 40, eyebrow_y - 1), status_label, font=sp_font, fill=TEXT, anchor="lm")

    # Wrapped 68px Title
    for idx, line in enumerate(title_lines):
        draw.text((PAD, 166 + idx * 86), line, font=title_font, fill=TEXT, anchor="lm")

    # High-contrast Metadata Strip
    time_source = ended_at if ended_at is not None else published_at
    meta_parts = [
        f"路线 {_format_distance(total_distance_m)}",
        f"{control_count} 个点",
        _format_timestamp(time_source),
    ]
    subtitle = primitives._ellipsize(subtitle_font, "  ·  ".join(meta_parts), CONTENT_WIDTH)
    draw.text((PAD, 128 + title_block_h + 44), subtitle, font=subtitle_font, fill=MUTED, anchor="lm")

    # ---- Monumental 2x2 KPIs + Secondary Stats + Mode Bar ----
    _draw_metrics_panel(
        draw,
        metrics_y,
        registered_count=registered_count,
        finished_count=finished_count,
        valid_count=valid_count,
        control_count=control_count,
        member_count=member_count,
        lightweight_count=lightweight_count,
        best_ms=best_ms,
        avg_ms=avg_ms,
        median_ms=median_ms,
        runner_up_gap_ms=runner_up_gap_ms,
        total_distance_m=total_distance_m,
        outcome_rows=outcome_rows,
    )

    # ---- Hero Champion Podium ----
    if has_podium:
        _draw_section_header(draw, podium_section_y, "领奖台", "TOP 3")
        _draw_podium(draw, podium_top_y, rows, best_ms=best_ms, total_distance_m=total_distance_m)

    # ---- Big Stacked Race Analytics ----
    if has_analytics:
        _draw_section_header(draw, analytics_section_y, "赛事分析", "ANALYTICS")
        _draw_analytics_section(
            draw,
            analytics_top_y,
            groups=groups,
            histogram=histogram,
            total_rows=len(valid_times),
        )

    # ---- Optional Track Heatmap ----
    if heatmap is not None:
        _draw_section_header(draw, heat_section_y, "轨迹热力", "HEATMAP")
        leg_x1 = POSTER_WIDTH - PAD
        leg_y = heat_section_y + 25
        leg_font = _font(25)
        draw.text((leg_x1, leg_y), "高", font=leg_font, fill=MUTED, anchor="rm")
        grad_x1 = leg_x1 - 38
        grad_w = 112
        grad_x0 = grad_x1 - grad_w
        for gx in range(grad_w):
            t = gx / max(1, grad_w - 1)
            c = _blend_rgb(CARD_ELEVATED, ACCENT, t)
            draw.line((grad_x0 + gx, leg_y - 7, grad_x0 + gx, leg_y + 7), fill=c, width=1)
        draw.rounded_rectangle((grad_x0, leg_y - 7, grad_x1, leg_y + 7), radius=6, outline=CARD_BORDER, width=1)
        draw.text((grad_x0 - 14, leg_y), "低", font=leg_font, fill=MUTED, anchor="rm")
        _draw_heatmap(
            draw,
            (PAD, heat_box_top, POSTER_WIDTH - PAD, heat_box_bottom),
            heatmap,
        )

    # ---- Native Mobile Leaderboard ----
    lb_kicker = f"共 {len(rows)} 人" if rows else ""
    _draw_section_header(draw, section_y, "最终排行榜", lb_kicker)
    legend_x = POSTER_WIDTH - PAD
    for mode in ("LIGHTWEIGHT", "MEMBER"):
        w = _draw_badge(
            draw,
            MODE_LABELS[mode],
            (legend_x, section_y + 25),
            fill=MODE_BADGE_COLORS[mode],
            font_size=24,
            align_right=True,
        )
        legend_x -= w + 12

    table_box = (PAD, table_top, POSTER_WIDTH - PAD, table_bottom)
    draw.rounded_rectangle(table_box, radius=28, fill=CARD, outline=CARD_BORDER, width=2)

    if not shown:
        draw.text(
            (POSTER_WIDTH / 2.0, (table_top + table_bottom) / 2.0),
            "暂无有效成绩",
            font=_font(36),
            fill=MUTED,
            anchor="mm",
        )
    else:
        for index, row in enumerate(shown):
            top = rows_top + index * ROW_STEP
            bottom = top + ROW_HEIGHT
            middle = (top + bottom) / 2.0
            is_first = index == 0
            is_last = index == len(shown) - 1

            # Subtle zebra fill with rounded outer corners for last row
            if index % 2 == 1:
                if is_last:
                    draw.rounded_rectangle((PAD + 2, top, POSTER_WIDTH - PAD - 2, bottom - 2), radius=26, fill=CARD_ALT)
                    draw.rectangle((PAD + 2, top, POSTER_WIDTH - PAD - 2, top + 26), fill=CARD_ALT)
                else:
                    draw.rectangle((PAD + 2, top, POSTER_WIDTH - PAD - 2, bottom), fill=CARD_ALT)

            # Top 3 colored left bar
            if row.rank in (1, 2, 3):
                bar_col = _rank_color(row.rank)
                top_pad = 24 if is_first else 20
                bot_pad = 24 if is_last else 20
                draw.rounded_rectangle((PAD + 2, top + top_pad, PAD + 10, bottom - bot_pad), radius=4, fill=bar_col)

            # Rank numeral
            draw.text(
                (PAD + 56, middle),
                str(row.rank),
                font=rank_font,
                fill=_rank_color(row.rank) if row.rank <= 3 else TEXT,
                anchor="mm",
            )

            # Center: Name + inline Mode Pill on top; #bib · Group · Tag · Pace on bottom
            badge_color, badge_text, notes, time_text = _row_plan(row)
            info_x = PAD + 108
            right_col_rx = POSTER_WIDTH - PAD - 32
            time_w = time_font.getlength(time_text)
            max_info_w = (right_col_rx - time_w - 28) - info_x

            # Top line: Name + inline mode badge
            badge_est_w = _font(23).getlength(badge_text) + 28
            name = primitives._ellipsize(name_font, row.player_name, max(120, max_info_w - badge_est_w - 16))
            name_y = middle - 23
            draw.text((info_x, name_y), name, font=name_font, fill=TEXT, anchor="lm")
            name_w = name_font.getlength(name)
            _draw_badge(draw, badge_text, (info_x + name_w + 16, name_y + 1), fill=badge_color, font_size=22)

            # Bottom line: generous full width all the way under the name/badge
            sub_parts = [f"#{row.bib}"]
            if notes:
                sub_parts.append(notes)
            pace_str = _format_pace(row.time_ms, total_distance_m)
            if pace_str != "—":
                sub_parts.append(pace_str)
            gap_text = _format_gap(row.time_ms, best_ms)
            gap_w = gap_font.getlength(gap_text)
            max_sub_w = (right_col_rx - max(time_w, gap_w) - 24) - info_x
            sub_line = primitives._ellipsize(meta_font, " · ".join(sub_parts), max(160, max_sub_w))
            draw.text((info_x, middle + 28), sub_line, font=meta_font, fill=MUTED, anchor="lm")

            # Right column: Huge Time + Gap directly underneath
            draw.text((right_col_rx, middle - 22), time_text, font=time_font, fill=TEXT, anchor="rm")
            gap_color = PASS_COLOR if (row.time_ms is not None and row.time_ms == best_ms) else MUTED
            draw.text((right_col_rx, middle + 28), gap_text, font=gap_font, fill=gap_color, anchor="rm")

            if not is_last:
                draw.line((PAD + 28, bottom, POSTER_WIDTH - PAD - 28, bottom), fill=DIVIDER, width=1)

    if overflow > 0:
        draw.text(
            (POSTER_WIDTH / 2.0, table_bottom + 34),
            f"另有 {overflow} 名选手未列入本图",
            font=note_font,
            fill=MUTED,
            anchor="mm",
        )

    # ---- Polished Footer ----
    footer_y = cursor
    mid_x = POSTER_WIDTH / 2.0
    line_y = footer_y + 34
    draw.line((PAD, line_y, mid_x - 30, line_y), fill=CARD_BORDER, width=1)
    _draw_diamond(draw, mid_x, line_y, 8, ACCENT)
    draw.line((mid_x + 30, line_y, POSTER_WIDTH - PAD, line_y), fill=CARD_BORDER, width=1)
    draw.text(
        (mid_x, footer_y + 80),
        f"定向越野 · 赛事战报 · {_format_timestamp(time_source)}",
        font=_font(27),
        fill=SUBTLE,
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
