"""Pure geometry for AMap static-map rendering.

Measured AMap behaviour (M0-3 R2, TECH_PLAN section 4.2):

- allowed zoom parameter ``z`` is 1..17, static images are at most 1024x1024;
- ``scale=1`` maps to web-mercator zoom ``z + 1``;
- ``scale=2`` maps to ``min(z + 2, 18)`` (pixel density caps at z=17);
- automatic selection uses ``scale=2`` and ``z <= 16``.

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

Point = tuple[float, float]
LngLat = tuple[float, float]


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
    if distance == 0.0 or distance <= radius_a + radius_b:
        return None

    start = (a[0] + dx / distance * radius_a, a[1] + dy / distance * radius_a)
    end = (b[0] - dx / distance * radius_b, b[1] - dy / distance * radius_b)
    return (start, end)
