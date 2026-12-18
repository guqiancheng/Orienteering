"""Coach analysis aggregation, lazy segment loading and arbitration reference (v2 P6).

Everything here is read-only:

* ``build_event_analysis`` aggregates race and/or training tracks of one event
  with a constant number of queries. Segment metadata is loaded without the
  payload blobs, every gzip blob is streamed row-by-row (never ``.all()``) and
  points are folded into fixed-size structures: the heat grid (<= 64x64),
  capped hotspot clusters, per-leg summaries and at most ``MAX_PREVIEW_OWNERS``
  decimated previews of ``PREVIEW_MAX_POINTS`` points each. A lightweight
  first streaming pass only computes the heat bounding box so the grid can be
  filled in one bounded second pass.
* ``build_event_race_heatmap`` exposes the same bounded two-pass heat grid over
  one event's RACE tracks for the poster thumbnail.
* ``load_owner_segments`` returns the full ordered segments of one owner for
  on-demand lazy loading (boot/device gaps are annotated).
* ``build_track_reference`` returns a race run's ordered segments plus optional
  IMAGE registration summary for manual appeal reference only.
"""

from __future__ import annotations

import gzip
import io
import json
import math
import zlib
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db import utc_now_ms
from app.domain.geo import EARTH_RADIUS_M, haversine_m, wgs84_to_gcj02
from app.models import Checkpoint, Event, Run, RunTrack, TrainingRun
from app.schemas import (
    AnalysisScope,
    EntryMode,
    EventAnalysisResponse,
    HeatmapGrid,
    ImageRegistrationResult,
    LegDetourStat,
    RegistrationMode,
    StopHotspot,
    TrackOwnerType,
    TrackPoint,
    TrackPreview,
    TrackReferenceResponse,
    TrackSegmentDetail,
    TrackSegmentsResponse,
)
from app.services.event_helpers import base_image, ordered_checkpoints
from app.services.image_registration import (
    MetricExtent,
    ProjectionOrigin,
    RegistrationControl,
    choose_origin,
    extend_extent,
    gcj02_to_metric,
    register_image_tracks,
)
from app.services.run_helpers import get_event, get_run
from app.services.tracks import annotate_track_gaps
from app.services.training import get_training_run

#: Heat grid bounds: at most 64x64 cells (4096 total) regardless of input size.
HEATMAP_MAX_DIM = 64
HEATMAP_TARGET_CELLS = 2304
#: Per-owner decimated preview cap and maximum owners carrying an inline preview.
PREVIEW_MAX_POINTS = 200
MAX_PREVIEW_OWNERS = 100
#: Rows fetched per streaming batch while decompressing track blobs.
TRACK_STREAM_BATCH = 1
#: Stop detection: stay within 8 m for at least 10 s.
STOP_RADIUS_M = 8.0
STOP_MIN_DURATION_MS = 10_000
#: Stop clustering radius and hard caps for memory/response bounds.
STOP_CLUSTER_RADIUS_M = 15.0
MAX_STOP_CLUSTERS = 500
MAX_STOP_HOTSPOTS = 50


@dataclass(frozen=True)
class _RawPoint:
    lng_wgs84: float
    lat_wgs84: float
    accuracy_m: float | None
    elapsed_ms: int
    captured_at_device: int | None


@dataclass(frozen=True)
class _TrackMeta:
    """Lightweight track metadata loaded without the gzip payload blob."""

    id: int
    owner_type: str
    owner_id: int
    segment_key: str
    segment_seq: int
    start_boot_id: str
    start_elapsed_ms: int
    point_count: int
    uploaded_at: int


@dataclass
class _LegAccumulator:
    total_m: float = 0.0
    point_count: int = 0
    last_lng: float | None = None
    last_lat: float | None = None
    last_boot: str | None = None


@dataclass
class _LegWindow:
    """Per-segment leg summary merged later in annotation order."""

    total_m: float = 0.0
    point_count: int = 0
    first_lng: float | None = None
    first_lat: float | None = None
    last_lng: float | None = None
    last_lat: float | None = None


@dataclass
class _LegStats:
    """Online per-leg sample statistics across owners (bounded memory)."""

    sample_count: int = 0
    sum_m: float = 0.0
    max_m: float = 0.0

    def add(self, distance_m: float) -> None:
        self.sample_count += 1
        self.sum_m += distance_m
        if distance_m > self.max_m:
            self.max_m = distance_m


@dataclass(frozen=True)
class _OwnerPlan:
    owner_type: str
    owner_id: int
    track_ids: tuple[int, ...]
    decimation_step: int
    include_preview: bool
    intervals_by_boot: dict[str, list[_LegInterval]]


@dataclass(frozen=True)
class _TrackPlan:
    meta: _TrackMeta
    owner: _OwnerPlan
    point_offset: int


@dataclass(frozen=True)
class _LegInterval:
    leg_index: int
    boot_id: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True)
class _LegMarkers:
    start_boot: str
    start_elapsed: int
    finish_boot: str
    finish_elapsed: int
    controls: dict[int, tuple[str, int]]


@dataclass
class _StopCluster:
    lng: float
    lat: float
    count: int
    pause_sum_ms: int


