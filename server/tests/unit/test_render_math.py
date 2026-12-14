"""Projection, square bbox, zoom selection, scale bar, grid and label geometry."""

from __future__ import annotations

import math

import pytest

from app.domain.render_math import (
    GRID_SPACING_CANDIDATES_M,
    Box,
    NoZoomCoversBbox,
    box_within,
    boxes_overlap,
    choose_basemap_request,
    choose_grid_spacing_m,
    choose_scale_bar,
    choose_scale_bar_segments,
    choose_zoom,
    circles_overlap,
    clip_segment_between_circles,
    compute_bbox,
    coverage_m,
    grid_line_positions_px,
    grid_spacing_px,
    lnglat_to_pixel,
    lnglat_to_web_mercator,
    meters_per_pixel,
    output_meters_per_pixel,
    pixel_to_lnglat,
    print_pixels,
    printed_side_m,
    scale_denominator,
    segment_label_candidates,
    web_mercator_to_lnglat,
    wm_zoom,
)

CENTER = (114.305390, 30.593100)


def course_square(span_m: float, center: tuple[float, float] = CENTER) -> list[tuple[float, float]]:
    """Four corners of a ground-metre square centred on ``center``."""

    center_x, center_y = lnglat_to_web_mercator(*center)
    half = span_m / (2.0 * math.cos(math.radians(center[1])))
    return [
        web_mercator_to_lnglat(center_x - half, center_y - half),
        web_mercator_to_lnglat(center_x + half, center_y - half),
        web_mercator_to_lnglat(center_x + half, center_y + half),
        web_mercator_to_lnglat(center_x - half, center_y + half),
    ]


def test_amap_double_scale_zoom_mapping_and_cap() -> None:
    assert [wm_zoom(z, 1) for z in (1, 10, 17)] == [2, 11, 18]
    assert [wm_zoom(z, 2) for z in (1, 10, 16, 17)] == [3, 12, 18, 18]

    with pytest.raises(ValueError):
        wm_zoom(0, 2)
    with pytest.raises(ValueError):
        wm_zoom(18, 2)
    with pytest.raises(ValueError):
        wm_zoom(10, 3)


def test_metres_per_pixel_matches_the_reference_resolution() -> None:
    assert meters_per_pixel(0.0, 0) == pytest.approx(156_543.03392)
    assert meters_per_pixel(0.0, 18) == pytest.approx(156_543.03392 / 2**18)
    assert meters_per_pixel(60.0, 0) == pytest.approx(156_543.03392 * 0.5)
    assert meters_per_pixel(30.0, 15) == pytest.approx(
        156_543.03392 * math.cos(math.radians(30.0)) / 2**15
    )


def test_lnglat_pixel_round_trip_is_exact_within_tolerance() -> None:
    assert lnglat_to_pixel(0.0, 0.0, 0) == pytest.approx((128.0, 128.0))

    for lng, lat in (CENTER, (116.397450, 39.909230), (-73.985700, 40.748400)):
        pixel = lnglat_to_pixel(lng, lat, 17)
        back = pixel_to_lnglat(*pixel, 17)
        assert back[0] == pytest.approx(lng, abs=1e-9)
        assert back[1] == pytest.approx(lat, abs=1e-9)


def test_bbox_pads_twelve_percent_per_side_and_stays_square() -> None:
    bbox = compute_bbox(course_square(1000.0))

    # 1000 m extent + 12% on both sides -> 1240 m ground side.
    assert bbox.side_m == pytest.approx(1240.0, abs=0.5)
    assert bbox.width_m == bbox.side_m

    corners = [
        (bbox.min_lng, bbox.min_lat),
        (bbox.max_lng, bbox.min_lat),
        (bbox.max_lng, bbox.max_lat),
        (bbox.min_lng, bbox.max_lat),
    ]
    projected = [lnglat_to_web_mercator(*corner) for corner in corners]
    xs = [x for x, _ in projected]
    ys = [y for _, y in projected]
    assert (max(xs) - min(xs)) == pytest.approx(max(ys) - min(ys), rel=1e-9)


def test_bbox_enforces_the_fifteen_metre_minimum_only_when_needed() -> None:
    tiny = compute_bbox([CENTER])
    assert tiny.side_m == pytest.approx(150.0, abs=0.01)

    # Minimum coverage is defined on the ground, not in mercator metres; at
    # latitude 60 a mercator-square would otherwise under-cover by half.
    polar = compute_bbox([(18.0, 60.0)])
    assert polar.side_m == pytest.approx(150.0, abs=0.01)

    wide = compute_bbox([(114.30, 30.59), (114.31, 30.59)])
    assert wide.side_m > 150.0


