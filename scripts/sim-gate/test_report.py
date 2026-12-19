import hashlib
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_audit  # noqa: E402
import report  # noqa: E402

HERE = Path(__file__).resolve().parent
MANIFEST_PATH = HERE / "manifest.json"
MANIFEST = json.loads(MANIFEST_PATH.read_text(encoding="utf8"))
COMMIT = "7cda733f3fa6dd8fe5131a7062a62c53ac15ad1f"
ALL_GATES = MANIFEST["required"]["gates"]
STORIES = MANIFEST["required"]["stories"]
SCENARIOS = MANIFEST["required"]["device_scenarios"]
ASSERTIONS = MANIFEST["assertions"]


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(ts))


def gate_entry(gate_id):
    entry = {
        "id": gate_id,
        "title": f"gate {gate_id}",
        "status": "PASS",
        "passed": True,
        "passed_count": 1,
        "failed_count": 0,
        "skipped_count": 0,
        "total": 1,
        "duration_s": 0.1,
        "steps": [
            {
                "name": "step",
                "kind": "pytest",
                "passed": True,
                "passed_count": 1,
                "failed_count": 0,
                "skipped_count": 0,
                "total": 1,
                "duration_s": 0.1,
            }
        ],
        "warnings": [],
    }
    if gate_id == "G27":
        entry["metrics"] = {
            "status": "passed",
            "runners": 50,
            "member_runs": 38,
            "lightweight_runs": 12,
            "elapsed_s": 2.5,
            "corruptions": 0,
            "thresholds": {"corruptions_max": 0, "runner_count": 50},
            "threshold_results": {"corruptions": True, "runners": True},
        }
    if gate_id == "G28":
        entry["metrics"] = {
            "status": "passed",
            "p95_ms": 120.0,
            "native_peak_mb": 12.0,
            "thresholds": {"p95_ms_max": 1500, "sqlite_native_peak_mb_max": 64},
            "threshold_results": {"p95": True, "native_peak": True},
        }
    return entry


def d04_coverage(duration):
    if duration >= 1800:
        sample_expected, sample_valid = 1800, 1750
        window_expected, window_valid = 360, 350
        injection_expected, injection_count = 90, 90
    else:
        sample_expected, sample_valid = 120, 115
        window_expected, window_valid = 24, 23
        injection_expected, injection_count = 12, 12
    return {
        "window": {
            "expected_duration_s": duration,
            "duration_s": duration,
            "start_elapsed_ns": 0,
            "end_elapsed_ns": int(duration * 1_000_000_000),
        },
        "samples": {
            "expected": sample_expected,
            "valid": sample_valid,
            "ratio": round(sample_valid / sample_expected, 4),
        },
        "windows": {
            "expected": window_expected,
            "valid": window_valid,
            "ratio": round(window_valid / window_expected, 4),
        },
        "injection": {
            "expected": injection_expected,
            "count": injection_count,
            "ratio": round(injection_count / injection_expected, 4),
        },
        "max_gap_s": 5.0,
        "pass": True,
        "thresholds": {
            "min_sample_ratio": 0.95,
            "min_window_ratio": 0.95,
            "min_injection_ratio": 0.99,
            "max_gap_s": 30.0,
            "required_samples": 1710 if duration >= 1800 else int(sample_expected * 0.95),
            "required_windows": 342 if duration >= 1800 else int(window_expected * 0.95),
        },
    }


