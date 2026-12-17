"""Pure geometry for AMap static-map rendering.

Measured AMap behaviour (M0-3 R2, TECH_PLAN section 4.2):

- allowed zoom parameter ``z`` is 1..17, static images are at most 1024x1024;
- ``scale=1`` maps to web-mercator zoom ``z + 1``;
- ``scale=2`` maps to ``min(z + 2, 18)`` (pixel density caps at z=17);
- automatic selection uses ``scale=2`` and ``z <= 16``;
- ``size`` accepts any ``W*H`` up to 1024x1024, so the requested tile can be
  shrunk to the padded course bbox instead of always asking for 1024x1024
  (:func:`choose_basemap_request`).

All distances in this module are metres.  Internally the bounding box is
computed in Web-Mercator metres so the printed map is exactly square, then
converted back to GCJ-02 lng/lat using the map's reference latitude.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

TILE_SIZE = 256
WEB_MERCATOR_R = 6_378_137.0
RESOLUTION_AT_ZOOM_0 = 156_543.03392  # metres/pixel at the equator, z=0
MAX_MERCATOR_LAT = 85.051_128_78

DEFAULT_SCALE_BAR_M: tuple[int, ...] = (10, 20, 25, 50, 100, 200, 250, 500, 1000)

#: Candidate north-reference grid spacings, from a small campus to a huge
#: mountain venue.  The chosen spacing is the one whose cell count over the
#: *printed* map side comes closest to :data:`GRID_TARGET_CELLS`.
GRID_SPACING_CANDIDATES_M: tuple[int, ...] = (25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000)
GRID_TARGET_CELLS = 8
#: Two spacings closer than this to the target are treated as equally close.
GRID_TIE_TOLERANCE = 1e-9

#: Bar subdivisions tried in order; the first one with an integer tick wins,
#: so 25 m / 250 m use 5 segments (5 m / 50 m) instead of 6.25 m / 62.5 m.
SCALE_BAR_SEGMENT_CHOICES: tuple[int, ...] = (5, 4, 2)

#: Leg-distance label anchors along the visible segment, tried in this order
#: (each fraction yields both normal directions).
LABEL_CANDIDATE_FRACTIONS: tuple[float, ...] = (0.5, 0.4, 0.6)

Point = tuple[float, float]
LngLat = tuple[float, float]


@dataclass(frozen=True)
class Box:
    """Axis-aligned rectangle in output pixels."""

    left: float
    top: float
    right: float
    bottom: float


def _positive_finite(value: object, name: str) -> float:
    """Return ``value`` as a positive finite float or raise ``ValueError``."""

    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a real number, got {value!r}")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{name} must be finite, got {value!r}")
    if number <= 0:
        raise ValueError(f"{name} must be positive, got {value!r}")
    return number


def wm_zoom(zoom: int, scale: int = 2) -> int:
    """Effective Web-Mercator zoom for an AMap static-map request."""

    if scale not in (1, 2):
        raise ValueError(f"scale must be 1 or 2, got {scale}")
    if not 1 <= zoom <= 17:
        raise ValueError(f"zoom must be between 1 and 17, got {zoom}")
    return zoom + 1 if scale == 1 else min(zoom + 2, 18)


def meters_per_pixel(lat: float, wm_zoom_level: float) -> float:
    """Ground metres covered by one pixel at ``lat`` and a web-mercator zoom."""

    return RESOLUTION_AT_ZOOM_0 * math.cos(math.radians(lat)) / (2.0**wm_zoom_level)


def lnglat_to_web_mercator(lng: float, lat: float) -> Point:
    """Project GCJ-02 lng/lat to spherical Web-Mercator metres."""

    lat = max(-MAX_MERCATOR_LAT, min(MAX_MERCATOR_LAT, lat))
    x = WEB_MERCATOR_R * math.radians(lng)
    y = WEB_MERCATOR_R * math.log(math.tan(math.pi / 4.0 + math.radians(lat) / 2.0))
    return (x, y)


def web_mercator_to_lnglat(x: float, y: float) -> LngLat:
    """Inverse of :func:`lnglat_to_web_mercator`."""

    lng = math.degrees(x / WEB_MERCATOR_R)
    lat = math.degrees(2.0 * math.atan(math.exp(y / WEB_MERCATOR_R)) - math.pi / 2.0)
    return (lng, lat)


def lnglat_to_pixel(lng: float, lat: float, wm_zoom_level: float) -> Point:
    """Global pixel coordinate at a web-mercator zoom (tile size 256)."""

    lat = max(-MAX_MERCATOR_LAT, min(MAX_MERCATOR_LAT, lat))
    world_px = TILE_SIZE * (2.0**wm_zoom_level)
    x = (lng + 180.0) / 360.0 * world_px
    sin_lat = math.sin(math.radians(lat))
    y = (0.5 - math.log((1.0 + sin_lat) / (1.0 - sin_lat)) / (4.0 * math.pi)) * world_px
    return (x, y)


def pixel_to_lnglat(x: float, y: float, wm_zoom_level: float) -> LngLat:
    """Inverse of :func:`lnglat_to_pixel`."""

    world_px = TILE_SIZE * (2.0**wm_zoom_level)
    lng = x / world_px * 360.0 - 180.0
    n = math.pi - 2.0 * math.pi * y / world_px
    lat = math.degrees(math.atan(math.sinh(n)))
    return (lng, lat)


@dataclass(frozen=True)
class MapBbox:
    """Square map extent; ``side_m`` is the ground length of one side."""

    min_lng: float
    min_lat: float
    max_lng: float
    max_lat: float
    side_m: float
    center_lng: float
    center_lat: float

    @property
    def width_m(self) -> float:
        return self.side_m


@dataclass(frozen=True)
class ZoomChoice:
    zoom: int
    scale: int
    wm_zoom: int
    meters_per_pixel: float


@dataclass(frozen=True)
class BasemapRequest:
    """A static-map request whose tile extent is the padded course bbox itself.

    ``logical_size_px`` is the AMap ``size`` query value; AMap multiplies it by
    ``scale``, so the returned tile covers ``logical_size_px * scale *
    meters_per_pixel`` ground metres.  Keeping the request this small is what
    makes the printed extent follow the route instead of the integer zoom tier.
    """

    zoom: int
    scale: int
    wm_zoom: int
    meters_per_pixel: float
    logical_size_px: int

    @property
    def pixels(self) -> int:
        """Expected returned tile edge in pixels (``logical_size_px * scale``)."""

        return self.logical_size_px * self.scale


@dataclass(frozen=True)
class ScaleBar:
    length_m: float
    length_px: float


class NoZoomCoversBbox(ValueError):
    """No zoom in the allowed range can fully contain the square bbox.

    Rendering a clipped map would silently drop controls, so callers must
    either widen the zoom range or enlarge the viewport instead.
    """


def compute_bbox(
    points: Sequence[LngLat],
    *,
    padding_ratio: float = 0.12,
    min_side_m: float = 150.0,
) -> MapBbox:
    """Square bbox around all course points (including optional start/finish).

    The largest axis is padded by ``padding_ratio`` on every side, then expanded
    to a square whose ground side is at least ``min_side_m``.
    """

    if not points:
        raise ValueError("at least one point is required to compute a bbox")
    if padding_ratio < 0:
        raise ValueError("padding_ratio must be non-negative")
    if min_side_m < 0:
        raise ValueError("min_side_m must be non-negative")

    projected = [lnglat_to_web_mercator(lng, lat) for lng, lat in points]
    xs = [x for x, _ in projected]
    ys = [y for _, y in projected]
    center_x = (min(xs) + max(xs)) / 2.0
    center_y = (min(ys) + max(ys)) / 2.0
    center_lng, center_lat = web_mercator_to_lnglat(center_x, center_y)

    side_mercator = max(max(xs) - min(xs), max(ys) - min(ys))
    side_mercator *= 1.0 + 2.0 * padding_ratio

    cos_lat = math.cos(math.radians(center_lat))
    if min_side_m > 0:
        side_mercator = max(side_mercator, min_side_m / cos_lat)

    half = side_mercator / 2.0
    west, south = web_mercator_to_lnglat(center_x - half, center_y - half)
    east, north = web_mercator_to_lnglat(center_x + half, center_y + half)
    return MapBbox(
        min_lng=west,
        min_lat=south,
        max_lng=east,
        max_lat=north,
        side_m=side_mercator * cos_lat,
        center_lng=center_lng,
        center_lat=center_lat,
    )


def coverage_m(viewport_px: int, meters_per_pixel_value: float) -> float:
    """Ground width covered by ``viewport_px`` pixels."""

    return viewport_px * meters_per_pixel_value


def choose_zoom(
    bbox: MapBbox,
    viewport_px: int,
    *,
    scale: int = 2,
    min_zoom: int = 1,
    max_zoom: int = 16,
) -> ZoomChoice:
    """Highest AMap zoom whose viewport completely contains ``bbox``.

    Automatic selection uses ``scale=2`` and ``zoom <= 16``.  If no zoom in the
    caller's range can contain the bbox, :class:`NoZoomCoversBbox` is raised so
    the caller can widen the range or viewport instead of silently clipping
    controls.
    """

    if viewport_px <= 0:
        raise ValueError("viewport_px must be positive")
    if min_zoom < 1 or max_zoom > 17 or min_zoom > max_zoom:
        raise ValueError("invalid zoom bounds")

    for zoom in range(max_zoom, min_zoom - 1, -1):
        level = wm_zoom(zoom, scale)
        mpp = meters_per_pixel(bbox.center_lat, level)
        if coverage_m(viewport_px, mpp) >= bbox.side_m:
            return ZoomChoice(zoom=zoom, scale=scale, wm_zoom=level, meters_per_pixel=mpp)

    level = wm_zoom(min_zoom, scale)
    best_coverage = coverage_m(viewport_px, meters_per_pixel(bbox.center_lat, level))
    raise NoZoomCoversBbox(
        f"no zoom in [{min_zoom}, {max_zoom}] covers bbox side {bbox.side_m:.1f} m "
        f"at {viewport_px} px (best coverage {best_coverage:.1f} m at zoom {min_zoom})"
    )


def choose_basemap_request(
    bbox: MapBbox,
    *,
    max_logical_size_px: int = 1024,
    scale: int = 2,
    min_zoom: int = 1,
    max_zoom: int = 16,
) -> BasemapRequest:
    """Highest zoom that still contains ``bbox`` with a tile shrunk to fit it.

    A static tile is capped at ``max_logical_size_px * scale`` pixels, so at
    every integer zoom step a maximum-size request leaves up to twice the
    course extent of empty ground around the route.  Asking only for the
    smallest ``size`` that still contains the padded bbox keeps the printed
    extent on the course, without cropping the returned image: AMap draws its
    logo and the 审图号 into the tile corners, and cropping would cut them off.

    :class:`NoZoomCoversBbox` is raised when even the smallest allowed zoom
    cannot contain the bbox.
    """

    if (
        isinstance(max_logical_size_px, bool)
        or not isinstance(max_logical_size_px, int)
        or max_logical_size_px <= 0
    ):
        raise ValueError(
            f"max_logical_size_px must be a positive int, got {max_logical_size_px!r}"
        )
    if scale not in (1, 2):
        raise ValueError(f"scale must be 1 or 2, got {scale}")
    if min_zoom < 1 or max_zoom > 17 or min_zoom > max_zoom:
        raise ValueError("invalid zoom bounds")

    max_pixels = max_logical_size_px * scale
    for zoom in range(max_zoom, min_zoom - 1, -1):
        level = wm_zoom(zoom, scale)
        mpp = meters_per_pixel(bbox.center_lat, level)
        if coverage_m(max_pixels, mpp) < bbox.side_m:
            continue
        needed_px = max(1, math.ceil(bbox.side_m / mpp - 1e-9))
        logical = max(1, min(max_logical_size_px, math.ceil(needed_px / scale)))
        return BasemapRequest(
            zoom=zoom,
            scale=scale,
            wm_zoom=level,
            meters_per_pixel=mpp,
            logical_size_px=logical,
        )

    level = wm_zoom(min_zoom, scale)
    best_coverage = coverage_m(max_pixels, meters_per_pixel(bbox.center_lat, level))
    raise NoZoomCoversBbox(
        f"no zoom in [{min_zoom}, {max_zoom}] covers bbox side {bbox.side_m:.1f} m "
        f"at {max_pixels} px (best coverage {best_coverage:.1f} m at zoom {min_zoom})"
    )


def print_pixels(size_mm: float = 180.0, dpi: int = 300) -> int:
    """Pixel width of the printed map area (A4 map area is 180 mm by default)."""

    if size_mm <= 0:
        raise ValueError("size_mm must be positive")
    if dpi <= 0:
        raise ValueError("dpi must be positive")
    return int(round(size_mm / 25.4 * dpi))


def output_meters_per_pixel(
    source_meters_per_pixel: float,
    source_size_px: int,
    output_size_px: int,
) -> float:
    """Ground metres per *printed* pixel after LANCZOS upscaling.

    The static tile covers ``source_size_px * source_meters_per_pixel`` ground
    metres; the same footprint is resampled to ``output_size_px`` on the
    300 dpi canvas, so the printed resolution is scaled by the pixel ratio.
    """

    if source_meters_per_pixel <= 0:
        raise ValueError("source_meters_per_pixel must be positive")
    if source_size_px <= 0 or output_size_px <= 0:
        raise ValueError("pixel sizes must be positive")
    return source_meters_per_pixel * source_size_px / output_size_px


def scale_denominator(meters_per_pixel_value: float, dpi: int = 300) -> int:
    """Printed scale denominator ``N`` in ``1:N`` for printed metres/pixel."""

    if meters_per_pixel_value <= 0:
        raise ValueError("meters_per_pixel_value must be positive")
    if dpi <= 0:
        raise ValueError("dpi must be positive")
    return int(round(meters_per_pixel_value * dpi / 0.0254))


def choose_scale_bar(
    viewport_px: int,
    meters_per_pixel_value: float,
    candidates: Sequence[int] = DEFAULT_SCALE_BAR_M,
) -> ScaleBar:
    """Pick the candidate length closest to one fifth of the map width."""

    if viewport_px <= 0:
        raise ValueError("viewport_px must be positive")
    if meters_per_pixel_value <= 0:
        raise ValueError("meters_per_pixel_value must be positive")
    if not candidates:
        raise ValueError("candidates must not be empty")

    target = coverage_m(viewport_px, meters_per_pixel_value) / 5.0
    length_m = min(candidates, key=lambda candidate: (abs(candidate - target), candidate))
    return ScaleBar(length_m=float(length_m), length_px=length_m / meters_per_pixel_value)


def circles_overlap(a: Point, b: Point, radius_a: float, radius_b: float) -> bool:
    """True when two tolerance circles overlap (used by the course editor)."""

    distance = math.dist(a, b)
    return distance < radius_a + radius_b


def clip_segment_between_circles(
    a: Point,
    b: Point,
    radius_a: float,
    radius_b: float,
) -> tuple[Point, Point] | None:
    """Clip the centre-to-centre segment so it starts/ends on the circle edges.

    Returns ``None`` when there is no visible segment (centres coincide or the
    circles overlap/touch).
    """

    dx = b[0] - a[0]
    dy = b[1] - a[1]
    distance = math.hypot(dx, dy)
    if math.isclose(distance, 0.0, abs_tol=1e-12) or distance <= radius_a + radius_b:
        return None

    start = (a[0] + dx / distance * radius_a, a[1] + dy / distance * radius_a)
    end = (b[0] - dx / distance * radius_b, b[1] - dy / distance * radius_b)
    return (start, end)


# ---------------------------------------------------------------------------
# Printed north-reference grid
# ---------------------------------------------------------------------------


def printed_side_m(output_size_px: float, printed_meters_per_px: float) -> float:
    """Ground length of one printed map side.

    This is the *final printed* extent, not ``MapBbox.side_m``: the static tile
    is resampled to ``output_size_px``, so the printed map can cover a slightly
    different ground square than the padded route bbox.
    """

    return _positive_finite(output_size_px, "output_size_px") * _positive_finite(
        printed_meters_per_px, "printed_meters_per_px"
    )


def choose_grid_spacing_m(
    actual_side_m: float,
    *,
    target_cells: int = GRID_TARGET_CELLS,
    candidates: Sequence[int] = GRID_SPACING_CANDIDATES_M,
) -> float:
    """Grid spacing whose cell count over ``actual_side_m`` is closest to 8.

    Equally close candidates resolve to the **larger** spacing so the printed
    grid stays uncluttered.  Non-numeric, non-positive and non-finite inputs
    raise ``ValueError`` instead of silently producing a broken grid.
    """

    side = _positive_finite(actual_side_m, "actual_side_m")
    if isinstance(target_cells, bool) or not isinstance(target_cells, int) or target_cells <= 0:
        raise ValueError(f"target_cells must be a positive int, got {target_cells!r}")
    options = tuple(candidates)
    if not options:
        raise ValueError("candidates must not be empty")

    scored: list[tuple[float, float]] = []
    for option in options:
        spacing = _positive_finite(option, "grid spacing candidate")
        scored.append((abs(side / spacing - target_cells), spacing))

    best = min(diff for diff, _ in scored)
    return max(spacing for diff, spacing in scored if diff <= best + GRID_TIE_TOLERANCE)


def grid_spacing_px(spacing_m: float, printed_meters_per_px: float) -> float:
    """Printed pixel distance between two adjacent grid lines."""

    return _positive_finite(spacing_m, "spacing_m") / _positive_finite(
        printed_meters_per_px, "printed_meters_per_px"
    )


def grid_line_positions_px(size_px: float, spacing_px: float) -> tuple[int, ...]:
    """Rounded grid line positions across a ``size_px`` wide square map.

    Every line is computed from the map centre as ``centre + k * spacing`` and
    only then rounded, so rounding errors never accumulate from one cell to the
    next.  Lines that fall outside the square are dropped.
    """

    size = _positive_finite(size_px, "size_px")
    spacing = _positive_finite(spacing_px, "spacing_px")
    center = size / 2.0
    limit = int(round(size))
    half = int(math.floor(center / spacing))

    positions: list[int] = []
    for step in range(-half, half + 1):
        rounded = int(round(center + step * spacing))
        if rounded < 0 or rounded > limit:
            continue
        if positions and positions[-1] == rounded:
            continue
        positions.append(rounded)
    return tuple(positions)


# ---------------------------------------------------------------------------
# Scale bar subdivision and light-weight label collision geometry
# ---------------------------------------------------------------------------


def choose_scale_bar_segments(
    length_m: float,
    *,
    choices: Sequence[int] = SCALE_BAR_SEGMENT_CHOICES,
) -> tuple[int, float]:
    """Split a scale bar into ``(segment_count, segment_m)`` with integer ticks.

    The first choice whose segment length is a whole metre wins, so the bar
    keeps its printed length while every tick can be labelled with an integer.
    When no choice divides evenly the last choice is used as-is.
    """

    length = _positive_finite(length_m, "length_m")
    options = tuple(choices)
    if not options:
        raise ValueError("choices must not be empty")
    for option in options:
        if isinstance(option, bool) or not isinstance(option, int) or option <= 0:
            raise ValueError(f"segment choices must be positive ints, got {option!r}")

    for count in options:
        segment = length / count
        if abs(segment - round(segment)) <= 1e-9:
            return (count, float(round(segment)))
    return (options[-1], length / options[-1])


def boxes_overlap(a: Box, b: Box) -> bool:
    """True when two boxes share area (touching edges do not count)."""

    return a.left < b.right and b.left < a.right and a.top < b.bottom and b.top < a.bottom


def box_within(bounds: Box, box: Box) -> bool:
    """True when ``box`` lies completely inside ``bounds``."""

    return (
        box.left >= bounds.left
        and box.top >= bounds.top
        and box.right <= bounds.right
        and box.bottom <= bounds.bottom
    )


def segment_label_candidates(
    a: Point,
    b: Point,
    offset_px: float,
    *,
    fractions: Sequence[float] = LABEL_CANDIDATE_FRACTIONS,
) -> list[Point]:
    """Label anchor candidates beside the segment ``a`` -> ``b``.

    Both normal directions are returned for each fraction, in the documented
    order: 50% midpoint, then 40%, then 60%.
    """

    if isinstance(offset_px, bool) or not isinstance(offset_px, (int, float)):
        raise ValueError(f"offset_px must be a real number, got {offset_px!r}")
    offset = float(offset_px)
    if not math.isfinite(offset) or offset < 0:
        raise ValueError(f"offset_px must be finite and non-negative, got {offset_px!r}")

    dx = b[0] - a[0]
    dy = b[1] - a[1]
    length = math.hypot(dx, dy)
    if math.isclose(length, 0.0, abs_tol=1e-12):
        return []
    normal = (-dy / length, dx / length)

    candidates: list[Point] = []
    for fraction in fractions:
        base = (a[0] + dx * fraction, a[1] + dy * fraction)
        candidates.append((base[0] + normal[0] * offset, base[1] + normal[1] * offset))
        candidates.append((base[0] - normal[0] * offset, base[1] - normal[1] * offset))
    return candidates
