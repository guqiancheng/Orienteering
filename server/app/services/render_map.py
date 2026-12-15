"""High-resolution player/staff map composition facade (TECH_PLAN section 4.2, task M2-2).

The implementation is split by mode while this module keeps the public and
legacy exports unchanged:

- :mod:`app.services.render_primitives`: shared models, constants, typography
  and route/control overlay drawing.
- :mod:`app.services.render_geo_map`: ONLINE AMap basemap composition.
- :mod:`app.services.render_image_map`: IMAGE picture composition.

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
from app.services.render_geo_map import (
    ATTRIBUTION_BAND_MM,
    BASEMAP_FETCH_ATTEMPTS,
    BASEMAP_LOGICAL_SIZE_PX,
    BASEMAP_MAX_ZOOM,
    BASEMAP_SCALE,
    GRID_LINE_WIDTH_MM,
    GRID_RGBA,
    MIN_COVERAGE_RATIO,
    NORTH_ARROW_CORNERS,
    NORTH_ARROW_INSET_MM,
    NORTH_ARROW_SIZE_MM,
    NORTH_PAD_ALPHA,
    NORTH_PAD_MARGIN_MM,
    NORTH_PAD_RADIUS_MM,
    SCALE_BAR_HEIGHT_MM,
    SCALE_TICK_TEXT_MM,
    BasemapLayout,
    ReferenceGrid,
    _PlacedLabel,
    _choose_north_arrow_corner,
    _composite_rgba,
    _covers_bbox,
    _draw_leg_labels,
    _draw_leg_table,
    _draw_north_arrow,
    _draw_reference_grid,
    _draw_scale_bar,
    _format_leg_distance,
    _layout_for_actual_size,
    _north_arrow_pad_box,
    _place_leg_labels,
    _plan_with_max_pixels,
    _route_vertices,
    compose_map_image,
    paper_distance_cm,
    plan_basemap,
    reference_grid,
    render_artifact_package as _render_geo_artifact_package,
)
from app.services.render_image_map import (
    IMAGE_MAP_MODES,
    ImagePageLayout,
    MissingImageMarkers,
    _ImageLabel,
    _draw_image_leg_labels,
    _draw_image_leg_table,
    _draw_image_staff_table,
    _format_image_leg_distance,
    _image_label_font_px,
    _image_leg_anchors,
    _image_vertices,
    _place_image_leg_labels,
    compose_image_map,
    image_missing_markers,
    image_paper_length_cm,
    plan_image_layout,
    render_image_artifact_package,
)
from app.services.render_primitives import (
    A4_HEIGHT_MM,
    A4_WIDTH_MM,
    CODE_HEIGHT_MM,
    CONTROL_CIRCLE_DIAMETER_MM,
    DEFAULT_LABEL_FONT_SIZE_PT,
    FINISH_INNER_DIAMETER_MM,
    FINISH_OUTER_DIAMETER_MM,
    HALO_WIDTH_MM,
    INK_RGB,
    LABEL_BACKDROP_PAD_MM,
    LABEL_BACKDROP_RADIUS_MM,
    LABEL_FONT_SIZE_MAX_PT,
    LABEL_FONT_SIZE_MIN_PT,
    LABEL_STROKE_MAX_PX,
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
    MAX_IMAGE_CONTROLS,
    MAX_IMAGE_SURVEY_POINTS,
    MIN_LEG_LABEL_LENGTH_MM,
    MM_PER_INCH,
    NUMBER_HEIGHT_MM,
    OVERPRINT_RGB,
    STAFF_BANNER,
    STAFF_TABLE_COLUMNS,
    STAFF_TABLE_ROWS,
    START_TRIANGLE_SIDE_MM,
    TABLE_TEXT_HEIGHT_MM,
    TEXT_HEIGHT_MM,
    TITLE_HEIGHT_MM,
    _LABEL_DEFAULT_COLOR,
    _LABEL_DEFAULT_STROKE,
    ArtifactPackage,
    ControlPoint,
    CourseSnapshot,
    ImageMarkerPoint,
    LegLabelStyle,
    RouteLeg,
    _RouteVertex,
    _clamped_style_number,
    _draw_controls,
    _draw_route,
    _draw_staff_table,
    _draw_text,
    _ellipsize,
    _font,
    _halo_offsets,
    _halo_px,
    _mm_to_px,
    _outside_direction,
    _style_color,
    _text_box,
    _text_font_path,
    _to_pdf,
    _to_png,
    _vertex_labels,
    _vertex_radius_px,
    route_legs,
)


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
    return _render_geo_artifact_package(
        snapshot,
        settings,
        dpi=dpi,
        map_size_mm=map_size_mm,
        basemap=basemap,
        _amap_client_cls=AmapStaticMapClient,
    )