def _is_finite_number(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _parse_point_line(line: bytes) -> _RawPoint | None:
    if not line.strip():
        return None
    try:
        payload = json.loads(line)
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    lng = payload.get("lng_wgs84")
    lat = payload.get("lat_wgs84")
    elapsed = payload.get("elapsed_ms")
    if not _is_finite_number(lng) or not _is_finite_number(lat) or not _is_int(elapsed):
        return None
    lng_value = float(lng)  # type: ignore[arg-type]
    lat_value = float(lat)  # type: ignore[arg-type]
    elapsed_value = int(elapsed)  # type: ignore[arg-type]
    if not (-180.0 <= lng_value <= 180.0 and -90.0 <= lat_value <= 90.0):
        return None
    if elapsed_value < 0:
        return None
    accuracy = payload.get("accuracy_m")
    accuracy_value: float | None = None
    if _is_finite_number(accuracy) and float(accuracy) >= 0.0:  # type: ignore[arg-type]
        accuracy_value = float(accuracy)  # type: ignore[arg-type]
    captured = payload.get("captured_at_device")
    captured_value: int | None = None
    if _is_int(captured) and int(captured) >= 0:  # type: ignore[arg-type]
        captured_value = int(captured)  # type: ignore[arg-type]
    return _RawPoint(
        lng_wgs84=lng_value,
        lat_wgs84=lat_value,
        accuracy_m=accuracy_value,
        elapsed_ms=elapsed_value,
        captured_at_device=captured_value,
    )


def iter_track_points(points_blob: bytes) -> Iterator[_RawPoint]:
    """Stream validated NDJSON points out of one gzip segment blob."""

    if not points_blob:
        return
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(points_blob)) as stream:
            for line in stream:
                point = _parse_point_line(line)
                if point is not None:
                    yield point
    except (OSError, EOFError, zlib.error):
        return


def decode_segment_points(points_blob: bytes) -> list[TrackPoint]:
    """Decode one stored segment into schema track points for full replay."""

    return [
        TrackPoint(
            lng_wgs84=point.lng_wgs84,
            lat_wgs84=point.lat_wgs84,
            accuracy_m=point.accuracy_m,
            elapsed_ms=point.elapsed_ms,
            captured_at_device=point.captured_at_device,
        )
        for point in iter_track_points(points_blob)
    ]


def _approx_distance_m(
    lng1: float, lat1: float, lng2: float, lat2: float
) -> float:
    cos_lat = math.cos(math.radians((lat1 + lat2) / 2.0))
    dx = math.radians(lng2 - lng1) * cos_lat * EARTH_RADIUS_M
    dy = math.radians(lat2 - lat1) * EARTH_RADIUS_M
    return math.hypot(dx, dy)


def _record_stop(
    clusters: list[_StopCluster], lng: float, lat: float, pause_ms: int
) -> None:
    for cluster in clusters:
        if _approx_distance_m(lng, lat, cluster.lng, cluster.lat) <= STOP_CLUSTER_RADIUS_M:
            new_count = cluster.count + 1
            cluster.lng += (lng - cluster.lng) / new_count
            cluster.lat += (lat - cluster.lat) / new_count
            cluster.count = new_count
            cluster.pause_sum_ms += pause_ms
            return
    if len(clusters) < MAX_STOP_CLUSTERS:
        clusters.append(_StopCluster(lng=lng, lat=lat, count=1, pause_sum_ms=pause_ms))


def _flush_stop(stop_anchor: list[float] | None, clusters: list[_StopCluster]) -> None:
    if stop_anchor is None:
        return
    duration_ms = int(stop_anchor[3] - stop_anchor[2])
    if duration_ms >= STOP_MIN_DURATION_MS:
        _record_stop(clusters, stop_anchor[0], stop_anchor[1], duration_ms)


def _heat_dimensions(
    min_lng: float, min_lat: float, max_lng: float, max_lat: float
) -> tuple[int, int]:
    span_lng = max_lng - min_lng
    span_lat = max_lat - min_lat
    mean_lat = (min_lat + max_lat) / 2.0
    aspect_x = span_lng * math.cos(math.radians(mean_lat))
    aspect_y = span_lat
    if aspect_x <= 0.0 and aspect_y <= 0.0:
        return 1, 1
    if aspect_y <= 0.0:
        return HEATMAP_MAX_DIM, 1
    if aspect_x <= 0.0:
        return 1, HEATMAP_MAX_DIM
    aspect = aspect_x / aspect_y
    cols = int(round(math.sqrt(HEATMAP_TARGET_CELLS * aspect)))
    cols = min(HEATMAP_MAX_DIM, max(1, cols))
    rows = int(round(cols / aspect))
    rows = min(HEATMAP_MAX_DIM, max(1, rows))
    return cols, rows


def _bump_heat_cell(
    values: list[float],
    lng: float,
    lat: float,
    *,
    min_lng: float,
    min_lat: float,
    cols: int,
    rows: int,
    inv_lng: float,
    inv_lat: float,
) -> None:
    col = int((lng - min_lng) * inv_lng) if inv_lng else 0
    if col >= cols:
        col = cols - 1
    elif col < 0:
        col = 0
    row = int((lat - min_lat) * inv_lat) if inv_lat else 0
    if row >= rows:
        row = rows - 1
    elif row < 0:
        row = 0
    values[row * cols + col] += 1.0


