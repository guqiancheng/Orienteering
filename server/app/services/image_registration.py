"""IMAGE-mode pixel-plane registration (v2 P6, Gate G24).

Control points are checkpoints that carry both a normalised image marker
(``image_x``/``image_y`` in 0..1) and GCJ-02 coordinates:

* normalised markers are multiplied by ``(BaseImage.width_px, height_px)`` to
  obtain the *real* pixel plane (a 2000x1000 picture is not square);
* GCJ-02 coordinates (track vertices converted through ``wgs84_to_gcj02`` too)
  are projected onto a local orthogonal metric plane ``(E, N)`` around the mean
  control origin.

The fitted 2x3 matrix maps local metric ``(E, N)`` to image pixel ``(px, py)``
so the Web/App canvases can overlay tracks directly on the picture. Image pixel
``y`` grows downward (south) while local metric ``N`` grows northward, so a
north-up picture needs an orientation-reversing (reflected) similarity whose
matrix has a negative determinant:

* fewer than 3 usable non-collinear pairs -> ``DEGRADED`` (no matrix, no overlay);
* exactly 3 non-collinear pairs -> 4-parameter similarity plus metric RMS; both
  orientation-preserving and reflected candidates are fitted and the lower RMS
  wins, so north-up (pixel y down) maps are registered correctly;
* 4+ pairs -> 6-parameter affine with rank / condition-number / coverage checks.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from app.domain.geo import EARTH_RADIUS_M, wgs84_to_gcj02
from app.schemas import ImageRegistrationResult, RegistrationMode

MIN_CONTROL_POINTS = 3
#: Relative sine (|cross| / (|a| |b|)) below which three points are collinear.
COLLINEAR_SINE_EPS = 1e-6
#: Maximum accepted condition number of the affine design matrix.
AFFINE_MAX_CONDITION_NUMBER = 1e6
#: Minimum accepted intersection/track bounding-box area ratio for affine fits.
AFFINE_MIN_COVERAGE_RATIO = 0.05

#: Extent tuple ``(min_east, min_north, max_east, max_north)`` in metres.
MetricExtent = tuple[float, float, float, float]


@dataclass(frozen=True)
class RegistrationControl:
    """One calibrated control point: normalised image marker + GCJ-02 position."""

    image_x: float
    image_y: float
    lng_gcj02: float
    lat_gcj02: float


@dataclass(frozen=True)
class ProjectionOrigin:
    """Local equirectangular metric projection anchor (mean control position)."""

    lng_gcj02: float
    lat_gcj02: float
    cos_lat: float


def choose_origin(controls: Sequence[RegistrationControl]) -> ProjectionOrigin | None:
    """Mean GCJ-02 control position used as the local ``(E, N)`` origin."""

    if not controls:
        return None
    count = len(controls)
    lng = sum(control.lng_gcj02 for control in controls) / count
    lat = sum(control.lat_gcj02 for control in controls) / count
    return ProjectionOrigin(lng_gcj02=lng, lat_gcj02=lat, cos_lat=math.cos(math.radians(lat)))


def gcj02_to_metric(lng: float, lat: float, origin: ProjectionOrigin) -> tuple[float, float]:
    """Project GCJ-02 to local east/north metres around ``origin``."""

    east = math.radians(lng - origin.lng_gcj02) * origin.cos_lat * EARTH_RADIUS_M
    north = math.radians(lat - origin.lat_gcj02) * EARTH_RADIUS_M
    return (east, north)


def wgs84_to_metric(
    lng_wgs84: float, lat_wgs84: float, origin: ProjectionOrigin
) -> tuple[float, float]:
    """Convert WGS-84 to GCJ-02 then project onto the local metric plane."""

    lng_gcj02, lat_gcj02 = wgs84_to_gcj02(lng_wgs84, lat_wgs84)
    return gcj02_to_metric(lng_gcj02, lat_gcj02, origin)


def extend_extent(extent: MetricExtent | None, east: float, north: float) -> MetricExtent:
    """Grow a mutable-free metric bounding extent with one point."""

    if extent is None:
        return (east, north, east, north)
    return (
        min(extent[0], east),
        min(extent[1], north),
        max(extent[2], east),
        max(extent[3], north),
    )


def _is_finite_number(value: float | int | None) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _valid_control(
    control: RegistrationControl, width_px: int, height_px: int
) -> bool:
    return (
        width_px > 0
        and height_px > 0
        and _is_finite_number(control.image_x)
        and _is_finite_number(control.image_y)
        and 0.0 <= control.image_x <= 1.0
        and 0.0 <= control.image_y <= 1.0
        and _is_finite_number(control.lng_gcj02)
        and _is_finite_number(control.lat_gcj02)
    )


def _degraded(point_count: int, reason: str) -> ImageRegistrationResult:
    return ImageRegistrationResult(
        mode=RegistrationMode.DEGRADED,
        point_count=point_count,
        matrix=[],
        degraded_reason=reason,
    )


def _is_collinear(points: Sequence[tuple[float, float]]) -> bool:
    for first_index in range(len(points)):
        for second_index in range(first_index + 1, len(points)):
            for third_index in range(second_index + 1, len(points)):
                x0, y0 = points[first_index]
                x1, y1 = points[second_index]
                x2, y2 = points[third_index]
                ax, ay = x1 - x0, y1 - y0
                bx, by = x2 - x0, y2 - y0
                len_a = math.hypot(ax, ay)
                len_b = math.hypot(bx, by)
                if len_a <= 0.0 or len_b <= 0.0:
                    return True
                sine = abs(ax * by - ay * bx) / (len_a * len_b)
                if sine < COLLINEAR_SINE_EPS:
                    return True
    return False


def _coverage_ratio(
    metric_points: Sequence[tuple[float, float]], track_extent_m: MetricExtent | None
) -> float | None:
    if track_extent_m is None:
        return None
    min_e = min(point[0] for point in metric_points)
    max_e = max(point[0] for point in metric_points)
    min_n = min(point[1] for point in metric_points)
    max_n = max(point[1] for point in metric_points)
    track_min_e, track_min_n, track_max_e, track_max_n = track_extent_m
    track_width = max(0.0, track_max_e - track_min_e)
    track_height = max(0.0, track_max_n - track_min_n)
    track_area = track_width * track_height
    if track_area <= 0.0:
        center_e = (track_min_e + track_max_e) / 2.0
        center_n = (track_min_n + track_max_n) / 2.0
        inside = (
            min_e <= center_e <= max_e
            and min_n <= center_n <= max_n
        )
        return 1.0 if inside else 0.0
    overlap_width = max(0.0, min(max_e, track_max_e) - max(min_e, track_min_e))
    overlap_height = max(0.0, min(max_n, track_max_n) - max(min_n, track_min_n))
    return (overlap_width * overlap_height) / track_area


def _fit_similarity_variant(
    metric_points: Sequence[tuple[float, float]],
    pixel_points: Sequence[tuple[float, float]],
    *,
    reflected: bool,
) -> tuple[list[list[float]], float] | None:
    count = len(metric_points)
    mean_e = sum(point[0] for point in metric_points) / count
    mean_n = sum(point[1] for point in metric_points) / count
    mean_x = sum(point[0] for point in pixel_points) / count
    mean_y = sum(point[1] for point in pixel_points) / count

    denominator = 0.0
    dot_ex = 0.0
    dot_ey = 0.0
    dot_nx = 0.0
    dot_ny = 0.0
    for (east, north), (px, py) in zip(metric_points, pixel_points, strict=True):
        e = east - mean_e
        n = north - mean_n
        x = px - mean_x
        y = py - mean_y
        denominator += e * e + n * n
        dot_ex += e * x
        dot_ey += e * y
        dot_nx += n * x
        dot_ny += n * y
    if denominator <= 0.0:
        return None

    if reflected:
        # px = a*E + b*N + tx; py = b*E - a*N + ty (det < 0, north-up images).
        a = (dot_ex - dot_ny) / denominator
        b = (dot_ey + dot_nx) / denominator
        tx = mean_x - (a * mean_e + b * mean_n)
        ty = mean_y - (b * mean_e - a * mean_n)
        matrix = [[a, b, tx], [b, -a, ty]]
    else:
        # px = a*E - b*N + tx; py = b*E + a*N + ty (det > 0, rotated images).
        a = (dot_ex + dot_ny) / denominator
        b = (dot_ey - dot_nx) / denominator
        tx = mean_x - (a * mean_e - b * mean_n)
        ty = mean_y - (b * mean_e + a * mean_n)
        matrix = [[a, -b, tx], [b, a, ty]]
    norm_sq = a * a + b * b
    if norm_sq <= 0.0:
        return None

    residual_sq = 0.0
    for (east, north), (px, py) in zip(metric_points, pixel_points, strict=True):
        dx = px - tx
        dy = py - ty
        predicted_e = (a * dx + b * dy) / norm_sq
        predicted_n = (
            (b * dx - a * dy) / norm_sq
            if reflected
            else (-b * dx + a * dy) / norm_sq
        )
        residual_sq += (predicted_e - east) ** 2 + (predicted_n - north) ** 2
    rms = math.sqrt(residual_sq / count)
    return (matrix, rms)


def _fit_similarity(
    metric_points: Sequence[tuple[float, float]],
    pixel_points: Sequence[tuple[float, float]],
) -> tuple[list[list[float]], float] | None:
    direct = _fit_similarity_variant(metric_points, pixel_points, reflected=False)
    reflected = _fit_similarity_variant(metric_points, pixel_points, reflected=True)
    if direct is None:
        return reflected
    if reflected is None:
        return direct
    return reflected if reflected[1] < direct[1] else direct


def _symmetric_eigenvalues_3x3(matrix: list[list[float]]) -> list[float]:
    """Jacobi eigenvalues of a real symmetric 3x3 matrix (deterministic)."""

    a = [row[:] for row in matrix]
    scale = max(abs(a[i][j]) for i in range(3) for j in range(3))
    if scale <= 0.0:
        return [0.0, 0.0, 0.0]
    tolerance = scale * 1e-14
    for _ in range(64):
        pairs = ((0, 1), (0, 2), (1, 2))
        p, q = max(pairs, key=lambda pair: abs(a[pair[0]][pair[1]]))
        off = a[p][q]
        if abs(off) <= tolerance:
            break
        tau = (a[q][q] - a[p][p]) / (2.0 * off)
        magnitude = abs(tau) + math.sqrt(1.0 + tau * tau)
        t = (1.0 / magnitude) if tau >= 0.0 else (-1.0 / magnitude)
        c = 1.0 / math.sqrt(1.0 + t * t)
        s = t * c
        app = a[p][p]
        aqq = a[q][q]
        apq = a[p][q]
        a[p][p] = app - t * apq
        a[q][q] = aqq + t * apq
        a[p][q] = 0.0
        a[q][p] = 0.0
        for r in range(3):
            if r in (p, q):
                continue
            arp = a[r][p]
            arq = a[r][q]
            a[r][p] = c * arp - s * arq
            a[p][r] = a[r][p]
            a[r][q] = s * arp + c * arq
            a[q][r] = a[r][q]
    return [a[0][0], a[1][1], a[2][2]]


def _solve_3x3(
    matrix: list[list[float]], rhs: list[float]
) -> list[float] | None:
    augmented = [matrix[row][:] + [rhs[row]] for row in range(3)]
    for column in range(3):
        pivot = max(range(column, 3), key=lambda row: abs(augmented[row][column]))
        if abs(augmented[pivot][column]) < 1e-18:
            return None
        augmented[column], augmented[pivot] = augmented[pivot], augmented[column]
        pivot_value = augmented[column][column]
        for row in range(column + 1, 3):
            factor = augmented[row][column] / pivot_value
            if factor == 0.0:
                continue
            for index in range(column, 4):
                augmented[row][index] -= factor * augmented[column][index]
    solution = [0.0, 0.0, 0.0]
    for row in range(2, -1, -1):
        total = augmented[row][3]
        for index in range(row + 1, 3):
            total -= augmented[row][index] * solution[index]
        solution[row] = total / augmented[row][row]
    return solution


def _fit_affine(
    metric_points: Sequence[tuple[float, float]],
    pixel_points: Sequence[tuple[float, float]],
) -> tuple[list[list[float]], float] | None:
    normal = [[0.0, 0.0, 0.0] for _ in range(3)]
    rhs_x = [0.0, 0.0, 0.0]
    rhs_y = [0.0, 0.0, 0.0]
    for (east, north), (px, py) in zip(metric_points, pixel_points, strict=True):
        row = (east, north, 1.0)
        for i in range(3):
            rhs_x[i] += row[i] * px
            rhs_y[i] += row[i] * py
            for j in range(3):
                normal[i][j] += row[i] * row[j]
    coeff_x = _solve_3x3(normal, rhs_x)
    coeff_y = _solve_3x3(normal, rhs_y)
    if coeff_x is None or coeff_y is None:
        return None
    a, b, c = coeff_x
    d, e, f = coeff_y
    det = a * e - b * d
    if abs(det) < 1e-15:
        return None

    residual_sq = 0.0
    for (east, north), (px, py) in zip(metric_points, pixel_points, strict=True):
        dx = px - c
        dy = py - f
        predicted_e = (e * dx - b * dy) / det
        predicted_n = (-d * dx + a * dy) / det
        residual_sq += (predicted_e - east) ** 2 + (predicted_n - north) ** 2
    rms = math.sqrt(residual_sq / len(metric_points))
    return ([[a, b, c], [d, e, f]], rms)


def register_image_tracks(
    controls: Sequence[RegistrationControl],
    *,
    width_px: int,
    height_px: int,
    track_extent_m: MetricExtent | None = None,
) -> ImageRegistrationResult:
    """Fit the metric -> pixel transform for IMAGE-mode track overlays."""

    usable = [
        control
        for control in controls
        if _valid_control(control, width_px, height_px)
    ]
    point_count = len(usable)
    if point_count < MIN_CONTROL_POINTS:
        return _degraded(point_count, "INSUFFICIENT_CONTROL_POINTS")
    origin = choose_origin(usable)
    if origin is None:
        return _degraded(point_count, "INSUFFICIENT_CONTROL_POINTS")
    pixel_points = [
        (control.image_x * width_px, control.image_y * height_px)
        for control in usable
    ]
    metric_points = [
        gcj02_to_metric(control.lng_gcj02, control.lat_gcj02, origin)
        for control in usable
    ]
    if point_count == 3:
        if _is_collinear(pixel_points) or _is_collinear(metric_points):
            return _degraded(point_count, "COLLINEAR_CONTROL_POINTS")
        fit = _fit_similarity(metric_points, pixel_points)
        if fit is None:
            return _degraded(point_count, "COLLINEAR_CONTROL_POINTS")
        matrix, rms = fit
        return ImageRegistrationResult(
            mode=RegistrationMode.SIMILARITY,
            point_count=point_count,
            matrix=matrix,
            rms_m=rms,
            coverage_ratio=_coverage_ratio(metric_points, track_extent_m),
        )

    normal = [[0.0, 0.0, 0.0] for _ in range(3)]
    for east, north in metric_points:
        row = (east, north, 1.0)
        for i in range(3):
            for j in range(3):
                normal[i][j] += row[i] * row[j]
    eigenvalues = _symmetric_eigenvalues_3x3(normal)
    max_eigenvalue = max(eigenvalues)
    if max_eigenvalue <= 0.0:
        return _degraded(point_count, "RANK_DEFICIENT")
    # Rank tolerance sits far below the condition-number limit so geometrically
    # near-collinear control sets report ILL_CONDITIONED instead of RANK_DEFICIENT.
    tolerance = max_eigenvalue * 1e-18
    rank = sum(1 for value in eigenvalues if value > tolerance)
    if rank < 3:
        return _degraded(point_count, "RANK_DEFICIENT")
    min_eigenvalue = min(eigenvalues)
    condition_number = math.sqrt(max_eigenvalue / min_eigenvalue)
    if not math.isfinite(condition_number) or condition_number > AFFINE_MAX_CONDITION_NUMBER:
        return _degraded(point_count, "ILL_CONDITIONED")
    coverage = _coverage_ratio(metric_points, track_extent_m)
    if coverage is not None and coverage < AFFINE_MIN_COVERAGE_RATIO:
        return _degraded(point_count, "LOW_COVERAGE")
    fit = _fit_affine(metric_points, pixel_points)
    if fit is None:
        return _degraded(point_count, "RANK_DEFICIENT")
    matrix, rms = fit
    return ImageRegistrationResult(
        mode=RegistrationMode.AFFINE,
        point_count=point_count,
        matrix=matrix,
        rms_m=rms,
        condition_number=condition_number,
        rank=rank,
        coverage_ratio=coverage,
    )
