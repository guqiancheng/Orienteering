"""Coordinate conversion and distance tests shared with the TypeScript client."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from app.domain.geo import (
    EARTH_RADIUS_M,
    distance_wgs84_to_gcj02_m,
    gcj02_to_wgs84,
    haversine_m,
    out_of_china,
    route_distance_m,
    wgs84_to_gcj02,
)

FIXTURE_PATH = Path(__file__).resolve().parents[3] / "fixtures" / "geo_cases.json"


@pytest.fixture(scope="module")
def geo_cases() -> dict:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def test_fixture_is_shared_and_uses_the_frozen_radius(geo_cases: dict) -> None:
    assert geo_cases["meta"]["earth_radius_m"] == EARTH_RADIUS_M
    assert geo_cases["meta"]["lng_lat_order"] is True
    assert len(geo_cases["haversine_cases"]) >= 4
    assert len(geo_cases["wgs84_to_gcj02_cases"]) >= 4


def test_haversine_matches_fixture_and_handles_the_date_line(geo_cases: dict) -> None:
    for case in geo_cases["haversine_cases"]:
        actual = haversine_m(tuple(case["a"]), tuple(case["b"]))
        assert abs(actual - case["distance_m"]) < 0.01, case["name"]

        reverse = haversine_m(tuple(case["b"]), tuple(case["a"]))
        assert reverse == pytest.approx(actual, abs=1e-9)

    # The 0.2-degree hop across the antimeridian must stay a short distance.
    date_line = next(c for c in geo_cases["haversine_cases"] if c["name"] == "date_line_short_hop")
    assert date_line["distance_m"] < 25_000


def test_wgs84_to_gcj02_matches_fixture_and_actually_offsets(geo_cases: dict) -> None:
    for case in geo_cases["wgs84_to_gcj02_cases"]:
        wgs = tuple(case["wgs84"])
        expected = tuple(case["gcj02"])
        actual = wgs84_to_gcj02(*wgs)
        assert haversine_m(expected, actual) < case["tolerance_m"], case["name"]

        # A real GCJ offset is hundreds of metres; this would catch a no-op stub.
        assert haversine_m(wgs, actual) > 100.0, case["name"]

    beijing = next(c for c in geo_cases["wgs84_to_gcj02_cases"] if c["name"] == "beijing_tiananmen")
    lng, lat = wgs84_to_gcj02(*beijing["wgs84"])
    assert lng == pytest.approx(beijing["gcj02"][0], abs=1e-5)
    assert lat == pytest.approx(beijing["gcj02"][1], abs=1e-5)


def test_gcj02_to_wgs84_round_trip_is_sub_half_metre(geo_cases: dict) -> None:
    for case in geo_cases["gcj02_to_wgs84_cases"]:
        gcj = tuple(case["gcj02"])
        expected_wgs = tuple(case["wgs84"])
        actual = gcj02_to_wgs84(*gcj)
        assert haversine_m(expected_wgs, actual) < case["tolerance_m"], case["name"]

        # Re-converting the reconstructed WGS-84 must return the GCJ-02 input.
        round_trip = wgs84_to_gcj02(*actual)
        assert haversine_m(gcj, round_trip) < 0.01, case["name"]


def test_outside_china_is_returned_unchanged(geo_cases: dict) -> None:
    for case in geo_cases["out_of_china_cases"]:
        lng, lat = case["point"]
        assert out_of_china(lng, lat), case["name"]
        assert wgs84_to_gcj02(lng, lat) == (lng, lat)
        assert gcj02_to_wgs84(lng, lat) == (lng, lat)


def test_gps_judging_converts_wgs84_before_measuring() -> None:
    control_gcj02 = (116.403694, 39.910634)
    player_wgs84 = gcj02_to_wgs84(*control_gcj02)

    # Same physical point: converting the player's WGS-84 fix makes the
    # distance collapse to ~0; measuring raw WGS-84 against GCJ-02 would be
    # hundreds of metres wrong.
    assert distance_wgs84_to_gcj02_m(player_wgs84, control_gcj02) < 0.5
    assert haversine_m(player_wgs84, control_gcj02) > 100.0

    # A player fix ~30 m east of the control must measure ~30 m: the metre-scale
    # judgement used for the GPS tolerance radius stays meaningful.
    lng, lat = player_wgs84
    shifted_wgs84 = (lng + 30.0 / (111_320.0 * math.cos(math.radians(lat))), lat)
    assert distance_wgs84_to_gcj02_m(shifted_wgs84, control_gcj02) == pytest.approx(30.0, abs=1.0)


def test_route_distance_sums_legs_and_handles_short_routes() -> None:
    a = (116.397450, 39.909230)
    b = (116.407450, 39.909230)
    c = (116.407450, 39.919230)

    assert route_distance_m([]) == 0.0
    assert route_distance_m([a]) == 0.0
    assert route_distance_m([a, b]) == pytest.approx(haversine_m(a, b))
    assert route_distance_m([a, b, c]) == pytest.approx(
        haversine_m(a, b) + haversine_m(b, c), abs=1e-9
    )