def _iter_scope_blobs(
    db: Session, event_id: int, scope: AnalysisScope
) -> Iterator[tuple[int, bytes]]:
    """Stream ``(track_id, points_blob)`` one row at a time, converting GCJ lazily."""

    if scope in (AnalysisScope.RACE, AnalysisScope.COMPARE):
        result = db.execute(
            select(RunTrack.id, RunTrack.points_blob)
            .where(RunTrack.owner_type == "RACE", RunTrack.event_id == event_id)
            .order_by(RunTrack.id)
        )
        for track_id, blob in result.yield_per(TRACK_STREAM_BATCH):
            yield int(track_id), blob
    if scope in (AnalysisScope.TRAINING, AnalysisScope.COMPARE):
        result = db.execute(
            select(RunTrack.id, RunTrack.points_blob)
            .join(TrainingRun, TrainingRun.id == RunTrack.training_run_id)
            .where(RunTrack.owner_type == "TRAINING", TrainingRun.event_id == event_id)
            .order_by(RunTrack.id)
        )
        for track_id, blob in result.yield_per(TRACK_STREAM_BATCH):
            yield int(track_id), blob


def _compute_heat_bbox(
    db: Session, event_id: int, scope: AnalysisScope
) -> tuple[float, float, float, float] | None:
    """First streaming pass: GCJ-02 bounding box without retaining points."""

    found = False
    min_lng = min_lat = max_lng = max_lat = 0.0
    for _track_id, blob in _iter_scope_blobs(db, event_id, scope):
        for raw in iter_track_points(blob):
            lng_gcj02, lat_gcj02 = wgs84_to_gcj02(raw.lng_wgs84, raw.lat_wgs84)
            if not found:
                min_lng = max_lng = lng_gcj02
                min_lat = max_lat = lat_gcj02
                found = True
                continue
            if lng_gcj02 < min_lng:
                min_lng = lng_gcj02
            elif lng_gcj02 > max_lng:
                max_lng = lng_gcj02
            if lat_gcj02 < min_lat:
                min_lat = lat_gcj02
            elif lat_gcj02 > max_lat:
                max_lat = lat_gcj02
    if not found:
        return None
    return (min_lng, min_lat, max_lng, max_lat)


def build_event_race_heatmap(db: Session, event_id: int) -> HeatmapGrid | None:
    """Bounded two-pass heat grid over one event's RACE tracks (poster thumbnail)."""

    bbox = _compute_heat_bbox(db, event_id, AnalysisScope.RACE)
    if bbox is None:
        return None
    min_lng, min_lat, max_lng, max_lat = bbox
    cols, rows = _heat_dimensions(min_lng, min_lat, max_lng, max_lat)
    values = [0.0] * (cols * rows)
    span_lng = max_lng - min_lng
    span_lat = max_lat - min_lat
    inv_lng = cols / span_lng if span_lng > 0.0 else 0.0
    inv_lat = rows / span_lat if span_lat > 0.0 else 0.0
    for _track_id, blob in _iter_scope_blobs(db, event_id, AnalysisScope.RACE):
        for raw in iter_track_points(blob):
            lng_gcj02, lat_gcj02 = wgs84_to_gcj02(raw.lng_wgs84, raw.lat_wgs84)
            _bump_heat_cell(
                values,
                lng_gcj02,
                lat_gcj02,
                min_lng=min_lng,
                min_lat=min_lat,
                cols=cols,
                rows=rows,
                inv_lng=inv_lng,
                inv_lat=inv_lat,
            )
    return HeatmapGrid(
        cols=cols,
        rows=rows,
        max_value=max(values),
        values=values,
        bbox_gcj02=[min_lng, min_lat, max_lng, max_lat],
    )


def _load_track_metas(
    db: Session, event_id: int, scope: AnalysisScope
) -> list[_TrackMeta]:
    """Load only track metadata (no payload blobs) for the requested scope."""

    metas: list[_TrackMeta] = []
    columns = (
        RunTrack.id,
        RunTrack.run_id,
        RunTrack.training_run_id,
        RunTrack.segment_key,
        RunTrack.segment_seq,
        RunTrack.start_boot_id,
        RunTrack.start_elapsed_ms,
        RunTrack.point_count,
        RunTrack.uploaded_at,
    )
    if scope in (AnalysisScope.RACE, AnalysisScope.COMPARE):
        for (
            track_id,
            run_id,
            _training_run_id,
            segment_key,
            segment_seq,
            start_boot_id,
            start_elapsed_ms,
            point_count,
            uploaded_at,
        ) in db.execute(
            select(*columns).where(
                RunTrack.owner_type == "RACE", RunTrack.event_id == event_id
            )
        ):
            if run_id is None:
                continue
            metas.append(
                _TrackMeta(
                    id=int(track_id),
                    owner_type="RACE",
                    owner_id=int(run_id),
                    segment_key=str(segment_key),
                    segment_seq=int(segment_seq),
                    start_boot_id=str(start_boot_id),
                    start_elapsed_ms=int(start_elapsed_ms),
                    point_count=int(point_count),
                    uploaded_at=int(uploaded_at),
                )
            )
    if scope in (AnalysisScope.TRAINING, AnalysisScope.COMPARE):
        for (
            track_id,
            _run_id,
            training_run_id,
            segment_key,
            segment_seq,
            start_boot_id,
            start_elapsed_ms,
            point_count,
            uploaded_at,
        ) in db.execute(
            select(*columns)
            .join(TrainingRun, TrainingRun.id == RunTrack.training_run_id)
            .where(
                RunTrack.owner_type == "TRAINING", TrainingRun.event_id == event_id
            )
        ):
            if training_run_id is None:
                continue
            metas.append(
                _TrackMeta(
                    id=int(track_id),
                    owner_type="TRAINING",
                    owner_id=int(training_run_id),
                    segment_key=str(segment_key),
                    segment_seq=int(segment_seq),
                    start_boot_id=str(start_boot_id),
                    start_elapsed_ms=int(start_elapsed_ms),
                    point_count=int(point_count),
                    uploaded_at=int(uploaded_at),
                )
            )
    return metas


