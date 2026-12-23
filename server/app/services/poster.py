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

PAD = 52
CONTENT_WIDTH = POSTER_WIDTH - 2 * PAD
ROW_HEIGHT = 76
ROW_STEP = 76
TABLE_HEADER_HEIGHT = 48
TILE_HEIGHT = 124
TILE_GAP = 16
EMPTY_AREA_HEIGHT = 120
OVERFLOW_NOTE_HEIGHT = 46
FOOTER_HEIGHT = 96
HEATMAP_HEIGHT = 300
HEATMAP_CARD_PAD = 22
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
    # Positioned cleanly below the status pill so nothing collides visually.
    start_pt = (786.0, 202.0)
    ctrl_1 = (856.0, 138.0)
    ctrl_2 = (942.0, 174.0)
    finish_pt = (1004.0, 118.0)
    route_color = (196, 98, 200, 92)
    route_dim = (196, 98, 200, 64)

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


def _draw_section_header(
    draw: ImageDraw.ImageDraw,
    y: int,
    title: str,
    kicker: str = "",
) -> None:
    """Draw a clean editorial section title with a vertical overprint accent bar."""

    bar_h = 26
    draw.rounded_rectangle((PAD, y + 6, PAD + 6, y + 6 + bar_h), radius=3, fill=ACCENT)
    title_font = _font(30)
    draw.text((PAD + 18, y + 18), title, font=title_font, fill=TEXT, anchor="lm")
    if kicker:
        title_w = title_font.getlength(title)
        draw.text(
            (PAD + 30 + title_w, y + 20),
            kicker,
            font=_font(18),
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
) -> int:
    """Draw one unified, airy architectural summary card (KPIs + rates + mode bar)."""

    panel_h = 312
    box = (PAD, top_y, POSTER_WIDTH - PAD, top_y + panel_h)
    draw.rounded_rectangle(box, radius=24, fill=CARD, outline=CARD_BORDER, width=2)
    # Subtle inner top specular hairline
    draw.line((PAD + 28, top_y + 1, POSTER_WIDTH - PAD - 28, top_y + 1), fill=(62, 82, 118), width=1)

    # Tier 1: 4 primary hero stats with generous vertical separation (zero overlap)
    kpis = (
        ("累计报名", str(registered_count), TEXT),
        ("完赛人数", str(finished_count), TEXT),
        ("有效成绩", str(valid_count), PASS_COLOR if valid_count > 0 else TEXT),
        ("打卡点数", str(control_count), TEXT),
    )
    col_w = CONTENT_WIDTH / 4.0
    val_font = _font(44)
    lbl_font = _font(20)
    kpi_top = top_y + 22
    for i, (label, val, val_color) in enumerate(kpis):
        cx = PAD + col_w * (i + 0.5)
        draw.text((cx, kpi_top + 28), val, font=val_font, fill=val_color, anchor="mm")
        draw.text((cx, kpi_top + 74), label, font=lbl_font, fill=MUTED, anchor="mm")
        if i > 0:
            vx = PAD + col_w * i
            draw.line((vx, kpi_top + 14, vx, kpi_top + 84), fill=DIVIDER, width=1)

    # Hairline between Tier 1 & Tier 2
    div1_y = top_y + 124
    draw.line((PAD + 28, div1_y, POSTER_WIDTH - PAD - 28, div1_y), fill=DIVIDER, width=1)

    # Tier 2: 4 secondary performance stats in a balanced horizontal band
    finish_rate = f"{round(finished_count * 100 / registered_count)}%" if registered_count > 0 else "—"
    valid_rate = f"{round(valid_count * 100 / registered_count)}%" if registered_count > 0 else "—"
    sub_stats = (
        ("完赛率", finish_rate),
        ("有效率", valid_rate),
        ("最快用时", _format_duration(best_ms)),
        ("平均用时", _format_duration(avg_ms)),
    )
    sub_val_font = _font(26)
    sub_lbl_font = _font(18)
    for i, (label, val) in enumerate(sub_stats):
        cx = PAD + col_w * (i + 0.5)
        draw.text((cx, div1_y + 26), label, font=sub_lbl_font, fill=SUBTLE, anchor="mm")
        draw.text((cx, div1_y + 60), val, font=sub_val_font, fill=TEXT, anchor="mm")

    # Hairline between Tier 2 & Tier 3
    div2_y = top_y + 214
    draw.line((PAD + 28, div2_y, POSTER_WIDTH - PAD - 28, div2_y), fill=DIVIDER, width=1)

    # Tier 3: Sleek mode distribution bar + inline legend
    pad_x = PAD + 32
    bar_x0 = pad_x
    bar_x1 = POSTER_WIDTH - PAD - 32
    bar_w = bar_x1 - bar_x0
    bar_y0 = div2_y + 56
    bar_y1 = bar_y0 + 14

    total_mode = member_count + lightweight_count
    member_pct = round(member_count * 100 / total_mode) if total_mode > 0 else 0
    lw_pct = 100 - member_pct if total_mode > 0 else 0

    draw.text((bar_x0, div2_y + 28), "参赛模式分布", font=_font(20), fill=MUTED, anchor="lm")

    # Legend on the right of the header line
    legend_right = bar_x1
    lw_text = f"轻量模式 {lightweight_count} 人 ({lw_pct}%)" if total_mode > 0 else "轻量模式 0 人"
    mem_text = f"队员模式 {member_count} 人 ({member_pct}%)" if total_mode > 0 else "队员模式 0 人"
    leg_font = _font(19)
    lw_w = leg_font.getlength(lw_text)
    draw.text((legend_right, div2_y + 28), lw_text, font=leg_font, fill=MODE_BADGE_COLORS["LIGHTWEIGHT"], anchor="rm")
    dot_x = legend_right - lw_w - 14
    draw.ellipse((dot_x - 5, div2_y + 23, dot_x + 5, div2_y + 33), fill=MODE_BADGE_COLORS["LIGHTWEIGHT"])

    mem_right = dot_x - 28
    mem_w = leg_font.getlength(mem_text)
    draw.text((mem_right, div2_y + 28), mem_text, font=leg_font, fill=MODE_BADGE_COLORS["MEMBER"], anchor="rm")
    mdot_x = mem_right - mem_w - 14
    draw.ellipse((mdot_x - 5, div2_y + 23, mdot_x + 5, div2_y + 33), fill=MODE_BADGE_COLORS["MEMBER"])

    # Segmented track bar with clean 4px gap
    draw.rounded_rectangle((bar_x0, bar_y0, bar_x1, bar_y1), radius=7, fill=(28, 39, 60))
    if total_mode > 0:
        member_ratio = member_count / total_mode
        if member_count > 0 and lightweight_count > 0:
            mw = max(20, min(bar_w - 24, int(round(bar_w * member_ratio))))
            draw.rounded_rectangle((bar_x0, bar_y0, bar_x0 + mw - 2, bar_y1), radius=7, fill=MODE_BADGE_COLORS["MEMBER"])
            draw.rounded_rectangle((bar_x0 + mw + 2, bar_y0, bar_x1, bar_y1), radius=7, fill=MODE_BADGE_COLORS["LIGHTWEIGHT"])
        elif member_count > 0:
            draw.rounded_rectangle((bar_x0, bar_y0, bar_x1, bar_y1), radius=7, fill=MODE_BADGE_COLORS["MEMBER"])
        else:
            draw.rounded_rectangle((bar_x0, bar_y0, bar_x1, bar_y1), radius=7, fill=MODE_BADGE_COLORS["LIGHTWEIGHT"])

    return top_y + panel_h