def test_bbox_requires_points_and_non_negative_padding() -> None:
    with pytest.raises(ValueError):
        compute_bbox([])
    with pytest.raises(ValueError):
        compute_bbox([CENTER], padding_ratio=-0.1)
    with pytest.raises(ValueError):
        compute_bbox([CENTER], min_side_m=-1)


def test_zoom_selection_covers_the_bbox_at_the_highest_possible_level() -> None:
    for span_m in (150.0, 400.0, 4000.0):
        bbox = compute_bbox(course_square(span_m))
        choice = choose_zoom(bbox, 1024, scale=2, max_zoom=16)
        assert coverage_m(1024, choice.meters_per_pixel) >= bbox.side_m
        assert choice.scale == 2
        assert choice.wm_zoom == min(choice.zoom + 2, 18)

        if choice.zoom < 16:
            next_level = wm_zoom(choice.zoom + 1, 2)
            next_coverage = coverage_m(
                1024, meters_per_pixel(bbox.center_lat, next_level)
            )
            assert next_coverage < bbox.side_m

    # With a smaller viewport the 400 m course must drop one zoom below 150 m.
    small = compute_bbox(course_square(150.0))
    medium = compute_bbox(course_square(400.0))
    assert choose_zoom(small, 512).zoom == 16
    assert choose_zoom(medium, 512).zoom == 15
    assert choose_zoom(medium, 512).zoom < choose_zoom(small, 512).zoom


def test_uncoverable_bbox_is_reported_instead_of_silently_clipped() -> None:
    bbox = compute_bbox([(116.0, 40.0), (116.05, 40.0)])

    with pytest.raises(NoZoomCoversBbox, match="best coverage"):
        choose_zoom(bbox, 2048, min_zoom=16, max_zoom=16)

    # The same bbox is coverable when the caller allows lower zoom levels.
    choice = choose_zoom(bbox, 2048, min_zoom=1)
    assert choice.zoom == 13
    assert coverage_m(2048, choice.meters_per_pixel) >= bbox.side_m


def test_zoom_choices_are_monotonic_in_course_size() -> None:
    zoom_for = {
        span: choose_zoom(compute_bbox(course_square(span)), 1024).zoom
        for span in (150.0, 400.0, 4000.0)
    }
    assert zoom_for[150.0] >= zoom_for[400.0] >= zoom_for[4000.0]


# ---------------------------------------------------------------------------
# Tight static-map request
# ---------------------------------------------------------------------------


def test_basemap_request_keeps_the_highest_zoom_and_shrinks_the_tile() -> None:
    for span_m in (150.0, 400.0, 1000.0, 4000.0):
        bbox = compute_bbox(course_square(span_m))
        request = choose_basemap_request(bbox)
        full_tile_choice = choose_zoom(bbox, 2048, scale=2, max_zoom=16)

        assert request.zoom == full_tile_choice.zoom
        assert request.scale == 2
        assert request.wm_zoom == min(request.zoom + 2, 18)
        assert 1 <= request.logical_size_px <= 1024
        assert request.pixels <= 2048

        covered = coverage_m(request.pixels, request.meters_per_pixel)
        assert covered >= bbox.side_m
        # Tight: at most one logical pixel column of extra ground on a side.
        assert covered - bbox.side_m <= request.scale * request.meters_per_pixel + 1e-9


def test_basemap_request_removes_the_integer_zoom_slack() -> None:
    bbox = compute_bbox(course_square(1000.0))  # 1240 m ground side
    request = choose_basemap_request(bbox)

    covered = coverage_m(request.pixels, request.meters_per_pixel)
    full_tile = coverage_m(2048, request.meters_per_pixel)
    assert covered == pytest.approx(bbox.side_m, rel=0.005)
    # The old maximum-size request would have covered far more ground.
    assert full_tile > covered * 1.3
    assert request.pixels < 2048


def test_basemap_request_follows_long_thin_and_clustered_courses() -> None:
    thin = compute_bbox([(114.300, 30.590), (114.308, 30.5901)])
    thin_request = choose_basemap_request(thin)
    thin_covered = coverage_m(thin_request.pixels, thin_request.meters_per_pixel)
    # The long axis is what drives the square extent.
    assert thin_covered == pytest.approx(thin.side_m, rel=0.005)

    clustered = compute_bbox(
        [(114.305 + 1e-5 * index, 30.593 + 1e-5 * (index % 4)) for index in range(30)]
    )
    clustered_request = choose_basemap_request(clustered)
    assert clustered.side_m == pytest.approx(150.0, abs=0.01)
    assert coverage_m(clustered_request.pixels, clustered_request.meters_per_pixel) >= 150.0
    assert clustered_request.pixels < 1024


