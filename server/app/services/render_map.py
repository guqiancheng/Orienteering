"""High-resolution player/staff map composition (TECH_PLAN section 4.2, task M2-2).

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

import io
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable

from PIL import Image, ImageDraw, ImageFont

from app.config import BUNDLED_FONT_BOLD_PATH, FONTS_DIR, Settings
from app.domain.geo import haversine_m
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

MAP_SIZE_MM = 180.0
MAP_DPI = 300
A4_WIDTH_MM = 210.0
A4_HEIGHT_MM = 297.0
MAP_TOP_MM = 26.0
OVERPRINT_RGB = (166, 38, 164)  # #A626A4 default overprint purple
INK_RGB = (0, 0, 0)

CONTROL_CIRCLE_DIAMETER_MM = 6.0
LINE_WIDTH_MM = 0.5
START_TRIANGLE_SIDE_MM = 7.0
FINISH_OUTER_DIAMETER_MM = 7.0
FINISH_INNER_DIAMETER_MM = 5.0
NUMBER_HEIGHT_MM = 4.0
CODE_HEIGHT_MM = 3.4
TITLE_HEIGHT_MM = 8.0
TEXT_HEIGHT_MM = 3.6
TABLE_TEXT_HEIGHT_MM = 3.2
HALO_WIDTH_MM = 0.3

#: North-reference grid: translucent light grey-blue hairlines drawn on their
#: own RGBA layer underneath the course, clipped to the map area.
GRID_LINE_WIDTH_MM = 0.2
GRID_RGBA = (96, 126, 172, 96)
#: Bottom band of the basemap reserved for the AMap logo and the 审图号.
ATTRIBUTION_BAND_MM = 10.0

#: Per-leg straight-line distance labels drawn beside the course.
MIN_LEG_LABEL_LENGTH_MM = 12.0
LEG_LABEL_HEIGHT_MM = 3.0
LEG_LABEL_OFFSET_MM = 2.6
#: Player-map leg distances are printed as paper centimetres; one decimal keeps
#: them within a 1 mm ruler reading.  The staff map keeps real metres.
LEG_PAPER_CM_DECIMALS = 1

#: Player-map leg table: 4 columns x 8 rows holds the 31-leg maximum of an
#: image course (start + 30 controls + finish) with one spare cell.
LEG_TABLE_COLUMNS = 4
LEG_TABLE_ROWS = 8
#: Staff table: 2 columns x 15 rows of system control-card symbols. It is the
#: tightest printed table, so it caps how long a loaded collection may be;
#: ``load-survey`` rejects anything above it instead of truncating silently.
STAFF_TABLE_COLUMNS = 2
STAFF_TABLE_ROWS = 15
MAX_IMAGE_CONTROLS = STAFF_TABLE_COLUMNS * STAFF_TABLE_ROWS
MAX_IMAGE_SURVEY_POINTS = MAX_IMAGE_CONTROLS + 2
LEG_TABLE_TOP_MM = 24.0
LEG_TABLE_HEADER_MM = 5.0
LEG_TABLE_ROW_MM = 6.2
LEG_TABLE_SIDE_MARGIN_MM = 12.0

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

STAFF_BANNER = "工作人员专用"
MM_PER_INCH = 25.4

#: Image-mode printed map: how the picture becomes the printed base.
IMAGE_MAP_MODES: tuple[str, ...] = ("BASE_MAP", "FINISHED_MAP")
#: Style of the leg-distance labels on image-mode maps (font size, colours,
#: stroke, light/dark backdrop and the bottom leg table). Mirrors the
#: ``DistanceStyle`` contract, but stays a plain dataclass so the renderer has
#: no schema dependency and unknown/malformed stored values fall back safely.
DEFAULT_LABEL_FONT_SIZE_PT = 8.0
LABEL_BACKDROP_PAD_MM = 0.8
LABEL_BACKDROP_RADIUS_MM = 0.8
LABEL_FONT_SIZE_MIN_PT = 6.0
LABEL_FONT_SIZE_MAX_PT = 24.0
LABEL_STROKE_MAX_PX = 8.0
_LABEL_DEFAULT_COLOR = "#111111"
_LABEL_DEFAULT_STROKE = "#FFFFFF"


@dataclass(frozen=True)
class ImageMarkerPoint:
    """Normalised picture coordinates (0..1) of one checkpoint centre."""

    x: float
    y: float
    #: Drag-to-avoid offset of the leg-distance label of the leg leading away
    #: from this checkpoint, in printed millimetres.
    label_dx_mm: float = 0.0
    label_dy_mm: float = 0.0


def _clamped_style_number(value: object, low: float, high: float, default: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    number = float(value)
    if not math.isfinite(number):
        return default
    return min(high, max(low, number))


def _style_color(value: object, default: str) -> tuple[int, int, int]:
    raw = value if isinstance(value, str) else default
    if not re.fullmatch(r"#[0-9A-Fa-f]{6}", raw):
        raw = default
    return (int(raw[1:3], 16), int(raw[3:5], 16), int(raw[5:7], 16))


@dataclass(frozen=True)
class LegLabelStyle:
    """Validated leg-distance label style used by image-mode rendering."""

    font_size_pt: float = DEFAULT_LABEL_FONT_SIZE_PT
    color: tuple[int, int, int] = (17, 17, 17)
    stroke_color: tuple[int, int, int] = (255, 255, 255)
    stroke_width_px: float = 2.0
    backdrop: str = "LIGHT"
    show_leg_table: bool = True

    @classmethod
    def from_meta(cls, meta: Mapping[str, Any] | None) -> LegLabelStyle:
        """Build from ``events.distance_style`` JSON, falling back per field."""

        if not isinstance(meta, Mapping):
            return cls()
        backdrop = meta.get("backdrop")
        show_table = meta.get("show_leg_table")
        return cls(
            font_size_pt=_clamped_style_number(
                meta.get("font_size_pt"),
                LABEL_FONT_SIZE_MIN_PT,
                LABEL_FONT_SIZE_MAX_PT,
                DEFAULT_LABEL_FONT_SIZE_PT,
            ),
            color=_style_color(meta.get("color"), _LABEL_DEFAULT_COLOR),
            stroke_color=_style_color(meta.get("stroke_color"), _LABEL_DEFAULT_STROKE),
            stroke_width_px=_clamped_style_number(
                meta.get("stroke_width_px"), 0.0, LABEL_STROKE_MAX_PX, 2.0
            ),
            backdrop="DARK" if backdrop == "DARK" else "LIGHT",
            show_leg_table=show_table if isinstance(show_table, bool) else True,
        )


class MissingImageMarkers(ValueError):
    """Image-mode render requested while some checkpoints have no centre yet."""

    def __init__(self, missing: Sequence[str]) -> None:
        self.missing: tuple[str, ...] = tuple(missing)
        super().__init__(
            "Image centres are missing for: " + ", ".join(self.missing)
        )


@dataclass(frozen=True)
class ControlPoint:
    """One control drawn on the map: print sequence, GCJ-02 position, card code."""

    seq: int
    lng: float
    lat: float
    code: str
    #: Normalised picture centre for IMAGE-mode events; ``None`` for ONLINE and
    #: for an image event that still waits for the admin to tap the centre.
    marker: ImageMarkerPoint | None = None


@dataclass(frozen=True)
class CourseSnapshot:
    """Everything the renderer needs, read once at the snapshot's revision."""

    event_id: int
    name: str
    course_revision: int
    controls: tuple[ControlPoint, ...]
    start: tuple[float, float] | None = None
    finish: tuple[float, float] | None = None
    total_distance_m: float | None = None
    #: ``ONLINE`` keeps the AMap compositor; ``IMAGE`` prints the uploaded
    #: picture and reads the marker/style fields below.
    map_mode: str = "ONLINE"
    start_marker: ImageMarkerPoint | None = None
    finish_marker: ImageMarkerPoint | None = None
    distance_style: LegLabelStyle | None = None

    @property
    def route_points(self) -> list[tuple[float, float]]:
        """Ordered print route: optional start, controls by seq, optional finish."""
        points: list[tuple[float, float]] = []
        if self.start is not None:
            points.append(self.start)
        points.extend((control.lng, control.lat) for control in self.controls)
        if self.finish is not None:
            points.append(self.finish)
        return points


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


