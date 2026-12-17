"""scripts/simulate_runners.py 的轻量单测（仅标准库，覆盖护栏、占位图与调度逻辑）。"""

from __future__ import annotations

import base64
import contextlib
import importlib.util
import io
import random
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "simulate_runners.py"
_SPEC = importlib.util.spec_from_file_location("simulate_runners", SCRIPT_PATH)
assert _SPEC is not None and _SPEC.loader is not None
sim = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = sim
_SPEC.loader.exec_module(sim)

BASE_ARGS = [
    "--base-url",
    "http://127.0.0.1:18517",
    "--event-id",
    "1",
    "--join-code",
    "ABC123",
]


class GuardrailTests(unittest.TestCase):
    def test_validate_base_url_accepts_loopback_hosts(self) -> None:
        self.assertEqual(
            sim.validate_base_url("http://127.0.0.1:18517/"),
            "http://127.0.0.1:18517",
        )
        self.assertEqual(
            sim.validate_base_url("http://localhost:18517"),
            "http://localhost:18517",
        )
        self.assertEqual(
            sim.validate_base_url("http://[::1]:18517"),
            "http://[::1]:18517",
        )

    def test_validate_base_url_rejects_non_local_and_malformed(self) -> None:
        rejected = [
            "http://example.com:8000",
            "https://192.168.1.20:8000",
            "http://10.0.0.8:8000",
            "http://127.0.0.1.evil.com",
            "ftp://127.0.0.1:8000",
            "127.0.0.1:8000",
            "http://127.0.0.1:8000/api",
            "http://user:pass@127.0.0.1:8000",
            "http://127.0.0.1:8000?x=1",
            "",
        ]
        for base_url in rejected:
            with self.subTest(base_url=base_url):
                with self.assertRaises(sim.GuardrailError):
                    sim.validate_base_url(base_url)

    def test_validate_event_name_requires_test_keyword_unless_overridden(self) -> None:
        sim.validate_event_name("校园百米定向测试赛", allow_any_event=False)
        with self.assertRaises(sim.GuardrailError):
            sim.validate_event_name("校园正式选拔赛", allow_any_event=False)
        sim.validate_event_name("校园正式选拔赛", allow_any_event=True)

    def test_validate_options_rejects_invalid_combinations(self) -> None:
        valid = sim.parse_args(BASE_ARGS)
        sim.validate_options(valid)

        cases = [
            ["--runners", "0"],
            ["--duration", "0"],
            ["--waves", "0"],
            ["--waves", "4", "--runners", "3"],
            ["--race-min", "0"],
            ["--race-min", "10", "--race-max", "5"],
            ["--event-id", "0"],
        ]
        for extra in cases:
            with self.subTest(extra=extra):
                args = sim.parse_args(BASE_ARGS + extra)
                with self.assertRaises(sim.GuardrailError):
                    sim.validate_options(args)

    def test_default_waves_shrink_to_runners_when_unspecified(self) -> None:
        for runners, expected_waves in [(1, 1), (2, 2), (3, 3), (30, 3)]:
            with self.subTest(runners=runners):
                args = sim.parse_args(BASE_ARGS + ["--runners", str(runners)])
                self.assertIsNone(args.waves)
                sim.validate_options(args)
                self.assertEqual(args.waves, expected_waves)
                planned = sim.plan_waves(args.runners, args.waves, args.duration)
                self.assertEqual(len(planned), expected_waves)
                self.assertEqual(sum(w.count for w in planned), runners)

        with self.subTest("explicit waves above runners"):
            args = sim.parse_args(BASE_ARGS + ["--runners", "2", "--waves", "3"])
            with self.assertRaises(sim.GuardrailError):
                sim.validate_options(args)

    def test_main_rejects_remote_base_url_with_nonzero_exit(self) -> None:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            code = sim.main(
                ["--base-url", "http://192.168.1.20:8000", "--event-id", "1", "--join-code", "ABC123"]
            )
        self.assertNotEqual(code, 0)
        self.assertIn("仅允许指向本机", stderr.getvalue())

    def test_parse_args_requires_explicit_target(self) -> None:
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            with self.assertRaises(SystemExit) as ctx:
                sim.parse_args(["--base-url", "http://127.0.0.1:18517"])
        self.assertEqual(ctx.exception.code, 2)

    def test_parse_args_defaults_and_overrides(self) -> None:
        defaults = sim.parse_args(BASE_ARGS)
        self.assertEqual(defaults.runners, 30)
        self.assertEqual(defaults.duration, 180.0)
        self.assertIsNone(defaults.waves)
        sim.validate_options(defaults)
        self.assertEqual(defaults.waves, 3)
        self.assertEqual(defaults.race_min, 40.0)
        self.assertEqual(defaults.race_max, 80.0)
        self.assertFalse(defaults.allow_any_event)
        self.assertIsNone(defaults.image)

        custom = sim.parse_args(
            BASE_ARGS
            + [
                "--runners",
                "6",
                "--duration",
                "20",
                "--waves",
                "2",
                "--race-min",
                "2",
                "--race-max",
                "4",
                "--allow-any-event",
                "--seed",
                "7",
            ]
        )
        self.assertEqual(custom.runners, 6)
        self.assertEqual(custom.duration, 20.0)
        self.assertEqual(custom.waves, 2)
        self.assertEqual(custom.race_min, 2.0)
        self.assertEqual(custom.race_max, 4.0)
        self.assertTrue(custom.allow_any_event)
        self.assertEqual(custom.seed, 7)