def _build_stop_hotspots(clusters: Sequence[_StopCluster]) -> list[StopHotspot]:
    hotspots = [
        StopHotspot(
            lng_gcj02=round(cluster.lng, 6),
            lat_gcj02=round(cluster.lat, 6),
            count=cluster.count,
            avg_pause_ms=round(cluster.pause_sum_ms / cluster.count),
        )
        for cluster in clusters
    ]
    hotspots.sort(
        key=lambda item: (
            -item.count,
            -(item.avg_pause_ms or 0),
            item.lng_gcj02,
            item.lat_gcj02,
        )
    )
    return hotspots[:MAX_STOP_HOTSPOTS]


def _leg_point_map(
    control_count: int, checkpoints: Sequence[Checkpoint]
) -> dict[int, tuple[float, float] | None]:
    def coordinate(raw: Checkpoint | None) -> tuple[float, float] | None:
        if raw is None or raw.lng_gcj02 is None or raw.lat_gcj02 is None:
            return None
        return (raw.lng_gcj02, raw.lat_gcj02)

    start = coordinate(next((cp for cp in checkpoints if cp.kind == "START"), None))
    finish = coordinate(next((cp for cp in checkpoints if cp.kind == "FINISH"), None))
    controls = {
        cp.seq: coordinate(cp)
        for cp in checkpoints
        if cp.kind == "CONTROL" and 1 <= cp.seq <= control_count
    }
    points: dict[int, tuple[float, float] | None] = {0: start, control_count + 1: finish}
    points.update({seq: controls.get(seq) for seq in range(1, control_count + 1)})
    return points


def _leg_direct_distances(
    control_count: int, checkpoints: Sequence[Checkpoint]
) -> dict[int, float]:
    points = _leg_point_map(control_count, checkpoints)
    distances: dict[int, float] = {}
    for leg in range(1, control_count + 2):
        first, second = points.get(leg - 1), points.get(leg)
        if first is not None and second is not None:
            distances[leg] = haversine_m(first, second)
    return distances


def _race_markers(run: Run) -> _LegMarkers | None:
    if (
        run.clock_anomaly
        or run.started_boot_id is None
        or run.started_elapsed_ms is None
        or run.finished_boot_id is None
        or run.finished_elapsed_ms is None
    ):
        return None
    detail = run.result_detail if isinstance(run.result_detail, dict) else {}
    controls: dict[int, tuple[str, int]] = {}
    raw_controls = detail.get("controls")
    if isinstance(raw_controls, list):
        for raw in raw_controls:
            if not isinstance(raw, dict):
                continue
            seq = raw.get("seq")
            if not _is_int(seq) or int(seq) < 1:  # type: ignore[arg-type]
                continue
            if raw.get("passed") is not True:
                continue
            attempt = raw.get("adopted_attempt")
            if not isinstance(attempt, dict):
                continue
            boot = attempt.get("captured_boot_id")
            elapsed = attempt.get("captured_elapsed_ms")
            if isinstance(boot, str) and boot and _is_int(elapsed) and int(elapsed) >= 0:  # type: ignore[arg-type]
                controls[int(seq)] = (boot, int(elapsed))  # type: ignore[arg-type]
    return _LegMarkers(
        start_boot=run.started_boot_id,
        start_elapsed=run.started_elapsed_ms,
        finish_boot=run.finished_boot_id,
        finish_elapsed=run.finished_elapsed_ms,
        controls=controls,
    )