@dataclass(frozen=True)
class ArtifactPackage:
    """Rendered bytes for the whole three-artifact set plus basemap metadata.

    ``basemap_meta`` is ``None`` for IMAGE-mode renders, which must not write
    AMap parameters onto the event (image metadata stays decoupled).
    """

    files: dict[str, bytes]
    basemap_meta: dict[str, Any] | None = None


@dataclass(frozen=True)
class _RouteVertex:
    x: float
    y: float
    radius_px: float
    kind: str  # "start" / "control" / "finish"
    control: ControlPoint | None = None
    marker: ImageMarkerPoint | None = None


def _mm_to_px(value_mm: float, dpi: int) -> int:
    return int(round(value_mm * dpi / MM_PER_INCH))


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
# Text helpers
# ---------------------------------------------------------------------------


@lru_cache(maxsize=1)
def _text_font_path() -> Path:
    """CJK-capable font for Chinese labels (bundled Noto Sans SC Bold first)."""
    candidates = (
        FONTS_DIR / "NotoSansSC-Bold.otf",
        FONTS_DIR / "NotoSansCJKsc-Bold.otf",
        Path("C:/Windows/Fonts/msyhbd.ttc"),
        Path("C:/Windows/Fonts/simhei.ttf"),
        Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"),
    )
    for candidate in candidates:
        try:
            if candidate.is_file():
                ImageFont.truetype(str(candidate), 32)
                return candidate
        except OSError:
            continue
    raise FileNotFoundError(
        "No CJK-capable font found for map labels; bundle NotoSansSC-Bold.otf under "
        f"{FONTS_DIR}"
    )