def test_basemap_request_rejects_invalid_limits_and_uncoverable_courses() -> None:
    bbox = compute_bbox(course_square(1000.0))
    for invalid in (0, -4):
        with pytest.raises(ValueError):
            choose_basemap_request(bbox, max_logical_size_px=invalid)
    with pytest.raises(ValueError):
        choose_basemap_request(bbox, max_logical_size_px=True)
    with pytest.raises(ValueError):
        choose_basemap_request(bbox, scale=3)
    with pytest.raises(ValueError):
        choose_basemap_request(bbox, min_zoom=17, max_zoom=16)

    huge = compute_bbox([(116.0, 40.0), (116.05, 40.0)])
    with pytest.raises(NoZoomCoversBbox, match="best coverage"):
        choose_basemap_request(huge, min_zoom=16, max_zoom=16)
    # Allowing lower zoom levels covers the same course again.
    assert choose_basemap_request(huge).zoom < 16


def test_scale_denominator_rounds_to_an_integer() -> None:
    assert scale_denominator(0.5, dpi=300) == 5906
    assert scale_denominator(meters_per_pixel(0.0, 0), dpi=300) == int(
        round(156_543.03392 * 300 / 0.0254)
    )
    with pytest.raises(ValueError):
        scale_denominator(0.0)
    with pytest.raises(ValueError):
        scale_denominator(0.5, dpi=0)


def test_print_scale_accounts_for_output_upscaling() -> None:
    assert print_pixels(180.0, 300) == 2126
    with pytest.raises(ValueError):
        print_pixels(0.0)
    with pytest.raises(ValueError):
        print_pixels(180.0, dpi=0)

    # A 1024 px static tile at 1 m/px covers 1024 m; resampled to the 2126 px
    # print area it becomes ~0.482 m per printed pixel.
    printed_mpp = output_meters_per_pixel(1.0, 1024, 2126)
    assert printed_mpp == pytest.approx(1024 / 2126)
    assert scale_denominator(printed_mpp, dpi=300) == 5689
    assert coverage_m(2126, printed_mpp) == pytest.approx(1024.0)

    with pytest.raises(ValueError):
        output_meters_per_pixel(0.0, 1024, 2126)
    with pytest.raises(ValueError):
        output_meters_per_pixel(1.0, 0, 2126)


def test_scale_bar_targets_one_fifth_of_the_map_width() -> None:
    exact = choose_scale_bar(1000, 1.0)
    assert exact.length_m == 200.0
    assert exact.length_px == pytest.approx(200.0)

    rounded = choose_scale_bar(3000, 1.0)  # target 600 m -> 500 m wins over 1000 m
    assert rounded.length_m == 500.0
    assert rounded.length_px == pytest.approx(500.0)

    small_map = choose_scale_bar(1000, 0.517)  # target ~103 m -> 100 m
    assert small_map.length_m == 100.0
    assert small_map.length_px == pytest.approx(100.0 / 0.517)


def test_segment_clipping_ends_on_both_circles() -> None:
    start, end = clip_segment_between_circles((0.0, 0.0), (100.0, 0.0), 10.0, 10.0)  # type: ignore[misc]
    assert start == pytest.approx((10.0, 0.0))
    assert end == pytest.approx((90.0, 0.0))

    diagonal_start, diagonal_end = clip_segment_between_circles(
        (0.0, 0.0), (30.0, 40.0), 5.0, 10.0
    )  # type: ignore[misc]
    assert math.dist(diagonal_start, (0.0, 0.0)) == pytest.approx(5.0)
    assert math.dist(diagonal_end, (30.0, 40.0)) == pytest.approx(10.0)
    assert diagonal_start == pytest.approx((3.0, 4.0))
    assert diagonal_end == pytest.approx((24.0, 32.0))


def test_overlapping_or_touching_circles_have_no_visible_segment() -> None:
    assert clip_segment_between_circles((0.0, 0.0), (15.0, 0.0), 10.0, 10.0) is None
    assert clip_segment_between_circles((0.0, 0.0), (20.0, 0.0), 10.0, 10.0) is None
    assert clip_segment_between_circles((5.0, 5.0), (5.0, 5.0), 10.0, 10.0) is None

    assert circles_overlap((0.0, 0.0), (19.9, 0.0), 10.0, 10.0)
    assert not circles_overlap((0.0, 0.0), (20.0, 0.0), 10.0, 10.0)
    assert not circles_overlap((0.0, 0.0), (25.0, 0.0), 10.0, 10.0)


# ---------------------------------------------------------------------------
# Printed north-reference grid
# ---------------------------------------------------------------------------


def test_grid_spacing_targets_eight_cells_over_the_printed_side() -> None:
    assert choose_grid_spacing_m(800.0) == 100.0  # exactly 8 cells
    assert choose_grid_spacing_m(150.0) == 25.0  # 6 cells beats 3 cells
    assert choose_grid_spacing_m(40_000.0) == 5000.0  # exactly 8 cells

    for side_m in (150.0, 400.0, 936.85, 2_400.0, 18_000.0):
        chosen = choose_grid_spacing_m(side_m)
        assert chosen in GRID_SPACING_CANDIDATES_M
        best = min(abs(side_m / spacing - 8) for spacing in GRID_SPACING_CANDIDATES_M)
        assert abs(side_m / chosen - 8) == pytest.approx(best, abs=1e-9)


