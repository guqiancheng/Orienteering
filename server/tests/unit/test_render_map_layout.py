"""Map layout: north-reference grid, leg distances, leg table and north arrow.

Everything here renders with a synthetic in-memory basemap, so no AMap key and
no network access is required.
"""

from __future__ import annotations

import io
import math
import re
from dataclasses import replace

import httpx
import pytest
from PIL import Image, ImageDraw

from app.config import Settings
from app.domain.geo import haversine_m
from app.domain.render_math import (
    GRID_SPACING_CANDIDATES_M,
    Box,
    box_within,
    boxes_overlap,
    choose_grid_spacing_m,
    choose_scale_bar_segments,
    lnglat_to_pixel,
    printed_side_m,
)
from app.services import render_geo_map, render_map, render_primitives
from app.services.amap_client import AmapStaticMapClient, QpsRateLimiter, StaticMapImage
from app.services.render_map import ControlPoint, CourseSnapshot, RouteLeg

EXPECTED_ARTIFACTS = {
    "map_player.png",
    "map_player.pdf",
    "map_staff.png",
    "map_staff.pdf",
    "cards.pdf",
}

_CODE_LETTERS = "ACDEFGHJKNPRTUVXY"
_CODE_DIGITS = "347"
BASEMAP_RGB = (236, 239, 233)


def _codes(count: int) -> list[str]:
    pool = [f"{letter}{digit}" for letter in _CODE_LETTERS for digit in _CODE_DIGITS]
    assert count <= len(pool)
    return pool[:count]


def _snapshot(legs: int) -> CourseSnapshot:
    """Snapshot whose ordered route has exactly ``legs`` legs."""

    if legs == 0:
        return CourseSnapshot(
            event_id=1,
            name="单点赛事",
            course_revision=1,
            controls=(ControlPoint(seq=1, lng=116.3100, lat=40.0000, code="A7"),),
        )

    control_count = legs - 1
    codes = _codes(control_count)
    return CourseSnapshot(
        event_id=1,
        name="边界测试赛",
        course_revision=2,
        controls=tuple(
            ControlPoint(
                seq=index + 1,
                lng=116.3100 + 0.0010 * index,
                lat=40.0000 + 0.0007 * index,
                code=codes[index],
            )
            for index in range(control_count)
        ),
        start=(116.3085, 39.9990),
        finish=(116.3100 + 0.0010 * control_count + 0.0005, 40.0000 + 0.0007 * control_count),
        total_distance_m=None,
    )


def _basemap_image(size: int = 256) -> StaticMapImage:
    image = Image.new("RGB", (size, size), BASEMAP_RGB)
    draw = ImageDraw.Draw(image)
    step = max(16, size // 8)
    for offset in range(step, size, step):
        draw.line([(offset, 0), (offset, size)], fill=(214, 219, 212), width=1)
        draw.line([(0, offset), (size, offset)], fill=(214, 219, 212), width=1)
    return StaticMapImage(image=image, zoom=16, scale=2, wm_zoom=18)


def _png_bytes(size: int) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (size, size), BASEMAP_RGB).save(buffer, format="PNG")
    return buffer.getvalue()


def _page_size(dpi: int) -> tuple[int, int]:
    return (round(210 / 25.4 * dpi), round(297 / 25.4 * dpi))


def _table_top_px(layout: render_map.BasemapLayout, dpi: int) -> int:
    map_top = render_map._mm_to_px(render_map.MAP_TOP_MM, dpi)
    return int(map_top + layout.output_size_px) + render_map._mm_to_px(
        render_map.LEG_TABLE_TOP_MM, dpi
    )


