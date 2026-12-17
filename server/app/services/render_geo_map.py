"""ONLINE-mode map composition: AMap basemap, grid, route overlays and legends.

The AMap static basemap is fetched exactly once per render and reused by both
printed maps, which is what keeps the player map and the staff map in perfect
register while staying inside the personal-key 3 QPS budget.  The request asks
for the smallest ``size`` (``scale=2``) that still contains the padded course
bbox, so the printed extent follows the route instead of the integer zoom tier;
the returned tile is upscaled with LANCZOS to the 180 mm A4 map area at 300 dpi
and all overlays are drawn at the output resolution so circles, lines and
numbers stay crisp.  The tile is never cropped, which keeps the AMap logo and
审图号 AMap draws into it intact.

The module is IO-light by design: :func:`plan_basemap` is pure geometry,
:func:`compose_map_image` turns an already-fetched basemap into a page image, and
:func:`render_artifact_package` orchestrates them (plus ``render_cards``) and
returns raw bytes for M2-2 to commit through ``services.storage``.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, replace
from typing import Any, Callable

from PIL import Image, ImageDraw

from app.config import Settings
from app.domain.render_math import (
    Box,
    MapBbox,
    NoZoomCoversBbox,
    ScaleBar,
    box_within,
    boxes_overlap,
    choose_basemap_request,
    choose_grid_spacing_m,
    choose_scale_bar,
    choose_scale_bar_segments,
    clip_segment_between_circles,
    compute_bbox,
    grid_line_positions_px,
    grid_spacing_px,
    lnglat_to_pixel,
    output_meters_per_pixel,
    print_pixels,
    printed_side_m,
    scale_denominator,
    segment_label_candidates,
)
from app.services.amap_client import AmapStaticMapClient, StaticMapImage
from app.services.render_cards import CARD_DPI, render_cards_pdf
from app.services.render_primitives import (
    A4_HEIGHT_MM,
    A4_WIDTH_MM,
    INK_RGB,
    LEG_LABEL_HEIGHT_MM,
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
    MIN_LEG_LABEL_LENGTH_MM,
    MM_PER_INCH,
    OVERPRINT_RGB,
    STAFF_BANNER,
    TABLE_TEXT_HEIGHT_MM,
    TEXT_HEIGHT_MM,
    TITLE_HEIGHT_MM,
    ArtifactPackage,
    CourseSnapshot,
    RouteLeg,
    _RouteVertex,
    _draw_controls,
    _draw_route,
    _draw_staff_table,
    _draw_text,
    _ellipsize,
    _font,
    _halo_px,
    _mm_to_px,
    _text_box,
    _text_font_path,
    _to_pdf,
    _to_png,
    _vertex_radius_px,
    route_legs,
)

#: North-reference grid: translucent light grey-blue hairlines drawn on their
#: own RGBA layer underneath the course, clipped to the map area.
GRID_LINE_WIDTH_MM = 0.2
GRID_RGBA = (96, 126, 172, 96)
#: Bottom band of the basemap reserved for the AMap logo and the 审图号.
ATTRIBUTION_BAND_MM = 10.0

#: North arrow backing pad.
NORTH_ARROW_SIZE_MM = 13.0
NORTH_PAD_MARGIN_MM = 1.5
NORTH_PAD_RADIUS_MM = 2.0
NORTH_PAD_ALPHA = 215
NORTH_ARROW_INSET_MM = 4.0

SCALE_BAR_HEIGHT_MM = 1.6
SCALE_TICK_TEXT_MM = 2.6

BASEMAP_LOGICAL_SIZE_PX = 1024
BASEMAP_SCALE = 2
BASEMAP_MAX_ZOOM = 16
#: One planned fetch plus one re-plan if the service returns a smaller grid.
BASEMAP_FETCH_ATTEMPTS = 2
#: A tile this close to the planned extent is still accepted: the padded bbox
#: leaves 12% of the course extent on every side, so a small rounding deficit
#: of the returned pixel grid never hides a control or the start/finish.
MIN_COVERAGE_RATIO = 0.95


@dataclass(frozen=True)
class BasemapLayout:
    """Chosen zoom/scale plus the printed scale derived from the actual image."""

    bbox: MapBbox
    zoom: int
    scale: int
    wm_zoom: int
    logical_size_px: int
    source_size_px: int
    source_meters_per_px: float
    output_size_px: int
    printed_meters_per_px: float
    scale_bar: ScaleBar
    scale_denominator: int
    dpi: int

    def basemap_meta(self) -> dict[str, Any]:
        """``events.basemap_meta`` payload (TECH_PLAN section 2.1)."""
        return {
            "zoom": self.zoom,
            "scale": self.scale,
            "wm_zoom": float(self.wm_zoom),
            "center_lng_gcj02": self.bbox.center_lng,
            "center_lat_gcj02": self.bbox.center_lat,
            "width_px": self.source_size_px,
            "height_px": self.source_size_px,
            "meters_per_px": round(self.printed_meters_per_px, 4),
            "source_meters_per_px": round(self.source_meters_per_px, 4),
            "bbox_gcj02": [
                self.bbox.min_lng,
                self.bbox.min_lat,
                self.bbox.max_lng,
                self.bbox.max_lat,
            ],
            "dpi": self.dpi,
            "scale_denominator": self.scale_denominator,
        }


def plan_basemap(
    snapshot: CourseSnapshot,
    *,
    dpi: int = MAP_DPI,
    map_size_mm: float = MAP_SIZE_MM,
    logical_size_px: int = BASEMAP_LOGICAL_SIZE_PX,
    scale: int = BASEMAP_SCALE,
) -> BasemapLayout:
    """Plan the tightest static tile that contains the padded course bbox.

    ``logical_size_px`` is the maximum AMap ``size`` value; the request itself
    is shrunk to the course so the printed extent follows the route.  If AMap
    ever returns a different pixel grid the printed scale is recomputed from
    the real image in :func:`_layout_for_actual_size`.
    """
    if isinstance(dpi, bool) or not isinstance(dpi, int) or dpi <= 0:
        raise ValueError(f"dpi must be a positive int, got {dpi!r}")
    if not snapshot.controls:
        raise ValueError("at least one control is required to render a map")

    return _plan_with_max_pixels(
        snapshot,
        max_pixels=logical_size_px * scale,
        scale=scale,
        dpi=dpi,
        map_size_mm=map_size_mm,
    )


def _plan_with_max_pixels(
    snapshot: CourseSnapshot,
    *,
    max_pixels: int,
    scale: int,
    dpi: int,
    map_size_mm: float,
) -> BasemapLayout:
    """Plan the highest zoom that covers the bbox within ``max_pixels`` per side."""

    bbox = compute_bbox(snapshot.route_points)
    request = choose_basemap_request(
        bbox,
        max_logical_size_px=max(1, max_pixels // scale),
        scale=scale,
        max_zoom=BASEMAP_MAX_ZOOM,
    )
    output_size_px = print_pixels(map_size_mm, dpi)
    printed_mpp = output_meters_per_pixel(
        request.meters_per_pixel, request.pixels, output_size_px
    )
    return BasemapLayout(
        bbox=bbox,
        zoom=request.zoom,
        scale=request.scale,
        wm_zoom=request.wm_zoom,
        logical_size_px=request.logical_size_px,
        source_size_px=request.pixels,
        source_meters_per_px=request.meters_per_pixel,
        output_size_px=output_size_px,
        printed_meters_per_px=printed_mpp,
        scale_bar=choose_scale_bar(output_size_px, printed_mpp),
        scale_denominator=scale_denominator(printed_mpp, dpi),
        dpi=dpi,
    )


def _covers_bbox(layout: BasemapLayout, image_px: int) -> bool:
    """Whether an ``image_px`` wide tile still contains the padded course bbox.

    ``MIN_COVERAGE_RATIO`` absorbs the pixel-grid rounding of a real service
    response, so a one-pixel deficit does not silently drop a whole zoom level.
    """
    return (
        image_px * layout.source_meters_per_px
        >= layout.bbox.side_m * MIN_COVERAGE_RATIO
    )


def _layout_for_actual_size(layout: BasemapLayout, actual_size_px: int) -> BasemapLayout:
    if actual_size_px == layout.source_size_px:
        return layout
    printed_mpp = output_meters_per_pixel(
        layout.source_meters_per_px, actual_size_px, layout.output_size_px
    )
    return replace(
        layout,
        source_size_px=actual_size_px,
        printed_meters_per_px=printed_mpp,
        scale_bar=choose_scale_bar(layout.output_size_px, printed_mpp),
        scale_denominator=scale_denominator(printed_mpp, layout.dpi),
    )


# ---------------------------------------------------------------------------
# Overlay drawing
# ---------------------------------------------------------------------------


def _route_vertices(
    snapshot: CourseSnapshot,
    project: Callable[[float, float], tuple[float, float]],
    dpi: int,
) -> list[_RouteVertex]:
    vertices: list[_RouteVertex] = []
    radius = _vertex_radius_px("start", dpi)
    if snapshot.start is not None:
        x, y = project(*snapshot.start)
        vertices.append(_RouteVertex(x=x, y=y, radius_px=radius, kind="start"))
    for control in snapshot.controls:
        x, y = project(control.lng, control.lat)
        vertices.append(
            _RouteVertex(
                x=x,
                y=y,
                radius_px=_vertex_radius_px("control", dpi),
                kind="control",
                control=control,
            )
        )
    if snapshot.finish is not None:
        x, y = project(*snapshot.finish)
        vertices.append(
            _RouteVertex(x=x, y=y, radius_px=_vertex_radius_px("finish", dpi), kind="finish")
        )
    return vertices


@dataclass(frozen=True)
class ReferenceGrid:
    """North-reference grid chosen for one printed map."""

    spacing_m: float
    spacing_px: float
    positions_px: tuple[int, ...]


def reference_grid(layout: BasemapLayout) -> ReferenceGrid:
    """Grid derived from the final printed extent, never from the route bbox."""

    actual_side_m = printed_side_m(layout.output_size_px, layout.printed_meters_per_px)
    spacing_m = choose_grid_spacing_m(actual_side_m)
    spacing_px = grid_spacing_px(spacing_m, layout.printed_meters_per_px)
    return ReferenceGrid(
        spacing_m=spacing_m,
        spacing_px=spacing_px,
        positions_px=grid_line_positions_px(layout.output_size_px, spacing_px),
    )


def _composite_rgba(canvas: Image.Image, layer: Image.Image, position: tuple[int, int]) -> None:
    """Alpha-composite an RGBA ``layer`` onto the RGB ``canvas`` at ``position``."""

    left, top = position
    region = canvas.crop((left, top, left + layer.width, top + layer.height)).convert("RGBA")
    canvas.paste(Image.alpha_composite(region, layer).convert("RGB"), (left, top))


def _draw_reference_grid(
    canvas: Image.Image,
    grid: ReferenceGrid,
    *,
    map_left: int,
    map_top: int,
    map_size: int,
    dpi: int,
) -> None:
    """Draw the grid on its own RGBA layer and composite it under the course.

    Lines stay inside the map area and leave the bottom attribution band (AMap
    logo and 审图号) untouched.
    """

    line_px = max(1, _mm_to_px(GRID_LINE_WIDTH_MM, dpi))
    band_px = min(map_size, _mm_to_px(ATTRIBUTION_BAND_MM, dpi))
    layer = Image.new("RGBA", (map_size, map_size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    for position in grid.positions_px:
        draw.line(
            [(position, 0), (position, map_size - band_px)],
            fill=GRID_RGBA,
            width=line_px,
        )
        if position <= map_size - band_px:
            draw.line([(0, position), (map_size, position)], fill=GRID_RGBA, width=line_px)
    draw.rectangle([0, map_size - band_px, map_size, map_size], fill=(0, 0, 0, 0))
    _composite_rgba(canvas, layer, (map_left, map_top))


NORTH_ARROW_CORNERS = ("top-right", "top-left", "bottom-right", "bottom-left")


def _north_arrow_pad_box(
    *,
    dpi: int,
    map_left: float,
    map_top: float,
    map_size: float,
    corner: str,
) -> Box:
    """Rounded backing pad for the north arrow in the given map corner."""

    size = _mm_to_px(NORTH_ARROW_SIZE_MM, dpi)
    pad = _mm_to_px(NORTH_PAD_MARGIN_MM, dpi)
    inset = _mm_to_px(NORTH_ARROW_INSET_MM, dpi)
    band = _mm_to_px(ATTRIBUTION_BAND_MM, dpi)
    extent = size + 2.0 * pad

    if corner.endswith("right"):
        right = map_left + map_size - inset
        left = right - extent
    else:
        left = map_left + inset
        right = left + extent
    if corner.startswith("top"):
        top = map_top + inset
        bottom = top + extent
    else:
        bottom = map_top + map_size - band - inset
        top = bottom - extent
    return Box(left=left, top=top, right=right, bottom=bottom)


def _choose_north_arrow_corner(
    occupied: list[Box],
    *,
    dpi: int,
    map_left: float,
    map_top: float,
    map_size: float,
    bounds: Box,
    reserved: list[Box],
) -> str:
    """First corner whose pad stays inside the map and clear of every control."""

    best_corner = NORTH_ARROW_CORNERS[0]
    best_conflicts: int | None = None
    for corner in NORTH_ARROW_CORNERS:
        box = _north_arrow_pad_box(
            dpi=dpi, map_left=map_left, map_top=map_top, map_size=map_size, corner=corner
        )
        if not box_within(bounds, box):
            continue
        conflicts = sum(1 for other in (*occupied, *reserved) if boxes_overlap(box, other))
        if conflicts == 0:
            return corner
        if best_conflicts is None or conflicts < best_conflicts:
            best_corner, best_conflicts = corner, conflicts
    return best_corner


def _draw_north_arrow(
    canvas: Image.Image,
    draw: ImageDraw.ImageDraw,
    *,
    dpi: int,
    box: Box,
) -> None:
    """North arrow on a rounded translucent white pad with a thin frame."""

    width = max(2, int(round(box.right - box.left)))
    height = max(2, int(round(box.bottom - box.top)))
    pad_layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    pad_draw = ImageDraw.Draw(pad_layer)
    pad_draw.rounded_rectangle(
        [0, 0, width - 1, height - 1],
        radius=_mm_to_px(NORTH_PAD_RADIUS_MM, dpi),
        fill=(255, 255, 255, NORTH_PAD_ALPHA),
        outline=INK_RGB + (255,),
        width=max(1, _mm_to_px(0.3, dpi)),
    )
    _composite_rgba(canvas, pad_layer, (int(round(box.left)), int(round(box.top))))

    pad = _mm_to_px(NORTH_PAD_MARGIN_MM, dpi)
    left = box.left + pad
    top = box.top + pad
    size = box.right - box.left - 2.0 * pad
    tip = (left + size / 2.0, top + _mm_to_px(1.5, dpi))
    base_y = top + _mm_to_px(7.0, dpi)
    draw.polygon(
        [tip, (tip[0] - size * 0.18, base_y), (tip[0] + size * 0.18, base_y)],
        fill=INK_RGB,
    )
    label_font = _font(str(_text_font_path()), _mm_to_px(3.2, dpi))
    _draw_text(draw, "北", label_font, (tip[0], top + _mm_to_px(9.4, dpi)))


def _draw_scale_bar(
    draw: ImageDraw.ImageDraw,
    layout: BasemapLayout,
    *,
    center_x: float,
    y: float,
    dpi: int,
) -> None:
    """Alternating black/white bar that keeps ``scale_bar.length_px`` exactly."""

    length_px = layout.scale_bar.length_px
    left = center_x - length_px / 2.0
    segments, segment_m = choose_scale_bar_segments(layout.scale_bar.length_m)
    bar_height = _mm_to_px(SCALE_BAR_HEIGHT_MM, dpi)
    tick = _mm_to_px(2.0, dpi)
    stroke = max(1, _mm_to_px(0.4, dpi))

    for index in range(segments):
        x0 = left + length_px * index / segments
        x1 = left + length_px * (index + 1) / segments
        draw.rectangle(
            [x0, y, x1, y + bar_height],
            fill=INK_RGB if index % 2 == 0 else (255, 255, 255),
            outline=INK_RGB,
            width=stroke,
        )
    for index in range(segments + 1):
        x = left + length_px * index / segments
        draw.line([(x, y - tick), (x, y + bar_height)], fill=INK_RGB, width=stroke)

    font = _font(str(_text_font_path()), _mm_to_px(SCALE_TICK_TEXT_MM, dpi))
    label_y = y + bar_height + _mm_to_px(2.4, dpi)
    labels = [
        (f"{segment_m * index:.0f}", (left + length_px * index / segments, label_y))
        for index in range(segments + 1)
    ]
    placed: list[Box] = []
    for index in (0, segments):
        text, xy = labels[index]
        _draw_text(draw, text, font, xy)
        placed.append(_text_box(font, text, xy))
    for index in range(1, segments):
        text, xy = labels[index]
        box = _text_box(font, text, xy)
        if any(boxes_overlap(box, other) for other in placed):
            continue
        _draw_text(draw, text, font, xy)
        placed.append(box)

    # The unit sits right after the last tick so it can never push a tick
    # label off the bar.
    last_box = _text_box(font, labels[segments][0], labels[segments][1])
    _draw_text(
        draw,
        "m",
        font,
        (last_box.right + _mm_to_px(0.8, dpi), label_y),
        anchor="lm",
    )


@dataclass(frozen=True)
class _PlacedLabel:
    text: str
    xy: tuple[float, float]
    box: Box


def paper_distance_cm(distance_m: float, layout: BasemapLayout) -> float:
    """Printed length of ``distance_m`` in paper centimetres.

    ``layout.printed_meters_per_px`` is derived from the tile the service really
    returned, so this is the ratio the PDF is printed at: a leg of ``d`` metres
    spans ``d / printed_meters_per_px`` output pixels, i.e. that many
    ``25.4 / dpi`` millimetres on paper.
    """

    if layout.printed_meters_per_px <= 0:
        raise ValueError("printed_meters_per_px must be positive")
    return distance_m / layout.printed_meters_per_px * MM_PER_INCH / layout.dpi / 10.0


def _format_leg_distance(distance_m: float, layout: BasemapLayout, *, staff: bool) -> str:
    """Player map: paper centimetres; staff map: the real distance in metres."""

    if staff:
        return f"{distance_m:.0f}m"
    return f"{paper_distance_cm(distance_m, layout):.{LEG_PAPER_CM_DECIMALS}f}cm"


def _place_leg_labels(
    legs: list[RouteLeg],
    vertices: list[_RouteVertex],
    *,
    layout: BasemapLayout,
    staff: bool,
    dpi: int,
    occupied: list[Box],
    bounds: Box,
) -> list[_PlacedLabel]:
    """Place one distance label per leg, skipping short or blocked segments."""

    font = _font(str(_text_font_path()), _mm_to_px(LEG_LABEL_HEIGHT_MM, dpi))
    halo = _halo_px(dpi)
    offset = _mm_to_px(LEG_LABEL_OFFSET_MM, dpi)
    stroke = max(1, _mm_to_px(LINE_WIDTH_MM, dpi))
    min_length = _mm_to_px(MIN_LEG_LABEL_LENGTH_MM, dpi)

    placed: list[_PlacedLabel] = []
    for leg, first, second in zip(legs, vertices, vertices[1:]):
        clipped = clip_segment_between_circles(
            (first.x, first.y),
            (second.x, second.y),
            first.radius_px + stroke / 2.0,
            second.radius_px + stroke / 2.0,
        )
        if clipped is None:
            continue
        if math.dist(clipped[0], clipped[1]) < min_length:
            continue

        text = _format_leg_distance(leg.distance_m, layout, staff=staff)
        for candidate in segment_label_candidates(clipped[0], clipped[1], offset):
            box = _text_box(font, text, candidate, halo_px=halo)
            if not box_within(bounds, box):
                continue
            if any(boxes_overlap(box, other) for other in occupied):
                continue
            placed.append(_PlacedLabel(text=text, xy=candidate, box=box))
            occupied.append(box)
            break
    return placed


def _draw_leg_labels(
    draw: ImageDraw.ImageDraw,
    labels: list[_PlacedLabel],
    *,
    dpi: int,
) -> None:
    font = _font(str(_text_font_path()), _mm_to_px(LEG_LABEL_HEIGHT_MM, dpi))
    halo = _halo_px(dpi)
    for label in labels:
        _draw_text(draw, label.text, font, label.xy, halo_px=halo)


def _draw_leg_table(
    draw: ImageDraw.ImageDraw,
    legs: list[RouteLeg],
    *,
    layout: BasemapLayout,
    top_px: int,
    page_width_px: int,
    dpi: int,
) -> list[Box]:
    """Player-map leg table (4 columns x 8 rows); returns the drawn cell boxes."""

    if not legs:
        return []

    font = _font(str(_text_font_path()), _mm_to_px(TABLE_TEXT_HEIGHT_MM, dpi))
    left = _mm_to_px(LEG_TABLE_SIDE_MARGIN_MM, dpi)
    column_width = (page_width_px - 2.0 * left) / LEG_TABLE_COLUMNS
    header_height = _mm_to_px(LEG_TABLE_HEADER_MM, dpi)
    row_height = _mm_to_px(LEG_TABLE_ROW_MM, dpi)
    _draw_text(draw, "分段纸面距离（单位：厘米）", font, (left, top_px), anchor="lm")

    boxes: list[Box] = []
    capacity = LEG_TABLE_COLUMNS * LEG_TABLE_ROWS
    for index, leg in enumerate(legs[:capacity]):
        column = index % LEG_TABLE_COLUMNS
        row = index // LEG_TABLE_COLUMNS
        xy = (left + column * column_width, top_px + header_height + row * row_height)
        distance = _format_leg_distance(leg.distance_m, layout, staff=False)
        text = f"{leg.from_label}→{leg.to_label}  {distance}"
        _draw_text(draw, text, font, xy, anchor="lm")
        boxes.append(_text_box(font, text, xy, anchor="lm"))
    return boxes


@dataclass(frozen=True)
class _PageFrame:
    """One A4 page with the upscaled basemap pasted and the grid drawn."""

    canvas: Image.Image
    draw: ImageDraw.ImageDraw
    layout: BasemapLayout
    grid: ReferenceGrid
    dpi: int
    canvas_width: int
    canvas_height: int
    map_left: float
    map_top: float
    map_size: float
    map_bottom: float
    project: Callable[[float, float], tuple[float, float]]


def _compose_page_basemap(
    layout: BasemapLayout,
    basemap: StaticMapImage,
    *,
    dpi: int,
) -> _PageFrame:
    """Paste the upscaled basemap on a white A4 page and draw the reference grid."""

    if basemap.image.width != basemap.image.height:
        raise ValueError(
            f"static map must be square, got {basemap.image.width}x{basemap.image.height}"
        )
    canvas_width = _mm_to_px(A4_WIDTH_MM, dpi)
    canvas_height = _mm_to_px(A4_HEIGHT_MM, dpi)
    map_size = layout.output_size_px
    map_left = (canvas_width - map_size) / 2.0
    map_top = float(_mm_to_px(MAP_TOP_MM, dpi))
    map_origin = (int(map_left), int(map_top))
    map_bottom = map_top + map_size

    canvas = Image.new("RGB", (canvas_width, canvas_height), (255, 255, 255))
    canvas.paste(
        basemap.image.resize((map_size, map_size), Image.LANCZOS),
        map_origin,
    )

    # The grid sits underneath everything else and never leaves the map area.
    grid = reference_grid(layout)
    _draw_reference_grid(
        canvas,
        grid,
        map_left=map_origin[0],
        map_top=map_origin[1],
        map_size=map_size,
        dpi=dpi,
    )
    draw = ImageDraw.Draw(canvas)

    center_px = lnglat_to_pixel(
        layout.bbox.center_lng, layout.bbox.center_lat, layout.wm_zoom
    )
    ratio = layout.output_size_px / layout.source_size_px

    def project(lng: float, lat: float) -> tuple[float, float]:
        px, py = lnglat_to_pixel(lng, lat, layout.wm_zoom)
        return (
            map_left + map_size / 2.0 + (px - center_px[0]) * ratio,
            map_top + map_size / 2.0 + (py - center_px[1]) * ratio,
        )

    return _PageFrame(
        canvas=canvas,
        draw=draw,
        layout=layout,
        grid=grid,
        dpi=dpi,
        canvas_width=canvas_width,
        canvas_height=canvas_height,
        map_left=map_left,
        map_top=map_top,
        map_size=map_size,
        map_bottom=map_bottom,
        project=project,
    )


def _overlay_route(
    frame: _PageFrame,
    snapshot: CourseSnapshot,
    *,
    staff: bool,
) -> None:
    """Draw the route, controls, north arrow and leg labels over the basemap."""

    draw = frame.draw
    dpi = frame.dpi
    vertices = _route_vertices(snapshot, frame.project, dpi)
    _draw_route(draw, vertices, dpi=dpi)
    occupied = _draw_controls(draw, vertices, dpi=dpi, staff=staff)

    band = _mm_to_px(ATTRIBUTION_BAND_MM, dpi)
    map_box = Box(
        frame.map_left, frame.map_top, frame.map_left + frame.map_size, frame.map_bottom
    )
    attribution_box = Box(
        frame.map_left,
        frame.map_bottom - band,
        frame.map_left + frame.map_size,
        frame.map_bottom,
    )

    corner = _choose_north_arrow_corner(
        occupied,
        dpi=dpi,
        map_left=frame.map_left,
        map_top=frame.map_top,
        map_size=frame.map_size,
        bounds=map_box,
        reserved=[attribution_box],
    )
    arrow_box = _north_arrow_pad_box(
        dpi=dpi,
        map_left=frame.map_left,
        map_top=frame.map_top,
        map_size=frame.map_size,
        corner=corner,
    )
    _draw_north_arrow(frame.canvas, draw, dpi=dpi, box=arrow_box)

    legs = route_legs(snapshot)
    blockers = [*occupied, arrow_box, attribution_box]
    placed = _place_leg_labels(
        legs,
        vertices,
        layout=frame.layout,
        staff=staff,
        dpi=dpi,
        occupied=blockers,
        bounds=map_box,
    )
    _draw_leg_labels(draw, placed, dpi=dpi)


def _draw_page_margins(
    frame: _PageFrame,
    snapshot: CourseSnapshot,
    *,
    staff: bool,
) -> None:
    """Draw the title, staff banner, scale bar, route summary and leg table."""

    draw = frame.draw
    layout = frame.layout
    dpi = frame.dpi
    canvas_width = frame.canvas_width
    map_bottom = frame.map_bottom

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

    # Caption block below the map: scale bar, route summary and one table.
    _draw_scale_bar(
        draw,
        layout,
        center_x=canvas_width * 0.27,
        y=map_bottom + _mm_to_px(10.0, dpi),
        dpi=dpi,
    )

    stats_font = _font(str(_text_font_path()), _mm_to_px(TEXT_HEIGHT_MM, dpi))
    distance = (
        f"路线长度 {snapshot.total_distance_m:.0f} m"
        if snapshot.total_distance_m is not None
        else "路线长度未知"
    )
    stats = (
        f"{distance}    点数 {len(snapshot.controls)}    "
        f"比例尺 1:{layout.scale_denominator}    正北参考网格 {frame.grid.spacing_m:.0f} m"
    )
    _draw_text(
        draw,
        _ellipsize(stats_font, stats, canvas_width - _mm_to_px(24, dpi)),
        stats_font,
        (_mm_to_px(12.0, dpi), map_bottom + _mm_to_px(18.0, dpi)),
        anchor="lm",
    )

    table_top = int(map_bottom) + _mm_to_px(LEG_TABLE_TOP_MM, dpi)
    if staff:
        _draw_staff_table(
            draw,
            snapshot.controls,
            top_px=table_top,
            dpi=dpi,
        )
    else:
        _draw_leg_table(
            draw,
            route_legs(snapshot),
            layout=layout,
            top_px=table_top,
            page_width_px=canvas_width,
            dpi=dpi,
        )


def compose_map_image(
    snapshot: CourseSnapshot,
    layout: BasemapLayout,
    basemap: StaticMapImage,
    *,
    dpi: int = MAP_DPI,
    staff: bool = False,
) -> Image.Image:
    """Compose one A4 page: basemap, grid, route, controls, labels and captions."""

    frame = _compose_page_basemap(layout, basemap, dpi=dpi)
    _overlay_route(frame, snapshot, staff=staff)
    _draw_page_margins(frame, snapshot, staff=staff)
    return frame.canvas


def render_artifact_package(
    snapshot: CourseSnapshot,
    settings: Settings,
    *,
    dpi: int = MAP_DPI,
    map_size_mm: float = MAP_SIZE_MM,
    basemap: StaticMapImage | None = None,
    _amap_client_cls: type[AmapStaticMapClient] | None = None,
) -> ArtifactPackage:
    """Render player map, staff map and control cards for one course revision.

    ``basemap`` lets callers (tests, offline re-renders) reuse an already-fetched
    image; otherwise the basemap is fetched once from AMap and shared by both
    maps.  ``_amap_client_cls`` lets the ``render_map`` facade keep its
    module-level ``AmapStaticMapClient`` patch point working.
    """
    layout = plan_basemap(snapshot, dpi=dpi, map_size_mm=map_size_mm)
    image = basemap
    if image is None:
        client_cls = _amap_client_cls or AmapStaticMapClient
        with client_cls(settings.amap_web_service_key) as amap:
            for attempt in range(1, BASEMAP_FETCH_ATTEMPTS + 1):
                image = amap.fetch(
                    layout.bbox.center_lng,
                    layout.bbox.center_lat,
                    zoom=layout.zoom,
                    scale=layout.scale,
                    size=layout.logical_size_px,
                )
                if image.image.width != image.image.height:
                    raise ValueError(
                        "static map must be square, "
                        f"got {image.image.width}x{image.image.height}"
                    )
                if _covers_bbox(layout, image.width_px):
                    break
                if attempt == BASEMAP_FETCH_ATTEMPTS:
                    raise NoZoomCoversBbox(
                        f"AMap returned {image.width_px}px tiles that cannot cover "
                        f"{layout.bbox.side_m:.0f} m at zoom <= {BASEMAP_MAX_ZOOM}"
                    )
                # The service returned a smaller grid than requested: re-plan the
                # zoom and request size against the real pixel count.
                layout = _plan_with_max_pixels(
                    snapshot,
                    max_pixels=image.width_px,
                    scale=layout.scale,
                    dpi=dpi,
                    map_size_mm=map_size_mm,
                )
    if image.image.width != image.image.height:
        raise ValueError(
            f"static map must be square, got {image.image.width}x{image.image.height}"
        )

    layout = _layout_for_actual_size(layout, image.width_px)
    player = compose_map_image(snapshot, layout, image, dpi=dpi, staff=False)
    staff = compose_map_image(snapshot, layout, image, dpi=dpi, staff=True)
    files = {
        "map_player.png": _to_png(player, dpi),
        "map_player.pdf": _to_pdf(player, dpi),
        "map_staff.png": _to_png(staff, dpi),
        "map_staff.pdf": _to_pdf(staff, dpi),
        "cards.pdf": render_cards_pdf(
            snapshot.name, [control.code for control in snapshot.controls], dpi=CARD_DPI
        ),
    }
    return ArtifactPackage(files=files, basemap_meta=layout.basemap_meta())
