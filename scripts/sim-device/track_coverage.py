"""D04/D05 track coverage and settlement analysis for SIM-DEVICE.

Pure standard-library analysis over two independent evidence sources:
  * injection log written by com.orienteering.sim.location (feed.ndjson)
  * native track segment NDJSON written by the runner app

Thresholds are evaluated per device; two devices are never averaged and the
denominator is never shortened to the measured span.
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import math
import sys
from pathlib import Path
from typing import Any, Iterable

WINDOW_S = 5.0
EXPECTED_INTERVAL_S = 1.0
MIN_WINDOW_RATIO = 0.95
MIN_SAMPLE_RATIO = 0.95
MAX_GAP_S = 30.0
MIN_INJECTION_RATIO = 0.99
ROUTE_TOLERANCE_M = 60.0
NEAR_DUPLICATE_WINDOW_S = 0.5
NEAR_DUPLICATE_DISTANCE_M = 3.0
DURATION_TOLERANCE_S = 1.5


def load_ndjson(path: str | Path) -> list[dict[str, Any]]:
    """Load non-empty JSON lines; raises ValueError on malformed lines."""
    rows: list[dict[str, Any]] = []
    with Path(path).open("r", encoding="utf8") as handle:
        for line_no, raw in enumerate(handle, start=1):
            text = raw.strip()
            if not text:
                continue
            try:
                item = json.loads(text)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid NDJSON at line {line_no}: {exc}") from exc
            if not isinstance(item, dict):
                raise ValueError(f"NDJSON line {line_no} is not an object")
            rows.append(item)
    return rows


def merge_server_segments(native: list[dict[str, Any]], envelope: dict[str, Any], start: int, end: int) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Use only run-bound, digest-verified segments anchored to an observed native point.

    Reconstructed times have up to 1.5ms error. Boundary-adjacent points are
    excluded and gap calculation is inflated below; ambiguous evidence fails closed.
    """
    expected = envelope.get("expected")
    segments = envelope.get("segments")
    if not isinstance(expected, list) or not expected or not isinstance(segments, list):
        raise ValueError("Missing sealed segment manifest")
    keys = [segment.get("segment_key") for segment in segments]
    if len(set(keys)) != len(keys) or len(set(expected)) != len(expected) or set(keys) != set(expected):
        raise ValueError("Uploaded segment manifest mismatch")
    if not envelope.get("runId") or not envelope.get("serial"):
        raise ValueError("Missing device/run binding")
    merged = list(native)
    added = 0
    excluded_boundary = 0
    for segment in segments:
        try:
            raw = gzip.decompress(base64.b64decode(segment["points_blob"], validate=True))
            if hashlib.sha256(raw).hexdigest().lower() != segment["content_sha256"].lower():
                raise ValueError("Segment digest mismatch")
            points = [json.loads(line) for line in raw.splitlines() if line.strip()]
            if len(points) != segment["point_count"] or not points:
                raise ValueError("Segment point count mismatch")
            base = int(segment["start_elapsed_ms"]) * 1_000_000
            boot = segment["start_boot_id"]
            converted = [{"elapsedRealtimeNanos": base + int(point["elapsed_ms"]) * 1_000_000,
                          "lat": float(point["lat_wgs84"]), "lng": float(point["lng_wgs84"]),
                          "bootId": boot, "evidence_source": "server"} for point in points]
        except (KeyError, TypeError, OverflowError, OSError) as exc:
            raise ValueError("Invalid server segment") from exc
        if any(not math.isfinite(point[axis]) for point in converted for axis in ("lat", "lng")):
            raise ValueError("Invalid server coordinates")
        relevant = [point for point in converted if start - 2_000_000 <= point["elapsedRealtimeNanos"] < end + 2_000_000]
        if not relevant:
            continue
        def same(raw_point: dict[str, Any], point: dict[str, Any]) -> bool:
            try:
                return (raw_point.get("bootId") == boot and
                        abs(int(raw_point["elapsedRealtimeNanos"]) - point["elapsedRealtimeNanos"]) <= 1_500_000 and
                        float(raw_point["lat"]) == point["lat"] and float(raw_point["lng"]) == point["lng"])
            except (KeyError, ValueError, TypeError):
                return False
        if not any(same(raw_point, point) for point in relevant for raw_point in native):
            raise ValueError("Server segment has no native identity anchor")
        for point in relevant:
            if any(same(raw_point, point) for raw_point in native):
                continue
            t = point["elapsedRealtimeNanos"]
            # Never infer inclusion in a window or 5s bucket near a quantized boundary.
            if t - start < 2_000_000 or end - t <= 2_000_000 or (t - start) % 5_000_000_000 < 2_000_000 or (t - start) % 5_000_000_000 > 4_998_000_000:
                excluded_boundary += 1
                continue
            merged.append(point)
            added += 1
    return merged, {"server_segments": len(segments), "server_added": added, "boundary_excluded": excluded_boundary}


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    radius = 6_371_000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    return 2.0 * radius * math.asin(min(1.0, math.sqrt(a)))