class PlaceholderImageTests(unittest.TestCase):
    def test_placeholder_jpeg_bytes_are_valid_baseline_jpeg(self) -> None:
        data = sim.placeholder_jpeg_bytes()
        self.assertEqual(data, base64.b64decode(sim.PLACEHOLDER_JPEG_BASE64))
        self.assertGreater(len(data), 100)
        self.assertTrue(data.startswith(b"\xff\xd8"))
        self.assertTrue(data.endswith(b"\xff\xd9"))
        self.assertIn(b"JFIF", data)
        self.assertIn(b"\xff\xc0", data)  # SOF0
        self.assertIn(b"\xff\xda", data)  # SOS

    def test_placeholder_jpeg_decodes_with_pil_when_available(self) -> None:
        try:
            from PIL import Image
        except ImportError:  # pragma: no cover - 仅标准库环境下跳过解码校验
            self.skipTest("Pillow not installed")
        with Image.open(io.BytesIO(sim.placeholder_jpeg_bytes())) as image:
            self.assertEqual(image.format, "JPEG")
            self.assertEqual(image.size, (16, 16))

    def test_load_image_bytes_prefers_external_file(self) -> None:
        self.assertEqual(sim.load_image_bytes(None), sim.placeholder_jpeg_bytes())
        with self.assertRaises(sim.GuardrailError):
            sim.load_image_bytes(str(SCRIPT_PATH / "not-exists.jpg"))


class SchedulingTests(unittest.TestCase):
    def test_plan_waves_default_three_minutes_three_waves(self) -> None:
        waves = sim.plan_waves(30, 3, 180)
        self.assertEqual([w.offset_seconds for w in waves], [0, 60, 120])
        self.assertEqual([w.count for w in waves], [10, 10, 10])
        self.assertEqual(sum(w.count for w in waves), 30)

    def test_plan_waves_distributes_remainder_and_single_wave(self) -> None:
        waves = sim.plan_waves(10, 3, 90)
        self.assertEqual([w.offset_seconds for w in waves], [0, 30, 60])
        self.assertEqual([w.count for w in waves], [4, 3, 3])

        single = sim.plan_waves(5, 1, 20)
        self.assertEqual(len(single), 1)
        self.assertEqual(single[0].offset_seconds, 0)
        self.assertEqual(single[0].count, 5)

        with self.assertRaises(ValueError):
            sim.plan_waves(2, 3, 60)

    def test_split_offsets_are_ordered_and_inside_race(self) -> None:
        offsets = sim.split_offsets_ms(60_000, 5)
        self.assertEqual(offsets, [10_000, 20_000, 30_000, 40_000, 50_000])
        self.assertEqual(offsets, sorted(set(offsets)))
        self.assertTrue(all(0 < offset < 60_000 for offset in offsets))
        self.assertEqual(sim.split_offsets_ms(4_000, 1), [2_000])

    def test_race_duration_sampling_stays_in_range(self) -> None:
        rng = random.Random(20261217)
        samples = [rng.uniform(40, 80) for _ in range(50)]
        self.assertTrue(all(40 <= value <= 80 for value in samples))


class ActionAndMultipartTests(unittest.TestCase):
    class _FixedRandom:
        def __init__(self, value: float) -> None:
            self._value = value

        def random(self) -> float:
            return self._value

    def test_choose_action_only_appeals_invalid_with_probability(self) -> None:
        self.assertEqual(sim.choose_action("INVALID", self._FixedRandom(0.1)), "appeal")
        self.assertEqual(sim.choose_action("INVALID", self._FixedRandom(0.9)), "confirm")
        self.assertEqual(sim.choose_action("VALID", self._FixedRandom(0.0)), "confirm")
        self.assertEqual(sim.choose_action(None, self._FixedRandom(0.0)), "confirm")

    def test_encode_multipart_contains_fields_and_file(self) -> None:
        body, content_type = sim.encode_multipart(
            fields={"seq": "1", "captured_boot_id": "sim-boot"},
            files={"photo": ("test.jpg", b"\xff\xd8test\xff\xd9", "image/jpeg")},
        )
        boundary = content_type.split("boundary=", 1)[1].encode("utf-8")
        self.assertIn(b'name="seq"', body)
        self.assertIn(b"1\r\n", body)
        self.assertIn(b'name="captured_boot_id"', body)
        self.assertIn(b'name="photo"; filename="test.jpg"', body)
        self.assertIn(b"Content-Type: image/jpeg", body)
        self.assertIn(b"\xff\xd8test\xff\xd9", body)
        self.assertTrue(body.endswith(b"--" + boundary + b"--\r\n"))


class SummaryTests(unittest.TestCase):
    def test_summary_keeps_execution_finish_and_valid_counts_independent(self) -> None:
        outcomes = [
            sim.RunnerOutcome(index=1, finished=True, outcome="VALID", action="confirm"),
            sim.RunnerOutcome(index=2, finished=True, outcome="INVALID", action="appeal"),
            sim.RunnerOutcome(index=3, finished=True, error="upload failed"),
            sim.RunnerOutcome(index=4, error="join failed"),
        ]
        output = io.StringIO()
        with patch.object(sim, "run_simulation", return_value=outcomes):
            with contextlib.redirect_stdout(output):
                self.assertEqual(sim.main(BASE_ARGS), 1)
        self.assertIn("执行成功 2 人，执行失败 2 人；冲线 3 人，成绩有效 1 人", output.getvalue())


if __name__ == "__main__":
    unittest.main()