def _composed_texts(
    monkeypatch: pytest.MonkeyPatch,
    snapshot: CourseSnapshot,
    layout: render_map.BasemapLayout,
    *,
    dpi: int,
    staff: bool,
) -> list[str]:
    """Every string drawn by :func:`compose_map_image` for one printed map."""

    texts: list[str] = []
    original = render_geo_map._draw_text

    def spy(draw, text, font, xy, **kwargs):
        texts.append(text)
        return original(draw, text, font, xy, **kwargs)

    monkeypatch.setattr(render_geo_map, "_draw_text", spy)
    monkeypatch.setattr(render_primitives, "_draw_text", spy)
    render_map.compose_map_image(
        snapshot, layout, _basemap_image(), dpi=dpi, staff=staff
    )
    return texts


# ---------------------------------------------------------------------------
# Grid and scale bar maths
# ---------------------------------------------------------------------------


def test_grid_and_scale_bar_stay_consistent_with_the_printed_scale() -> None:
    snapshot = _snapshot(4)
    layout = render_map.plan_basemap(snapshot, dpi=72)
    grid = render_map.reference_grid(layout)
    side_m = printed_side_m(layout.output_size_px, layout.printed_meters_per_px)

    assert grid.spacing_px * layout.printed_meters_per_px == pytest.approx(grid.spacing_m)
    assert layout.scale_bar.length_px * layout.printed_meters_per_px == pytest.approx(
        layout.scale_bar.length_m
    )
    assert grid.spacing_m == choose_grid_spacing_m(side_m)
    assert grid.spacing_m in GRID_SPACING_CANDIDATES_M
    assert all(0 <= position <= layout.output_size_px for position in grid.positions_px)
    # The printed extent now follows the padded route bbox, and the grid and
    # scale bar are both derived from that printed extent.
    assert side_m == pytest.approx(layout.bbox.side_m, rel=0.01)


def test_grid_follows_the_actual_returned_image_size() -> None:
    snapshot = _snapshot(4)
    layout = render_map.plan_basemap(snapshot, dpi=72)

    printed_sides: dict[int, float] = {}
    for actual_px in (2048, 1024):
        actual = render_map._layout_for_actual_size(layout, actual_px)
        grid = render_map.reference_grid(actual)
        side_m = printed_side_m(actual.output_size_px, actual.printed_meters_per_px)

        assert side_m == pytest.approx(actual_px * actual.source_meters_per_px)
        assert grid.spacing_px * actual.printed_meters_per_px == pytest.approx(grid.spacing_m)
        assert grid.spacing_m == choose_grid_spacing_m(side_m)
        assert len(grid.positions_px) == len(set(grid.positions_px))
        printed_sides[actual_px] = side_m

    # A smaller returned tile covers half the ground, so the printed grid is
    # recomputed from that smaller extent instead of reusing the planned one.
    assert printed_sides[1024] == pytest.approx(printed_sides[2048] / 2.0)


@pytest.mark.parametrize("dpi,map_size_mm", [(72, 180.0), (36, 60.0)])
def test_non_default_dpi_and_map_size_render_without_broken_geometry(
    dpi: int, map_size_mm: float
) -> None:
    snapshot = _snapshot(4)
    layout = render_map.plan_basemap(snapshot, dpi=dpi, map_size_mm=map_size_mm)
    page = render_map.compose_map_image(
        snapshot, layout, _basemap_image(), dpi=dpi, staff=False
    )

    assert page.size == _page_size(dpi)
    grid = render_map.reference_grid(layout)
    assert grid.positions_px and max(grid.positions_px) <= layout.output_size_px
    assert render_map._mm_to_px(render_map.GRID_LINE_WIDTH_MM, dpi) >= 0
    assert render_map._halo_px(dpi) >= 1