def _draw_podium_card(
    draw: ImageDraw.ImageDraw,
    box: tuple[int, int, int, int],
    row: PosterRow,
    *,
    accent: tuple[int, int, int],
    rank_label: str,
    best_ms: int | None,
    is_champion: bool = False,
) -> None:
    x0, y0, x1, y1 = box
    card_w = x1 - x0
    cx = (x0 + x1) / 2.0

    fill = _blend_rgb(CARD, accent, 0.08 if is_champion else 0.03)
    draw.rounded_rectangle(box, radius=22, fill=fill, outline=accent, width=2 if is_champion else 1)
    # Top metallic crown accent strip
    bar_h = 8 if is_champion else 5
    draw.rounded_rectangle((x0 + 20, y0, x1 - 20, y0 + bar_h), radius=bar_h // 2, fill=accent)

    # Rank badge pill
    badge_font = _font(19 if is_champion else 18)
    bw = badge_font.getlength(rank_label) + 26
    bh = 30 if is_champion else 28
    by = y0 + (34 if is_champion else 30)
    pill_fill = _blend_rgb(CARD, accent, 0.18)
    draw.rounded_rectangle((cx - bw / 2.0, by - bh / 2.0, cx + bw / 2.0, by + bh / 2.0), radius=bh / 2.0, fill=pill_fill)
    draw.text((cx, by - 1), rank_label, font=badge_font, fill=accent, anchor="mm")

    # Athlete name
    name_font = _font(32 if is_champion else 28)
    name_y = y0 + (86 if is_champion else 76)
    draw.text((cx, name_y), primitives._ellipsize(name_font, row.player_name, card_w - 28), font=name_font, fill=TEXT, anchor="mm")

    # Meta (#bib · group)
    meta_parts = [f"#{row.bib}"]
    if row.group_name:
        meta_parts.append(row.group_name)
    meta_font = _font(18)
    meta_y = y0 + (122 if is_champion else 109)
    draw.text(
        (cx, meta_y),
        primitives._ellipsize(meta_font, " · ".join(meta_parts), card_w - 28),
        font=meta_font,
        fill=MUTED,
        anchor="mm",
    )

    # Subtle internal divider
    div_y = y0 + (146 if is_champion else 131)
    draw.line((x0 + 28, div_y, x1 - 28, div_y), fill=_blend_rgb(DIVIDER, accent, 0.25), width=1)

    # Time + gap
    time_font = _font(34 if is_champion else 29)
    time_y = y0 + (182 if is_champion else 160)
    draw.text((cx, time_y), _format_duration(row.time_ms), font=time_font, fill=TEXT, anchor="mm")

    gap_str = _format_gap(row.time_ms, best_ms)
    gap_label = "冠军成绩" if (is_champion and row.time_ms == best_ms) else gap_str
    gap_color = PASS_COLOR if row.time_ms == best_ms else MUTED
    draw.text((cx, y1 - 24), gap_label, font=_font(18), fill=gap_color, anchor="mm")


def _draw_podium(
    draw: ImageDraw.ImageDraw,
    top_y: int,
    rows: Sequence[PosterRow],
    *,
    best_ms: int | None,
) -> int:
    """Draw an Olympic 2nd-1st-3rd podium when ≥3 runners, or 2-up when 2 runners."""

    podium_rows = list(rows[:3])
    rank_colors = {1: GOLD, 2: SILVER, 3: BRONZE}
    rank_labels = {1: "01 · 冠军", 2: "02 · 亚军", 3: "03 · 季军"}
    gap = 16

    if len(podium_rows) >= 3:
        total_h = 242
        side_h = 212
        center_w = 328
        side_w = (CONTENT_WIDTH - center_w - 2 * gap) // 2
        slots = (
            (podium_rows[1], (PAD, top_y + (total_h - side_h), PAD + side_w, top_y + total_h), False),
            (
                podium_rows[0],
                (PAD + side_w + gap, top_y, PAD + side_w + gap + center_w, top_y + total_h),
                True,
            ),
            (
                podium_rows[2],
                (
                    POSTER_WIDTH - PAD - side_w,
                    top_y + (total_h - side_h),
                    POSTER_WIDTH - PAD,
                    top_y + total_h,
                ),
                False,
            ),
        )
        for row, box, is_champ in slots:
            accent = rank_colors.get(row.rank, ACCENT)
            label = rank_labels.get(row.rank, f"第 {row.rank} 名")
            _draw_podium_card(
                draw,
                box,
                row,
                accent=accent,
                rank_label=label,
                best_ms=best_ms,
                is_champion=is_champ,
            )
        return top_y + total_h

    # Fallback: 2-column balanced podium
    card_h = 214
    card_w = (CONTENT_WIDTH - gap) // 2
    for idx, row in enumerate(podium_rows):
        x0 = PAD + idx * (card_w + gap)
        box = (x0, top_y, x0 + card_w, top_y + card_h)
        accent = rank_colors.get(row.rank, ACCENT)
        label = rank_labels.get(row.rank, f"第 {row.rank} 名")
        _draw_podium_card(
            draw,
            box,
            row,
            accent=accent,
            rank_label=label,
            best_ms=best_ms,
            is_champion=(row.rank == 1),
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
) -> bytes:
    """Render the event summary and leaderboard as one 1080px wide PNG."""

    title_font = _font(50)
    kicker_font = _font(21)
    subtitle_font = _font(22)
    name_font = _font(27)
    meta_font = _font(19)
    rank_font = _font(28)
    time_font = _font(28)
    gap_font = _font(20)
    th_font = _font(19)
    note_font = _font(21)

    member_count = sum(1 for r in rows if r.entry_mode == "MEMBER")
    lightweight_count = len(rows) - member_count
    valid_times = [r.time_ms for r in rows if r.time_ms is not None and r.time_ms >= 0]
    best_ms = min(valid_times) if valid_times else None
    avg_ms = round(sum(valid_times) / len(valid_times)) if valid_times else None

    heatmap = _normalise_heatmap(track_heatmap)
    has_podium = len(rows) >= 2
    podium_height = 242 if len(rows) >= 3 else 214

    hero_height = 248
    metrics_y = hero_height + 24
    cursor_y = metrics_y + 312

    if has_podium:
        podium_section_y = cursor_y + 36
        podium_top_y = podium_section_y + 52
        cursor_y = podium_top_y + podium_height
    else:
        podium_section_y = 0
        podium_top_y = 0

    if heatmap is not None:
        heat_section_y = cursor_y + 36
        heat_box_top = heat_section_y + 52
        heat_box_bottom = heat_box_top + HEATMAP_HEIGHT
        cursor_y = heat_box_bottom
    else:
        heat_section_y = 0
        heat_box_top = 0
        heat_box_bottom = 0

    section_y = cursor_y + 38
    table_top = section_y + 52
    rows_top = table_top + TABLE_HEADER_HEIGHT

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

    # ---- Hero Header ----
    eyebrow_y = 58
    _draw_diamond(draw, PAD + 8, eyebrow_y, 7.5, ACCENT)
    draw.text(
        (PAD + 24, eyebrow_y - 1),
        "EVENT REPORT  ·  赛事战报",
        font=kicker_font,
        fill=_blend_rgb(ACCENT, TEXT, 0.35),
        anchor="lm",
    )

    # Status pill on the right
    status_label = STATUS_LABELS.get(status, status)
    status_color = STATUS_COLORS.get(status, MUTED)
    sp_font = _font(19)
    sp_text_w = sp_font.getlength(status_label)
    sp_w = sp_text_w + 46
    sp_h = 34
    sp_x1 = POSTER_WIDTH - PAD
    sp_x0 = sp_x1 - sp_w
    sp_y0 = eyebrow_y - sp_h / 2.0
    draw.rounded_rectangle(
        (sp_x0, sp_y0, sp_x1, sp_y0 + sp_h),
        radius=sp_h / 2.0,
        fill=_blend_rgb(CARD, status_color, 0.14),
        outline=_blend_rgb(CARD_BORDER, status_color, 0.45),
        width=1,
    )
    draw.ellipse((sp_x0 + 14, eyebrow_y - 4.5, sp_x0 + 23, eyebrow_y + 4.5), fill=status_color)
    draw.text((sp_x0 + 31, eyebrow_y - 1), status_label, font=sp_font, fill=TEXT, anchor="lm")

    # Main Event Title
    clean_title = (event_name or "未命名赛事").strip()
    title = primitives._ellipsize(title_font, clean_title, CONTENT_WIDTH - 12)
    draw.text((PAD, 128), title, font=title_font, fill=TEXT, anchor="lm")

    # Clean Metadata Line
    time_source = ended_at if ended_at is not None else published_at
    meta_parts = [
        f"路线总长 {_format_distance(total_distance_m)}",
        f"打卡点 {control_count} 个",
        _format_timestamp(time_source),
    ]
    subtitle = primitives._ellipsize(subtitle_font, "   |   ".join(meta_parts), CONTENT_WIDTH)
    draw.text((PAD, 192), subtitle, font=subtitle_font, fill=MUTED, anchor="lm")

    # ---- Unified Metrics Panel ----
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
    )

    # ---- Olympic Podium ----
    if has_podium:
        _draw_section_header(draw, podium_section_y, "领奖台", "TOP FINISHERS")
        _draw_podium(draw, podium_top_y, rows, best_ms=best_ms)

    # ---- Optional Track Heatmap ----
    if heatmap is not None:
        _draw_section_header(draw, heat_section_y, "轨迹热力分布", "HEATMAP")
        # Compact intensity legend on the right
        leg_x1 = POSTER_WIDTH - PAD
        leg_y = heat_section_y + 18
        leg_font = _font(17)
        draw.text((leg_x1, leg_y), "高", font=leg_font, fill=MUTED, anchor="rm")
        grad_x1 = leg_x1 - 28
        grad_w = 88
        grad_x0 = grad_x1 - grad_w
        for gx in range(grad_w):
            t = gx / max(1, grad_w - 1)
            c = _blend_rgb(CARD_ELEVATED, ACCENT, t)
            draw.line((grad_x0 + gx, leg_y - 5, grad_x0 + gx, leg_y + 5), fill=c, width=1)
        draw.rounded_rectangle((grad_x0, leg_y - 5, grad_x1, leg_y + 5), radius=4, outline=CARD_BORDER, width=1)
        draw.text((grad_x0 - 10, leg_y), "低", font=leg_font, fill=MUTED, anchor="rm")
        _draw_heatmap(
            draw,
            (PAD, heat_box_top, POSTER_WIDTH - PAD, heat_box_bottom),
            heatmap,
        )

    # ---- Editorial Leaderboard ----
    _draw_section_header(draw, section_y, "最终排行榜", "LEADERBOARD")
    legend_x = POSTER_WIDTH - PAD
    for mode in ("LIGHTWEIGHT", "MEMBER"):
        w = _draw_badge(
            draw,
            MODE_LABELS[mode],
            (legend_x, section_y + 18),
            fill=MODE_BADGE_COLORS[mode],
            font_size=18,
            align_right=True,
        )
        legend_x -= w + 10

    # Single rounded table surface card
    table_box = (PAD, table_top, POSTER_WIDTH - PAD, table_bottom)
    draw.rounded_rectangle(table_box, radius=24, fill=CARD, outline=CARD_BORDER, width=2)

    if not shown:
        draw.text(
            (POSTER_WIDTH / 2.0, (table_top + table_bottom) / 2.0),
            "暂无有效成绩",
            font=_font(26),
            fill=MUTED,
            anchor="mm",
        )
    else:
        # Column header row
        th_y = table_top + TABLE_HEADER_HEIGHT / 2.0
        col_rank_cx = PAD + 48
        col_info_x = PAD + 98
        col_mode_x = PAD + 528
        col_gap_rx = POSTER_WIDTH - PAD - 178
        col_time_rx = POSTER_WIDTH - PAD - 32

        draw.text((col_rank_cx, th_y), "名次", font=th_font, fill=SUBTLE, anchor="mm")
        draw.text((col_info_x, th_y), "选手 / 组别", font=th_font, fill=SUBTLE, anchor="lm")
        draw.text((col_mode_x + 34, th_y), "模式", font=th_font, fill=SUBTLE, anchor="mm")
        draw.text((col_gap_rx, th_y), "差距", font=th_font, fill=SUBTLE, anchor="rm")
        draw.text((col_time_rx, th_y), "用时", font=th_font, fill=SUBTLE, anchor="rm")
        draw.line((PAD + 20, table_top + TABLE_HEADER_HEIGHT, POSTER_WIDTH - PAD - 20, table_top + TABLE_HEADER_HEIGHT), fill=CARD_BORDER, width=1)

        for index, row in enumerate(shown):
            top = rows_top + index * ROW_STEP
            bottom = top + ROW_HEIGHT
            middle = (top + bottom) / 2.0
            is_last = index == len(shown) - 1

            # Subtle zebra fill on odd rows (clip bottom corners gracefully)
            if index % 2 == 1:
                if is_last:
                    draw.rounded_rectangle((PAD + 2, top, POSTER_WIDTH - PAD - 2, bottom - 2), radius=22, fill=CARD_ALT)
                    draw.rectangle((PAD + 2, top, POSTER_WIDTH - PAD - 2, top + 22), fill=CARD_ALT)
                else:
                    draw.rectangle((PAD + 2, top, POSTER_WIDTH - PAD - 2, bottom), fill=CARD_ALT)

            # Left edge accent bar for top 3
            if row.rank in (1, 2, 3):
                bar_col = _rank_color(row.rank)
                draw.rounded_rectangle((PAD + 2, top + 16, PAD + 7, bottom - 16), radius=2, fill=bar_col)

            # Rank number
            draw.text(
                (col_rank_cx, middle),
                str(row.rank),
                font=rank_font,
                fill=_rank_color(row.rank) if row.rank <= 3 else TEXT,
                anchor="mm",
            )

            # 2-line player info (zero harsh truncation!)
            badge_color, badge_text, notes, time_text = _row_plan(row)
            name = primitives._ellipsize(name_font, row.player_name, 396)
            draw.text((col_info_x, middle - 13), name, font=name_font, fill=TEXT, anchor="lm")

            sub_parts = [f"#{row.bib}"]
            if notes:
                sub_parts.append(notes)
            sub_line = primitives._ellipsize(meta_font, " · ".join(sub_parts), 396)
            draw.text((col_info_x, middle + 17), sub_line, font=meta_font, fill=MUTED, anchor="lm")

            # Mode badge
            _draw_badge(draw, badge_text, (col_mode_x, middle), fill=badge_color, font_size=19)

            # Gap & time
            gap_text = _format_gap(row.time_ms, best_ms)
            gap_color = PASS_COLOR if (row.time_ms is not None and row.time_ms == best_ms) else MUTED
            draw.text((col_gap_rx, middle), gap_text, font=gap_font, fill=gap_color, anchor="rm")
            draw.text((col_time_rx, middle), time_text, font=time_font, fill=TEXT, anchor="rm")

            if not is_last:
                draw.line((PAD + 24, bottom, POSTER_WIDTH - PAD - 24, bottom), fill=DIVIDER, width=1)

    if overflow > 0:
        draw.text(
            (POSTER_WIDTH / 2.0, table_bottom + 24),
            f"另有 {overflow} 名选手未列入本图",
            font=note_font,
            fill=MUTED,
            anchor="mm",
        )

    # ---- Polished Footer ----
    footer_y = cursor
    mid_x = POSTER_WIDTH / 2.0
    line_y = footer_y + 24
    draw.line((PAD, line_y, mid_x - 24, line_y), fill=CARD_BORDER, width=1)
    _draw_diamond(draw, mid_x, line_y, 6, ACCENT)
    draw.line((mid_x + 24, line_y, POSTER_WIDTH - PAD, line_y), fill=CARD_BORDER, width=1)
    draw.text(
        (mid_x, footer_y + 58),
        f"定向越野  ·  赛事战报长图  ·  生成时间 {_format_timestamp(time_source)}",
        font=_font(20),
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
