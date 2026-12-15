"""IMAGE-mode map composition: uploaded picture page layout and dual versions.

``BASE_MAP`` redraws circles, sequence numbers, staff codes and the route over
the uploaded picture; ``FINISHED_MAP`` keeps the picture as drawn and only adds
the leg-distance labels and tables.  Both versions share the page geometry,
course snapshot model and overlay primitives with the ONLINE compositor via
:mod:`app.services.render_primitives`.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from PIL import Image, ImageDraw

from app.domain.render_math import (
    Box,
    box_within,
    boxes_overlap,
    clip_segment_between_circles,
    print_pixels,
    segment_label_candidates,
)
from app.services.render_cards import CARD_DPI, render_cards_pdf
from app.services.render_primitives import (
    A4_HEIGHT_MM,
    A4_WIDTH_MM,
    LABEL_BACKDROP_PAD_MM,
    LABEL_BACKDROP_RADIUS_MM,
    LEG_LABEL_OFFSET_MM,
    LEG_PAPER_CM_DECIMALS,
    LEG_TABLE_COLUMNS,
    LEG_TABLE_HEADER_MM,
    LEG_TABLE_ROWS,
    LEG_TABLE_ROW_MM,
    LEG_TABLE_SIDE_MARGIN_MM,
    LEG_TABLE_TOP_MM,
    LINE_WIDTH_MM,
    MAP_DPI,
    MAP_SIZE_MM,
    MAP_TOP_MM,
    MM_PER_INCH,
    OVERPRINT_RGB,
    STAFF_BANNER,
    TABLE_TEXT_HEIGHT_MM,
    TEXT_HEIGHT_MM,
    TITLE_HEIGHT_MM,
    ArtifactPackage,
    ControlPoint,
    CourseSnapshot,
    LegLabelStyle,
    RouteLeg,
    _RouteVertex,
    _draw_controls,
    _draw_route,
    _draw_staff_table,
    _draw_text,
    _ellipsize,
    _font,
    _mm_to_px,
    _text_box,
    _text_font_path,
    _to_pdf,
    _to_png,
    _vertex_radius_px,
    route_legs,
)

#: Image-mode printed map: how the picture becomes the printed base.
IMAGE_MAP_MODES: tuple[str, ...] = ("BASE_MAP", "FINISHED_MAP")


class MissingImageMarkers(ValueError):
    """Image-mode render requested while some checkpoints have no centre yet."""

    def __init__(self, missing: Sequence[str]) -> None:
        self.missing: tuple[str, ...] = tuple(missing)
        super().__init__(
            "Image centres are missing for: " + ", ".join(self.missing)
        )


@dataclass(frozen=True)
class ImagePageLayout:
    """Printed placement of the uploaded picture inside the A4 map area.

    The picture keeps its aspect ratio and is fitted (never cropped) into the
    180 mm map square used by ONLINE maps, so both modes share the same page
    geometry.  ``paper_cm_per_unit`` converts normalised picture coordinates to
    the paper centimetres printed by the player version.
    """

    image_width_px: int
    image_height_px: int
    printed_width_px: int
    printed_height_px: int
    map_left_px: int
    map_top_px: int
    dpi: int

    def project(self, x: float, y: float) -> tuple[float, float]:
        return (
            self.map_left_px + x * self.printed_width_px,
            self.map_top_px + y * self.printed_height_px,
        )

    @property
    def paper_cm_per_unit(self) -> tuple[float, float]:
        cm_per_px = MM_PER_INCH / self.dpi / 10.0
        return (self.printed_width_px * cm_per_px, self.printed_height_px * cm_per_px)

    @property
    def bounds(self) -> Box:
        return Box(
            float(self.map_left_px),
            float(self.map_top_px),
            float(self.map_left_px + self.printed_width_px),
            float(self.map_top_px + self.printed_height_px),
        )


def plan_image_layout(
    image_size: tuple[int, int],
    *,
    dpi: int = MAP_DPI,
    map_size_mm: float = MAP_SIZE_MM,
) -> ImagePageLayout:
    """Fit the picture into the printed map square, preserving its aspect ratio."""

    width, height = image_size
    if isinstance(width, bool) or isinstance(height, bool) or width <= 0 or height <= 0:
        raise ValueError(f"invalid picture size: {image_size!r}")
    map_size = print_pixels(map_size_mm, dpi)
    scale = min(map_size / width, map_size / height)
    printed_width = max(1, int(round(width * scale)))
    printed_height = max(1, int(round(height * scale)))
    canvas_width = _mm_to_px(A4_WIDTH_MM, dpi)
    return ImagePageLayout(
        image_width_px=width,
        image_height_px=height,
        printed_width_px=printed_width,
        printed_height_px=printed_height,
        map_left_px=int(round((canvas_width - printed_width) / 2.0)),
        map_top_px=_mm_to_px(MAP_TOP_MM, dpi),
        dpi=dpi,
    )


def image_missing_markers(snapshot: CourseSnapshot) -> tuple[str, ...]:
    """Printed labels of the checkpoints whose image centre is still unmarked."""

    missing: list[str] = []
    if snapshot.start is not None and snapshot.start_marker is None:
        missing.append("起")
    missing.extend(
        f"{control.seq:02d}" for control in snapshot.controls if control.marker is None
    )
    if snapshot.finish is not None and snapshot.finish_marker is None:
        missing.append("终")
    return tuple(missing)


def _image_vertices(
    snapshot: CourseSnapshot,
    layout: ImagePageLayout,
    dpi: int,
) -> list[_RouteVertex]:
    """Route vertices projected from normalised picture centres."""

    missing = image_missing_markers(snapshot)
    if missing:
        raise MissingImageMarkers(missing)

    vertices: list[_RouteVertex] = []
    if snapshot.start is not None and snapshot.start_marker is not None:
        marker = snapshot.start_marker
        x, y = layout.project(marker.x, marker.y)
        vertices.append(
            _RouteVertex(
                x=x,
                y=y,
                radius_px=_vertex_radius_px("start", dpi),
                kind="start",
                marker=marker,
            )
        )
    for control in snapshot.controls:
        marker = control.marker
        assert marker is not None  # guarded by image_missing_markers
        x, y = layout.project(marker.x, marker.y)
        vertices.append(
            _RouteVertex(
                x=x,
                y=y,
                radius_px=_vertex_radius_px("control", dpi),
                kind="control",
                control=control,
                marker=marker,
            )
        )
    if snapshot.finish is not None and snapshot.finish_marker is not None:
        marker = snapshot.finish_marker
        x, y = layout.project(marker.x, marker.y)
        vertices.append(
            _RouteVertex(
                x=x,
                y=y,
                radius_px=_vertex_radius_px("finish", dpi),
                kind="finish",
                marker=marker,
            )
        )
    return vertices


def image_paper_length_cm(
    first: _RouteVertex,
    second: _RouteVertex,
    layout: ImagePageLayout,
) -> float:
    """Printed length between two projected vertices, in paper centimetres."""

    per_x, per_y = layout.paper_cm_per_unit
    return math.hypot(
        (second.x - first.x) / layout.printed_width_px * per_x,
        (second.y - first.y) / layout.printed_height_px * per_y,
    )


def _format_image_leg_distance(
    distance_m: float,
    first: _RouteVertex,
    second: _RouteVertex,
    layout: ImagePageLayout,
    *,
    staff: bool,
) -> str:
    """Player version: paper centimetres; staff version: real ground metres."""

    if staff:
        return f"{distance_m:.0f}m"
    return f"{image_paper_length_cm(first, second, layout):.{LEG_PAPER_CM_DECIMALS}f}cm"


def _image_label_font_px(style: LegLabelStyle, dpi: int) -> int:
    return max(1, int(round(style.font_size_pt / 72.0 * dpi)))


@dataclass(frozen=True)
class _ImageLabel:
    text: str
    xy: tuple[float, float]
    box: Box


def _image_leg_anchors(
    first: _RouteVertex,
    second: _RouteVertex,
    *,
    clip_to_circles: bool,
    stroke_px: float,
    offset: float,
) -> list[tuple[float, float]]:
    """Anchor candidates for one leg label; the list is never empty.

    ``BASE_MAP`` draws its own circles, so the label sits beside the visible
    part of the leg. ``FINISHED_MAP`` keeps the picture as drawn and must not
    apply the system radii. When the circles overlap, touch or coincide the
    clipped segment collapses; the raw centre-to-centre connection (or, for two
    identical centres, a fixed vertical offset) still places the label so no
    leg distance is ever dropped from the page.
    """

    a = (first.x, first.y)
    b = (second.x, second.y)
    if clip_to_circles:
        clipped = clip_segment_between_circles(
            a,
            b,
            first.radius_px + stroke_px / 2.0,
            second.radius_px + stroke_px / 2.0,
        )
        if clipped is not None:
            a, b = clipped

    candidates = segment_label_candidates(a, b, offset)
    if candidates:
        return candidates
    # Coincident centres give no direction, so fall back to a fixed offset.
    return [
        (a[0], a[1] - offset),
        (a[0], a[1] + offset),
        (a[0] + offset, a[1]),
        (a[0] - offset, a[1]),
    ]


def _place_image_leg_labels(
    legs: list[RouteLeg],
    vertices: list[_RouteVertex],
    *,
    layout: ImagePageLayout,
    style: LegLabelStyle,
    staff: bool,
    dpi: int,
    occupied: list[Box],
    clip_to_circles: bool = True,
) -> list[_ImageLabel]:
    """Place every leg label beside its line, honouring drag offsets.

    Manual drag offsets are tried first; when they collide the automatic
    anchors are used, and a final fallback keeps the label inside the map. One
    label is always produced per leg, so an image map never silently loses a
    leg distance.

    ``clip_to_circles`` is disabled on ``FINISHED_MAP`` pages: the picture
    already carries its own symbols, so only the raw connection applies.
    """

    font = _font(str(_text_font_path()), _image_label_font_px(style, dpi))
    stroke_px = max(1, _mm_to_px(LINE_WIDTH_MM, dpi))
    offset = _mm_to_px(LEG_LABEL_OFFSET_MM, dpi)
    pad = _mm_to_px(LABEL_BACKDROP_PAD_MM, dpi)
    bounds = layout.bounds
    blockers = list(occupied)

    placed: list[_ImageLabel] = []
    for leg, first, second in zip(legs, vertices, vertices[1:]):
        automatic = _image_leg_anchors(
            first,
            second,
            clip_to_circles=clip_to_circles,
            stroke_px=stroke_px,
            offset=offset,
        )
        text = _format_image_leg_distance(
            leg.distance_m, first, second, layout, staff=staff
        )
        manual_dx = _mm_to_px(first.marker.label_dx_mm, dpi) if first.marker else 0
        manual_dy = _mm_to_px(first.marker.label_dy_mm, dpi) if first.marker else 0
        candidates: list[tuple[float, float]] = []
        if manual_dx or manual_dy:
            candidates.extend((x + manual_dx, y + manual_dy) for x, y in automatic)
        candidates.extend(automatic)

        chosen: tuple[float, float] | None = None
        for candidate in candidates:
            box = _text_box(font, text, candidate)
            padded = Box(box.left - pad, box.top - pad, box.right + pad, box.bottom + pad)
            if not box_within(bounds, padded):
                continue
            if any(boxes_overlap(padded, other) for other in blockers):
                continue
            chosen = candidate
            placed.append(_ImageLabel(text=text, xy=candidate, box=padded))
            blockers.append(padded)
            break
        if chosen is not None:
            continue

        fallback = candidates[0]
        box = _text_box(font, text, fallback)
        padded = Box(box.left - pad, box.top - pad, box.right + pad, box.bottom + pad)
        width = padded.right - padded.left
        height = padded.bottom - padded.top
        dx = 0.0
        dy = 0.0
        if padded.left < bounds.left:
            dx = bounds.left - padded.left
        elif padded.right > bounds.right:
            dx = bounds.right - padded.right
        if padded.top < bounds.top:
            dy = bounds.top - padded.top
        elif padded.bottom > bounds.bottom:
            dy = bounds.bottom - padded.bottom
        clamped = (fallback[0] + dx, fallback[1] + dy)
        placed.append(
            _ImageLabel(
                text=text,
                xy=clamped,
                box=Box(padded.left + dx, padded.top + dy, padded.left + dx + width, padded.top + dy + height),
            )
        )
    return placed


def _draw_image_leg_labels(
    draw: ImageDraw.ImageDraw,
    labels: list[_ImageLabel],
    *,
    style: LegLabelStyle,
    dpi: int,
) -> None:
    """Draw labels on a light/dark backing plate with a configurable stroke."""

    font = _font(str(_text_font_path()), _image_label_font_px(style, dpi))
    radius = _mm_to_px(LABEL_BACKDROP_RADIUS_MM, dpi)
    stroke_width = int(round(style.stroke_width_px))
    plate_fill = (255, 255, 255) if style.backdrop != "DARK" else (32, 32, 32)
    for label in labels:
        box = label.box
        draw.rounded_rectangle(
            [box.left, box.top, box.right, box.bottom],
            radius=radius,
            fill=plate_fill,
            outline=(150, 150, 150) if style.backdrop != "DARK" else (110, 110, 110),
            width=max(1, _mm_to_px(0.15, dpi)),
        )
        draw.text(
            label.xy,
            label.text,
            font=font,
            fill=style.color,
            anchor="mm",
            stroke_width=stroke_width,
            stroke_fill=style.stroke_color,
        )


def _draw_image_leg_table(
    draw: ImageDraw.ImageDraw,
    legs: list[RouteLeg],
    vertices: list[_RouteVertex],
    *,
    layout: ImagePageLayout,
    top_px: int,
    page_width_px: int,
    dpi: int,
) -> None:
    """Player-map leg table in paper centimetres (4 columns x 8 rows)."""

    if not legs:
        return

    font = _font(str(_text_font_path()), _mm_to_px(TABLE_TEXT_HEIGHT_MM, dpi))
    left = _mm_to_px(LEG_TABLE_SIDE_MARGIN_MM, dpi)
    column_width = (page_width_px - 2.0 * left) / LEG_TABLE_COLUMNS
    header_height = _mm_to_px(LEG_TABLE_HEADER_MM, dpi)
    row_height = _mm_to_px(LEG_TABLE_ROW_MM, dpi)
    _draw_text(draw, "分段纸面距离（单位：厘米）", font, (left, top_px), anchor="lm")

    capacity = LEG_TABLE_COLUMNS * LEG_TABLE_ROWS
    for index, leg in enumerate(legs[:capacity]):
        column = index % LEG_TABLE_COLUMNS
        row = index // LEG_TABLE_COLUMNS
        xy = (left + column * column_width, top_px + header_height + row * row_height)
        first, second = vertices[index], vertices[index + 1]
        distance = _format_image_leg_distance(
            leg.distance_m, first, second, layout, staff=False
        )
        _draw_text(draw, f"{leg.from_label}→{leg.to_label}  {distance}", font, xy, anchor="lm")


def _draw_image_staff_table(
    draw: ImageDraw.ImageDraw,
    controls: tuple[ControlPoint, ...],
    *,
    top_px: int,
    dpi: int,
) -> None:
    """Staff layout table: system 2-character control-card symbol per point."""

    font = _font(str(_text_font_path()), _mm_to_px(TABLE_TEXT_HEIGHT_MM, dpi))
    header = _mm_to_px(LEG_TABLE_HEADER_MM, dpi) * 0.8
    _draw_text(
        draw,
        "点标卡符号布点对照表（系统生成，单位：实地米）",
        font,
        (_mm_to_px(LEG_TABLE_SIDE_MARGIN_MM, dpi), top_px),
        anchor="lm",
    )
    _draw_staff_table(draw, controls, top_px=int(top_px + header), dpi=dpi)


def compose_image_map(
    snapshot: CourseSnapshot,
    layout: ImagePageLayout,
    picture: Image.Image,
    *,
    render_mode: str = "BASE_MAP",
    staff: bool = False,
    style: LegLabelStyle | None = None,
    dpi: int = MAP_DPI,
) -> Image.Image:
    """Compose one A4 page from an uploaded picture.

    ``BASE_MAP`` redraws circles, sequence numbers, staff codes and the route
    over the picture; ``FINISHED_MAP`` keeps the picture as drawn and only adds
    the leg-distance labels and tables.  The player version labels paper
    centimetres, the staff version real ground metres.
    """

    if render_mode not in IMAGE_MAP_MODES:
        raise ValueError(f"unsupported image render mode: {render_mode!r}")
    if picture.size != (layout.image_width_px, layout.image_height_px):
        raise ValueError(
            f"picture is {picture.size}, expected {(layout.image_width_px, layout.image_height_px)}"
        )
    style = style or snapshot.distance_style or LegLabelStyle()

    canvas_width = _mm_to_px(A4_WIDTH_MM, dpi)
    canvas_height = _mm_to_px(A4_HEIGHT_MM, dpi)
    canvas = Image.new("RGB", (canvas_width, canvas_height), (255, 255, 255))
    resized = picture.convert("RGB").resize(
        (layout.printed_width_px, layout.printed_height_px), Image.LANCZOS
    )
    canvas.paste(resized, (layout.map_left_px, layout.map_top_px))
    draw = ImageDraw.Draw(canvas)

    vertices = _image_vertices(snapshot, layout, dpi)
    occupied: list[Box] = []
    if render_mode == "BASE_MAP":
        _draw_route(draw, vertices, dpi=dpi)
        occupied = _draw_controls(draw, vertices, dpi=dpi, staff=staff)

    legs = route_legs(snapshot)
    labels = _place_image_leg_labels(
        legs,
        vertices,
        layout=layout,
        style=style,
        staff=staff,
        dpi=dpi,
        occupied=occupied,
        clip_to_circles=render_mode == "BASE_MAP",
    )
    _draw_image_leg_labels(draw, labels, style=style, dpi=dpi)

    title_font = _font(str(_text_font_path()), _mm_to_px(TITLE_HEIGHT_MM, dpi))
    title = _ellipsize(
        title_font,
        snapshot.name.strip() or "未命名赛事",
        canvas_width - _mm_to_px(40, dpi),
    )
    _draw_text(draw, title, title_font, (canvas_width / 2.0, _mm_to_px(13.0, dpi)))

    if staff:
        banner_font = _font(str(_text_font_path()), _mm_to_px(TEXT_HEIGHT_MM, dpi))
        _draw_text(
            draw,
            STAFF_BANNER,
            banner_font,
            (canvas_width - _mm_to_px(6, dpi), _mm_to_px(13.0, dpi)),
            fill=OVERPRINT_RGB,
            anchor="rm",
        )

    stats_font = _font(str(_text_font_path()), _mm_to_px(TEXT_HEIGHT_MM, dpi))
    distance = (
        f"路线长度 {snapshot.total_distance_m:.0f} m"
        if snapshot.total_distance_m is not None
        else "路线长度未知"
    )
    stats = f"{distance}    点数 {len(snapshot.controls)}    图片制图（{render_mode}）"
    image_bottom = layout.map_top_px + layout.printed_height_px
    _draw_text(
        draw,
        _ellipsize(stats_font, stats, canvas_width - _mm_to_px(24, dpi)),
        stats_font,
        (_mm_to_px(12.0, dpi), image_bottom + _mm_to_px(18.0, dpi)),
        anchor="lm",
    )

    table_top = int(image_bottom) + _mm_to_px(LEG_TABLE_TOP_MM, dpi)
    if staff:
        _draw_image_staff_table(draw, snapshot.controls, top_px=table_top, dpi=dpi)
    elif style.show_leg_table:
        _draw_image_leg_table(
            draw,
            legs,
            vertices,
            layout=layout,
            top_px=table_top,
            page_width_px=canvas_width,
            dpi=dpi,
        )
    return canvas


def render_image_artifact_package(
    snapshot: CourseSnapshot,
    picture: Image.Image,
    *,
    render_mode: str = "BASE_MAP",
    dpi: int = MAP_DPI,
    map_size_mm: float = MAP_SIZE_MM,
) -> ArtifactPackage:
    """Render player and staff pages from an uploaded picture plus cards."""

    layout = plan_image_layout(picture.size, dpi=dpi, map_size_mm=map_size_mm)
    style = snapshot.distance_style or LegLabelStyle()
    player = compose_image_map(
        snapshot, layout, picture, render_mode=render_mode, staff=False, style=style, dpi=dpi
    )
    staff = compose_image_map(
        snapshot, layout, picture, render_mode=render_mode, staff=True, style=style, dpi=dpi
    )
    return ArtifactPackage(
        files={
            "map_player.png": _to_png(player, dpi),
            "map_player.pdf": _to_pdf(player, dpi),
            "map_staff.png": _to_png(staff, dpi),
            "map_staff.pdf": _to_pdf(staff, dpi),
            "cards.pdf": render_cards_pdf(
                snapshot.name,
                [control.code for control in snapshot.controls],
                dpi=CARD_DPI,
            ),
        }
    )
