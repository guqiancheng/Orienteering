"""Unit tests for track_coverage.py: coverage boundaries, dedup, window, gaps."""

from __future__ import annotations

import json
import base64
import gzip
import hashlib
import tempfile
import unittest
from pathlib import Path

import track_coverage as tc


def make_route(duration_s: int, interval_ms: int = 1000):
    interval_ns = interval_ms * 1_000_000
    start = 1_000_000_000
    injections = [
        {
            "kind": "start",
            "source": "sim-location",
            "elapsedRealtimeNanos": start - 10_000_000,
            "routeId": "unit",
        }
    ]
    samples = []
    for index in range(0, int(duration_s * 1000 / interval_ms)):
        nanos = start + index * interval_ns
        lat = 40.0 + index * 0.00001
        lng = 116.3 + index * 0.00001
        injections.append(
            {
                "kind": "fix",
                "source": "sim-location",
                "routeId": "unit",
                "elapsedRealtimeNanos": nanos,
                "lat": lat,
                "lng": lng,
                "accuracy": 6.0,
            }
        )
        samples.append(
            {
                "bootId": "b1",
                "elapsedRealtimeNanos": nanos + 120_000_000,
                "lat": lat + 0.00002,
                "lng": lng + 0.00002,
                "accuracy": 6.0,
                "provider": "gps",
                "timestamp": 1_700_000_000_000 + index * 1000,
            }
        )
    injections.append(
        {
            "kind": "stop",
            "source": "sim-location",
            "routeId": "unit",
            "elapsedRealtimeNanos": start + int(duration_s * 1_000_000_000),
            "reason": "DURATION_REACHED",
        }
    )
    return injections, samples