@lru_cache(maxsize=128)
def _font(path: str, size_px: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(path, max(1, size_px))


def _halo_px(dpi: int) -> int:
    """White halo radius in pixels for the given print resolution."""

    return max(1, _mm_to_px(HALO_WIDTH_MM, dpi))


def _halo_offsets(halo_px: int) -> tuple[tuple[int, int], ...]:
    if halo_px <= 0:
        return ()
    offsets: list[tuple[int, int]] = []
    for radius in (halo_px, max(1, halo_px // 2)):
        for dx in (-radius, 0, radius):
            for dy in (-radius, 0, radius):
                if (dx or dy) and (dx, dy) not in offsets:
                    offsets.append((dx, dy))
    return tuple(offsets)


def _text_box(
    font: ImageFont.FreeTypeFont,
    text: str,
    xy: tuple[float, float],
    *,
    anchor: str = "mm",
    halo_px: int = 0,
) -> Box:
    """Measured bounding box of ``text`` drawn at ``xy``, halo included."""

    left, top, right, bottom = font.getbbox(text, anchor=anchor)
    return Box(
        xy[0] + left - halo_px,
        xy[1] + top - halo_px,
        xy[0] + right + halo_px,
        xy[1] + bottom + halo_px,
    )


def _draw_text(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.FreeTypeFont,
    xy: tuple[float, float],
    *,
    fill: tuple[int, int, int] = INK_RGB,
    anchor: str = "mm",
    halo_px: int = 0,
) -> None:
    """Draw text with an optional white halo so it stays readable over the map."""

    for dx, dy in _halo_offsets(halo_px):
        draw.text(
            (xy[0] + dx, xy[1] + dy),
            text,
            font=font,
            fill=(255, 255, 255),
            anchor=anchor,
        )
    draw.text(xy, text, font=font, fill=fill, anchor=anchor)


def _ellipsize(font: ImageFont.FreeTypeFont, text: str, max_width: float) -> str:
    if font.getlength(text) <= max_width:
        return text
    ellipsis = "…"
    low, high = 0, len(text)
    while low < high:
        middle = (low + high + 1) // 2
        if font.getlength(text[:middle] + ellipsis) <= max_width:
            low = middle
        else:
            high = middle - 1
    return (text[:low] + ellipsis) if low > 0 else ""


# ---------------------------------------------------------------------------
# Overlay drawing
# ---------------------------------------------------------------------------


def _vertex_radius_px(kind: str, dpi: int) -> float:
    if kind == "control":
        return _mm_to_px(CONTROL_CIRCLE_DIAMETER_MM, dpi) / 2.0
    if kind == "start":
        # Circumradius of the equilateral start triangle.
        side = _mm_to_px(START_TRIANGLE_SIDE_MM, dpi)
        return side / math.sqrt(3.0)
    return _mm_to_px(FINISH_OUTER_DIAMETER_MM, dpi) / 2.0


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


def _outside_direction(
    vertices: list[_RouteVertex],
    index: int,
) -> tuple[float, float]:
    """Unit direction pointing away from the route at vertex ``index``."""
    x, y = vertices[index].x, vertices[index].y
    previous = vertices[index - 1] if index > 0 else None
    following = vertices[index + 1] if index + 1 < len(vertices) else None

    if previous is not None and following is not None:
        d1x, d1y = x - previous.x, y - previous.y
        d2x, d2y = following.x - x, following.y - y
        n1, n2 = math.hypot(d1x, d1y), math.hypot(d2x, d2y)
        if n1 and n2:
            average = ((d1x / n1 + d2x / n2) / 2.0, (d1y / n1 + d2y / n2) / 2.0)
            length = math.hypot(*average)
            if length > 1e-6:
                average = (average[0] / length, average[1] / length)
                outward = (-(d1x / n1 + d2x / n2), -(d1y / n1 + d2y / n2))
                out_len = math.hypot(*outward)
                if out_len > 1e-6:
                    outward = (outward[0] / out_len, outward[1] / out_len)
                    # A straight-through course has no turn to point away from,
                    # so place the number beside the line instead of on it.
                    if outward[0] * average[0] + outward[1] * average[1] < -0.9:
                        return (-average[1], average[0])
                    return outward
            # Doubling back on itself: offset perpendicular to the incoming leg.
            return (-d1y / n1, d1x / n1)

    reference = None
    if following is not None:
        reference = (following.x - x, following.y - y)
    elif previous is not None:
        reference = (x - previous.x, y - previous.y)
    if reference is None:
        return (0.0, -1.0)
    length = math.hypot(*reference)
    if length == 0.0:
        return (0.0, -1.0)
    return (-reference[1] / length, reference[0] / length)


def _draw_controls(
    draw: ImageDraw.ImageDraw,
    vertices: list[_RouteVertex],
    *,
    dpi: int,
    staff: bool,
) -> list[Box]:
    """Draw start/controls/finish and return every box they occupy.

    The returned boxes keep later overlays (leg distance labels, north arrow
    pad) from covering control circles, sequence numbers or staff codes.
    """

    stroke = max(1, _mm_to_px(LINE_WIDTH_MM, dpi))
    number_font = _font(str(_text_font_path()), _mm_to_px(NUMBER_HEIGHT_MM, dpi))
    code_font = _font(str(BUNDLED_FONT_BOLD_PATH), _mm_to_px(CODE_HEIGHT_MM, dpi))
    gap = _mm_to_px(1.2, dpi)
    halo = _halo_px(dpi)
    occupied: list[Box] = []

    for index, vertex in enumerate(vertices):
        box = [
            vertex.x - vertex.radius_px,
            vertex.y - vertex.radius_px,
            vertex.x + vertex.radius_px,
            vertex.y + vertex.radius_px,
        ]
        occupied.append(
            Box(
                vertex.x - vertex.radius_px - stroke,
                vertex.y - vertex.radius_px - stroke,
                vertex.x + vertex.radius_px + stroke,
                vertex.y + vertex.radius_px + stroke,
            )
        )
        if vertex.kind == "start":
            side = _mm_to_px(START_TRIANGLE_SIDE_MM, dpi)
            height = side * math.sqrt(3.0) / 2.0
            draw.polygon(
                [
                    (vertex.x, vertex.y - height * 2.0 / 3.0),
                    (vertex.x - side / 2.0, vertex.y + height / 3.0),
                    (vertex.x + side / 2.0, vertex.y + height / 3.0),
                ],
                outline=OVERPRINT_RGB,
                width=stroke,
            )
            continue
        if vertex.kind == "finish":
            draw.ellipse(box, outline=OVERPRINT_RGB, width=stroke)
            inner = _mm_to_px(FINISH_INNER_DIAMETER_MM, dpi) / 2.0
            draw.ellipse(
                [vertex.x - inner, vertex.y - inner, vertex.x + inner, vertex.y + inner],
                outline=OVERPRINT_RGB,
                width=stroke,
            )
            continue

        control = vertex.control
        assert control is not None
        draw.ellipse(box, outline=OVERPRINT_RGB, width=stroke)
        direction = _outside_direction(vertices, index)
        offset = vertex.radius_px + gap + _mm_to_px(NUMBER_HEIGHT_MM, dpi) / 2.0
        number_xy = (
            vertex.x + direction[0] * offset,
            vertex.y + direction[1] * offset,
        )
        _draw_text(
            draw,
            str(control.seq),
            number_font,
            number_xy,
            fill=OVERPRINT_RGB,
            halo_px=halo,
        )
        occupied.append(_text_box(number_font, str(control.seq), number_xy, halo_px=halo))
        if staff:
            code_offset = vertex.radius_px + gap + _mm_to_px(CODE_HEIGHT_MM, dpi) / 2.0
            code_xy = (
                vertex.x - direction[0] * code_offset,
                vertex.y - direction[1] * code_offset,
            )
            _draw_text(draw, control.code, code_font, code_xy, fill=INK_RGB, halo_px=halo)
            occupied.append(_text_box(code_font, control.code, code_xy, halo_px=halo))
    return occupied


def _draw_route(
    draw: ImageDraw.ImageDraw,
    vertices: list[_RouteVertex],
    *,
    dpi: int,
) -> None:
    stroke = max(1, _mm_to_px(LINE_WIDTH_MM, dpi))
    for first, second in zip(vertices, vertices[1:]):
        clipped = clip_segment_between_circles(
            (first.x, first.y),
            (second.x, second.y),
            first.radius_px + stroke / 2.0,
            second.radius_px + stroke / 2.0,
        )
        if clipped is None:
            continue
        draw.line([clipped[0], clipped[1]], fill=OVERPRINT_RGB, width=stroke)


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


def _draw_staff_table(
    draw: ImageDraw.ImageDraw,
    controls: tuple[ControlPoint, ...],
    *,
    top_px: int,
    dpi: int,
) -> None:
    font = _font(str(BUNDLED_FONT_BOLD_PATH), _mm_to_px(TABLE_TEXT_HEIGHT_MM, dpi))
    row_height = _mm_to_px(4.2, dpi)
    column_x = (_mm_to_px(12.0, dpi), _mm_to_px(100.0, dpi))
    for index, control in enumerate(controls):
        column = index // STAFF_TABLE_ROWS
        row = index % STAFF_TABLE_ROWS
        if column >= STAFF_TABLE_COLUMNS:
            break
        _draw_text(
            draw,
            f"{control.seq:02d}  {control.code}",
            font,
            (column_x[column], top_px + row * row_height),
            anchor="lm",
        )


@dataclass(frozen=True)
class RouteLeg:
    """One straight leg of the printed route (start/control/finish to next)."""

    index: int
    from_label: str
    to_label: str
    distance_m: float


@dataclass(frozen=True)
class _PlacedLabel:
    text: str
    xy: tuple[float, float]
    box: Box


def _vertex_labels(snapshot: CourseSnapshot) -> list[str]:
    labels: list[str] = []
    if snapshot.start is not None:
        labels.append("起")
    labels.extend(f"{control.seq:02d}" for control in snapshot.controls)
    if snapshot.finish is not None:
        labels.append("终")
    return labels


def route_legs(snapshot: CourseSnapshot) -> list[RouteLeg]:
    """Straight-line leg distances of the ordered route (read-only ``geo.py``)."""

    points = snapshot.route_points
    labels = _vertex_labels(snapshot)
    return [
        RouteLeg(
            index=index,
            from_label=labels[index],
            to_label=labels[index + 1],
            distance_m=haversine_m(points[index], points[index + 1]),
        )
        for index in range(len(points) - 1)
    ]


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


def compose_map_image(
    snapshot: CourseSnapshot,
    layout: BasemapLayout,
    basemap: StaticMapImage,
    *,
    dpi: int = MAP_DPI,
    staff: bool = False,
) -> Image.Image:
    """Compose one A4 page: basemap, grid, route, controls, labels and captions."""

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

    vertices = _route_vertices(snapshot, project, dpi)
    _draw_route(draw, vertices, dpi=dpi)
    occupied = _draw_controls(draw, vertices, dpi=dpi, staff=staff)

    band = _mm_to_px(ATTRIBUTION_BAND_MM, dpi)
    map_box = Box(map_left, map_top, map_left + map_size, map_bottom)
    attribution_box = Box(map_left, map_bottom - band, map_left + map_size, map_bottom)

    corner = _choose_north_arrow_corner(
        occupied,
        dpi=dpi,
        map_left=map_left,
        map_top=map_top,
        map_size=map_size,
        bounds=map_box,
        reserved=[attribution_box],
    )
    arrow_box = _north_arrow_pad_box(
        dpi=dpi, map_left=map_left, map_top=map_top, map_size=map_size, corner=corner
    )
    _draw_north_arrow(canvas, draw, dpi=dpi, box=arrow_box)

    legs = route_legs(snapshot)
    blockers = [*occupied, arrow_box, attribution_box]
    placed = _place_leg_labels(
        legs,
        vertices,
        layout=layout,
        staff=staff,
        dpi=dpi,
        occupied=blockers,
        bounds=map_box,
    )
    _draw_leg_labels(draw, placed, dpi=dpi)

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
        f"比例尺 1:{layout.scale_denominator}    正北参考网格 {grid.spacing_m:.0f} m"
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
            legs,
            layout=layout,
            top_px=table_top,
            page_width_px=canvas_width,
            dpi=dpi,
        )
    return canvas


# ---------------------------------------------------------------------------
# IMAGE mode: picture page layout and dual-version composition
# ---------------------------------------------------------------------------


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


def _to_png(image: Image.Image, dpi: int) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", dpi=(dpi, dpi))
    return buffer.getvalue()


def _to_pdf(image: Image.Image, dpi: int) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PDF", resolution=dpi)
    return buffer.getvalue()


def render_artifact_package(
    snapshot: CourseSnapshot,
    settings: Settings,
    *,
    dpi: int = MAP_DPI,
    map_size_mm: float = MAP_SIZE_MM,
    basemap: StaticMapImage | None = None,
) -> ArtifactPackage:
    """Render player map, staff map and control cards for one course revision.

    ``basemap`` lets callers (tests, offline re-renders) reuse an already-fetched
    image; otherwise the basemap is fetched once from AMap and shared by both
    maps.
    """
    layout = plan_basemap(snapshot, dpi=dpi, map_size_mm=map_size_mm)
    image = basemap
    if image is None:
        with AmapStaticMapClient(settings.amap_web_service_key) as amap:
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