def test_scale_bar_labels_every_tick_with_integer_metres(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dpi = 300
    layout = render_map.plan_basemap(_snapshot(4), dpi=dpi)
    segments, segment_m = choose_scale_bar_segments(layout.scale_bar.length_m)
    assert segment_m == float(int(segment_m))

    texts: list[str] = []
    original = render_geo_map._draw_text

    def spy(draw, text, font, xy, **kwargs):
        texts.append(text)
        return original(draw, text, font, xy, **kwargs)

    monkeypatch.setattr(render_geo_map, "_draw_text", spy)
    monkeypatch.setattr(render_primitives, "_draw_text", spy)
    page_width, page_height = _page_size(dpi)
    page = Image.new("RGB", (page_width, page_height), (255, 255, 255))
    render_map._draw_scale_bar(
        ImageDraw.Draw(page),
        layout,
        center_x=page_width * 0.27,
        y=render_map._mm_to_px(200.0, dpi),
        dpi=dpi,
    )

    for index in range(segments + 1):
        assert f"{segment_m * index:.0f}" in texts
    assert "m" in texts
    assert not any("." in text for text in texts)


# ---------------------------------------------------------------------------
# Printed extent follows the route
# ---------------------------------------------------------------------------


def _project(layout: render_map.BasemapLayout):
    """Same projection :func:`compose_map_image` uses for the printed page."""

    center_px = lnglat_to_pixel(
        layout.bbox.center_lng, layout.bbox.center_lat, layout.wm_zoom
    )
    ratio = layout.output_size_px / layout.source_size_px

    def project(lng: float, lat: float) -> tuple[float, float]:
        px, py = lnglat_to_pixel(lng, lat, layout.wm_zoom)
        return (
            layout.output_size_px / 2.0 + (px - center_px[0]) * ratio,
            layout.output_size_px / 2.0 + (py - center_px[1]) * ratio,
        )

    return project


def _long_thin_snapshot() -> CourseSnapshot:
    return CourseSnapshot(
        event_id=2,
        name="长条形路线",
        course_revision=1,
        controls=tuple(
            ControlPoint(
                seq=index + 1,
                lng=116.3000 + 0.0020 * index,
                lat=40.0000 + 0.00002 * (index % 2),
                code=f"A{index + 3}",
            )
            for index in range(6)
        ),
        start=(116.2985, 40.0001),
        finish=(116.3128, 39.9999),
        total_distance_m=2130.0,
    )


def _dense_snapshot() -> CourseSnapshot:
    return CourseSnapshot(
        event_id=3,
        name="密集小场地",
        course_revision=1,
        controls=tuple(
            ControlPoint(
                seq=index + 1,
                lng=116.3050 + 0.00040 * (index % 6),
                lat=40.0000 + 0.00040 * (index // 6),
                code=f"B{index + 3}",
            )
            for index in range(30)
        ),
        start=(116.3048, 39.9998),
        finish=(116.3055, 40.0005),
        total_distance_m=610.0,
    )


@pytest.mark.parametrize("legs", [0, 2, 8, 30])
def test_printed_extent_hugs_the_course_instead_of_the_zoom_tier(legs: int) -> None:
    snapshot = _snapshot(legs)
    layout = render_map.plan_basemap(snapshot, dpi=300)
    covered = printed_side_m(layout.output_size_px, layout.printed_meters_per_px)

    assert covered == pytest.approx(layout.bbox.side_m, rel=0.01)
    # A maximum-size request would have covered more ground at the same zoom.
    assert covered <= layout.source_size_px * layout.source_meters_per_px + 1e-6
    assert layout.source_size_px <= 2048
    assert layout.logical_size_px <= render_map.BASEMAP_LOGICAL_SIZE_PX

    project = _project(layout)
    margin_px = 0.01 * layout.output_size_px
    for lng, lat in snapshot.route_points:
        x, y = project(lng, lat)
        assert margin_px <= x <= layout.output_size_px - margin_px
        assert margin_px <= y <= layout.output_size_px - margin_px


def test_integer_zoom_slack_is_removed_for_a_mid_sized_course() -> None:
    layout = render_map.plan_basemap(_snapshot(4), dpi=300)
    covered = printed_side_m(layout.output_size_px, layout.printed_meters_per_px)
    full_tile = 2048 * layout.source_meters_per_px

    assert covered == pytest.approx(layout.bbox.side_m, rel=0.01)
    assert full_tile > covered * 1.3
    assert layout.source_size_px < 2048


def test_long_thin_and_dense_routes_stay_fully_visible() -> None:
    for snapshot in (_long_thin_snapshot(), _dense_snapshot()):
        layout = render_map.plan_basemap(snapshot, dpi=300)
        covered = printed_side_m(layout.output_size_px, layout.printed_meters_per_px)
        assert covered == pytest.approx(layout.bbox.side_m, rel=0.01)

        project = _project(layout)
        margin_px = 0.01 * layout.output_size_px
        for lng, lat in snapshot.route_points:
            x, y = project(lng, lat)
            assert margin_px <= x <= layout.output_size_px - margin_px, (x, y)
            assert margin_px <= y <= layout.output_size_px - margin_px, (x, y)


def test_long_thin_route_fills_the_map_width() -> None:
    snapshot = _long_thin_snapshot()
    layout = render_map.plan_basemap(snapshot, dpi=300)
    project = _project(layout)
    xs = [project(lng, lat)[0] for lng, lat in snapshot.route_points]
    ys = [project(lng, lat)[1] for lng, lat in snapshot.route_points]

    # The long axis is near the padded bbox (12% of the axis on each side),
    # while the short axis keeps a large margin because the map is square.
    assert (max(xs) - min(xs)) / layout.output_size_px > 0.75
    assert (max(ys) - min(ys)) / layout.output_size_px < 0.25


def test_player_and_staff_pages_share_one_layout_and_one_tile(
    test_settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[render_map.BasemapLayout, StaticMapImage]] = []
    original = render_geo_map.compose_map_image

    def spy(snapshot, layout, basemap, *, dpi=render_map.MAP_DPI, staff=False):
        seen.append((layout, basemap))
        return original(snapshot, layout, basemap, dpi=dpi, staff=staff)

    monkeypatch.setattr(render_geo_map, "compose_map_image", spy)
    render_map.render_artifact_package(
        _snapshot(4), test_settings, dpi=72, basemap=_basemap_image()
    )

    assert len(seen) == 2
    assert seen[0][0] == seen[1][0]
    assert seen[0][1] is seen[1][1]


def test_render_requests_a_tight_tile_and_keeps_it_for_both_maps(
    test_settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    requests: list[tuple[int, int]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        zoom = int(request.url.params["zoom"])
        logical = int(request.url.params["size"].split("*")[0])
        requests.append((zoom, logical))
        return httpx.Response(
            200, content=_png_bytes(logical * 2), headers={"content-type": "image/png"}
        )

    snapshot = _snapshot(4)
    plan = render_map.plan_basemap(snapshot, dpi=72)
    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:
        monkeypatch.setattr(
            render_geo_map,
            "AmapStaticMapClient",
            lambda key: AmapStaticMapClient(
                key, client=http_client, limiter=QpsRateLimiter(1000.0)
            ),
        )
        package = render_map.render_artifact_package(
            snapshot, replace(test_settings, amap_web_service_key="tight-key"), dpi=72
        )

    assert requests == [(plan.zoom, plan.logical_size_px)]
    assert plan.source_size_px < 2048
    meta = package.basemap_meta
    assert meta["width_px"] == meta["height_px"] == plan.logical_size_px * 2
    assert printed_side_m(plan.output_size_px, meta["meters_per_px"]) == pytest.approx(
        plan.bbox.side_m, rel=0.01
    )


def test_a_rounding_sized_deficit_does_not_drop_a_zoom(
    test_settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    requests: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        logical = int(request.url.params["size"].split("*")[0])
        requests.append(logical)
        return httpx.Response(
            200,
            content=_png_bytes(logical * 2 - 2),
            headers={"content-type": "image/png"},
        )

    snapshot = _snapshot(4)
    plan = render_map.plan_basemap(snapshot, dpi=72)
    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:
        monkeypatch.setattr(
            render_geo_map,
            "AmapStaticMapClient",
            lambda key: AmapStaticMapClient(
                key, client=http_client, limiter=QpsRateLimiter(1000.0)
            ),
        )
        package = render_map.render_artifact_package(
            snapshot, replace(test_settings, amap_web_service_key="rounding-key"),
            dpi=72,
        )

    assert requests == [plan.logical_size_px]
    assert package.basemap_meta["width_px"] == plan.logical_size_px * 2 - 2


# ---------------------------------------------------------------------------
# Leg distances
# ---------------------------------------------------------------------------


def test_leg_distances_match_the_stored_route_total() -> None:
    snapshot = _snapshot(6)
    legs = render_map.route_legs(snapshot)

    assert len(legs) == 6
    assert [leg.from_label for leg in legs] == ["起", "01", "02", "03", "04", "05"]
    assert legs[-1].to_label == "终"

    points = snapshot.route_points
    for index, leg in enumerate(legs):
        assert leg.distance_m == pytest.approx(
            haversine_m(points[index], points[index + 1])
        )

    unrounded_sum = sum(leg.distance_m for leg in legs)
    stored = replace(snapshot, total_distance_m=round(unrounded_sum, 2))
    assert sum(leg.distance_m for leg in render_map.route_legs(stored)) == pytest.approx(
        stored.total_distance_m, abs=0.01
    )


def test_short_or_hidden_segments_get_no_distance_label() -> None:
    dpi = 72
    layout = render_map.plan_basemap(_snapshot(4), dpi=dpi)
    bounds = Box(0.0, 0.0, 510.0, 510.0)
    legs = [RouteLeg(index=0, from_label="01", to_label="02", distance_m=12.0)]

    touching = [
        render_map._RouteVertex(x=100.0, y=100.0, radius_px=30.0, kind="control"),
        render_map._RouteVertex(x=130.0, y=100.0, radius_px=30.0, kind="control"),
    ]
    assert (
        render_map._place_leg_labels(
            legs,
            touching,
            layout=layout,
            staff=False,
            dpi=dpi,
            occupied=[],
            bounds=bounds,
        )
        == []
    )

    # Visible but shorter than 12 mm: still skipped.
    short = [
        render_map._RouteVertex(x=100.0, y=100.0, radius_px=30.0, kind="control"),
        render_map._RouteVertex(x=150.0, y=100.0, radius_px=30.0, kind="control"),
    ]
    assert (
        render_map._place_leg_labels(
            legs, short, layout=layout, staff=False, dpi=dpi, occupied=[], bounds=bounds
        )
        == []
    )

    long_enough = [
        render_map._RouteVertex(x=100.0, y=100.0, radius_px=30.0, kind="control"),
        render_map._RouteVertex(x=400.0, y=100.0, radius_px=30.0, kind="control"),
    ]
    placed = render_map._place_leg_labels(
        legs,
        long_enough,
        layout=layout,
        staff=False,
        dpi=dpi,
        occupied=[],
        bounds=bounds,
    )
    assert len(placed) == 1


def test_distance_labels_never_cover_an_occupied_box() -> None:
    dpi = 72
    layout = render_map.plan_basemap(_snapshot(4), dpi=dpi)
    bounds = Box(0.0, 0.0, 510.0, 510.0)
    vertices = [
        render_map._RouteVertex(x=100.0, y=100.0, radius_px=30.0, kind="control"),
        render_map._RouteVertex(x=400.0, y=100.0, radius_px=30.0, kind="control"),
    ]
    legs = [RouteLeg(index=0, from_label="01", to_label="02", distance_m=250.0)]

    first = render_map._place_leg_labels(
        legs, vertices, layout=layout, staff=False, dpi=dpi, occupied=[], bounds=bounds
    )
    assert len(first) == 1

    # The preferred candidate is taken: the label moves to another one.
    blocker = first[0].box
    placed = render_map._place_leg_labels(
        legs,
        vertices,
        layout=layout,
        staff=False,
        dpi=dpi,
        occupied=[blocker],
        bounds=bounds,
    )

    assert len(placed) == 1
    assert placed[0].box != blocker
    assert not boxes_overlap(placed[0].box, blocker)
    assert box_within(bounds, placed[0].box)

    # Blocking every candidate leaves the leg without an on-map label.
    everywhere = [Box(-1000.0, -1000.0, 2000.0, 2000.0)]
    assert (
        render_map._place_leg_labels(
            legs,
            vertices,
            layout=layout,
            staff=False,
            dpi=dpi,
            occupied=everywhere,
            bounds=bounds,
        )
        == []
    )


# ---------------------------------------------------------------------------
# Paper-centimetre leg distances
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("dpi", [72, 300])
def test_paper_distance_cm_follows_the_printed_scale(dpi: int) -> None:
    snapshot = _snapshot(6)
    layout = render_map.plan_basemap(snapshot, dpi=dpi)

    for leg in render_map.route_legs(snapshot):
        paper_cm = render_map.paper_distance_cm(leg.distance_m, layout)
        # 1:N means one printed centimetre covers N / 100 ground metres.
        assert paper_cm == pytest.approx(
            leg.distance_m * 100.0 / layout.scale_denominator, rel=0.005
        )
        assert paper_cm > 0

    # Twice the ground distance is twice the paper length at a fixed layout.
    assert render_map.paper_distance_cm(250.0, layout) == pytest.approx(
        2.5 * render_map.paper_distance_cm(100.0, layout)
    )


def test_paper_distance_cm_is_independent_of_the_render_dpi() -> None:
    snapshot = _snapshot(6)
    low = render_map.plan_basemap(snapshot, dpi=72)
    high = render_map.plan_basemap(snapshot, dpi=300)

    for leg in render_map.route_legs(snapshot):
        assert render_map.paper_distance_cm(leg.distance_m, low) == pytest.approx(
            render_map.paper_distance_cm(leg.distance_m, high), rel=1e-3
        )


def test_paper_centimetres_match_the_drawn_route_pixels() -> None:
    dpi = 300
    snapshot = _snapshot(6)
    layout = render_map.plan_basemap(snapshot, dpi=dpi)
    center_px = lnglat_to_pixel(
        layout.bbox.center_lng, layout.bbox.center_lat, layout.wm_zoom
    )
    ratio = layout.output_size_px / layout.source_size_px

    def project(lng: float, lat: float) -> tuple[float, float]:
        px, py = lnglat_to_pixel(lng, lat, layout.wm_zoom)
        return ((px - center_px[0]) * ratio, (py - center_px[1]) * ratio)

    vertices = render_map._route_vertices(snapshot, project, dpi)
    for leg, first, second in zip(
        render_map.route_legs(snapshot), vertices, vertices[1:]
    ):
        drawn_cm = math.dist((first.x, first.y), (second.x, second.y)) * 25.4 / dpi / 10.0
        # The label equals what a ruler measures between the printed vertices;
        # Web-Mercator vs haversine differ by far less than 0.5%.
        assert render_map.paper_distance_cm(leg.distance_m, layout) == pytest.approx(
            drawn_cm, rel=0.005
        )


# ---------------------------------------------------------------------------
# Player leg table
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("legs", [0, 2, 29, 30, 31])
def test_leg_table_covers_every_boundary_without_leaving_the_page(legs: int) -> None:
    dpi = 72
    snapshot = _snapshot(legs)
    layout = render_map.plan_basemap(snapshot, dpi=dpi)
    page_width, page_height = _page_size(dpi)
    page = Image.new("RGB", (page_width, page_height), (255, 255, 255))
    draw = ImageDraw.Draw(page)

    boxes = render_map._draw_leg_table(
        draw,
        render_map.route_legs(snapshot),
        layout=layout,
        top_px=_table_top_px(layout, dpi),
        page_width_px=page_width,
        dpi=dpi,
    )

    assert len(boxes) == legs  # 0 legs draws no table at all
    page_box = Box(0.0, 0.0, float(page_width), float(page_height))
    for box in boxes:
        assert box_within(page_box, box)
    for index, first in enumerate(boxes):
        for second in boxes[index + 1 :]:
            assert not boxes_overlap(first, second)


@pytest.mark.parametrize("legs", [0, 31])
def test_player_map_draws_the_leg_table_only_when_there_are_legs(
    legs: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    snapshot = _snapshot(legs)
    layout = render_map.plan_basemap(snapshot, dpi=72)
    texts: list[str] = []
    original = render_geo_map._draw_text

    def spy(draw, text, font, xy, **kwargs):
        texts.append(text)
        return original(draw, text, font, xy, **kwargs)

    monkeypatch.setattr(render_geo_map, "_draw_text", spy)
    monkeypatch.setattr(render_primitives, "_draw_text", spy)
    render_map.compose_map_image(snapshot, layout, _basemap_image(), dpi=72, staff=False)

    cells = [text for text in texts if "→" in text]
    assert len(cells) == legs
    assert any("分段纸面距离" in text for text in texts) is (legs > 0)


def test_player_map_reports_paper_centimetres_while_staff_keeps_metres(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dpi = 72
    snapshot = _snapshot(4)
    layout = render_map.plan_basemap(snapshot, dpi=dpi)
    legs = render_map.route_legs(snapshot)
    expected_cm = [
        f"{leg.distance_m / layout.printed_meters_per_px * 25.4 / dpi / 10.0:.1f}cm"
        for leg in legs
    ]

    player_texts = _composed_texts(monkeypatch, snapshot, layout, dpi=dpi, staff=False)
    staff_texts = _composed_texts(monkeypatch, snapshot, layout, dpi=dpi, staff=True)

    cells = [text for text in player_texts if "→" in text]
    assert len(cells) == len(legs)
    for leg, expected in zip(legs, expected_cm):
        assert f"{leg.from_label}→{leg.to_label}  {expected}" in cells
    assert "分段纸面距离（单位：厘米）" in player_texts
    # One decimal place, as confirmed by the owner.
    assert all(
        re.fullmatch(r"\d+\.\dcm", text.rsplit("  ", 1)[-1]) for text in cells
    )
    # On-map labels use the same unit as the table.
    assert any(re.fullmatch(r"\d+\.\dcm", text) for text in player_texts)

    # The staff map keeps real metres, its code table and no player leg table.
    assert not any("→" in text for text in staff_texts)
    assert not any(text.endswith("cm") for text in staff_texts)
    staff_labels = [text for text in staff_texts if re.fullmatch(r"\d+m", text)]
    assert staff_labels
    assert set(staff_labels) <= {f"{leg.distance_m:.0f}m" for leg in legs}
    assert render_map._format_leg_distance(169.4, layout, staff=True) == "169m"


def test_player_map_never_shows_staff_codes_and_staff_keeps_the_code_table(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    snapshot = _snapshot(4)
    layout = render_map.plan_basemap(snapshot, dpi=72)
    codes = {control.code for control in snapshot.controls}
    texts: list[str] = []
    original = render_geo_map._draw_text

    def spy(draw, text, font, xy, **kwargs):
        texts.append(text)
        return original(draw, text, font, xy, **kwargs)

    monkeypatch.setattr(render_geo_map, "_draw_text", spy)
    monkeypatch.setattr(render_primitives, "_draw_text", spy)
    basemap = _basemap_image()

    render_map.compose_map_image(snapshot, layout, basemap, dpi=72, staff=False)
    player_texts = list(texts)
    texts.clear()
    render_map.compose_map_image(snapshot, layout, basemap, dpi=72, staff=True)
    staff_texts = list(texts)

    assert codes
    assert not codes & set(player_texts)
    assert codes <= set(staff_texts)
    assert render_map.STAFF_BANNER not in player_texts
    assert render_map.STAFF_BANNER in staff_texts
    # Staff keeps the 2 x 15 code table and gets no player leg table.
    assert f"01  {snapshot.controls[0].code}" in staff_texts
    assert not any("分段纸面距离" in text for text in staff_texts)
    assert any("→" in text for text in player_texts)


# ---------------------------------------------------------------------------
# North arrow pad and attribution band
# ---------------------------------------------------------------------------


def test_north_arrow_pad_moves_to_a_free_corner_and_stays_off_the_attribution_band() -> None:
    dpi = 72
    map_left, map_top, map_size = 0.0, 0.0, 510.0
    bounds = Box(map_left, map_top, map_left + map_size, map_top + map_size)
    band_px = render_map._mm_to_px(render_map.ATTRIBUTION_BAND_MM, dpi)
    attribution = Box(map_left, map_top + map_size - band_px, map_left + map_size, map_top + map_size)

    def choose(occupied: list[Box]) -> str:
        return render_map._choose_north_arrow_corner(
            occupied,
            dpi=dpi,
            map_left=map_left,
            map_top=map_top,
            map_size=map_size,
            bounds=bounds,
            reserved=[attribution],
        )

    assert choose([]) == "top-right"

    top_right = render_map._north_arrow_pad_box(
        dpi=dpi, map_left=map_left, map_top=map_top, map_size=map_size, corner="top-right"
    )
    assert choose([top_right]) == "top-left"

    top_left = render_map._north_arrow_pad_box(
        dpi=dpi, map_left=map_left, map_top=map_top, map_size=map_size, corner="top-left"
    )
    assert choose([top_right, top_left]) in ("bottom-right", "bottom-left")

    for corner in render_map.NORTH_ARROW_CORNERS:
        box = render_map._north_arrow_pad_box(
            dpi=dpi, map_left=map_left, map_top=map_top, map_size=map_size, corner=corner
        )
        assert box_within(bounds, box)
        assert not boxes_overlap(box, attribution)


def test_grid_stays_inside_the_map_and_leaves_the_attribution_band_untouched() -> None:
    dpi = 72
    snapshot = _snapshot(4)
    layout = render_map.plan_basemap(snapshot, dpi=dpi)
    solid = StaticMapImage(
        image=Image.new("RGB", (256, 256), BASEMAP_RGB), zoom=16, scale=2, wm_zoom=18
    )
    page = render_map.compose_map_image(snapshot, layout, solid, dpi=dpi, staff=False)

    page_width, _ = _page_size(dpi)
    map_left = int((page_width - layout.output_size_px) / 2.0)
    map_top = render_map._mm_to_px(render_map.MAP_TOP_MM, dpi)
    band_px = render_map._mm_to_px(render_map.ATTRIBUTION_BAND_MM, dpi)
    map_size = layout.output_size_px

    # The grid really is drawn above the band ...
    top_row = map_top + 3
    assert any(
        page.getpixel((x, top_row)) != BASEMAP_RGB
        for x in range(map_left, map_left + map_size)
    )
    # ... and never touches the AMap logo / 审图号 band at the bottom.
    for y in range(map_top + map_size - band_px, map_top + map_size):
        for x in range(map_left, map_left + map_size):
            assert page.getpixel((x, y)) == BASEMAP_RGB


# ---------------------------------------------------------------------------
# Artifact package
# ---------------------------------------------------------------------------


def test_artifact_package_keeps_the_three_artifacts_and_five_file_names(
    test_settings,
) -> None:
    package = render_map.render_artifact_package(
        _snapshot(4), test_settings, dpi=72, basemap=_basemap_image()
    )

    assert set(package.files) == EXPECTED_ARTIFACTS
    assert package.files["map_player.png"] != package.files["map_staff.png"]