def _training_markers(run: TrainingRun) -> _LegMarkers | None:
    if (
        run.clock_anomaly
        or run.started_boot_id is None
        or run.started_elapsed_ms is None
        or run.finished_boot_id is None
        or run.finished_elapsed_ms is None
    ):
        return None
    controls: dict[int, tuple[str, int]] = {}
    raw_items = run.punch_detail
    if isinstance(raw_items, list):
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            seq = raw.get("seq")
            if not _is_int(seq) or int(seq) < 1:  # type: ignore[arg-type]
                continue
            if raw.get("passed") is not True:
                continue
            adopted_seq = raw.get("adopted_attempt_seq")
            if not _is_int(adopted_seq):
                continue
            attempts = raw.get("attempts")
            if not isinstance(attempts, list):
                continue
            chosen: dict | None = None
            for attempt in attempts:
                if (
                    isinstance(attempt, dict)
                    and _is_int(attempt.get("attempt_seq"))
                    and attempt.get("attempt_seq") == adopted_seq
                ):
                    chosen = attempt
                    break
            if chosen is None:
                continue
            boot = chosen.get("captured_boot_id")
            elapsed = chosen.get("captured_elapsed_ms")
            if isinstance(boot, str) and boot and _is_int(elapsed) and int(elapsed) >= 0:  # type: ignore[arg-type]
                controls[int(seq)] = (boot, int(elapsed))  # type: ignore[arg-type]
    return _LegMarkers(
        start_boot=run.started_boot_id,
        start_elapsed=run.started_elapsed_ms,
        finish_boot=run.finished_boot_id,
        finish_elapsed=run.finished_elapsed_ms,
        controls=controls,
    )


def _leg_intervals(
    markers: _LegMarkers, control_count: int
) -> dict[str, list[_LegInterval]]:
    intervals: dict[str, list[_LegInterval]] = {}
    for leg in range(1, control_count + 2):
        from_seq, to_seq = leg - 1, leg
        start = (
            (markers.start_boot, markers.start_elapsed)
            if from_seq == 0
            else markers.controls.get(from_seq)
        )
        end = (
            (markers.finish_boot, markers.finish_elapsed)
            if to_seq == control_count + 1
            else markers.controls.get(to_seq)
        )
        if start is None or end is None:
            continue
        if start[0] != end[0] or end[1] < start[1]:
            continue
        intervals.setdefault(start[0], []).append(
            _LegInterval(
                leg_index=leg,
                boot_id=start[0],
                start_ms=start[1],
                end_ms=end[1],
            )
        )
    return intervals


def registration_controls_from_checkpoints(
    checkpoints: Sequence[Checkpoint],
) -> list[RegistrationControl]:
    controls: list[RegistrationControl] = []
    for checkpoint in checkpoints:
        if (
            checkpoint.image_x is None
            or checkpoint.image_y is None
            or checkpoint.lng_gcj02 is None
            or checkpoint.lat_gcj02 is None
        ):
            continue
        controls.append(
            RegistrationControl(
                image_x=checkpoint.image_x,
                image_y=checkpoint.image_y,
                lng_gcj02=checkpoint.lng_gcj02,
                lat_gcj02=checkpoint.lat_gcj02,
            )
        )
    return controls


def registration_for_event(
    db: Session,
    event: Event,
    *,
    wgs_points: Iterable[tuple[float, float]] = (),
) -> ImageRegistrationResult | None:
    """IMAGE registration for one event, or ``None`` for ONLINE events."""

    if event.map_mode != "IMAGE":
        return None
    checkpoints = ordered_checkpoints(db, event.id)
    controls = registration_controls_from_checkpoints(checkpoints)
    base = base_image(db, event.id)
    if base is None:
        return ImageRegistrationResult(
            mode=RegistrationMode.DEGRADED,
            point_count=len(controls),
            matrix=[],
            degraded_reason="NO_BASE_IMAGE",
        )
    origin = choose_origin(controls)
    extent: MetricExtent | None = None
    if origin is not None:
        for lng_wgs84, lat_wgs84 in wgs_points:
            lng_gcj02, lat_gcj02 = wgs84_to_gcj02(lng_wgs84, lat_wgs84)
            east, north = gcj02_to_metric(lng_gcj02, lat_gcj02, origin)
            extent = extend_extent(extent, east, north)
    return register_image_tracks(
        controls,
        width_px=base.width_px,
        height_px=base.height_px,
        track_extent_m=extent,
    )


