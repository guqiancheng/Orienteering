"""Coordinate conversion and great-circle distance (pure functions).

The authoritative distance used for GPS judging is::

    distance_m = haversine_m(wgs84_to_gcj02(player_wgs84), control_gcj02)

GCJ-02 is the coordinate system of AMap; Android's native GPS returns WGS-84.
Never mix coordinate systems when computing distances.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence

# Mean Earth radius used by the acceptance criteria (TECH_PLAN section 4.1).
EARTH_RADIUS_M = 6_371_008.8

# GCJ-02 ("Mars coordinates") reference ellipsoid constants.
_GCJ_A = 6_378_245.0
_GCJ_EE = 0.006_693_421_622_965_943_23
_GCJ_PI = math.pi

# Crude mainland-China bounding box used by the public GCJ-02 algorithm.
_CHINA_MIN_LNG = 72.004
_CHINA_MAX_LNG = 137.8347
_CHINA_MIN_LAT = 0.8293
_CHINA_MAX_LAT = 55.8271

LngLat = tuple[float, float]


def out_of_china(lng: float, lat: float) -> bool:
    """Return True when the coordinate lies outside the GCJ-02 offset region."""

    return not (_CHINA_MIN_LNG <= lng <= _CHINA_MAX_LNG and _CHINA_MIN_LAT <= lat <= _CHINA_MAX_LAT)


def _transform_lat(x: float, y: float) -> float:
    ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * _GCJ_PI) + 20.0 * math.sin(2.0 * x * _GCJ_PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(y * _GCJ_PI) + 40.0 * math.sin(y / 3.0 * _GCJ_PI)) * 2.0 / 3.0
    ret += (160.0 * math.sin(y / 12.0 * _GCJ_PI) + 320.0 * math.sin(y * _GCJ_PI / 30.0)) * 2.0 / 3.0
    return ret


def _transform_lng(x: float, y: float) -> float:
    ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
    ret += (20.0 * math.sin(6.0 * x * _GCJ_PI) + 20.0 * math.sin(2.0 * x * _GCJ_PI)) * 2.0 / 3.0
    ret += (20.0 * math.sin(x * _GCJ_PI) + 40.0 * math.sin(x / 3.0 * _GCJ_PI)) * 2.0 / 3.0
    ret += (150.0 * math.sin(x / 12.0 * _GCJ_PI) + 300.0 * math.sin(x / 30.0 * _GCJ_PI)) * 2.0 / 3.0
    return ret


def wgs84_to_gcj02(lng: float, lat: float) -> LngLat:
    """Convert WGS-84 to GCJ-02; coordinates outside China are returned as-is."""

    if out_of_china(lng, lat):
        return (lng, lat)

    d_lat = _transform_lat(lng - 105.0, lat - 35.0)
    d_lng = _transform_lng(lng - 105.0, lat - 35.0)

    rad_lat = math.radians(lat)
    magic = math.sin(rad_lat)
    magic = 1.0 - _GCJ_EE * magic * magic
    sqrt_magic = math.sqrt(magic)

    d_lat = (d_lat * 180.0) / ((_GCJ_A * (1.0 - _GCJ_EE)) / (magic * sqrt_magic) * _GCJ_PI)
    d_lng = (d_lng * 180.0) / (_GCJ_A / sqrt_magic * math.cos(rad_lat) * _GCJ_PI)
    return (lng + d_lng, lat + d_lat)


def gcj02_to_wgs84(lng: float, lat: float) -> LngLat:
    """Invert :func:`wgs84_to_gcj02` by fixed-point iteration (error < 0.5 m).

    Only used for exports and debugging; judging always converts WGS-84 to GCJ-02.
    """

    if out_of_china(lng, lat):
        return (lng, lat)

    wgs_lng, wgs_lat = lng, lat
    for _ in range(30):
        gcj_lng, gcj_lat = wgs84_to_gcj02(wgs_lng, wgs_lat)
        d_lng = gcj_lng - lng
        d_lat = gcj_lat - lat
        if abs(d_lng) < 1e-10 and abs(d_lat) < 1e-10:
            break
        wgs_lng -= d_lng
        wgs_lat -= d_lat
    return (wgs_lng, wgs_lat)


def haversine_m(a: LngLat, b: LngLat) -> float:
    """Great-circle distance in metres between ``(lng, lat)`` points."""

    lng1, lat1 = a
    lng2, lat2 = b
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_phi = phi2 - phi1
    d_lambda = math.radians(lng2 - lng1)

    h = math.sin(d_phi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(h)))


def distance_wgs84_to_gcj02_m(wgs84: LngLat, gcj02: LngLat) -> float:
    """Judging distance: convert the player's WGS-84 fix to GCJ-02, then measure."""

    return haversine_m(wgs84_to_gcj02(*wgs84), gcj02)


def route_distance_m(points: Sequence[LngLat]) -> float:
    """Sum consecutive legs of an ordered route; fewer than two points yields 0."""

    if len(points) < 2:
        return 0.0
    return sum(haversine_m(points[i], points[i + 1]) for i in range(len(points) - 1))


def total_route_distance_m(points: Iterable[LngLat]) -> float:
    """Convenience wrapper accepting any iterable of route points."""

    return route_distance_m(list(points))