class ServerEvidenceTests(unittest.TestCase):
    def envelope(self, points):
        raw = b"".join((json.dumps(point) + "\n").encode() for point in points)
        return {"serial": "test", "runId": 1, "expected": ["segment"], "segments": [{
            "segment_key": "segment", "start_boot_id": "b1", "start_elapsed_ms": 1000,
            "content_sha256": hashlib.sha256(raw).hexdigest(), "point_count": len(points),
            "points_blob": base64.b64encode(gzip.compress(raw)).decode(),
        }]}

    def test_valid_anchor_adds_missing_points_and_deduplicates(self):
        points = [{"elapsed_ms": 120, "lat_wgs84": 40.0, "lng_wgs84": 116.3},
                  {"elapsed_ms": 1120, "lat_wgs84": 40.1, "lng_wgs84": 116.4}]
        native = [{"bootId": "b1", "elapsedRealtimeNanos": 1120000000, "lat": 40.0, "lng": 116.3}]
        merged, detail = tc.merge_server_segments(native, self.envelope(points), 1000000000, 11000000000)
        self.assertEqual(len(merged), 2)
        self.assertEqual(detail["server_added"], 1)
        self.assertEqual(merged[-1]["elapsedRealtimeNanos"], 2120000000)

    def test_uploaded_early_segment_recovers_only_verified_samples(self):
        injections, samples = make_route(300)
        early = samples[:230]
        points = [{"elapsed_ms": round((row["elapsedRealtimeNanos"] - 1000000000) / 1000000),
                   "lat_wgs84": row["lat"], "lng_wgs84": row["lng"]} for row in early]
        snapshots = early[:1] + samples[230:]
        before = tc.analyze_device(injections, snapshots, expected_duration_s=300)
        self.assertFalse(before["pass"])
        merged, detail = tc.merge_server_segments(snapshots, self.envelope(points), 1000000000, 301000000000)
        after = tc.analyze_device(injections, merged, expected_duration_s=300)
        self.assertTrue(after["pass"], after["failures"])
        self.assertEqual(after["samples"]["valid"], 300)
        self.assertEqual(detail["server_added"], 229)

    def test_missing_anchor_manifest_and_digest_are_blocked(self):
        points = [{"elapsed_ms": 120, "lat_wgs84": 40.0, "lng_wgs84": 116.3}]
        envelope = self.envelope(points)
        with self.assertRaisesRegex(ValueError, "identity anchor"):
            tc.merge_server_segments([], envelope, 1000000000, 11000000000)
        envelope["expected"] = ["other"]
        with self.assertRaisesRegex(ValueError, "manifest mismatch"):
            tc.merge_server_segments([], envelope, 1000000000, 11000000000)
        envelope = self.envelope(points)
        envelope["segments"][0]["content_sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            tc.merge_server_segments([], envelope, 1000000000, 11000000000)

    def test_quantized_window_boundary_is_not_counted(self):
        points = [{"elapsed_ms": 120, "lat_wgs84": 40.0, "lng_wgs84": 116.3},
                  {"elapsed_ms": 5000, "lat_wgs84": 40.1, "lng_wgs84": 116.4}]
        native = [{"bootId": "b1", "elapsedRealtimeNanos": 1120000000, "lat": 40.0, "lng": 116.3}]
        merged, detail = tc.merge_server_segments(native, self.envelope(points), 1000000000, 11000000000)
        self.assertEqual(len(merged), 1)
        self.assertEqual(detail["boundary_excluded"], 1)


class AnalyzeDeviceTests(unittest.TestCase):
    def test_full_release_window_passes_with_exact_denominators(self):
        injections, samples = make_route(300)
        result = tc.analyze_device(injections, samples, expected_duration_s=300)
        self.assertTrue(result["pass"], result["failures"])
        self.assertEqual(result["samples"]["valid"], 300)
        self.assertEqual(result["samples"]["expected"], 300)
        self.assertEqual(result["windows"]["valid"], 60)
        self.assertEqual(result["windows"]["expected"], 60)
        self.assertEqual(result["injection"]["count"], 300)
        self.assertEqual(result["max_gap_s"], 1.0)

    def test_quick_window_uses_quick_denominator(self):
        injections, samples = make_route(120)
        result = tc.analyze_device(injections, samples, expected_duration_s=120)
        self.assertTrue(result["pass"], result["failures"])
        self.assertEqual(result["samples"]["expected"], 120)
        self.assertEqual(result["windows"]["expected"], 24)

    def test_lock_window_excludes_setup_and_missing_tail(self):
        injections, samples = make_route(122)
        start = 11_000_000_000
        result = tc.analyze_device(injections, samples, expected_duration_s=120,
                                   start_ns=start, end_ns=start + 120_000_000_000)
        self.assertFalse(result["pass"])
        self.assertEqual(result["samples"]["valid"], 112)
        self.assertEqual(result["injection"]["count"], 112)

    def test_long_feed_cannot_pad_or_exceed_window(self):
        injections, samples = make_route(135)
        result = tc.analyze_device(injections, samples, expected_duration_s=120,
                                   start_ns=1_000_000_000, end_ns=136_000_000_000)
        self.assertEqual(result["injection"]["count"], 120)
        self.assertEqual(result["samples"]["valid"], 120)
        self.assertTrue(result["pass"])


    def test_window_coverage_boundary_57_passes_56_fails(self):
        injections, samples = make_route(300)
        # Empty 3 spaced full five-second windows (15 samples): 57 valid windows / 285 samples.
        # Each dropped window keeps gaps within 10s so max_gap stays under 30s.
        dropped_windows = [index * 20 for index in range(3)]
        drop_indices = {window * 5 + offset for window in dropped_windows for offset in range(5)}
        kept = [s for i, s in enumerate(samples) if i not in drop_indices]
        at_boundary = tc.analyze_device(injections, kept, expected_duration_s=300)
        self.assertTrue(at_boundary["pass"], at_boundary["failures"])
        self.assertEqual(at_boundary["windows"]["valid"], 57)
        self.assertEqual(at_boundary["samples"]["valid"], 285)

        drop_one_more_window = {57 * 5 + offset for offset in range(5)}
        below = tc.analyze_device(
            injections,
            [s for i, s in enumerate(samples) if i not in (drop_indices | drop_one_more_window)],
            expected_duration_s=300,
        )
        self.assertFalse(below["pass"])
        self.assertEqual(below["windows"]["valid"], 56)
        self.assertTrue(any(f.startswith("window_coverage") for f in below["failures"]))

    def test_sample_boundary_285_passes_and_284_fails(self):
        injections, samples = make_route(300)
        # Keep one sample in every window while removing 15 samples overall.
        removed = 0
        kept = []
        for index, sample in enumerate(samples):
            if index % 5 != 0 and removed < 15:
                removed += 1
                continue
            kept.append(sample)
        # Ensure exactly 285 samples and at least one per window.
        self.assertEqual(len(kept), 285)
        at_boundary = tc.analyze_device(injections, kept, expected_duration_s=300)
        self.assertTrue(at_boundary["pass"], at_boundary["failures"])
        self.assertEqual(at_boundary["samples"]["valid"], 285)

        below = tc.analyze_device(injections, kept[:-1], expected_duration_s=300)
        self.assertFalse(below["pass"])
        self.assertEqual(below["samples"]["valid"], 284)
        self.assertTrue(any(f.startswith("sample_coverage") for f in below["failures"]))

    def test_deduplicates_by_nanos_and_route(self):
        injections, samples = make_route(120)
        duplicated = []
        for sample in samples:
            duplicated.append(sample)
            duplicated.append(dict(sample))  # exact elapsedRealtimeNanos duplicate
            near = dict(sample)
            near["elapsedRealtimeNanos"] = sample["elapsedRealtimeNanos"] + 150_000_000
            near["lat"] = sample["lat"] + 0.000001
            near["lng"] = sample["lng"] + 0.000001
            duplicated.append(near)
        result = tc.analyze_device(
            injections,
            duplicated,
            expected_duration_s=120,
            route_tolerance_m=100.0,
        )
        self.assertTrue(result["pass"], result["failures"])
        self.assertEqual(result["samples"]["valid"], 120)
        self.assertEqual(result["samples"]["duplicates_removed"], 240)
        self.assertEqual(result["samples"]["raw_in_window"], 360)

    def test_out_of_window_samples_are_excluded(self):
        injections, samples = make_route(120)
        start = injections[0]["elapsedRealtimeNanos"] + 10_000_000
        end = int(injections[-1]["elapsedRealtimeNanos"])
        outside = [
            {"elapsedRealtimeNanos": start - 1_000_000_000, "lat": 40.0, "lng": 116.3, "provider": "gps"},
            {"elapsedRealtimeNanos": end + 1_000_000_000, "lat": 40.0, "lng": 116.3, "provider": "gps"},
        ]
        result = tc.analyze_device(injections, samples + outside, expected_duration_s=120)
        self.assertTrue(result["pass"], result["failures"])
        self.assertEqual(result["samples"]["raw_in_window"], 120)
        self.assertEqual(result["samples"]["valid"], 120)

    def test_short_window_cannot_shrink_denominator(self):
        injections, samples = make_route(120)
        start = int(injections[0]["elapsedRealtimeNanos"]) + 10_000_000
        short_end = start + 100_000_000_000  # 100s measured for a 180s plan
        result = tc.analyze_device(
            injections,
            samples,
            expected_duration_s=180,
            start_ns=start,
            end_ns=short_end,
        )
        self.assertFalse(result["pass"])
        self.assertTrue(any(f.startswith("window_short") for f in result["failures"]))
        self.assertEqual(result["samples"]["expected"], 180)

    def test_gap_longer_than_30s_fails(self):
        injections, samples = make_route(120)
        gap_start_ns = samples[40]["elapsedRealtimeNanos"]
        gap_end_ns = samples[80]["elapsedRealtimeNanos"]
        kept = [s for s in samples if not (gap_start_ns < s["elapsedRealtimeNanos"] <= gap_end_ns)]
        result = tc.analyze_device(injections, kept, expected_duration_s=120)
        self.assertFalse(result["pass"])
        self.assertTrue(any(f.startswith("max_gap") for f in result["failures"]))

    def test_injection_interruption_fails(self):
        injections, samples = make_route(120)
        injections[1:] = [item for item in injections[1:] if item["kind"] == "stop"] + [
            item for item in injections[1:60]
        ]
        # Re-sort by time so stop marker stays last.
        injections = sorted(injections, key=lambda item: item["elapsedRealtimeNanos"])
        result = tc.analyze_device(injections, samples, expected_duration_s=120)
        self.assertFalse(result["pass"])
        self.assertTrue(any(f.startswith("injection_") for f in result["failures"]))

    def test_off_route_samples_are_excluded_from_coverage(self):
        injections, samples = make_route(120)
        for sample in samples:
            sample["lat"] += 0.01  # ~1.1 km away
        result = tc.analyze_device(injections, samples, expected_duration_s=120)
        self.assertFalse(result["pass"])
        self.assertEqual(result["samples"]["off_route"], 120)
        self.assertEqual(result["samples"]["valid"], 0)
        self.assertTrue(any(f.startswith("sample_coverage") for f in result["failures"]))

    def test_some_off_route_samples_do_not_block_route_coverage(self):
        injections, samples = make_route(120)
        extra = [
            {"elapsedRealtimeNanos": sample["elapsedRealtimeNanos"] + 500_000_000,
             "lat": 22.87, "lng": 113.87, "provider": "network"}
            for sample in samples[::4]
        ]
        result = tc.analyze_device(injections, samples + extra, expected_duration_s=120)
        self.assertTrue(result["pass"], result["failures"])
        self.assertEqual(result["samples"]["off_route"], 30)
        self.assertEqual(result["samples"]["valid"], 120)

    def test_malformed_ndjson_reports_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.ndjson"
            path.write_text('{"ok":1}\nnot-json\n', encoding="utf8")
            with self.assertRaises(ValueError):
                tc.load_ndjson(path)
            out = Path(tmp) / "out.json"
            code = tc.main(
                [
                    "--device-label",
                    "A",
                    "--injection",
                    str(path),
                    "--samples",
                    str(path),
                    "--expected-duration",
                    "120",
                    "--json-out",
                    str(out),
                ]
            )
            self.assertEqual(code, 1)
            payload = json.loads(out.read_text(encoding="utf8"))
            self.assertFalse(payload["pass"])
            self.assertIn("error", payload)


class PendingSettlementTests(unittest.TestCase):
    def test_unresolved_active_segment_fails(self):
        result = tc.check_pending_settlement(
            active_files=["track-bc-1-123.ndjson.active"],
            upload_status="TRACK_UNPUBLISHED_PENDING",
            pending_s=120,
            max_pending_s=60,
        )
        self.assertFalse(result["pass"])
        self.assertEqual(len(result["failures"]), 2)

    def test_long_pending_status_fails_even_without_active_file(self):
        result = tc.check_pending_settlement(
            active_files=[],
            upload_status="TRACK_UNPUBLISHED_PENDING",
            pending_s=61,
            max_pending_s=60,
        )
        self.assertFalse(result["pass"])
        self.assertTrue(any("persisted" in f for f in result["failures"]))

    def test_recording_active_file_is_allowed(self):
        result = tc.check_pending_settlement(
            active_files=["track-bc-1-123.ndjson.active"],
            upload_status="UPLOADING",
            pending_s=5,
            recording=True,
        )
        self.assertTrue(result["pass"])

    def test_settled_upload_passes(self):
        result = tc.check_pending_settlement(
            active_files=[],
            upload_status="UPLOADED",
            pending_s=30,
            max_pending_s=60,
        )
        self.assertTrue(result["pass"])


if __name__ == "__main__":
    unittest.main()