def build_event_analysis(
    db: Session, event: Event, *, scope: AnalysisScope = AnalysisScope.RACE
) -> EventAnalysisResponse:
    """Aggregate one event's coach analysis with bounded streaming memory."""

    checkpoints = ordered_checkpoints(db, event.id)
    control_count = sum(1 for checkpoint in checkpoints if checkpoint.kind == "CONTROL")
    base = base_image(db, event.id) if event.map_mode == "IMAGE" else None
    registration_controls = (
        registration_controls_from_checkpoints(checkpoints)
        if event.map_mode == "IMAGE"
        else []
    )
    origin: ProjectionOrigin | None = (
        choose_origin(registration_controls)
        if base is not None and registration_controls
        else None
    )

    metas = _load_track_metas(db, event.id, scope)
    owners: dict[tuple[str, int], list[_TrackMeta]] = {}
    for meta in metas:
        owners.setdefault((meta.owner_type, meta.owner_id), []).append(meta)

    race_owner_ids = sorted(
        owner_id for owner_type, owner_id in owners if owner_type == "RACE"
    )
    training_owner_ids = sorted(
        owner_id for owner_type, owner_id in owners if owner_type == "TRAINING"
    )
    runs_by_id = {
        run.id: run
        for run in db.scalars(select(Run).where(Run.id.in_(race_owner_ids))).all()
    }
    trainings_by_id = {
        training.id: training
        for training in db.scalars(
            select(TrainingRun).where(TrainingRun.id.in_(training_owner_ids))
        ).all()
    }

    direct_distances = (
        _leg_direct_distances(control_count, checkpoints) if control_count >= 1 else {}
    )
    owner_plans: list[_OwnerPlan] = []
    track_plans: dict[int, _TrackPlan] = {}
    entry_modes: set[str] = set()
    max_uploaded_at: int | None = None
    for owner_index, ((owner_type, owner_id), rows) in enumerate(
        sorted(owners.items(), key=lambda item: (item[0][0], item[0][1]))
    ):
        annotations = annotate_track_gaps(rows)
        ordered = [annotation.segment for annotation in annotations]
        db_point_total = sum(int(track.point_count) for track in rows)
        decimation_step = max(
            1, math.ceil(max(1, db_point_total) / PREVIEW_MAX_POINTS)
        )
        if owner_type == "RACE":
            run = runs_by_id.get(owner_id)
            entry_modes.add(run.entry_mode if run is not None else EntryMode.LIGHTWEIGHT)
            markers = _race_markers(run) if run is not None else None
        else:
            entry_modes.add(EntryMode.MEMBER)
            training = trainings_by_id.get(owner_id)
            markers = _training_markers(training) if training is not None else None
        intervals_by_boot = (
            _leg_intervals(markers, control_count)
            if markers is not None and control_count >= 1
            else {}
        )
        owner_plan = _OwnerPlan(
            owner_type=owner_type,
            owner_id=owner_id,
            track_ids=tuple(track.id for track in ordered),
            decimation_step=decimation_step,
            include_preview=owner_index < MAX_PREVIEW_OWNERS,
            intervals_by_boot=intervals_by_boot,
        )
        owner_plans.append(owner_plan)
        offset = 0
        for track in ordered:
            track_plans[track.id] = _TrackPlan(
                meta=track, owner=owner_plan, point_offset=offset
            )
            offset += int(track.point_count)
            if max_uploaded_at is None or track.uploaded_at > max_uploaded_at:
                max_uploaded_at = int(track.uploaded_at)

    bbox = _compute_heat_bbox(db, event.id, scope)
    if bbox is not None:
        min_lng, min_lat, max_lng, max_lat = bbox
        heat_cols, heat_rows = _heat_dimensions(min_lng, min_lat, max_lng, max_lat)
        heat_values = [0.0] * (heat_cols * heat_rows)
        span_lng = max_lng - min_lng
        span_lat = max_lat - min_lat
        inv_lng = heat_cols / span_lng if span_lng > 0.0 else 0.0
        inv_lat = heat_rows / span_lat if span_lat > 0.0 else 0.0
    else:
        min_lng = min_lat = max_lng = max_lat = 0.0
        heat_cols = heat_rows = 0
        heat_values: list[float] = []
        inv_lng = inv_lat = 0.0

    stop_clusters: list[_StopCluster] = []
    preview_parts: dict[int, list[TrackPoint]] = {}
    leg_windows: dict[int, dict[int, _LegWindow]] = {}
    parsed_counts: dict[int, int] = {}
    track_extent: MetricExtent | None = None

    for track_id, blob in _iter_scope_blobs(db, event.id, scope):
        track_plan = track_plans.get(track_id)
        if track_plan is None:
            continue
        meta = track_plan.meta
        owner_plan = track_plan.owner
        segment_boot = meta.start_boot_id
        segment_start_ms = meta.start_elapsed_ms
        boot_intervals = owner_plan.intervals_by_boot.get(segment_boot, ())
        preview_part: list[TrackPoint] = []
        local_legs: dict[int, _LegWindow] = {}
        parsed = 0
        stop_anchor: list[float] | None = None

        for raw in iter_track_points(blob):
            index = track_plan.point_offset + parsed
            parsed += 1
            lng_gcj02, lat_gcj02 = wgs84_to_gcj02(raw.lng_wgs84, raw.lat_wgs84)
            if bbox is not None:
                _bump_heat_cell(
                    heat_values,
                    lng_gcj02,
                    lat_gcj02,
                    min_lng=min_lng,
                    min_lat=min_lat,
                    cols=heat_cols,
                    rows=heat_rows,
                    inv_lng=inv_lng,
                    inv_lat=inv_lat,
                )
            if (
                owner_plan.include_preview
                and index % owner_plan.decimation_step == 0
                and len(preview_part) < PREVIEW_MAX_POINTS
            ):
                preview_part.append(
                    TrackPoint(
                        lng_wgs84=raw.lng_wgs84,
                        lat_wgs84=raw.lat_wgs84,
                        accuracy_m=raw.accuracy_m,
                        elapsed_ms=raw.elapsed_ms,
                        captured_at_device=raw.captured_at_device,
                    )
                )
            if origin is not None:
                east, north = gcj02_to_metric(lng_gcj02, lat_gcj02, origin)
                track_extent = extend_extent(track_extent, east, north)
            absolute_ms = segment_start_ms + raw.elapsed_ms
            if stop_anchor is None:
                stop_anchor = [
                    lng_gcj02,
                    lat_gcj02,
                    float(absolute_ms),
                    float(absolute_ms),
                ]
            elif (
                _approx_distance_m(lng_gcj02, lat_gcj02, stop_anchor[0], stop_anchor[1])
                <= STOP_RADIUS_M
            ):
                stop_anchor[3] = float(absolute_ms)
            else:
                _flush_stop(stop_anchor, stop_clusters)
                stop_anchor = [
                    lng_gcj02,
                    lat_gcj02,
                    float(absolute_ms),
                    float(absolute_ms),
                ]
            for interval in boot_intervals:
                if not (interval.start_ms <= absolute_ms <= interval.end_ms):
                    continue
                window = local_legs.get(interval.leg_index)
                if window is None:
                    window = _LegWindow()
                    local_legs[interval.leg_index] = window
                if window.last_lng is not None and window.last_lat is not None:
                    window.total_m += haversine_m(
                        (window.last_lng, window.last_lat),
                        (lng_gcj02, lat_gcj02),
                    )
                else:
                    window.first_lng = lng_gcj02
                    window.first_lat = lat_gcj02
                window.last_lng = lng_gcj02
                window.last_lat = lat_gcj02
                window.point_count += 1
        _flush_stop(stop_anchor, stop_clusters)
        parsed_counts[track_id] = parsed
        if owner_plan.include_preview:
            preview_parts[track_id] = preview_part
        if local_legs:
            leg_windows[track_id] = local_legs

    # Merge per-segment leg summaries in annotation order, exactly reproducing
    # cross-segment connector distances within one boot cycle.
    leg_stats: dict[int, _LegStats] = {}
    for owner_plan in owner_plans:
        owner_accs: dict[int, _LegAccumulator] = {}
        for track_id in owner_plan.track_ids:
            meta = track_plans[track_id].meta
            for leg_index, window in leg_windows.get(track_id, {}).items():
                if (
                    window.point_count <= 0
                    or window.first_lng is None
                    or window.first_lat is None
                    or window.last_lng is None
                    or window.last_lat is None
                ):
                    continue
                accumulator = owner_accs.get(leg_index)
                if accumulator is None:
                    accumulator = _LegAccumulator()
                    owner_accs[leg_index] = accumulator
                if (
                    accumulator.last_lng is not None
                    and accumulator.last_lat is not None
                    and accumulator.last_boot == meta.start_boot_id
                ):
                    accumulator.total_m += haversine_m(
                        (accumulator.last_lng, accumulator.last_lat),
                        (window.first_lng, window.first_lat),
                    )
                accumulator.total_m += window.total_m
                accumulator.point_count += window.point_count
                accumulator.last_lng = window.last_lng
                accumulator.last_lat = window.last_lat
                accumulator.last_boot = meta.start_boot_id
        for leg_index, accumulator in owner_accs.items():
            if accumulator.point_count >= 2:
                stats = leg_stats.get(leg_index)
                if stats is None:
                    stats = _LegStats()
                    leg_stats[leg_index] = stats
                stats.add(accumulator.total_m)

    point_count = 0
    previews: list[TrackPreview] = []
    for owner_plan in owner_plans:
        owner_points = sum(
            parsed_counts.get(track_id, 0) for track_id in owner_plan.track_ids
        )
        point_count += owner_points
        if not owner_plan.include_preview:
            continue
        preview_points: list[TrackPoint] = []
        for track_id in owner_plan.track_ids:
            for point in preview_parts.get(track_id, ()):
                if len(preview_points) >= PREVIEW_MAX_POINTS:
                    break
                preview_points.append(point)
            if len(preview_points) >= PREVIEW_MAX_POINTS:
                break
        previews.append(
            TrackPreview(
                owner_type=TrackOwnerType(owner_plan.owner_type),
                owner_id=owner_plan.owner_id,
                segment_count=len(owner_plan.track_ids),
                point_count=owner_points,
                decimation_step=owner_plan.decimation_step,
                points=preview_points,
            )
        )

    heatmap: HeatmapGrid | None
    if bbox is not None and point_count > 0:
        heatmap = HeatmapGrid(
            cols=heat_cols,
            rows=heat_rows,
            max_value=max(heat_values),
            values=heat_values,
            bbox_gcj02=[min_lng, min_lat, max_lng, max_lat],
        )
    else:
        heatmap = None

    if event.map_mode != "IMAGE":
        registration: ImageRegistrationResult | None = None
    elif base is None:
        registration = ImageRegistrationResult(
            mode=RegistrationMode.DEGRADED,
            point_count=len(registration_controls),
            matrix=[],
            degraded_reason="NO_BASE_IMAGE",
        )
    else:
        registration = register_image_tracks(
            registration_controls,
            width_px=base.width_px,
            height_px=base.height_px,
            track_extent_m=track_extent,
        )

    leg_detours: list[LegDetourStat] = []
    if control_count >= 1:
        for leg in range(1, control_count + 2):
            stats = leg_stats.get(leg)
            sample_count = stats.sample_count if stats is not None else 0
            direct = direct_distances.get(leg)
            average = (
                stats.sum_m / sample_count
                if stats is not None and sample_count > 0
                else None
            )
            maximum = (
                stats.max_m if stats is not None and sample_count > 0 else None
            )
            ratio = (
                average / direct
                if average is not None and direct is not None and direct > 0.0
                else None
            )
            leg_detours.append(
                LegDetourStat(
                    leg_index=leg,
                    from_seq=leg - 1,
                    to_seq=leg,
                    sample_count=sample_count,
                    direct_distance_m=round(direct, 2) if direct is not None else None,
                    avg_track_distance_m=(
                        round(average, 2) if average is not None else None
                    ),
                    max_track_distance_m=(
                        round(maximum, 2) if maximum is not None else None
                    ),
                    detour_ratio=round(ratio, 4) if ratio is not None else None,
                )
            )

    track_count = len(owner_plans)
    segment_count = sum(len(plan.track_ids) for plan in owner_plans)
    cache_key = (
        f"analysis:v1:{event.id}:{scope.value}:"
        f"{max_uploaded_at if max_uploaded_at is not None else 0}:{segment_count}"
    )
    return EventAnalysisResponse(
        event_id=event.id,
        scope=scope,
        generated_at=utc_now_ms(),
        cache_key=cache_key,
        entry_modes=[EntryMode(mode) for mode in sorted(entry_modes)],
        track_count=track_count,
        segment_count=segment_count,
        point_count=point_count,
        max_uploaded_at=max_uploaded_at,
        heatmap=heatmap,
        registration=registration,
        leg_detours=leg_detours,
        stop_hotspots=_build_stop_hotspots(stop_clusters),
        previews=previews,
    )