def make_audit(workspace, now_iso, *, status="PASS", diagnostic=False, signing_verified=True, reason=""):
    apk = workspace / "release" / "app-release.apk"
    apk.parent.mkdir(parents=True, exist_ok=True)
    apk.write_bytes(b"fake-release-apk-bytes")
    apk_sha = hashlib.sha256(apk.read_bytes()).hexdigest()
    binding = {
        "commit_full": COMMIT,
        "branch": "feat/sim-gate",
        "version_code": "1",
        "version_name": "1.0",
        "apk_sha256": apk_sha,
        "toolchain": {"git": "git version 2", "java": "openjdk 21"},
        "signature_verified": signing_verified,
        "signature_certificates_sha256": ["ab12"] if signing_verified else [],
    }
    r03_status = "PASS" if signing_verified else "DIAGNOSTIC"
    audit = {
        "schema_version": 1,
        "kind": "release-apk-audit",
        "generated_at": now_iso,
        "status": status,
        "diagnostic_only": diagnostic,
        "release_eligible": status == "PASS" and signing_verified,
        "commit": {"full": COMMIT, "branch": "feat/sim-gate"},
        "apk": {
            "path": str(apk),
            "sha256": apk_sha,
            "size_bytes": apk.stat().st_size,
            "application_id": "com.orienteering.app",
            "version_code": "1",
            "version_name": "1.0",
        },
        "toolchain": {"git": "git version 2", "java": "openjdk 21"},
        "signature": {
            "verified": signing_verified,
            "reason": reason,
            "certificates_sha256": ["ab12"] if signing_verified else [],
        },
        "binding": binding,
        "binding_digest": release_audit.binding_digest(binding),
        "checks": [
            {"id": "R01", "title": "static", "status": "PASS", "passed": True, "issues": []},
            {"id": "R02", "title": "baseline", "status": "PASS", "passed": True, "issues": [], "details": {}},
            {
                "id": "R03",
                "title": "binding",
                "status": r03_status,
                "passed": r03_status == "PASS",
                "diagnostic_only": r03_status == "DIAGNOSTIC",
                "issues": [],
                "diagnostics": [] if r03_status == "PASS" else [{"code": "SIGNATURE_DIAGNOSTIC_ONLY", "message": reason}],
            },
        ],
        "inventory": {},
        "baseline": {},
        "warnings": [],
    }
    if status == "DIAGNOSTIC":
        audit["checks"][2]["status"] = "DIAGNOSTIC"
        audit["checks"][2]["passed"] = False
        audit["signature"]["verified"] = False
    path = workspace / "release" / "release-audit.json"
    path.write_text(json.dumps(audit, ensure_ascii=False, indent=2), encoding="utf8")
    return audit