def _injection_fixes(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    fixes = []
    for row in rows:
        if row.get("kind", "fix") != "fix":
            continue
        if row.get("source") != "sim-location":
            continue
        if not isinstance(row.get("elapsedRealtimeNanos"), (int, float)):
            continue
        fixes.append(row)
    fixes.sort(key=lambda item: int(item["elapsedRealtimeNanos"]))
    return fixes


def _marker_nanos(rows: Iterable[dict[str, Any]], kind: str) -> int | None:
    for row in rows:
        if row.get("kind") == kind and isinstance(row.get("elapsedRealtimeNanos"), (int, float)):
            return int(row["elapsedRealtimeNanos"])
    return None


def _resolve_window(
    injection_rows: list[dict[str, Any]],
    start_ns: int | None,
    end_ns: int | None,
) -> tuple[int, int]:
    start = start_ns if start_ns is not None else _marker_nanos(injection_rows, "start")
    end = end_ns if end_ns is not None else _marker_nanos(injection_rows, "stop")
    fixes = _injection_fixes(injection_rows)
    if start is None and fixes:
        start = int(fixes[0]["elapsedRealtimeNanos"])
    if end is None and fixes:
        end = int(fixes[-1]["elapsedRealtimeNanos"])
    if start is None or end is None or end <= start:
        raise ValueError("Unable to resolve a positive measurement window from inputs")
    return int(start), int(end)


def _nearest_injection(
    nanos: int,
    lat: float,
    lng: float,
    injections: list[dict[str, Any]],
    time_bound_ns: int | None = None,
) -> tuple[float | None, dict[str, Any] | None]:
    """Nearest injection point in time (within time bound when provided)."""
    best_time: tuple[int, dict[str, Any]] | None = None
    for item in injections:
        delta = abs(int(item["elapsedRealtimeNanos"]) - nanos)
        if time_bound_ns is not None and delta > time_bound_ns:
            continue
        if best_time is None or delta < best_time[0]:
            best_time = (delta, item)
    if best_time is None:
        return None, None
    item = best_time[1]
    return haversine_m(lat, lng, float(item["lat"]), float(item["lng"])), item


def analyze_device(
    injection_rows: list[dict[str, Any]],
    sample_rows: Iterable[dict[str, Any]],
    *,
    expected_duration_s: float,
    expected_interval_ms: int = 1000,
    window_s: float = WINDOW_S,
    start_ns: int | None = None,
    end_ns: int | None = None,
    route_tolerance_m: float = ROUTE_TOLERANCE_M,
    max_gap_s: float = MAX_GAP_S,
    min_sample_ratio: float = MIN_SAMPLE_RATIO,
    min_window_ratio: float = MIN_WINDOW_RATIO,
    min_injection_ratio: float = MIN_INJECTION_RATIO,
    duration_tolerance_s: float = DURATION_TOLERANCE_S,
) -> dict[str, Any]:
    if expected_duration_s <= 0 or expected_interval_ms <= 0 or window_s <= 0:
        raise ValueError("Durations and intervals must be positive")
    interval_ns = int(expected_interval_ms) * 1_000_000
    window_ns = int(window_s * 1_000_000_000)
    start, end = _resolve_window(injection_rows, start_ns, end_ns)
    # Ignore setup/tail fixes even when the feed outlives the planned lock interval.
    planned_end = start + round(expected_duration_s * 1_000_000_000)
    end = min(end, planned_end)
    span_s = (end - start) / 1_000_000_000.0

    # Denominators come from the planned window, never from the measured sample count.
    expected_samples = max(1, int(math.ceil(expected_duration_s * 1000.0 / expected_interval_ms)))
    expected_windows = max(1, int(math.ceil(expected_duration_s / window_s)))
    required_samples = int(math.ceil(expected_samples * min_sample_ratio))
    required_windows = int(math.ceil(expected_windows * min_window_ratio))
    required_injections = int(math.ceil(expected_samples * min_injection_ratio))

    failures: list[str] = []
    if span_s + duration_tolerance_s < expected_duration_s:
        failures.append(
            f"window_short: measured {span_s:.2f}s < required {expected_duration_s:.2f}s"
        )

    injections = _injection_fixes(injection_rows)
    injections_in_window = [
        item for item in injections if start <= int(item["elapsedRealtimeNanos"]) < end
    ]
    injection_count = len(injections_in_window)
    injection_ratio = injection_count / expected_samples
    if injection_count < required_injections:
        failures.append(
            f"injection_incomplete: {injection_count}/{expected_samples} < {min_injection_ratio:.0%}"
        )
    injection_gaps = []
    previous = start
    for item in injections_in_window:
        nanos = int(item["elapsedRealtimeNanos"])
        injection_gaps.append((nanos - previous) / 1e9)
        previous = nanos
    injection_gaps.append((end - previous) / 1e9)
    injection_max_gap_s = max(injection_gaps) if injection_gaps else span_s
    if injection_max_gap_s > max_gap_s:
        failures.append(
            f"injection_gap: {injection_max_gap_s:.2f}s > {max_gap_s:.1f}s"
        )

    raw_samples: list[dict[str, Any]] = []
    for row in sample_rows:
        nanos = row.get("elapsedRealtimeNanos")
        if not isinstance(nanos, (int, float)):
            continue
        nanos_i = int(nanos)
        if nanos_i < start or nanos_i >= end:
            continue
        try:
            lat = float(row["lat"])
            lng = float(row["lng"])
        except (KeyError, TypeError, ValueError):
            continue
        raw_samples.append(
            {
                "nanos": nanos_i,
                "lat": lat,
                "lng": lng,
                "provider": row.get("provider", ""),
                "source": row.get("evidence_source", "native"),
                "raw": row,
            }
        )
    raw_samples.sort(key=lambda item: item["nanos"])

    # Deduplicate by elapsedRealtimeNanos and route match (duplicates that land on
    # the same route position within a short window are counted once).
    unique: list[dict[str, Any]] = []
    duplicates_removed = 0
    seen_nanos: set[int] = set()
    time_bound_ns = 5_000_000_000
    for sample in raw_samples:
        nanos = sample["nanos"]
        if nanos in seen_nanos:
            duplicates_removed += 1
            continue
        if unique:
            last = unique[-1]
            delta_ns = nanos - last["nanos"]
            if (
                delta_ns < int(NEAR_DUPLICATE_WINDOW_S * 1_000_000_000) + (3_000_000 if "server" in (sample["source"], last["source"]) else 0)
                and haversine_m(sample["lat"], sample["lng"], last["lat"], last["lng"])
                <= NEAR_DUPLICATE_DISTANCE_M
            ):
                nearest_dist, _ = _nearest_injection(
                    nanos, sample["lat"], sample["lng"], injections_in_window, time_bound_ns
                )
                last_dist, _ = _nearest_injection(
                    last["nanos"], last["lat"], last["lng"], injections_in_window, time_bound_ns
                )
                if (
                    "server" in (sample["source"], last["source"])
                    or (nearest_dist is not None
                    and last_dist is not None
                    and nearest_dist <= route_tolerance_m
                    and last_dist <= route_tolerance_m)
                ):
                    duplicates_removed += 1
                    continue
        seen_nanos.add(nanos)
        unique.append(sample)

    valid_samples: list[dict[str, Any]] = []
    off_route = 0
    off_route_details: list[dict[str, Any]] = []
    window_buckets: set[int] = set()
    for sample in unique:
        distance, _ = _nearest_injection(
            sample["nanos"], sample["lat"], sample["lng"], injections_in_window, time_bound_ns
        )
        # A quantized point is valid only when both ends of its time uncertainty
        # satisfy the same route test; do not let rounding turn a failure into a pass.
        if sample["source"] == "server":
            edges = [_nearest_injection(sample["nanos"] + delta, sample["lat"], sample["lng"],
                                        injections_in_window, time_bound_ns)
                     for delta in (-2_000_000, 2_000_000)]
            if (any(value is None or value > route_tolerance_m for value, _ in edges)
                    or edges[0][1] is not edges[1][1]):
                distance = None
        if distance is None or distance > route_tolerance_m:
            off_route += 1
            if len(off_route_details) < 10:
                off_route_details.append(
                    {
                        "elapsedRealtimeNanos": sample["nanos"],
                        "distanceM": None if distance is None else round(distance, 2),
                    }
                )
            continue
        valid_samples.append(sample)
        bucket = (sample["nanos"] - start) // window_ns
        if 0 <= bucket < expected_windows:
            window_buckets.add(int(bucket))

    valid_sample_count = len(valid_samples)
    sample_ratio = valid_sample_count / expected_samples
    valid_window_count = len(window_buckets)
    window_ratio = valid_window_count / expected_windows
    if valid_sample_count < required_samples:
        failures.append(
            f"sample_coverage: {valid_sample_count}/{expected_samples} < {required_samples}"
        )
    if valid_window_count < required_windows:
        failures.append(
            f"window_coverage: {valid_window_count}/{expected_windows} < {required_windows}"
        )
    # Non-route samples (for example a stale cached network-provider fix) are excluded from
    # the route-matched coverage count above; they never inflate coverage and are reported.

    gaps = []
    previous_ns = start
    for sample in valid_samples:
        gaps.append((sample["nanos"] - previous_ns) / 1e9)
        previous_ns = sample["nanos"]
    gaps.append((end - previous_ns) / 1e9)
    max_gap_s_measured = max(gaps) if gaps else span_s
    if max_gap_s_measured > max_gap_s:
        failures.append(f"max_gap: {max_gap_s_measured:.2f}s > {max_gap_s:.1f}s")

    return {
        "pass": len(failures) == 0,
        "failures": failures,
        "window": {
            "start_elapsed_ns": start,
            "end_elapsed_ns": end,
            "duration_s": round(span_s, 3),
            "expected_duration_s": expected_duration_s,
            "expected_interval_ms": expected_interval_ms,
            "window_s": window_s,
        },
        "thresholds": {
            "min_sample_ratio": min_sample_ratio,
            "min_window_ratio": min_window_ratio,
            "min_injection_ratio": min_injection_ratio,
            "max_gap_s": max_gap_s,
            "route_tolerance_m": route_tolerance_m,
            "required_samples": required_samples,
            "required_windows": required_windows,
            "required_injections": required_injections,
        },
        "injection": {
            "count": injection_count,
            "expected": expected_samples,
            "ratio": round(injection_ratio, 4),
            "max_gap_s": round(injection_max_gap_s, 3),
        },
        "samples": {
            "raw_in_window": len(raw_samples),
            "duplicates_removed": duplicates_removed,
            "off_route": off_route,
            "off_route_samples": off_route_details,
            "valid": valid_sample_count,
            "expected": expected_samples,
            "ratio": round(sample_ratio, 4),
        },
        "windows": {
            "valid": valid_window_count,
            "expected": expected_windows,
            "ratio": round(window_ratio, 4),
        },
        "max_gap_s": round(max_gap_s_measured, 3),
    }


def check_pending_settlement(
    *,
    active_files: Iterable[str],
    upload_status: str,
    pending_s: float,
    max_pending_s: float = 60.0,
    recording: bool = False,
) -> dict[str, Any]:
    """D05 pending settlement: leftover .ndjson.active or a stuck pending status fails."""
    active = [name for name in active_files if name.endswith(".ndjson.active")]
    failures: list[str] = []
    if active and not recording:
        failures.append("active_segment_left_unpublished: " + ", ".join(active))
    if upload_status == "TRACK_UNPUBLISHED_PENDING" and pending_s > max_pending_s:
        failures.append(
            f"TRACK_UNPUBLISHED_PENDING_persisted: {pending_s:.1f}s > {max_pending_s:.1f}s"
        )
    return {
        "pass": len(failures) == 0,
        "failures": failures,
        "active_files": sorted(active),
        "upload_status": upload_status,
        "pending_s": pending_s,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Analyze one device's D04 track coverage")
    parser.add_argument("--device-label", required=True)
    parser.add_argument("--injection", required=True, help="feed.ndjson from sim-location")
    parser.add_argument("--samples", required=True, help="native app NDJSON segment(s)")
    parser.add_argument("--samples-extra", action="append", default=[])
    parser.add_argument("--server-segments")
    parser.add_argument("--expected-duration", type=float, required=True, help="planned seconds; denominator is never shortened")
    parser.add_argument("--expected-interval-ms", type=int, default=1000)
    parser.add_argument("--start-ns", type=int)
    parser.add_argument("--end-ns", type=int)
    parser.add_argument("--max-gap", type=float, default=MAX_GAP_S)
    parser.add_argument("--route-tolerance", type=float, default=ROUTE_TOLERANCE_M)
    parser.add_argument("--json-out")
    args = parser.parse_args(argv)

    try:
        injection_rows = load_ndjson(args.injection)
        sample_rows: list[dict[str, Any]] = []
        for path in [args.samples, *args.samples_extra]:
            sample_rows.extend(load_ndjson(path))
        evidence = None
        if args.server_segments:
            if args.start_ns is None or args.end_ns is None:
                raise ValueError("Server segments require an explicit lock window")
            envelope = json.loads(Path(args.server_segments).read_text(encoding="utf8"))
            if envelope.get("role") != args.device_label:
                raise ValueError("Server segment role mismatch")
            sample_rows, evidence = merge_server_segments(sample_rows, envelope, args.start_ns, args.end_ns)
        result = analyze_device(
            injection_rows,
            sample_rows,
            expected_duration_s=args.expected_duration,
            expected_interval_ms=args.expected_interval_ms,
            start_ns=args.start_ns,
            end_ns=args.end_ns,
            max_gap_s=args.max_gap,
            route_tolerance_m=args.route_tolerance,
        )
        if evidence is not None:
            result["evidence_sources"] = evidence
            # Quantized server timestamps cannot prove a gap right at the limit.
            if evidence["server_added"] and result["max_gap_s"] >= args.max_gap - 0.003:
                result["pass"] = False
                result["failures"].append("server_time_precision: gap too close to threshold")
        result["device_label"] = args.device_label
    except (OSError, ValueError) as exc:
        failure = {"device_label": args.device_label, "pass": False, "error": str(exc)}
        if args.json_out:
            Path(args.json_out).write_text(json.dumps(failure, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
        print(json.dumps(failure, ensure_ascii=False))
        return 1
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf8")
    print(text)
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