def build_segment_details(
    tracks: Sequence[RunTrack],
    *,
    owner_type: TrackOwnerType,
    owner_id: int,
    event_id: int,
) -> tuple[list[TrackSegmentDetail], int | None]:
    """Order one owner's segments (annotating gaps) and decode every point."""

    annotations = annotate_track_gaps(tracks)
    details: list[TrackSegmentDetail] = []
    max_uploaded_at: int | None = None
    for annotation in annotations:
        track = annotation.segment
        if max_uploaded_at is None or track.uploaded_at > max_uploaded_at:
            max_uploaded_at = int(track.uploaded_at)
        details.append(
            TrackSegmentDetail(
                id=track.id,
                owner_type=owner_type,
                owner_id=owner_id,
                event_id=event_id,
                segment_key=track.segment_key,
                segment_seq=track.segment_seq,
                start_boot_id=track.start_boot_id,
                start_elapsed_ms=track.start_elapsed_ms,
                content_sha256=track.content_sha256,
                point_count=track.point_count,
                cleaned_point_count=track.cleaned_point_count,
                total_distance_m=track.total_distance_m,
                uploaded_at=track.uploaded_at,
                break_before=annotation.break_before,
                break_reason=annotation.break_reason,
                points=decode_segment_points(track.points_blob),
            )
        )
    return details, max_uploaded_at