def test_equally_close_grid_spacings_prefer_the_larger_one() -> None:
    # side / 100 = 10.67 cells and side / 200 = 5.33 cells: both 2.67 away.
    side_m = 16.0 / (1 / 100.0 + 1 / 200.0)
    assert choose_grid_spacing_m(side_m) == 200.0


def test_grid_spacing_rejects_illegal_non_positive_and_non_finite_input() -> None:
    for invalid in (0, -100.0, math.inf, -math.inf, math.nan, "800", None, True):
        with pytest.raises(ValueError):
            choose_grid_spacing_m(invalid)  # type: ignore[arg-type]

    with pytest.raises(ValueError):
        choose_grid_spacing_m(800.0, target_cells=0)
    with pytest.raises(ValueError):
        choose_grid_spacing_m(800.0, candidates=())


def test_printed_side_and_grid_spacing_px_stay_consistent() -> None:
    side_m = printed_side_m(2126, 0.4817)
    assert side_m == pytest.approx(2126 * 0.4817)

    spacing_m = choose_grid_spacing_m(side_m)
    spacing_px = grid_spacing_px(spacing_m, 0.4817)
    assert spacing_px * 0.4817 == pytest.approx(spacing_m)

    for invalid in (0.0, -1.0, math.nan, math.inf):
        with pytest.raises(ValueError):
            printed_side_m(2126, invalid)
        with pytest.raises(ValueError):
            grid_spacing_px(spacing_m, invalid)


def test_grid_lines_are_computed_from_the_centre_then_rounded() -> None:
    assert grid_line_positions_px(1000.0, 100.0) == (0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000)

    size_px, spacing_px = 510.0, 54.437777151565655
    positions = grid_line_positions_px(size_px, spacing_px)
    # Every line is round(centre + k * spacing), never an accumulated sum.
    center = size_px / 2.0
    expected = [
        int(round(center + step * spacing_px))
        for step in range(-4, 5)
    ]
    assert list(positions) == expected
    assert positions == tuple(sorted(positions))
    assert all(0 <= position <= size_px for position in positions)
    # Symmetric about the map centre, so the grid is not skewed to one side.
    assert positions[0] + positions[-1] == pytest.approx(size_px, abs=1.0)


# ---------------------------------------------------------------------------
# Scale bar subdivision and label collision geometry
# ---------------------------------------------------------------------------


def test_scale_bar_segments_keep_integer_ticks() -> None:
    assert choose_scale_bar_segments(25.0) == (5, 5.0)
    assert choose_scale_bar_segments(250.0) == (5, 50.0)
    assert choose_scale_bar_segments(100.0) == (5, 20.0)
    assert choose_scale_bar_segments(10.0) == (5, 2.0)
    assert choose_scale_bar_segments(1000.0) == (5, 200.0)

    # No choice divides evenly: fall back to the last choice without crashing.
    assert choose_scale_bar_segments(12.5) == (2, 6.25)

    for invalid in (0.0, -25.0, math.nan, math.inf):
        with pytest.raises(ValueError):
            choose_scale_bar_segments(invalid)


def test_boxes_overlap_only_when_they_share_area() -> None:
    box = Box(0.0, 0.0, 10.0, 10.0)
    assert boxes_overlap(box, Box(5.0, 5.0, 15.0, 15.0))
    assert not boxes_overlap(box, Box(10.0, 0.0, 20.0, 10.0))  # touching edges
    assert not boxes_overlap(box, Box(11.0, 11.0, 20.0, 20.0))

    assert box_within(Box(0.0, 0.0, 100.0, 100.0), box)
    assert not box_within(Box(0.0, 0.0, 5.0, 100.0), box)


def test_segment_label_candidates_follow_the_documented_order() -> None:
    candidates = segment_label_candidates((0.0, 0.0), (100.0, 0.0), 10.0)

    assert len(candidates) == 6
    assert candidates[0] == pytest.approx((50.0, 10.0))
    assert candidates[1] == pytest.approx((50.0, -10.0))
    assert candidates[2] == pytest.approx((40.0, 10.0))
    assert candidates[3] == pytest.approx((40.0, -10.0))
    assert candidates[4] == pytest.approx((60.0, 10.0))
    assert candidates[5] == pytest.approx((60.0, -10.0))

    assert segment_label_candidates((5.0, 5.0), (5.0, 5.0), 10.0) == []
    for invalid in (-1.0, math.nan, math.inf):
        with pytest.raises(ValueError):
            segment_label_candidates((0.0, 0.0), (100.0, 0.0), invalid)
