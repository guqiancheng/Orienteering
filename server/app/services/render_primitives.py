"""Shared map-rendering models, constants and drawing primitives.

Both the ONLINE AMap compositor (:mod:`app.services.render_geo_map`) and the
IMAGE picture compositor (:mod:`app.services.render_image_map`) share the same
page geometry, course snapshot model, typography helpers and control/route
overlay drawing.  Keeping them here lets both modes print identical pages
without duplicating code or changing the external facade
(:mod:`app.services.render_map`).
"""

from __future__ import annotations

import io
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

from app.config import BUNDLED_FONT_BOLD_PATH, FONTS_DIR
from app.domain.geo import haversine_m
from app.domain.render_math import Box, clip_segment_between_circles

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

STAFF_BANNER = "工作人员专用"
MM_PER_INCH = 25.4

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


@dataclass(frozen=True)
class RouteLeg:
    """One straight leg of the printed route (start/control/finish to next)."""

    index: int
    from_label: str
    to_label: str
    distance_m: float


def _mm_to_px(value_mm: float, dpi: int) -> int:
    return int(round(value_mm * dpi / MM_PER_INCH))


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
# Overlay drawing shared by both map modes
# ---------------------------------------------------------------------------


def _vertex_radius_px(kind: str, dpi: int) -> float:
    if kind == "control":
        return _mm_to_px(CONTROL_CIRCLE_DIAMETER_MM, dpi) / 2.0
    if kind == "start":
        # Circumradius of the equilateral start triangle.
        side = _mm_to_px(START_TRIANGLE_SIDE_MM, dpi)
        return side / math.sqrt(3.0)
    return _mm_to_px(FINISH_OUTER_DIAMETER_MM, dpi) / 2.0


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
    if math.isclose(length, 0.0, abs_tol=1e-12):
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


def _to_png(image: Image.Image, dpi: int) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", dpi=(dpi, dpi))
    return buffer.getvalue()


def _to_pdf(image: Image.Image, dpi: int) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PDF", resolution=dpi)
    return buffer.getvalue()