def _expected_list(value: list[str] | None) -> list[str] | None:
    return list(value) if value is not None else None


def load_owner_segments(
    db: Session, owner_type: TrackOwnerType, owner_id: int
) -> TrackSegmentsResponse:
    """Lazily load full ordered segments of one race or training owner."""

    if owner_type == TrackOwnerType.RACE:
        run = get_run(db, owner_id)
        event_id = run.event_id
        track_status = run.track_status
        expected = _expected_list(run.expected_track_segments)
        rows = list(
            db.scalars(
                select(RunTrack).where(
                    RunTrack.owner_type == "RACE",
                    RunTrack.run_id == owner_id,
                )
            ).all()
        )
    else:
        training = get_training_run(db, owner_id)
        event_id = training.event_id
        track_status = training.track_status
        expected = _expected_list(training.expected_track_segments)
        rows = list(
            db.scalars(
                select(RunTrack).where(
                    RunTrack.owner_type == "TRAINING",
                    RunTrack.training_run_id == owner_id,
                )
            ).all()
        )
    details, max_uploaded_at = build_segment_details(
        rows,
        owner_type=owner_type,
        owner_id=owner_id,
        event_id=event_id,
    )
    return TrackSegmentsResponse(
        owner_type=owner_type,
        owner_id=owner_id,
        event_id=event_id,
        track_status=track_status,
        expected_track_segments=expected,
        max_uploaded_at=max_uploaded_at,
        segments=details,
    )


def build_track_reference(db: Session, run: Run) -> TrackReferenceResponse:
    """Arbitration-only full track reference for one race run."""

    event = get_event(db, run.event_id)
    rows = list(
        db.scalars(
            select(RunTrack).where(
                RunTrack.owner_type == "RACE",
                RunTrack.run_id == run.id,
            )
        ).all()
    )
    segments, _max_uploaded_at = build_segment_details(
        rows,
        owner_type=TrackOwnerType.RACE,
        owner_id=run.id,
        event_id=run.event_id,
    )
    registration = registration_for_event(
        db,
        event,
        wgs_points=(
            (point.lng_wgs84, point.lat_wgs84)
            for segment in segments
            for point in segment.points
        ),
    )
    return TrackReferenceResponse(
        run_id=run.id,
        event_id=run.event_id,
        athlete_id=run.athlete_id,
        entry_mode=EntryMode(run.entry_mode),
        track_status=run.track_status,
        expected_track_segments=_expected_list(run.expected_track_segments),
        segments=segments,
        registration=registration,
    )