def build_fixture(workspace, *, mode="Release", scenario="", now=None, release_audit_status="PASS",
                  release_diagnostic=False, release_signed=True, device_mode=None,
                  restore_complete=True, precheck_ok=True, scenarios_override=None, gates_override=None,
                  stories_override=None, d04_duration=None):
    now = time.time() if now is None else now
    now_s = iso(now)
    started = now - 300
    device_mode = device_mode or ("Release" if mode == "Release" else "Quick")
    (workspace / "reports").mkdir(parents=True, exist_ok=True)
    for sub in ("l0/base", "l0/g27", "l0/g28", "l1/pc", "l2/device", "release"):
        (workspace / sub).mkdir(parents=True, exist_ok=True)

    def write_json(path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf8")

    base_gates = [g for g in ALL_GATES if g not in ("G27", "G28")]
    parts = {"base": base_gates, "g27": ["G27"], "g28": ["G28"]}
    reports_map = {}
    for part, gate_ids in parts.items():
        gate_entries = []
        for gid in gate_ids:
            entry = gate_entry(gid)
            if gates_override and gid in gates_override:
                entry.update(gates_override[gid])
            gate_entries.append(entry)
        report_obj = {
            "schema_version": 1,
            "kind": "pre-device-gates-report",
            "summary": {
                "commit": COMMIT,
                "generated_at": now_s,
                "duration_s": 2.0,
                "exit_code": 0,
                "environment": {"working_tree_dirty_files": 0},
                "warnings": [],
            },
            "gates": gate_entries,
        }
        rel = f"l0/{part}/pre-device-gates-report.json"
        write_json(workspace / rel, report_obj)
        reports_map[part] = rel

    stories = []
    for sid in STORIES:
        evidence = workspace / "l1" / "pc" / "evidence" / sid
        evidence.mkdir(parents=True, exist_ok=True)
        write_json(evidence / "checks.json", {"scenario": sid, "assertion_ids": ASSERTIONS[sid], "details": {}})
        write_json(evidence / "tests.json", {"stats": {"expected": 1, "unexpected": 0, "skipped": 0, "flaky": 0}})
        story = {
            "scenario": sid,
            "status": "PASS",
            "passed": 1,
            "failed": 0,
            "skipped": 0,
            "duration_s": 1.5,
            "assertion_ids": ASSERTIONS[sid],
            "evidence": str(evidence),
        }
        if stories_override and sid in stories_override:
            story.update(stories_override[sid])
        stories.append(story)
    pc_exit = 0 if all(story["status"] == "PASS" for story in stories) else 1
    write_json(
        workspace / "l1" / "pc" / "pc.json",
        {"run_id": "pc", "commit": COMMIT, "mode": "PC", "release_eligible": False, "stories": stories, "exit_code": pc_exit},
    )
    write_json(
        workspace / "l1" / "pc" / "pc-run.json",
        {
            "schema_version": 1,
            "kind": "sim-pc-run",
            "run_id": "pc",
            "commit": COMMIT,
            "mode": "PC",
            "started_at": iso(started),
            "generated_at": now_s,
            "exit_code": pc_exit,
            "report_path": "pc.json",
            "release_eligible": False,
        },
    )

    if scenarios_override is not None:
        scenario_ids = scenarios_override
    elif mode == "Diagnostic":
        scenario_ids = [scenario or "D05"]
    else:
        scenario_ids = SCENARIOS
    device_scenarios = []
    for sid in scenario_ids:
        evidence = workspace / "l2" / "device" / "evidence" / sid
        evidence.mkdir(parents=True, exist_ok=True)
        result = {
            "scenario": sid,
            "mode": device_mode,
            "status": "PASS",
            "passed": 1,
            "failed": 0,
            "skipped": 0,
            "duration_s": 6.0,
            "assertion_ids": ASSERTIONS[sid],
            "checks": [{"id": aid, "ok": True, "evidence": f"{sid}-{aid}.json"} for aid in ASSERTIONS[sid]],
            "details": {},
            "commit": COMMIT,
            "run_id": f"device-{sid}",
        }
        if sid == "D04":
            duration = d04_duration if d04_duration is not None else (1800 if device_mode == "Release" else 120)
            result["details"] = {"coverage_A": d04_coverage(duration), "coverage_B": d04_coverage(duration)}
            result["duration_s"] = duration
        write_json(evidence / "result.json", result)
        scenario = {
            "scenario": sid,
            "mode": device_mode,
            "status": "PASS",
            "passed": 1,
            "failed": 0,
            "skipped": 0,
            "duration_s": result["duration_s"],
            "assertion_ids": ASSERTIONS[sid],
            "evidence": str(evidence),
            "restore_ok": True,
        }
        device_scenarios.append(scenario)
    devices = [
        {"role": "A", "serial": "SERIAL-A", "model": "25128PNA1C", "android_release": "16", "sdk": "36"},
        {"role": "B", "serial": "SERIAL-B", "model": "2203121C", "android_release": "14", "sdk": "34"},
    ]
    if isinstance(restore_complete, dict) and restore_complete.get("single_device"):
        devices = devices[:1]
        restore_complete = True
    write_json(
        workspace / "l2" / "device" / "device.json",
        {
            "schema_version": 1,
            "kind": "sim-device-run",
            "run_id": "device",
            "commit": COMMIT,
            "mode": device_mode,
            "generated_at": now_s,
            "exit_code": 0,
            "release_eligible": False,
            "preflight": {"devices": devices},
            "restore_complete": bool(restore_complete),
            "scenarios": device_scenarios,
        },
    )

    make_audit(
        workspace,
        now_s,
        status=release_audit_status,
        diagnostic=release_diagnostic,
        signing_verified=release_signed,
        reason="" if release_signed else "SIGNING_MATERIAL_ABSENT",
    )
    run_meta = {
        "schema_version": 1,
        "kind": "v2-acceptance-run",
        "run_id": workspace.name,
        "commit": COMMIT,
        "short_commit": COMMIT[:8],
        "branch": "feat/sim-gate",
        "mode": mode,
        "diagnostic_scenarios": scenario_ids if mode == "Diagnostic" else [],
        "scenario": scenario,
        "device_mode": device_mode,
        "started_at": iso(started),
        "completed_at": now_s,
        "precheck": {"ok": precheck_ok, "blockers": [] if precheck_ok else ["missing pnpm"], "warnings": []},
        "stages": {
            "l0": {"exit_code": 0, "duration_s": 5.0, "reports": reports_map},
            "l1": {"exit_code": 0, "duration_s": 5.0, "report": "l1/pc/pc.json", "envelope": "l1/pc/pc-run.json"},
            "l2": {"exit_code": 0, "duration_s": 5.0, "report": "l2/device/device.json"},
            "release": {"exit_code": 0, "duration_s": 5.0, "report": "release/release-audit.json"},
        },
        "restore": {"complete": True, "pending": []},
        "warnings": [],
    }
    write_json(workspace / "run.json", run_meta)
    return run_meta


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "run"
        self.root.mkdir()
        self.now = time.time()

    def tearDown(self):
        self.tmp.cleanup()

    def finalize(self):
        return report.write_reports(self.root, MANIFEST_PATH, now_ts=self.now + 1, generated_at=iso(self.now + 1))

    def test_release_full_pass(self):
        build_fixture(self.root, mode="Release", now=self.now)
        for clone_file in (
            self.root / "candidate" / "src" / "big.js",
            self.root / "release" / "src" / "client" / "big.js",
            self.root / "l1" / "pc" / "src" / "client" / "big.js",
            self.root / "l2" / "device" / "src" / "client" / "big.js",
        ):
            clone_file.parent.mkdir(parents=True, exist_ok=True)
            clone_file.write_text("not evidence", encoding="utf8")
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "PASS")
        self.assertEqual(code, 0)
        self.assertTrue(acceptance["release_eligible"])
        self.assertEqual(
            {gate_id: gate["status"] for gate_id, gate in acceptance["gates"].items()},
            {"GATE-V2.0": "PASS", "GATE-V2.1": "PASS", "GATE-V2.2-FIELD": "PASS"},
        )
        self.assertTrue(all(gate["signable"] for gate in acceptance["gates"].values()))
        reports_dir = self.root / "reports"
        for name in ("acceptance.md", "acceptance.json", "coverage.json", "release-audit.json", "evidence.sha256"):
            self.assertTrue((reports_dir / name).is_file(), name)
        self.assertEqual(len(acceptance["integrity"]["report_digest"]), 64)
        evidence_text = (reports_dir / "evidence.sha256").read_text(encoding="utf8")
        self.assertIn("run.json", evidence_text)
        self.assertIn("release/release-audit.json", evidence_text)
        self.assertNotIn("candidate/src/big.js", evidence_text)
        self.assertNotIn("release/src/client/big.js", evidence_text)
        self.assertNotIn("l1/pc/src/client/big.js", evidence_text)
        self.assertNotIn("l2/device/src/client/big.js", evidence_text)
        self.assertIn("GATE-V2.2-FIELD", (reports_dir / "acceptance.md").read_text(encoding="utf8"))
        coverage = json.loads((reports_dir / "coverage.json").read_text(encoding="utf8"))
        self.assertEqual(coverage["counts"]["W"], {"required": 12, "passed": 12})
        self.assertEqual(coverage["counts"]["M"], {"required": 15, "passed": 15})
        self.assertEqual(coverage["counts"]["F"], {"required": 21, "passed": 21})

    def test_quick_mode_never_release_eligible(self):
        build_fixture(
            self.root,
            mode="Quick",
            now=self.now,
            release_audit_status="DIAGNOSTIC",
            release_diagnostic=True,
            release_signed=False,
        )
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "PASS")
        self.assertEqual(code, 0)
        self.assertFalse(acceptance["release_eligible"])
        self.assertEqual(acceptance["gates"]["GATE-V2.0"]["status"], "PASS")
        self.assertFalse(acceptance["gates"]["GATE-V2.0"]["signable"])
        self.assertEqual(acceptance["gates"]["GATE-V2.2-FIELD"]["status"], "FAIL")
        self.assertIn("release_eligible", acceptance["gates"]["GATE-V2.2-FIELD"]["failed"])

    def test_release_unsigned_is_blocked_env(self):
        build_fixture(
            self.root,
            mode="Release",
            now=self.now,
            release_audit_status="DIAGNOSTIC",
            release_diagnostic=True,
            release_signed=False,
        )
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "BLOCKED_ENV")
        self.assertEqual(code, 2)
        self.assertFalse(acceptance["release_eligible"])
        self.assertIn("RELEASE_SIGNATURE_UNAVAILABLE", {issue["code"] for issue in acceptance["issues"]})

    def test_missing_gate_report_is_invalid_evidence(self):
        build_fixture(self.root, mode="Release", now=self.now)
        (self.root / "l0" / "g27" / "pre-device-gates-report.json").unlink()
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertEqual(code, 3)

    def test_duplicate_or_empty_assertions_invalid(self):
        build_fixture(self.root, mode="Release", now=self.now)
        checks_path = self.root / "l1" / "pc" / "evidence" / "S05" / "checks.json"
        checks = json.loads(checks_path.read_text(encoding="utf8"))
        checks["assertion_ids"] = ["W05", "W05", "", "W07", "W08", "W09", "W10", "W11", "W12"]
        checks_path.write_text(json.dumps(checks), encoding="utf8")
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertEqual(code, 3)

    def test_commit_mismatch_and_stale_report_invalid(self):
        build_fixture(self.root, mode="Release", now=self.now)
        pc_path = self.root / "l1" / "pc" / "pc.json"
        pc = json.loads(pc_path.read_text(encoding="utf8"))
        pc["commit"] = "0" * 40
        pc_path.write_text(json.dumps(pc), encoding="utf8")
        acceptance, _ = self.finalize()
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertIn("COMMIT_MISMATCH", {issue["code"] for issue in acceptance["issues"]})

        self.tmp.cleanup()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "run"
        self.root.mkdir()
        build_fixture(self.root, mode="Release", now=self.now)
        old_s = iso(self.now - 7200)
        device_path = self.root / "l2" / "device" / "device.json"
        device = json.loads(device_path.read_text(encoding="utf8"))
        device["generated_at"] = old_s
        device_path.write_text(json.dumps(device), encoding="utf8")
        old_ts = self.now - 7200
        os.utime(device_path, (old_ts, old_ts))
        acceptance2, _ = self.finalize()
        self.assertEqual(acceptance2["verdict"], "INVALID_EVIDENCE")
        self.assertIn("STALE_REPORT", {issue["code"] for issue in acceptance2["issues"]})

    def test_product_failure_is_needs_fix_and_subset_gates_still_pass(self):
        build_fixture(
            self.root,
            mode="Release",
            now=self.now,
            gates_override={"G05": {"status": "FAIL", "passed": False, "passed_count": 0, "failed_count": 1}},
            stories_override={"S06": {"status": "NEEDS_FIX", "passed": 0, "failed": 1}},
        )
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "NEEDS_FIX")
        self.assertEqual(code, 1)
        self.assertEqual(acceptance["gates"]["GATE-V2.0"]["status"], "PASS")
        self.assertEqual(acceptance["gates"]["GATE-V2.1"]["status"], "FAIL")
        self.assertEqual(acceptance["gates"]["GATE-V2.2-FIELD"]["status"], "FAIL")
        self.assertFalse(acceptance["release_eligible"])

    def test_d04_short_duration_and_single_device_invalid(self):
        build_fixture(self.root, mode="Release", now=self.now, d04_duration=120)
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertEqual(code, 3)
        self.assertIn("D04_DURATION_SHORT", {issue["code"] for issue in acceptance["issues"]})

        self.tmp.cleanup()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "run"
        self.root.mkdir()
        build_fixture(self.root, mode="Release", now=self.now, restore_complete={"single_device": True})
        acceptance2, code2 = self.finalize()
        self.assertEqual(acceptance2["verdict"], "INVALID_EVIDENCE")
        self.assertEqual(code2, 3)
        self.assertIn("DEVICE_PAIR_INVALID", {issue["code"] for issue in acceptance2["issues"]})

    def test_restore_failed_outranks_other_failures(self):
        build_fixture(
            self.root,
            mode="Release",
            now=self.now,
            restore_complete=False,
            stories_override={"S05": {"status": "NEEDS_FIX", "passed": 0, "failed": 1}},
        )
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "RESTORE_FAILED")
        self.assertEqual(code, 4)

    def test_diagnostic_mode_focused_scenario(self):
        build_fixture(self.root, mode="Diagnostic", scenario="D05", now=self.now)
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "PASS")
        self.assertEqual(code, 0)
        self.assertFalse(acceptance["release_eligible"])
        self.assertEqual(set(acceptance["sections"]["l2"]["scenarios"].keys()), {"D05"})
        self.assertTrue(all(gate["status"] == "NOT_EVALUATED" for gate in acceptance["gates"].values()))

    def test_precheck_failure_is_blocked_env(self):
        build_fixture(self.root, mode="Quick", now=self.now, precheck_ok=False)
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "BLOCKED_ENV")
        self.assertEqual(code, 2)

    def test_device_preflight_blocked_is_blocked_env(self):
        build_fixture(self.root, mode="Quick", now=self.now)
        device_path = self.root / "l2" / "device" / "device.json"
        device = json.loads(device_path.read_text(encoding="utf8"))
        device["scenarios"] = []
        device["error"] = "Preflight blocked (see preflight.json)"
        device_path.write_text(json.dumps(device), encoding="utf8")
        run_path = self.root / "run.json"
        run_meta = json.loads(run_path.read_text(encoding="utf8"))
        run_meta["stages"]["l2"]["exit_code"] = 2
        run_path.write_text(json.dumps(run_meta), encoding="utf8")
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "BLOCKED_ENV")
        self.assertEqual(code, 2)
        self.assertIn("DEVICE_STAGE_BLOCKED", {issue["code"] for issue in acceptance["issues"]})

    def test_pc_build_blocked_and_release_build_blocked(self):
        build_fixture(self.root, mode="Quick", now=self.now)
        (self.root / "l1" / "pc" / "pc.json").unlink()
        envelope_path = self.root / "l1" / "pc" / "pc-run.json"
        envelope = json.loads(envelope_path.read_text(encoding="utf8"))
        envelope["exit_code"] = 2
        envelope_path.write_text(json.dumps(envelope), encoding="utf8")
        run_path = self.root / "run.json"
        run_meta = json.loads(run_path.read_text(encoding="utf8"))
        run_meta["stages"]["l1"]["exit_code"] = 2
        run_meta["stages"]["release"]["build_blocked"] = True
        run_meta["stages"]["release"]["exit_code"] = 2
        run_path.write_text(json.dumps(run_meta), encoding="utf8")
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "BLOCKED_ENV")
        self.assertEqual(code, 2)
        codes = {issue["code"] for issue in acceptance["issues"]}
        self.assertIn("PC_STAGE_BLOCKED", codes)
        self.assertIn("RELEASE_BUILD_BLOCKED", codes)

    def test_tampered_release_binding_is_invalid(self):
        build_fixture(self.root, mode="Release", now=self.now)
        audit_path = self.root / "release" / "release-audit.json"
        audit = json.loads(audit_path.read_text(encoding="utf8"))
        audit["binding"]["version_code"] = "99"
        audit_path.write_text(json.dumps(audit), encoding="utf8")
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertEqual(code, 3)
        self.assertIn("RELEASE_BINDING_TAMPERED", {issue["code"] for issue in acceptance["issues"]})

    def test_story_pass_with_missing_tests_json_excluded_from_passed_count(self):
        build_fixture(self.root, mode="Release", now=self.now)
        (self.root / "l1" / "pc" / "evidence" / "S02" / "tests.json").unlink()
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertEqual(code, 3)
        l1_counts = acceptance["sections"]["l1"]["counts"]
        self.assertEqual(l1_counts["present"], 6)
        self.assertEqual(l1_counts["passed"], 5)
        self.assertEqual(acceptance["counts"]["stories"]["passed"], 5)
        self.assertIn(
            ("PC_TESTS_MISSING", "S02"),
            {(issue["code"], issue.get("scenario")) for issue in acceptance["issues"]},
        )

    def test_story_pass_with_skipped_tests_json_excluded_from_passed_count(self):
        build_fixture(self.root, mode="Release", now=self.now)
        tests_path = self.root / "l1" / "pc" / "evidence" / "S03" / "tests.json"
        tests_path.write_text(
            json.dumps({"stats": {"expected": 1, "unexpected": 0, "skipped": 1, "flaky": 0}}),
            encoding="utf8",
        )
        acceptance, code = self.finalize()
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertEqual(code, 3)
        self.assertEqual(acceptance["sections"]["l1"]["counts"]["passed"], 5)
        self.assertEqual(acceptance["counts"]["stories"]["passed"], 5)
        self.assertIn(
            ("PC_SKIPPED_NOT_ZERO", "S03"),
            {(issue["code"], issue.get("scenario")) for issue in acceptance["issues"]},
        )


if __name__ == "__main__":
    unittest.main()
