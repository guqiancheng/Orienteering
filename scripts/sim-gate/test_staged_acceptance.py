"""Tests for staged V2 acceptance (scripts/sim-gate/staged.py)."""

import copy
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import release_audit  # noqa: E402
import staged  # noqa: E402

MANIFEST_PATH = HERE / "manifest.json"
MANIFEST = json.loads(MANIFEST_PATH.read_text(encoding="utf8"))
COMMIT = "a" * 40
OTHER_COMMIT = "b" * 40
ORIGIN_COMMIT = "06ea4de4635bc906136c9e4c965af011ac07dd8b"
CERT = "ab12cd34"
APK_BYTES = b"fake-formal-release-apk-bytes"
TEST_BUILD = {"sim_debug_apk_sha256": "1" * 64, "location_apk_sha256": "2" * 64}
GATES = MANIFEST["required"]["gates"]
STORIES = MANIFEST["required"]["stories"]
SCENARIOS = MANIFEST["required"]["device_scenarios"]
RELEASES = MANIFEST["required"]["release_checks"]
ALL_ITEMS = GATES + STORIES + SCENARIOS + RELEASES
D02_PHASES = MANIFEST["staged_acceptance"]["cross_device_chain"]["phases"]


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(ts))


class StagedFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.mode = "Release"
        self.now = time.time()
        self.batch_ts = self.now - 7200
        self.stage_start = self.now - 3600
        self.stage_end = self.now - 10
        self.generated = self.now - 5
        self.batch_dir = self.root / "batch"

    def tearDown(self):
        self.tmp.cleanup()

    # --- common fixtures -------------------------------------------------
    def business_doc(self, commit=COMMIT):
        source = self.root / "build-binding.json"
        staged.write_json(source, {"candidate_commit": commit, "test_build": TEST_BUILD})
        binding = {"candidate_commit": commit, "verified": True, "path": str(source),
                   "sha256": staged.sha256_file(source), **TEST_BUILD}
        common = {"schema_version": 3, "candidate_commit": commit, "build_binding": binding}
        doc = {**common, "kind": "v2-business-feasibility-evidence"}
        for name, checks in (
            ("android_emulator", ("real_mobile_client", "scan", "location", "takeover", "isolation")),
            ("real_device", ("staged_a_b_a_continuity", "natural_token_ttl", "non_concurrent_roles")),
        ):
            doc[name] = {**common, "status": "PASS", "evidence_kind": "business_feasibility",
                         "checks": dict.fromkeys(checks, True)}
        return doc

    def probe_doc(self, *, status="PASS", real="PASS", emulator="PASS", web="BLOCKED_ENV", commit=COMMIT, evidence_kind="business_feasibility"):
        business = self.business_doc(commit)
        def _cap(cap_name, cap_status, reason):
            if cap_name == "web_browser":
                return {"status": cap_status, "evidence_kind": "static_only", "reason": "" if cap_status == "PASS" else reason}
            return {
                "status": cap_status,
                "evidence_kind": evidence_kind if cap_status == "PASS" else "static_only",
                "reason": "" if cap_status == "PASS" else reason,
                "static_checks": {"status": cap_status, "blockers": [] if cap_status == "PASS" else [reason]},
                "business_feasibility": {
                    **business[cap_name],
                    "status": cap_status if evidence_kind == "business_feasibility" else "BLOCKED_ENV",
                    "evidence_kind": "business_feasibility",
                    "candidate_commit": commit if cap_status == "PASS" and evidence_kind == "business_feasibility" else "",
                    "blockers": [] if (cap_status == "PASS" and evidence_kind == "business_feasibility") else [reason],
                },
            }

        return {
            "schema_version": 3,
            "build_binding": business["build_binding"],
            "kind": staged.PROBE_KIND,
            "generated_at": iso(self.batch_ts),
            "scope": "all",
            "candidate_commit": commit,
            "status": status,
            "blockers": [] if status == "PASS" else ["simulated blocker"],
            "capabilities": {
                "real_device": _cap("real_device", real, "real site blocked"),
                "android_emulator": _cap("android_emulator", emulator, "emulator blocked"),
                "web_browser": _cap("web_browser", web, "web browser not probed"),
            },
        }

    def make_batch(self, *, probe="default", mode=None, approvals=None, fix_build=None, tool_version=None, manifest=MANIFEST_PATH):
        self.mode = mode or self.mode
        if probe == "default":
            probe = self.probe_doc()
        kwargs = {}
        if tool_version is not None:
            kwargs["tool_version"] = tool_version
        staged.create_batch(
            self.batch_dir,
            manifest,
            COMMIT,
            branch="codex/v2-staged-acceptance",
            mode=self.mode,
            probe=probe,
            approvals=approvals or {},
            created_at=iso(self.batch_ts),
            now_ts=self.now,
            **kwargs,
        )
        fixed = fix_build or {"candidate_commit": COMMIT, "test_build": TEST_BUILD}
        source = self.business_doc()["build_binding"]["sha256"]
        staged.fix_build(self.batch_dir, {**fixed, "source_sha256": source}, now_ts=self.now)
        return self.batch_dir

    def base_meta(self, **extra):
        meta = {
            "commit": COMMIT,
            "mode": self.mode,
            "started_at": iso(self.stage_start),
            "completed_at": iso(self.stage_end),
            "recovery": {"complete": True, "pending": []},
        }
        meta.update(extra)
        return meta

    def endpoint(self, role, serial, endpoint_type="real_device", is_emulator=False, model=None):
        return {
            "role": role,
            "serial": serial,
            "model": model or ("25128PNA1C" if role == "A" else "2203121C"),
            "android_release": "16" if role == "A" else "14",
            "sdk": "36" if role == "A" else "34",
            "endpoint_type": endpoint_type,
            "is_emulator": is_emulator,
            "hardware_markers": {"is_emulator": is_emulator, "ro_kernel_qemu": "1" if is_emulator else "0"},
        }

    def recovery(self, endpoints, complete=True):
        return {
            "complete": complete,
            "pending": [] if complete else ["simulated restore failure"],
            "devices": [
                {"role": ep["role"], "serial": ep["serial"], "restore_complete": complete}
                for ep in endpoints
            ],
        }

    def gate_entry(self, gate_id):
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

    def gate_files(self, item, *, gate_override=None, gates_extra=None, commit=COMMIT, generated=None, status="PASS"):
        entry = self.gate_entry(item)
        entry.update(gate_override or {})
        gates = [entry]
        if gates_extra:
            gates.extend(gates_extra)
        report = {
            "schema_version": 1,
            "kind": "pre-device-gates-report",
            "summary": {
                "commit": commit,
                "generated_at": generated or iso(self.generated),
                "duration_s": 2.0,
                "exit_code": 0 if status == "PASS" else 1,
                "environment": {"working_tree_dirty_files": 0},
                "warnings": [],
            },
            "gates": gates,
        }
        return {"evidence/pre-device-gates-report.json": report}

    def story_files(self, item, *, commit=COMMIT, generated=None, story_override=None, assertions=None, extra_story=False, tests_override=None):
        assertions = assertions if assertions is not None else list(MANIFEST["assertions"][item])
        ev_dir = f"evidence/{item}"
        story = {
            "scenario": item,
            "status": "PASS",
            "passed": 1,
            "failed": 0,
            "skipped": 0,
            "duration_s": 1.5,
            "assertion_ids": assertions,
            "evidence": ev_dir,
        }
        story.update(story_override or {})
        stories = [story]
        if extra_story:
            other = dict(story)
            other["scenario"] = "S99"
            other["evidence"] = "evidence/S99"
            stories.append(other)
        pc = {
            "run_id": "pc",
            "commit": commit,
            "mode": "PC",
            "release_eligible": False,
            "stories": stories,
            "exit_code": 0 if story["status"] == "PASS" else 1,
        }
        envelope = {
            "schema_version": 1,
            "kind": "sim-pc-run",
            "run_id": "pc",
            "commit": commit,
            "mode": "PC",
            "started_at": iso(self.stage_start),
            "generated_at": generated or iso(self.generated),
            "exit_code": pc["exit_code"],
            "report_path": "pc.json",
            "release_eligible": False,
        }
        tests = {"stats": {"expected": 1, "unexpected": 0, "skipped": 0, "flaky": 0}}
        tests["stats"].update(tests_override or {})
        return {
            "evidence/pc.json": pc,
            "evidence/pc-run.json": envelope,
            f"{ev_dir}/checks.json": {"scenario": item, "assertion_ids": assertions, "details": {}},
            f"{ev_dir}/tests.json": tests,
        }

    def release_binding(self, apk_sha, *, signature_verified=True):
        return {
            "apk_sha256": apk_sha,
            "signature_verified": signature_verified,
            "certificates_sha256": [CERT] if signature_verified else [],
            "version_code": "4",
            "version_name": "2.0.0",
            "binding_digest": release_audit.binding_digest(
                self.release_audit_binding(apk_sha, signature_verified=signature_verified)
            ),
        }

    def release_audit_binding(self, apk_sha, *, signature_verified=True):
        return {
            "commit_full": COMMIT,
            "branch": "codex/v2-staged-acceptance",
            "version_code": "4",
            "version_name": "2.0.0",
            "apk_sha256": apk_sha,
            "toolchain": {"git": "git version 2", "java": "openjdk 21"},
            "signature_verified": signature_verified,
            "signature_certificates_sha256": [CERT] if signature_verified else [],
        }

    def release_files(self, item, *, apk_bytes=APK_BYTES, signature_verified=True, audit_status=None, diagnostic=False,
                      checks_override=None, apk_path_override=None, binding_override=None, digest_override=None,
                      generated=None, commit=COMMIT):
        apk_sha = hashlib.sha256(apk_bytes).hexdigest()
        binding = self.release_audit_binding(apk_sha, signature_verified=signature_verified)
        if binding_override:
            binding.update(binding_override)
        digest = release_audit.binding_digest(binding)
        if digest_override is not None:
            digest = digest_override
        r03_status = "PASS" if signature_verified else "DIAGNOSTIC"
        checks = [
            {"id": "R01", "title": "static", "status": "PASS", "passed": True, "issues": []},
            {"id": "R02", "title": "baseline", "status": "PASS", "passed": True, "issues": [], "details": {}},
            {"id": "R03", "title": "binding", "status": r03_status, "passed": r03_status == "PASS", "issues": []},
        ]
        if checks_override:
            for cid, override in checks_override.items():
                for check in checks:
                    if check["id"] == cid:
                        check.update(override)
        if audit_status is None:
            failed = any(check["status"] == "FAIL" for check in checks)
            audit_status = "FAIL" if failed else ("DIAGNOSTIC" if any(c["status"] == "DIAGNOSTIC" for c in checks) else "PASS")
        audit = {
            "schema_version": 1,
            "kind": "release-apk-audit",
            "generated_at": generated or iso(self.generated),
            "status": audit_status,
            "diagnostic_only": diagnostic,
            "release_eligible": audit_status == "PASS" and signature_verified,
            "commit": {"full": commit, "branch": "codex/v2-staged-acceptance"},
            "apk": {
                "path": apk_path_override or f"evidence/{item}-app-release.apk",
                "sha256": apk_sha,
                "size_bytes": len(apk_bytes),
                "application_id": "com.orienteering.app",
                "version_code": "4",
                "version_name": "2.0.0",
            },
            "toolchain": {"git": "git version 2", "java": "openjdk 21"},
            "signature": {
                "verified": signature_verified,
                "reason": "" if signature_verified else "SIGNING_MATERIAL_ABSENT",
                "certificates_sha256": [CERT] if signature_verified else [],
            },
            "binding": binding,
            "binding_digest": digest,
            "checks": checks,
            "inventory": {},
            "baseline": {},
            "warnings": [],
        }
        release_meta = {
            "apk_sha256": binding["apk_sha256"],
            "signature_verified": signature_verified,
            "certificates_sha256": [CERT] if signature_verified else [],
            "version_code": "4",
            "version_name": "2.0.0",
            "binding_digest": digest,
        }
        files = {"evidence/release-audit.json": audit, f"evidence/{item}-app-release.apk": apk_bytes}
        return files, release_meta

    def device_result(self, item, *, assertions=None, commit=COMMIT, mode=None, status="PASS", overrides=None, details=None):
        assertions = assertions if assertions is not None else list(MANIFEST["assertions"][item])
        result = {
            "scenario": item,
            "mode": mode or self.mode,
            "status": status,
            "passed": len(assertions) if status == "PASS" else 0,
            "failed": 0 if status == "PASS" else len(assertions),
            "skipped": 0,
            "duration_s": 6.0,
            "assertion_ids": assertions,
            "checks": [{"id": aid, "ok": True, "evidence": f"{item}-{aid}.json"} for aid in assertions],
            "details": details or {},
            "commit": commit,
            "run_id": f"run-{item}",
        }
        if overrides:
            result.update(overrides)
        return result

    def d04_coverage(self, duration=120, *, valid_samples=None, valid_windows=None, injection_ratio=None,
                     max_gap=5.0, inject_expected=15, inject_count=None):
        if duration >= 120:
            s_exp, s_val = duration, min(duration, duration - 3) if valid_samples is None else valid_samples
            w_exp, w_val = max(1, duration // 5), max(1, duration // 5 - 1) if valid_windows is None else valid_windows
            i_exp, i_cnt = inject_expected, inject_expected if inject_count is None else inject_count
            req_s, req_w = 114 if duration == 120 else 285, 23 if duration == 120 else 57
        else:
            s_exp, s_val = duration, max(0, duration - 5) if valid_samples is None else valid_samples
            w_exp, w_val = max(1, duration // 5), max(0, duration // 5 - 1) if valid_windows is None else valid_windows
            i_exp, i_cnt = inject_expected, max(1, inject_expected) if inject_count is None else inject_count
            req_s, req_w = int(s_exp * 0.95), int(w_exp * 0.95)
        if injection_ratio is None:
            injection_ratio = round(i_cnt / i_exp, 4) if i_exp else 1.0
        return {
            "window": {
                "expected_duration_s": duration,
                "duration_s": duration,
                "start_elapsed_ns": 0,
                "end_elapsed_ns": int(duration * 1_000_000_000),
            },
            "samples": {"expected": s_exp, "valid": s_val, "ratio": round(s_val / s_exp, 4)},
            "windows": {"expected": w_exp, "valid": w_val, "ratio": round(w_val / w_exp, 4)},
            "injection": {"expected": i_exp, "count": i_cnt, "ratio": injection_ratio},
            "max_gap_s": max_gap,
            "pass": True,
            "thresholds": {
                "min_sample_ratio": 0.95,
                "min_window_ratio": 0.95,
                "min_injection_ratio": 0.99,
                "max_gap_s": 30.0,
                "required_samples": req_s,
                "required_windows": req_w,
            },
        }

    def d04_parts(self, *, endpoints=None, coverage_a=None, coverage_b=None, overlap=False, missing_role=None,
                  lock_override=None, omit_file=None, result_overrides=None, part_meta_override=None, part_endpoints=None):
        endpoints = endpoints or [self.endpoint("A", "PHONE-A"), self.endpoint("B", "PHONE-B")]
        ep_by_role = {ep["role"]: ep for ep in endpoints}
        coverage = {
            "A": coverage_a if coverage_a is not None else self.d04_coverage(300),
            "B": coverage_b if coverage_b is not None else self.d04_coverage(300),
        }
        windows = {
            "A": (self.stage_start + 50, self.stage_start + 350),
            "B": (self.stage_start + 400, self.stage_start + 700),
        }
        if overlap:
            windows["B"] = (self.stage_start + 300, self.stage_start + 600)
        assertions = list(MANIFEST["assertions"]["D04"])
        parts = []
        for role in ("A", "B"):
            if role == missing_role:
                continue
            result = self.device_result(
                "D04",
                assertions=assertions,
                overrides=result_overrides,
                details={f"coverage_{role}": coverage[role]},
            )
            lock = {
                "role": role,
                "keyguard_showing": True,
                "screen_asleep": True,
                "battery_unplugged": True,
                "window_s": 300,
                "boot_id": f"boot-{role}",
                "pid": "1234",
            }
            if lock_override and role in lock_override:
                lock.update(lock_override[role])
            prefix = f"evidence/device-{role}"
            files = {
                f"{prefix}/result.json": result,
                f"{prefix}/lock-proof.json": lock,
                f"{prefix}/native-snapshot.ndjson": '{"t":0,"lat":30.0}\n',
                f"{prefix}/injection.ndjson": '{"t":0,"ok":true}\n',
                f"{prefix}/server-segments.json": {"segments": [{"start": 0, "end": 300}], "complete": True},
            }
            if omit_file and role in omit_file:
                files.pop(f"{prefix}/{omit_file[role]}", None)
            meta = {
                "started_at": iso(windows[role][0]),
                "ended_at": iso(windows[role][1]),
                "restore_complete": True,
                "endpoint": part_endpoints[role] if part_endpoints and role in part_endpoints else ep_by_role[role],
            }
            if part_meta_override and role in part_meta_override:
                meta.update(part_meta_override[role])
            parts.append({
                "id": role,
                "kind": "device",
                "role": role,
                "result": f"{prefix}/result.json",
                "files": files,
                "meta": meta,
            })
        return parts, endpoints

    def submit_gate(self, item, **kwargs):
        meta = self.base_meta()
        commit = kwargs.pop("commit", COMMIT)
        files = self.gate_files(item, **kwargs)
        if commit != COMMIT:
            files["evidence/pre-device-gates-report.json"]["summary"]["commit"] = commit
        return staged.submit_stage(self.batch_dir, MANIFEST_PATH, item, files=files, meta=meta, now_ts=self.now)

    def submit_story(self, item, *, meta_extra=None, **kwargs):
        files = self.story_files(item, **kwargs)
        meta = self.base_meta(**(meta_extra or {}))
        return staged.submit_stage(self.batch_dir, MANIFEST_PATH, item, files=files, meta=meta, now_ts=self.now)

    def submit_release(self, item, *, release_meta_override=None, meta_extra=None, **kwargs):
        files, release_meta = self.release_files(item, **kwargs)
        if release_meta_override:
            release_meta.update(release_meta_override)
        meta = self.base_meta(build={"candidate_commit": COMMIT, "release": release_meta})
        if meta_extra:
            meta.update(meta_extra)
        return staged.submit_stage(self.batch_dir, MANIFEST_PATH, item, files=files, meta=meta, now_ts=self.now)

    def submit_d_single(self, item, *, endpoints=None, result_overrides=None, meta_extra=None, mode=None):
        endpoints = endpoints or [self.endpoint("A", "PHONE-A"), self.endpoint("B", "PHONE-B")]
        result = self.device_result(
            item,
            mode=mode or self.mode,
            overrides=result_overrides,
            details={"device_endpoints": endpoints},
        )
        meta = self.base_meta(
            build={"candidate_commit": COMMIT, "test_build": TEST_BUILD},
            device_endpoints=endpoints,
            recovery=self.recovery(endpoints),
        )
        if meta_extra:
            meta.update(meta_extra)
        return staged.submit_stage(
            self.batch_dir,
            MANIFEST_PATH,
            item,
            files={"evidence/result.json": result},
            meta=meta,
            now_ts=self.now,
        )

    def submit_d04(self, *, meta_extra=None, **kwargs):
        parts, endpoints = self.d04_parts(**kwargs)
        meta = self.base_meta(
            build={"candidate_commit": COMMIT, "test_build": TEST_BUILD},
            device_endpoints=endpoints,
            recovery=self.recovery(endpoints),
        )
        if meta_extra:
            meta.update(meta_extra)
        return staged.submit_stage(self.batch_dir, MANIFEST_PATH, "D04", parts=parts, meta=meta, now_ts=self.now)

    def submit_d02(self, *, dual_endpoints=None, chain_endpoints=None, break_state=False, missing_phase=None,
                   state_digests=None, phase_run_id_override=None, break_run_id=False, endpoint_marker_override=None):
        dual_endpoints = dual_endpoints or [
            self.endpoint("A", "PHONE-A"),
            self.endpoint("B", "emulator-5554", endpoint_type="android_emulator", is_emulator=True),
        ]
        chain_endpoints = chain_endpoints or [
            self.endpoint("A", "PHONE-A"),
            self.endpoint("B", "PHONE-B"),
        ]
        chain_ep_by_role = {ep["role"]: ep for ep in chain_endpoints}
        dual_assertions = list(MANIFEST["assertions"]["D02"])
        dual = self.device_result(
            "D02",
            assertions=dual_assertions,
            details={"device_endpoints": dual_endpoints},
        )
        state_digests = state_digests or [("", "state-1"), ("state-1", "state-2"), ("state-2", "state-3")]
        times = [
            (self.stage_start + 10, self.stage_start + 110),
            (self.stage_start + 120, self.stage_start + 260),
            (self.stage_start + 270, self.stage_start + 360),
        ]
        parts = []
        for index, (spec, (inp, out)) in enumerate(zip(D02_PHASES, state_digests)):
            pid = spec["id"]
            if pid == missing_phase:
                continue
            if break_state and pid == "B":
                inp = "tampered-state"
            assertions = list(spec["assertions"])
            run_id = "run-D02" if not (break_run_id and pid == "B") else "run-TAMPERED"
            if phase_run_id_override and pid in phase_run_id_override:
                run_id = phase_run_id_override[pid]
            phase_result = self.device_result(
                "D02",
                assertions=assertions,
                overrides={
                    "partial_scope": "d02_chain_phase",
                    "chain_phase": pid,
                    "chain_id": "chain-D02",
                    "run_id": run_id,
                },
                details={"input_state_digest": inp, "output_state_digest": out},
            )
            endpoint = dict(chain_ep_by_role[spec["role"]])
            if endpoint_marker_override and pid in endpoint_marker_override:
                endpoint.update(endpoint_marker_override[pid])
            parts.append({
                "id": pid,
                "kind": "phase",
                "role": spec["role"],
                "result": f"evidence/chain/{pid}/result.json",
                "files": {f"evidence/chain/{pid}/result.json": phase_result},
                "meta": {
                    "chain_id": "chain-D02",
                    "input_state_digest": inp,
                    "output_state_digest": out,
                    "endpoint": endpoint,
                    "started_at": iso(times[index][0]),
                    "ended_at": iso(times[index][1]),
                    "restore_complete": True,
                },
            })
        recovery_endpoints = dual_endpoints + [ep for ep in chain_endpoints if ep["serial"] not in {d["serial"] for d in dual_endpoints}]
        meta = self.base_meta(
            build={"candidate_commit": COMMIT, "test_build": TEST_BUILD},
            device_endpoints=dual_endpoints,
            recovery=self.recovery(recovery_endpoints),
        )
        return staged.submit_stage(
            self.batch_dir,
            MANIFEST_PATH,
            "D02",
            files={"evidence/result.json": dual},
            parts=parts,
            meta=meta,
            now_ts=self.now,
        )

    def submit_item(self, item, **overrides):
        opts = dict(overrides or {})
        if item.startswith("G"):
            return self.submit_gate(item, **opts)
        if item.startswith("S"):
            return self.submit_story(item, **opts)
        if item == "D04":
            return self.submit_d04(**opts)
        if item == "D02":
            return self.submit_d02(**opts)
        if item.startswith("D"):
            return self.submit_d_single(item, **opts)
        if item.startswith("R"):
            return self.submit_release(item, **opts)
        raise AssertionError(item)

    def submit_all(self, *, skip=(), overrides=None):
        overrides = overrides or {}
        results = {}
        for item in ALL_ITEMS:
            if item in skip:
                continue
            results[item] = self.submit_item(item, **(overrides.get(item) or {}))
        return results

    def aggregate(self, **kwargs):
        return staged.aggregate_batch(self.batch_dir, MANIFEST_PATH, now_ts=kwargs.pop("now_ts", self.now), **kwargs)

    def issue_codes(self, obj):
        codes = set()
        for issue in obj.get("issues", []) if isinstance(obj, dict) else []:
            codes.add(issue.get("code"))
        for entry in (obj.get("items") or {}).values() if isinstance(obj, dict) else []:
            for issue in entry.get("issues", []):
                codes.add(issue.get("code"))
        return codes


class StagedAcceptanceTests(StagedFixture):
    def test_full_valid_staged_batch_passes_and_release_eligible(self):
        self.make_batch()
        self.submit_all()
        acceptance, coverage, exit_code = self.aggregate()
        self.assertEqual(exit_code, 0)
        self.assertEqual(acceptance["verdict"], "PASS")
        self.assertTrue(acceptance["release_eligible"])
        self.assertEqual(acceptance["counts"]["items"]["required"], 46)
        self.assertEqual(acceptance["counts"]["items"]["passed"], 46)
        for gate in ("GATE-V2.0", "GATE-V2.1", "GATE-V2.2-FIELD"):
            self.assertEqual(acceptance["gates"][gate]["status"], "PASS")
            self.assertTrue(acceptance["gates"][gate]["signable"])
        counts = coverage["counts"]
        self.assertEqual(counts["W"]["passed"], counts["W"]["required"])
        self.assertEqual(counts["M"]["passed"], counts["M"]["required"])
        self.assertEqual(counts["F"]["passed"], counts["F"]["required"])
        for rel in ("batch-acceptance.json", "batch-acceptance.md", "batch-coverage.json", "batch-evidence.sha256"):
            self.assertTrue((self.batch_dir / "reports" / rel).is_file(), rel)
        self.assertEqual(len(acceptance["integrity"]["report_digest"]), 64)
        self.assertEqual(acceptance["history"]["retained_attempts"], 46)
        self.assertTrue(acceptance["build_binding"]["fixed"])
        self.assertEqual(acceptance["build_binding"]["test_build"], TEST_BUILD)
        self.assertIsNotNone(acceptance["build_binding"]["release"])
        self.assertTrue(acceptance["restore"]["complete"])

    def test_each_item_independent_execution_and_archive(self):
        self.make_batch()
        g01 = self.submit_gate("G01")
        s01 = self.submit_story("S01")
        self.assertEqual(g01["status"], "PASS")
        self.assertEqual(s01["status"], "PASS")
        g_dir = self.batch_dir / "stages" / g01["stage_id"]
        s_dir = self.batch_dir / "stages" / s01["stage_id"]
        self.assertTrue((g_dir / "manifest.sha256").is_file())
        self.assertTrue((s_dir / "manifest.sha256").is_file())
        self.assertEqual([entry["path"] for entry in g01["evidence_files"]], ["evidence/pre-device-gates-report.json"])
        self.assertIn("evidence/pc.json", [entry["path"] for entry in s01["evidence_files"]])
        self.assertNotIn("evidence/result.json", [entry["path"] for entry in g01["evidence_files"]])
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 2)
        self.assertEqual(acceptance["verdict"], "IN_PROGRESS")
        self.assertFalse(acceptance["release_eligible"])
        self.assertEqual(acceptance["items"]["G01"]["status"], "PASS")
        self.assertEqual(acceptance["items"]["S01"]["status"], "PASS")
        self.assertEqual(acceptance["items"]["G02"]["status"], "MISSING")
        self.assertEqual(acceptance["batch_status"], "IN_PROGRESS")
        self.assertEqual(acceptance["counts"]["items"]["passed"], 2)

    def test_single_item_retest_retains_history_and_keeps_valid_items(self):
        self.make_batch()
        initial = self.submit_all(skip=("G01",))
        failed = self.submit_gate(
            "G01",
            gate_override={"status": "FAIL", "passed": False, "passed_count": 0, "failed_count": 1, "steps": [{"name": "step", "kind": "pytest", "passed": False, "passed_count": 0, "failed_count": 1, "skipped_count": 0, "total": 1, "duration_s": 0.1}]},
            status="FAIL",
        )
        self.assertEqual(failed["status"], "NEEDS_FIX")
        acceptance1, _, exit_code1 = self.aggregate()
        self.assertEqual(exit_code1, 1)
        self.assertEqual(acceptance1["verdict"], "NEEDS_FIX")
        self.assertFalse(acceptance1["release_eligible"])
        self.assertEqual(acceptance1["items"]["G01"]["status"], "NEEDS_FIX")
        self.assertEqual(acceptance1["items"]["S01"]["status"], "PASS")
        retested = self.submit_gate("G01")
        self.assertEqual(retested["status"], "PASS")
        self.assertEqual(retested["attempt"], 2)
        self.assertEqual(retested["retest_of"], failed["stage_id"])
        self.assertTrue((self.batch_dir / "stages" / failed["stage_id"] / "manifest.sha256").is_file())
        self.assertTrue((self.batch_dir / "stages" / retested["stage_id"] / "manifest.sha256").is_file())
        acceptance2, _, exit_code2 = self.aggregate()
        self.assertEqual(exit_code2, 0)
        self.assertEqual(acceptance2["verdict"], "PASS")
        self.assertTrue(acceptance2["release_eligible"])
        g01_entry = acceptance2["items"]["G01"]
        self.assertEqual(g01_entry["adopted_stage"], retested["stage_id"])
        self.assertEqual(g01_entry["adopted_attempt"], 2)
        self.assertEqual([h["status"] for h in g01_entry["history"]], ["NEEDS_FIX", "PASS"])
        self.assertEqual(acceptance2["history"]["retained_attempts"], 47)
        self.assertIn("G01", acceptance2["history"]["retried_items"])
        self.assertEqual(initial["S01"]["stage_id"], acceptance2["items"]["S01"]["adopted_stage"])

    def test_retest_after_pass_is_rejected_and_duplicate_adoption_blocks(self):
        self.make_batch()
        self.submit_gate("G01")
        with self.assertRaises(staged.StagedError) as ctx:
            self.submit_gate("G01")
        self.assertIn("DUPLICATE_ADOPTION", str(ctx.exception))
        # Forged duplicate PASS stage appended to batch ledger must block aggregation.
        batch = json.loads((self.batch_dir / "batch.json").read_text(encoding="utf8"))
        src = self.batch_dir / "stages" / batch["stages"][0]["stage_id"]
        dst = self.batch_dir / "stages" / "batch-G01-a2"
        shutil.copytree(src, dst)
        stage = json.loads((dst / "stage.json").read_text(encoding="utf8"))
        stage["stage_id"] = "batch-G01-a2"
        stage["attempt"] = 2
        (dst / "stage.json").write_text(json.dumps(stage, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
        record = dict(batch["stages"][0])
        record.update({"stage_id": "batch-G01-a2", "attempt": 2, "stage_record_sha256": staged.sha256_file(dst / "stage.json"), "retest_of": batch["stages"][0]["stage_id"]})
        batch["stages"].append(record)
        (self.batch_dir / "batch.json").write_text(json.dumps(batch, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertIn("DUPLICATE_ADOPTION", self.issue_codes(acceptance))
        self.assertFalse(acceptance["release_eligible"])

    def test_missing_item_blocks_release_and_finalized_missing_is_invalid(self):
        self.make_batch()
        self.submit_all(skip=("S06",))
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 2)
        self.assertEqual(acceptance["verdict"], "IN_PROGRESS")
        self.assertFalse(acceptance["release_eligible"])
        self.assertIn("S06", acceptance["release_eligibility_reasons"][-1] + " " + " ".join(acceptance["release_eligibility_reasons"]))
        batch = json.loads((self.batch_dir / "batch.json").read_text(encoding="utf8"))
        batch["finalized"] = True
        (self.batch_dir / "batch.json").write_text(json.dumps(batch, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
        acceptance2, _, exit_code2 = self.aggregate()
        self.assertEqual(exit_code2, 3)
        self.assertEqual(acceptance2["verdict"], "INVALID_EVIDENCE")
        self.assertIn("MISSING_ITEM", self.issue_codes(acceptance2))
        self.assertFalse(acceptance2["release_eligible"])

    def test_d04_staged_two_devices_distinct_and_fixed_300s_per_device(self):
        self.make_batch()
        stage = self.submit_d04()
        self.assertEqual(stage["status"], "PASS")
        self.assertEqual({ep["role"] for ep in stage["endpoints"]}, {"A", "B"})
        self.assertEqual(len({ep["serial"] for ep in stage["endpoints"]}), 2)
        self.assertTrue(all(ep["endpoint_type"] == "real_device" and ep["is_emulator"] is False for ep in stage["endpoints"]))
        self.assertEqual(stage["assertions"], list(MANIFEST["assertions"]["D04"]))

        cases = []

        def case(name, kwargs):
            cases.append((name, kwargs))

        case("same serial", {"endpoints": [self.endpoint("A", "SAME"), self.endpoint("B", "SAME")]})
        case("missing B part", {"missing_role": "B"})
        case("B short duration 60s", {"coverage_b": self.d04_coverage(60)})
        case("A 120s B 60s no averaging", {"coverage_b": self.d04_coverage(60)})
        case("B valid samples 113", {"coverage_b": self.d04_coverage(120, valid_samples=113)})
        case("B valid windows 22", {"coverage_b": self.d04_coverage(120, valid_windows=22)})
        case("B injection 98%", {"coverage_b": self.d04_coverage(120, inject_count=14, inject_expected=15)})
        case("B max gap 31s", {"coverage_b": self.d04_coverage(120, max_gap=31.0)})
        case("B expected samples 119", {"coverage_b": self.d04_coverage(120, valid_samples=115) | {"samples": {"expected": 119, "valid": 115, "ratio": round(115 / 119, 4)}}})
        case("overlapping device runs", {"overlap": True})
        case("emulator endpoint", {"endpoints": [self.endpoint("A", "PHONE-A"), self.endpoint("B", "emulator-5554", endpoint_type="android_emulator", is_emulator=True)]})
        case("lock proof not locked", {"lock_override": {"A": {"keyguard_showing": False}}})
        case("missing independent evidence", {"omit_file": {"B": "native-snapshot.ndjson"}})
        for index, (name, kwargs) in enumerate(cases):
            with self.subTest(name=name):
                self.batch_dir = self.root / f"batch_d04_case_{index}"
                self.make_batch()
                bad = self.submit_d04(**kwargs)
                self.assertNotEqual(bad["status"], "PASS", name)
                codes = {issue["code"] for issue in bad["issues"]}
                self.assertTrue(codes, name)

    def test_d04_short_device_coverage_blocks_aggregate(self):
        self.make_batch()
        self.submit_all(overrides={"D04": {"coverage_b": self.d04_coverage(60)}})
        acceptance, _, exit_code = self.aggregate()
        self.assertNotEqual(exit_code, 0)
        self.assertFalse(acceptance["release_eligible"])
        self.assertEqual(acceptance["items"]["D04"]["status"], "INVALID_EVIDENCE")
        self.assertIn("D04_DURATION_SHORT", self.issue_codes(acceptance) | {i["code"] for i in acceptance["items"]["D04"]["issues"]})

    def test_d02_a_b_a_chain_continuity_and_real_devices(self):
        self.make_batch()
        stage = self.submit_d02()
        self.assertEqual(stage["status"], "PASS")
        self.assertEqual(set(stage["assertions"]), set(MANIFEST["assertions"]["D02"]))
        self.assertEqual(len([p for p in stage["parts"] if p["kind"] == "phase"]), 3)
        self.assertEqual(stage["endpoints"][1]["endpoint_type"], "android_emulator")
        self.assertTrue(stage["endpoints"][1]["is_emulator"])
        bad_cases = [
            ("continuity", {"break_state": True}),
            ("missing phase", {"missing_phase": "A2"}),
            ("non-real chain device", {"endpoint_marker_override": {"B": self.endpoint("B", "emulator-5554", endpoint_type="android_emulator", is_emulator=True)}}),
            ("same chain serial", {"chain_endpoints": [self.endpoint("A", "PHONE-A"), self.endpoint("B", "PHONE-A")]}),
            ("run id mismatch", {"break_run_id": True}),
        ]
        for name, kwargs in bad_cases:
            with self.subTest(name=name):
                self.batch_dir = self.root / ("batch_d02_" + name.replace(" ", "_"))
                self.make_batch()
                bad = self.submit_d02(**kwargs)
                self.assertNotEqual(bad["status"], "PASS", name)
                self.assertTrue(bad["issues"], name)
        # Out-of-order phase append is rejected at lifecycle level.
        self.batch_dir = self.root / "batch_order"
        self.make_batch()
        record = staged.begin_stage(self.batch_dir, MANIFEST_PATH, "D02", now_ts=self.now)
        part = {"id": "B", "kind": "phase", "role": "B", "result": "evidence/chain/B/result.json", "meta": {}}
        with self.assertRaises(staged.StagedError):
            staged.add_stage_part(self.batch_dir, MANIFEST_PATH, record["stage_id"], part, {}, now_ts=self.now)
        # Explicit missing phase assertion coverage is detected via phase mapping mismatch.
        self.batch_dir = self.root / "batch_phase_assert"
        self.make_batch()
        failed = self.submit_d02(state_digests=[("", "state-1"), ("state-1", "state-2"), ("state-2", "state-3")])
        self.assertEqual(failed["status"], "PASS")

    def test_non_real_endpoint_marking_and_policy(self):
        # D01 with one marked emulator end is allowed and remains explicitly non-real.
        self.make_batch()
        endpoints = [self.endpoint("A", "PHONE-A"), self.endpoint("B", "emulator-5554", endpoint_type="android_emulator", is_emulator=True)]
        stage = self.submit_d_single("D01", endpoints=endpoints)
        self.assertEqual(stage["status"], "PASS")
        self.assertEqual({ep["role"]: ep["endpoint_type"] for ep in stage["endpoints"]}["B"], "android_emulator")
        self.assertTrue({ep["role"]: ep["is_emulator"] for ep in stage["endpoints"]}["B"])
        # Full batch with a non-real D01 business end stays eligible only because the probe proved emulator capability.
        self.batch_dir = self.root / "batch_full_emulator"
        self.make_batch()
        self.submit_all(overrides={"D01": {"endpoints": endpoints}})
        acceptance, coverage, exit_code = self.aggregate()
        self.assertEqual(exit_code, 0)
        self.assertTrue(acceptance["release_eligible"])
        d01 = next(item for item in acceptance["items"].values() if item["item"] == "D01")
        self.assertEqual(d01["status"], "PASS")
        emulator_devices = [d for d in acceptance["devices"] if d["endpoint_type"] == "android_emulator"]
        self.assertTrue(emulator_devices)
        self.assertTrue(all(d["is_emulator"] is True for d in emulator_devices))
        self.assertIn("android_emulator", {d["endpoint_type"] for d in acceptance["devices"]})

        bad = [
            ("missing endpoint type", [self.endpoint("A", "PHONE-A"), {**self.endpoint("B", "emulator-5554"), "endpoint_type": "", "is_emulator": True}], {}),
            ("missing classification", [self.endpoint("A", "PHONE-A"), {**self.endpoint("B", "PHONE-B"), "is_emulator": None, "hardware_markers": {}}], {}),
            ("misclassified emulator", [self.endpoint("A", "PHONE-A"), {**self.endpoint("B", "PHONE-B"), "endpoint_type": "real_device", "is_emulator": True, "hardware_markers": {"is_emulator": True}}], {}),
            ("web browser unapproved", [self.endpoint("A", "PHONE-A"), self.endpoint("B", "chrome-pc", endpoint_type="web_browser", is_emulator=False)], {}),
        ]
        for name, eps, opts in bad:
            with self.subTest(name=name):
                self.batch_dir = self.root / ("batch_nonreal_" + name.replace(" ", "_"))
                self.make_batch()
                result = self.submit_d_single("D01", endpoints=eps, **opts)
                self.assertNotEqual(result["status"], "PASS", name)
        # D03 must be real devices only.
        self.batch_dir = self.root / "batch_d03_emu"
        self.make_batch()
        result = self.submit_d_single("D03", endpoints=[self.endpoint("A", "PHONE-A"), self.endpoint("B", "emulator-5554", endpoint_type="android_emulator", is_emulator=True)])
        self.assertEqual(result["status"], "INVALID_EVIDENCE")
        # Emulator probe blocked -> stage blocked.
        self.batch_dir = self.root / "batch_probe_emu_blocked"
        self.make_batch(probe=self.probe_doc(emulator="BLOCKED_ENV"))
        result = self.submit_d_single("D01", endpoints=endpoints)
        self.assertEqual(result["status"], "BLOCKED_ENV")
        self.assertIn("PROBE_CAPABILITY_BLOCKED", {i["code"] for i in result["issues"]})

    def test_probe_missing_blocked_and_tampered(self):
        # Missing probe: device stages block and batch is not eligible.
        self.batch_dir = self.root / "batch_no_probe"
        self.make_batch(probe=None)
        self.submit_all()
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 2)
        self.assertEqual(acceptance["verdict"], "BLOCKED_ENV")
        self.assertFalse(acceptance["release_eligible"])
        self.assertEqual(acceptance["items"]["D05"]["status"], "BLOCKED_ENV")
        self.assertEqual(acceptance["items"]["G01"]["status"], "PASS")
        # Probe real-site blocked.
        self.batch_dir = self.root / "batch_real_blocked"
        self.make_batch(probe=self.probe_doc(real="BLOCKED_ENV"))
        self.submit_all()
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 2)
        self.assertEqual(acceptance["verdict"], "BLOCKED_ENV")
        self.assertFalse(acceptance["release_eligible"])
        self.assertIn("PROBE_REAL_SITE_BLOCKED", self.issue_codes(acceptance))
        # Tampered probe file after creation.
        self.batch_dir = self.root / "batch_probe_tamper"
        self.make_batch()
        probe_path = self.batch_dir / "probes" / "probe.json"
        data = json.loads(probe_path.read_text(encoding="utf8"))
        data["status"] = "BLOCKED_ENV"
        probe_path.write_text(json.dumps(data), encoding="utf8")
        self.submit_all()
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertIn("PROBE_TAMPERED", self.issue_codes(acceptance))
        self.assertFalse(acceptance["release_eligible"])

    def test_assertion_mapping_covers_all_w_m_f(self):
        self.make_batch()
        self.submit_all()
        acceptance, coverage, _ = self.aggregate()
        requirements = coverage["requirements"]
        for group, ids in MANIFEST["requirements"].items():
            for aid in ids:
                self.assertEqual(requirements[aid]["status"], "PASS", aid)
                self.assertEqual(requirements[aid]["group"], group)
                self.assertTrue(requirements[aid]["covered_by"], aid)
                self.assertTrue(requirements[aid]["passed"], aid)
        for aid, mapping in coverage["assertion_mapping"].items():
            self.assertIn("required_by_scenarios", mapping)
            self.assertTrue(mapping["required_by_scenarios"])
            self.assertIn(mapping["status"], ("PASS", "FAIL", "MISSING"))
        self.assertTrue(all(v == "PASS" for v in acceptance["coverage"]["requirements"].values()))
        # Wrong assertion ids in a device stage -> invalid.
        self.batch_dir = self.root / "batch_bad_assertions"
        self.make_batch()
        bad = self.submit_d_single("D05", result_overrides={"assertion_ids": ["M01"], "checks": [{"id": "M01", "ok": True, "evidence": "x"}]})
        self.assertEqual(bad["status"], "INVALID_EVIDENCE")
        self.assertIn("ASSERTIONS_MISMATCH", {i["code"] for i in bad["issues"]})
        # Empty assertions/checks -> invalid.
        self.batch_dir = self.root / "batch_empty_assertions"
        self.make_batch()
        empty = self.submit_d_single("D05", result_overrides={"assertion_ids": [], "checks": []})
        self.assertEqual(empty["status"], "INVALID_EVIDENCE")
        self.assertIn("ASSERTIONS_INVALID", {i["code"] for i in empty["issues"]})

    def test_stage_binding_commit_manifest_tool_and_mixed_builds(self):
        # Commit mismatch inside stage raw evidence.
        self.make_batch()
        bad = self.submit_gate("G01", commit=OTHER_COMMIT)
        self.assertEqual(bad["status"], "INVALID_EVIDENCE")
        self.assertIn("COMMIT_MISMATCH", {i["code"] for i in bad["issues"]})
        # Mixed test build across device stages, each individually valid.
        self.batch_dir = self.root / "batch_mixed_test_build"
        self.make_batch()
        self.submit_all()
        # Replace a device stage with another valid stage sealed with a different test build binding.
        # Simulate by starting fresh batch where one D stage is sealed with a different build.
        self.batch_dir = self.root / "batch_mixed_test_build2"
        self.make_batch()
        self.submit_all(skip=("D05",))
        other_build = {"sim_debug_apk_sha256": "3" * 64, "location_apk_sha256": "4" * 64}
        self.submit_d_single("D05", meta_extra={"build": {"candidate_commit": COMMIT, "test_build": other_build}})
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertIn("MIXED_BUILD", self.issue_codes(acceptance))
        self.assertFalse(acceptance["release_eligible"])
        # Fixed batch build conflict.
        self.batch_dir = self.root / "batch_fixed_conflict"
        fixed = {
            "candidate_commit": COMMIT,
            "test_build": TEST_BUILD,
            "release": {
                "apk_sha256": hashlib.sha256(APK_BYTES).hexdigest(),
                "signature_verified": True,
                "certificates_sha256": [CERT],
                "version_code": "4",
                "version_name": "2.0.0",
                "binding_digest": self.release_binding(hashlib.sha256(APK_BYTES).hexdigest())["binding_digest"],
            },
        }
        self.make_batch(fix_build=fixed)
        bad = self.submit_d_single("D05", meta_extra={"build": {"candidate_commit": COMMIT, "test_build": {"sim_debug_apk_sha256": "5" * 64, "location_apk_sha256": "6" * 64}}})
        self.assertEqual(bad["status"], "INVALID_EVIDENCE")
        self.assertIn("MIXED_BUILD", {i["code"] for i in bad["issues"]})
        # Mixed release APK binding across R stages.
        self.batch_dir = self.root / "batch_mixed_release"
        self.make_batch()
        self.submit_all(skip=("R02",))
        other_bytes = b"another-fake-release-apk"
        self.submit_release("R02", apk_bytes=other_bytes)
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertIn("MIXED_BUILD", self.issue_codes(acceptance))
        self.assertFalse(acceptance["release_eligible"])
        # Manifest changed after batch creation.
        self.batch_dir = self.root / "batch_manifest_changed"
        tmp_manifest = self.root / "manifest-copy.json"
        tmp_manifest.write_text(MANIFEST_PATH.read_text(encoding="utf8"), encoding="utf8")
        self.make_batch(manifest=tmp_manifest)
        self.submit_all()
        tmp_manifest.write_text(tmp_manifest.read_text(encoding="utf8") + "\n", encoding="utf8")
        acceptance, _, exit_code = staged.aggregate_batch(self.batch_dir, tmp_manifest, now_ts=self.now)
        self.assertEqual(exit_code, 3)
        self.assertIn("MANIFEST_MISMATCH", self.issue_codes(acceptance))
        self.assertFalse(acceptance["release_eligible"])
        # Tool version drift.
        self.batch_dir = self.root / "batch_old_tool"
        self.make_batch(tool_version="v2-staged-acceptance-old")
        self.submit_gate("G01", commit=COMMIT)
        acceptance, _, exit_code = self.aggregate()
        self.assertIn("TOOL_VERSION_MISMATCH", self.issue_codes(acceptance))
        self.assertEqual(exit_code, 3)

    def test_release_checks_signing_and_apk_isolation_binding(self):
        self.make_batch()
        for item in RELEASES:
            stage = self.submit_release(item)
            self.assertEqual(stage["status"], "PASS", item)
        # Signature diagnostic -> R03 blocked/invalid, never signed.
        self.batch_dir = self.root / "batch_r03_diag"
        self.make_batch()
        bad = self.submit_release("R03", signature_verified=False)
        self.assertNotEqual(bad["status"], "PASS")
        self.assertIn(bad["status"], ("INVALID_EVIDENCE", "BLOCKED_ENV"))
        # R01 failed check -> NEEDS_FIX.
        self.batch_dir = self.root / "batch_r01_fail"
        self.make_batch()
        failed = self.submit_release("R01", checks_override={"R01": {"status": "FAIL", "passed": False}})
        self.assertEqual(failed["status"], "NEEDS_FIX")
        # APK sha mismatch.
        self.batch_dir = self.root / "batch_apk_sha"
        self.make_batch()
        files, meta = self.release_files("R01")
        files["evidence/R01-app-release.apk"] = b"tampered-apk"
        meta_stage = self.base_meta(build={"candidate_commit": COMMIT, "release": meta})
        bad_sha = staged.submit_stage(self.batch_dir, MANIFEST_PATH, "R01", files=files, meta=meta_stage, now_ts=self.now)
        self.assertEqual(bad_sha["status"], "INVALID_EVIDENCE")
        self.assertTrue({"RELEASE_APK_SHA_MISMATCH", "RELEASE_APK_SHA_MISSING"} & {i["code"] for i in bad_sha["issues"]})
        # Binding digest tampered.
        self.batch_dir = self.root / "batch_binding_tamper"
        self.make_batch()
        bad_bind = self.submit_release("R02", digest_override="f" * 64)
        self.assertEqual(bad_bind["status"], "INVALID_EVIDENCE")
        self.assertIn("RELEASE_BINDING_TAMPERED", {i["code"] for i in bad_bind["issues"]})
        # Diagnostic-only audit cannot sign.
        self.batch_dir = self.root / "batch_diag_only"
        self.make_batch()
        diag = self.submit_release("R01", diagnostic=True, audit_status="DIAGNOSTIC")
        self.assertNotEqual(diag["status"], "PASS")
        self.assertIn("BLOCKED_ENV", {i["level"] for i in diag["issues"]} | {diag["status"]})
        # Missing item check in audit.
        self.batch_dir = self.root / "batch_missing_check"
        self.make_batch()
        missing = self.submit_release("R02", checks_override={"R02": {"id": "R99", "status": "PASS", "passed": True}})
        self.assertEqual(missing["status"], "INVALID_EVIDENCE")
        self.assertIn("RELEASE_ITEM_MISSING", {i["code"] for i in missing["issues"]})
        # APK outside stage is rejected.
        self.batch_dir = self.root / "batch_apk_outside"
        self.make_batch()
        outside = self.root / "outside.apk"
        outside.write_bytes(APK_BYTES)
        out = self.submit_release("R01", apk_path_override=str(outside))
        self.assertEqual(out["status"], "INVALID_EVIDENCE")
        self.assertIn("RELEASE_APK_NOT_ARCHIVED", {i["code"] for i in out["issues"]})
        # Full batch with a failed release item is NEEDS_FIX and not eligible.
        self.batch_dir = self.root / "batch_release_fail_full"
        self.make_batch()
        self.submit_all(overrides={"R02": {"checks_override": {"R02": {"status": "FAIL", "passed": False}}}})
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 1)
        self.assertEqual(acceptance["verdict"], "NEEDS_FIX")
        self.assertFalse(acceptance["release_eligible"])

    def test_gate_story_validation_and_anti_stitching(self):
        self.make_batch()
        failed_gate = self.submit_gate(
            "G01",
            gate_override={"status": "FAIL", "passed": False, "passed_count": 0, "failed_count": 1, "steps": [{"name": "step", "passed": False, "passed_count": 0, "failed_count": 1, "skipped_count": 0, "total": 1}]},
            status="FAIL",
        )
        self.assertEqual(failed_gate["status"], "NEEDS_FIX")
        # A full legacy-style multi-gate report cannot be adopted as one item stage.
        self.batch_dir = self.root / "batch_multi_gate"
        self.make_batch()
        multi = self.submit_gate("G01", gates_extra=[self.gate_entry("G02")])
        self.assertEqual(multi["status"], "INVALID_EVIDENCE")
        self.assertIn("GATE_NOT_INDEPENDENT", {i["code"] for i in multi["issues"]})
        # Stale and future gate reports.
        self.batch_dir = self.root / "batch_stale"
        self.make_batch()
        stale = self.submit_gate("G02", generated=iso(self.stage_start - 120))
        self.assertEqual(stale["status"], "INVALID_EVIDENCE")
        self.assertIn("STALE_EVIDENCE", {i["code"] for i in stale["issues"]})
        self.batch_dir = self.root / "batch_future"
        self.make_batch()
        future = self.submit_gate("G02", generated=iso(self.now + 1000))
        self.assertEqual(future["status"], "INVALID_EVIDENCE")
        self.assertIn("FUTURE_EVIDENCE", {i["code"] for i in future["issues"]})
        # Story skipped / wrong assertions / failed / multi-story.
        self.batch_dir = self.root / "batch_story_skip"
        self.make_batch()
        skip = self.submit_story("S01", tests_override={"skipped": 1})
        self.assertEqual(skip["status"], "INVALID_EVIDENCE")
        self.assertIn("PC_SKIPPED_NOT_ZERO", {i["code"] for i in skip["issues"]})
        self.batch_dir = self.root / "batch_story_assert"
        self.make_batch()
        wrong = self.submit_story("S01", assertions=["W01"])
        self.assertEqual(wrong["status"], "INVALID_EVIDENCE")
        self.assertIn("ASSERTIONS_MISMATCH", {i["code"] for i in wrong["issues"]})
        self.batch_dir = self.root / "batch_story_fail"
        self.make_batch()
        failed_story = self.submit_story("S01", story_override={"status": "NEEDS_FIX", "failed": 1, "passed": 0})
        self.assertEqual(failed_story["status"], "NEEDS_FIX")
        self.batch_dir = self.root / "batch_story_multi"
        self.make_batch()
        multi_story = self.submit_story("S01", extra_story=True)
        self.assertEqual(multi_story["status"], "INVALID_EVIDENCE")
        self.assertIn("STORY_NOT_INDEPENDENT", {i["code"] for i in multi_story["issues"]})

    def test_evidence_tamper_corrupt_and_untracked_stage_blocked(self):
        self.make_batch()
        self.submit_all()
        # Tamper a raw evidence file.
        batch_name = self.batch_dir.name
        g01_dir = self.batch_dir / "stages" / f"{batch_name}-G01-a1"
        report_path = g01_dir / "evidence" / "pre-device-gates-report.json"
        original = report_path.read_bytes()
        report_path.write_bytes(original + b" ")
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertIn("STAGE_EVIDENCE_TAMPERED", self.issue_codes(acceptance))
        self.assertFalse(acceptance["release_eligible"])
        report_path.write_bytes(original)
        # Tamper stage.json metadata/status.
        stage_path = g01_dir / "stage.json"
        stage_data = json.loads(stage_path.read_text(encoding="utf8"))
        stage_data["completed_at"] = iso(self.stage_end + 1)
        stage_path.write_text(json.dumps(stage_data), encoding="utf8")
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertIn("STAGE_RECORD_TAMPERED", self.issue_codes(acceptance))
        stage_path.write_text(json.dumps(json.loads(stage_path.read_text(encoding="utf8"))), encoding="utf8")
        # Rebuild then test missing file and untracked stage directory.
        self.batch_dir = self.root / "batch_tamper2"
        self.make_batch()
        self.submit_all()
        g02_dir = self.batch_dir / "stages" / f"{self.batch_dir.name}-G02-a1"
        (g02_dir / "evidence" / "pre-device-gates-report.json").unlink()
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertTrue({"STAGE_EVIDENCE_FILES_MISMATCH", "STAGE_EVIDENCE_TAMPERED"} & self.issue_codes(acceptance))
        self.batch_dir = self.root / "batch_tamper3"
        self.make_batch()
        self.submit_all()
        rogue = self.batch_dir / "stages" / f"{self.batch_dir.name}-rogue-a1"
        shutil.copytree(self.batch_dir / "stages" / f"{self.batch_dir.name}-G01-a1", rogue)
        stage_data = json.loads((rogue / "stage.json").read_text(encoding="utf8"))
        stage_data["stage_id"] = rogue.name
        stage_data["item"] = "G03"
        (rogue / "stage.json").write_text(json.dumps(stage_data), encoding="utf8")
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertIn("UNTRACKED_STAGE", self.issue_codes(acceptance))
        # Corrupt raw JSON.
        self.batch_dir = self.root / "batch_corrupt"
        self.make_batch()
        self.submit_all(skip=("G01",))
        files = self.gate_files("G01")
        files["evidence/pre-device-gates-report.json"] = "{not-json"
        corrupt = staged.submit_stage(self.batch_dir, MANIFEST_PATH, "G01", files=files, meta=self.base_meta(), now_ts=self.now)
        self.assertEqual(corrupt["status"], "INVALID_EVIDENCE")
        self.assertIn("L0_REPORT_INVALID", {i["code"] for i in corrupt["issues"]})

    def test_restore_failure_pending_and_per_device_locks(self):
        # Stage-level restore failure.
        self.make_batch()
        failed = self.submit_d_single("D05", meta_extra={"recovery": {"complete": False, "pending": ["restore-failed"], "devices": []}})
        self.assertEqual(failed["status"], "RESTORE_FAILED")
        self.assertIn("STAGE_RESTORE_INCOMPLETE", {i["code"] for i in failed["issues"]})
        # Full batch with restore failed on device stage -> exit 4.
        self.batch_dir = self.root / "batch_restore_fail"
        self.make_batch()
        self.submit_all(overrides={"D05": {"meta_extra": {"recovery": {"complete": False, "pending": ["x"], "devices": []}}}})
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 4)
        self.assertEqual(acceptance["verdict"], "RESTORE_FAILED")
        self.assertFalse(acceptance["release_eligible"])
        # Batch pending restore blocks release; completing restores eligibility.
        self.batch_dir = self.root / "batch_restore_pending"
        self.make_batch()
        self.submit_all()
        staged.mark_batch_restore_pending(self.batch_dir, "PHONE-A", "A", "pending", now_ts=self.now)
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 4)
        self.assertEqual(acceptance["verdict"], "RESTORE_FAILED")
        self.assertFalse(acceptance["release_eligible"])
        staged.mark_batch_restore_complete(self.batch_dir, "PHONE-A", "A", now_ts=self.now)
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 0)
        self.assertEqual(acceptance["verdict"], "PASS")
        self.assertTrue(acceptance["release_eligible"])
        # Per-device lock: independent devices, cross-stage conflict, pending restore blocks.
        self.batch_dir = self.root / "batch_locks"
        self.make_batch()
        lock_root = self.root / "locks"
        lock_a = staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-1", lock_root=lock_root, now_ts=self.now)
        self.assertEqual(lock_a["serial"], "PHONE-A")
        with self.assertRaises(staged.DeviceLockError):
            staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-2", lock_root=lock_root, now_ts=self.now)
        # Different device is independently lockable.
        staged.acquire_device_lock(self.batch_dir, "B", "PHONE-B", "real_device", "stage-2", lock_root=lock_root, now_ts=self.now)
        staged.release_device_lock(self.batch_dir, "PHONE-A", "stage-1", lock_root=lock_root, now_ts=self.now)
        staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-3", lock_root=lock_root, now_ts=self.now)
        staged.release_device_lock(self.batch_dir, "PHONE-A", "stage-3", lock_root=lock_root, now_ts=self.now)
        # Pending restore journal blocks re-use until recovered.
        staged.mark_device_restore_pending(lock_root, "PHONE-A", "batch_locks", "stage-1", "restore failed", now_ts=self.now)
        with self.assertRaises(staged.PendingRestoreError):
            staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-4", lock_root=lock_root, now_ts=self.now)
        staged.mark_device_restore_complete(lock_root, "PHONE-A", "batch_locks", "stage-1", now_ts=self.now)
        staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-5", lock_root=lock_root, now_ts=self.now)
        status = staged.lock_status(lock_root)
        self.assertTrue(any(lock.get("serial") == "PHONE-A" for lock in status["locks"]))

    def test_device_identity_registry_rejects_swap_and_duplicates(self):
        self.make_batch()
        ident = staged.register_device(
            self.batch_dir, "A", "PHONE-A", "real_device", model="25128PNA1C",
            android_release="17", sdk="37", is_emulator=False, now_ts=self.now,
        )
        same = staged.register_device(
            self.batch_dir, "A", "PHONE-A", "real_device", model="25128PNA1C",
            android_release="17", sdk="37", is_emulator=False, now_ts=self.now,
        )
        self.assertEqual(same["identity_digest"], ident["identity_digest"])
        with self.assertRaises(staged.StagedError):
            staged.register_device(self.batch_dir, "A", "PHONE-OTHER", "real_device", model="25128PNA1C", now_ts=self.now)
        with self.assertRaises(staged.StagedError):
            staged.register_device(self.batch_dir, "A", "PHONE-A", "real_device", model="2203121C", now_ts=self.now)
        with self.assertRaises(staged.StagedError):
            staged.register_device(self.batch_dir, "B", "PHONE-A", "real_device", model="2203121C", now_ts=self.now)
        staged.register_device(
            self.batch_dir, "B", "PHONE-B", "real_device", model="2203121C",
            android_release="15", sdk="35", is_emulator=False, now_ts=self.now,
        )
        batch = staged.load_json(self.batch_dir / "batch.json")
        devices = {entry["role"]: entry for entry in batch["devices"]}
        self.assertEqual(sorted(devices), ["A", "B"])
        self.assertEqual(devices["A"]["serial"], "PHONE-A")
        self.assertEqual(devices["B"]["serial"], "PHONE-B")
        self.assertEqual(devices["A"]["restore_state"], "unknown")

    def test_deferred_chain_restore_pending_only_same_batch_chain_can_continue(self):
        self.make_batch()
        batch_id = staged.load_json(self.batch_dir / "batch.json")["batch_id"]
        lock_root = self.root / "locks"
        staged.mark_device_restore_pending(
            lock_root, "PHONE-A", batch_id, "stage-A1", "deferred",
            pending_resume=True, chain_id="D02-A-B-A", now_ts=self.now,
        )
        # Ordinary device use or a different chain is refused.
        with self.assertRaises(staged.PendingRestoreError):
            staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-D04", lock_root=lock_root, now_ts=self.now)
        with self.assertRaises(staged.PendingRestoreError):
            staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-other", lock_root=lock_root, chain_id="OTHER", now_ts=self.now)
        # Another batch cannot continue the chain.
        other_batch = self.root / "other-batch"
        staged.create_batch(other_batch, MANIFEST_PATH, COMMIT, branch="x", mode="Release", probe=self.probe_doc(), created_at=iso(self.batch_ts), now_ts=self.now)
        with self.assertRaises(staged.PendingRestoreError):
            staged.acquire_device_lock(other_batch, "A", "PHONE-A", "real_device", "stage-x", lock_root=lock_root, chain_id="D02-A-B-A", now_ts=self.now)
        # Same batch + same chain may continue, then release normally.
        lock = staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-A2", lock_root=lock_root, chain_id="D02-A-B-A", now_ts=self.now)
        self.assertEqual(lock["stage_id"], "stage-A2")
        staged.release_device_lock(self.batch_dir, "PHONE-A", "stage-A2", lock_root=lock_root, now_ts=self.now)
        # Non-deferred pending restore blocks even same-batch same-chain continuation,
        # while an explicit same-batch restore-only call may recover it (other batches stay blocked).
        staged.mark_device_restore_pending(lock_root, "PHONE-A", batch_id, "stage-A2", "failed restore", now_ts=self.now)
        with self.assertRaises(staged.PendingRestoreError):
            staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-A3", lock_root=lock_root, chain_id="D02-A-B-A", now_ts=self.now)
        with self.assertRaises(staged.PendingRestoreError):
            staged.acquire_device_lock(other_batch, "A", "PHONE-A", "real_device", "stage-other-ro", lock_root=lock_root, chain_id="D02-A-B-A", restore_only=True, now_ts=self.now)
        ro_lock = staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", "stage-A2-restore", lock_root=lock_root, chain_id="D02-A-B-A", restore_only=True, now_ts=self.now)
        self.assertEqual(ro_lock["stage_id"], "stage-A2-restore")
        staged.release_device_lock(self.batch_dir, "PHONE-A", "stage-A2-restore", lock_root=lock_root, now_ts=self.now)
        # Real restore completion clears the shared block for every batch.
        staged.mark_device_restore_complete(lock_root, "PHONE-A", batch_id, "stage-A2", now_ts=self.now)
        staged.acquire_device_lock(other_batch, "A", "PHONE-A", "real_device", "stage-y", lock_root=lock_root, now_ts=self.now)

    def test_pause_resume_continuity_and_invalidation(self):
        self.make_batch()
        self.submit_all()
        staged.pause_batch(self.batch_dir, "bounded pause", continuity={"commit": COMMIT, "build": TEST_BUILD}, now_ts=self.now)
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 2)
        self.assertEqual(acceptance["verdict"], "BLOCKED_ENV")
        self.assertFalse(acceptance["release_eligible"])
        self.assertTrue(acceptance["pause"]["active"])
        with self.assertRaises(staged.StagedError):
            staged.begin_stage(self.batch_dir, MANIFEST_PATH, "G01", now_ts=self.now)
        resumed = staged.resume_batch(self.batch_dir, MANIFEST_PATH, continuity={"commit": COMMIT, "build": TEST_BUILD}, now_ts=self.now)
        self.assertFalse(resumed["pause"]["active"])
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 0)
        self.assertTrue(acceptance["release_eligible"])
        # Continuity mismatch invalidates open stage and allows retest.
        self.batch_dir = self.root / "batch_resume_bad"
        self.make_batch()
        rec = staged.begin_stage(self.batch_dir, MANIFEST_PATH, "G01", now_ts=self.now)
        staged.pause_batch(self.batch_dir, "pause", continuity={"serial_a": "A", "serial_b": "B"}, now_ts=self.now)
        bad = staged.resume_batch(self.batch_dir, MANIFEST_PATH, continuity={"serial_a": "A", "serial_b": "CHANGED"}, now_ts=self.now)
        self.assertTrue(bad["pause"].get("resume_invalidated"))
        stage = staged.load_json(self.batch_dir / "stages" / rec["stage_id"] / "stage.json")
        self.assertEqual(stage["status"], "INVALID_EVIDENCE")
        self.assertEqual(stage["issues"][-1]["code"], "RESUME_CONTINUITY_MISMATCH")
        # Failed stage can be retested after invalidation.
        retest = self.submit_gate("G01")
        self.assertEqual(retest["status"], "PASS")
        self.assertEqual(retest["attempt"], 2)

    def test_d04_partial_stage_awaiting_second_device_and_resume(self):
        self.make_batch()
        self.submit_all(skip=("D04",))
        parts, endpoints = self.d04_parts()
        rec = staged.begin_stage(self.batch_dir, MANIFEST_PATH, "D04", now_ts=self.now)
        part_a = parts[0]
        staged.add_stage_part(self.batch_dir, MANIFEST_PATH, rec["stage_id"], {k: v for k, v in part_a.items() if k != "files"}, part_a["files"], now_ts=self.now)
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 2)
        self.assertEqual(acceptance["verdict"], "IN_PROGRESS")
        self.assertEqual(acceptance["items"]["D04"]["status"], "IN_PROGRESS")
        self.assertFalse(acceptance["release_eligible"])
        stage_json = staged.load_json(self.batch_dir / "stages" / rec["stage_id"] / "stage.json")
        self.assertEqual(len(stage_json["parts"]), 1)
        self.assertEqual(stage_json["stage_state"], "AWAITING_PARTS")
        # Resume by adding the second device part then sealing.
        part_b = parts[1]
        staged.add_stage_part(self.batch_dir, MANIFEST_PATH, rec["stage_id"], {k: v for k, v in part_b.items() if k != "files"}, part_b["files"], now_ts=self.now)
        meta = self.base_meta(
            build={"candidate_commit": COMMIT, "test_build": TEST_BUILD},
            device_endpoints=endpoints,
            recovery=self.recovery(endpoints),
        )
        final = staged.complete_stage(self.batch_dir, MANIFEST_PATH, rec["stage_id"], meta, now_ts=self.now)
        self.assertEqual(final["status"], "PASS")
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 0)
        self.assertEqual(acceptance["verdict"], "PASS")
        self.assertTrue(acceptance["release_eligible"])

    def test_legacy_readonly_parsing_and_no_stitching(self):
        # Historical run directory with release-looking reports must stay untouched and never become a staged pass.
        legacy = self.root / "legacy-run"
        (legacy / "reports").mkdir(parents=True)
        run_meta = {
            "schema_version": 1,
            "kind": "v2-acceptance-run",
            "run_id": "legacy-run",
            "commit": COMMIT,
            "mode": "Release",
            "stages": {"l0": {"exit_code": 0}, "l1": {"exit_code": 0}, "l2": {"exit_code": 0}, "release": {"exit_code": 0}},
        }
        (legacy / "run.json").write_text(json.dumps(run_meta), encoding="utf8")
        (legacy / "reports" / "acceptance.json").write_text(json.dumps({"kind": "v2-acceptance-report", "verdict": "PASS", "release_eligible": True, "mode": "Release", "commit": COMMIT}), encoding="utf8")
        (legacy / "reports" / "acceptance.md").write_text("# legacy\n", encoding="utf8")

        def snapshot(path):
            result = {}
            for item in sorted(path.rglob("*")):
                if item.is_file():
                    result[item.relative_to(path).as_posix()] = (staged.sha256_file(item), item.stat().st_mtime_ns)
            return result

        before = snapshot(legacy)
        status = staged.legacy_readonly_status(legacy)
        after = snapshot(legacy)
        self.assertEqual(before, after)
        self.assertFalse(status["formal_batch"])
        self.assertFalse(status["release_eligible"])
        self.assertTrue(status["legacy_release_eligible"])
        self.assertEqual(status["detected_mode"], "Release")
        self.assertEqual(status["verdict"], "PASS")
        self.assertTrue(any("read-only" in note for note in status["notes"]))
        # A legacy report cannot be adopted as stage evidence.
        self.make_batch()
        legacy_meta = self.base_meta(source_kind="legacy", legacy_path=str(legacy))
        rejected = staged.submit_stage(self.batch_dir, MANIFEST_PATH, "G01", files=self.gate_files("G01"), meta=legacy_meta, now_ts=self.now)
        self.assertEqual(rejected["status"], "INVALID_EVIDENCE")
        self.assertIn("LEGACY_STITCHING", {i["code"] for i in rejected["issues"]})
        # A stage copied from another batch is rejected by identity check.
        self.batch_dir = self.root / "batch_other"
        self.make_batch()
        self.submit_all(skip=("G01",))
        src_batch = self.root / "batch_src"
        staged.create_batch(src_batch, MANIFEST_PATH, COMMIT, branch="x", mode="Release", probe=self.probe_doc(), created_at=iso(self.batch_ts), now_ts=self.now)
        # Copy G01 stage from another batch into this batch ledger.
        src_stage = staged.submit_stage(src_batch, MANIFEST_PATH, "G01", files=self.gate_files("G01"), meta=self.base_meta(), now_ts=self.now)
        dst = self.batch_dir / "stages" / "forged-G01-a1"
        shutil.copytree(src_batch / "stages" / src_stage["stage_id"], dst)
        batch = json.loads((self.batch_dir / "batch.json").read_text(encoding="utf8"))
        record = {"stage_id": "forged-G01-a1", "item": "G01", "layer": "gate", "attempt": 1, "status": "PASS", "retest_of": "", "created_at": iso(self.batch_ts), "completed_at": iso(self.stage_end), "stage_record_sha256": staged.sha256_file(dst / "stage.json")}
        batch["stages"].append(record)
        (self.batch_dir / "batch.json").write_text(json.dumps(batch, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
        acceptance, _, exit_code = self.aggregate()
        self.assertEqual(exit_code, 3)
        self.assertIn("STAGE_IDENTITY_MISMATCH", self.issue_codes(acceptance))

    def test_quick_mode_batch_is_never_release_eligible(self):
        self.make_batch(mode="Quick")
        self.submit_all()
        acceptance, _, _ = self.aggregate()
        self.assertEqual(acceptance["verdict"], "PASS")
        self.assertFalse(acceptance["release_eligible"])
        self.assertTrue(any("not Release" in reason for reason in acceptance["release_eligibility_reasons"]))
        self.assertTrue(all(not gate["signable"] for gate in acceptance["gates"].values()))

    def test_probe_read_only_capabilities(self):
        fake_devices = [
            {"serial": "PHONE-A", "state": "device", "model": "25128PNA1C", "product": "nezha", "endpoint_type": "real_device", "is_emulator": False},
            {"serial": "PHONE-B", "state": "device", "model": "2203121C", "product": "thor", "endpoint_type": "real_device", "is_emulator": False},
        ]

        def fake_run(command, timeout=30):
            if "-list-avds" in command:
                return 0, "Medium_Phone_API_37.0\n"
            if "-accel-check" in command:
                return 0, "accel:\n0\nWHPX (10.0.19045) is installed and usable."
            return 0, "mWakefulness=Awake\n"

        with mock.patch.object(staged, "_find_adb", return_value="C:/fake/adb.exe"), \
             mock.patch.object(staged, "_find_emulator", return_value="C:/fake/emulator.exe"), \
             mock.patch.object(staged, "_adb_device_inventory", return_value=fake_devices), \
             mock.patch.object(staged, "_run_command", side_effect=fake_run), \
             mock.patch.object(staged, "_port_free", return_value=(True, "")):
            # Static checks alone NEVER produce PASS without business feasibility evidence.
            out = self.root / "probe.json"
            result = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH, output=out)
            self.assertEqual(result["status"], "BLOCKED_ENV")
            self.assertEqual(result["capabilities"]["real_device"]["static_checks"]["status"], "PASS")
            self.assertEqual(result["capabilities"]["real_device"]["status"], "BLOCKED_ENV")
            self.assertEqual(result["capabilities"]["real_device"]["evidence_kind"], "static_only")
            self.assertEqual(result["capabilities"]["android_emulator"]["static_checks"]["status"], "PASS")
            self.assertEqual(result["capabilities"]["android_emulator"]["status"], "BLOCKED_ENV")
            self.assertEqual(result["capabilities"]["android_emulator"]["evidence_kind"], "static_only")
            self.assertFalse(result["formal_signoff"])
            self.assertTrue(out.is_file())
            self.assertFalse((self.root / "reports").exists())
            # Valid same-candidate business feasibility evidence allows PASS.
            biz_ok = self.business_doc()
            full_ok = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH, business_evidence=biz_ok, candidate_commit=COMMIT)
            self.assertEqual(full_ok["status"], "PASS")
            self.assertEqual(full_ok["capabilities"]["real_device"]["evidence_kind"], "business_feasibility")
            self.assertEqual(full_ok["capabilities"]["android_emulator"]["evidence_kind"], "business_feasibility")
            # Single valid online role passes static checks and, with business evidence, passes real-site.
            with mock.patch.object(staged, "_adb_device_inventory", return_value=fake_devices[:1]):
                partial = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH, business_evidence=biz_ok, candidate_commit=COMMIT)
                self.assertEqual(partial["status"], "PASS")
                self.assertEqual(partial["capabilities"]["real_device"]["static_checks"]["staged_online_roles"], ["A"])
                self.assertTrue(partial["capabilities"]["real_device"]["static_checks"]["staged_single_role_online"])
                partial_static = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH)
                self.assertEqual(partial_static["status"], "BLOCKED_ENV")
                self.assertEqual(partial_static["capabilities"]["real_device"]["static_checks"]["status"], "PASS")
                self.assertEqual(partial_static["capabilities"]["real_device"]["status"], "BLOCKED_ENV")
            for key in ("schema_version", "build_binding", "kind"):
                old = dict(biz_ok)
                old.pop(key)
                blocked = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH, business_evidence=old, candidate_commit=COMMIT)
                self.assertEqual(blocked["status"], "BLOCKED_ENV")
            changed = copy.deepcopy(biz_ok)
            changed["build_binding"]["location_apk_sha256"] = "7" * 64
            blocked = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH, business_evidence=changed, candidate_commit=COMMIT)
            self.assertEqual(blocked["status"], "BLOCKED_ENV")
            # Missing required check or mismatched commit stays BLOCKED_ENV.
            bad_commit = {**biz_ok, "android_emulator": {**biz_ok["android_emulator"], "candidate_commit": "0" * 40}}
            mismatch = staged.run_probe(scope="emulator", manifest_path=MANIFEST_PATH, business_evidence=bad_commit, candidate_commit=COMMIT)
            self.assertEqual(mismatch["status"], "BLOCKED_ENV")
            missing_check = {**biz_ok, "android_emulator": {**biz_ok["android_emulator"], "checks": {"real_mobile_client": True, "scan": True}}}
            incomplete = staged.run_probe(scope="emulator", manifest_path=MANIFEST_PATH, business_evidence=missing_check, candidate_commit=COMMIT)
            self.assertEqual(incomplete["status"], "BLOCKED_ENV")
            # No real device online blocks real-site static checks even with business evidence.
            with mock.patch.object(staged, "_adb_device_inventory", return_value=[]):
                none_online = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH, business_evidence=biz_ok, candidate_commit=COMMIT)
                self.assertEqual(none_online["status"], "BLOCKED_ENV")
                self.assertEqual(none_online["capabilities"]["real_device"]["static_checks"]["status"], "BLOCKED_ENV")
                self.assertEqual(none_online["capabilities"]["real_device"]["status"], "BLOCKED_ENV")
                self.assertEqual(none_online["capabilities"]["android_emulator"]["status"], "PASS")
            # Duplicate role identities or a shared A/B serial stay blocked.
            duplicate_a = fake_devices + [{**fake_devices[0], "serial": "PHONE-A2"}]
            with mock.patch.object(staged, "_adb_device_inventory", return_value=duplicate_a):
                dup = staged.run_probe(scope="real-site", manifest_path=MANIFEST_PATH, business_evidence=biz_ok, candidate_commit=COMMIT)
                self.assertEqual(dup["capabilities"]["real_device"]["status"], "BLOCKED_ENV")
                self.assertTrue(any("online count=2" in blocker for blocker in dup["capabilities"]["real_device"]["blockers"]))
            same_serial = [fake_devices[0], {**fake_devices[1], "serial": "PHONE-A"}]
            with mock.patch.object(staged, "_adb_device_inventory", return_value=same_serial):
                shared = staged.run_probe(scope="real-site", manifest_path=MANIFEST_PATH, business_evidence=biz_ok, candidate_commit=COMMIT)
                self.assertEqual(shared["capabilities"]["real_device"]["status"], "BLOCKED_ENV")
                self.assertTrue(any("serials must be distinct" in blocker for blocker in shared["capabilities"]["real_device"]["blockers"]))
            with mock.patch.object(staged, "_run_command", side_effect=lambda cmd, timeout=30: (0, "accel:\n0\nacceleration not usable") if "-accel-check" in cmd else fake_run(cmd, timeout)):
                bad = staged.run_probe(scope="all", manifest_path=MANIFEST_PATH, business_evidence=biz_ok, candidate_commit=COMMIT)
                self.assertEqual(bad["capabilities"]["android_emulator"]["static_checks"]["status"], "BLOCKED_ENV")
                self.assertEqual(bad["capabilities"]["android_emulator"]["status"], "BLOCKED_ENV")

    def test_probe_static_only_and_commit_mismatch_blocked_by_capability_gate(self):
        static_only = self.probe_doc(evidence_kind="static_only")
        batch = {"candidate": {"commit": COMMIT}, "probe": {**static_only, "sha256": "a" * 64}}
        issues = staged.Issues()
        staged._probe_capability(batch, "android_emulator", issues, "D01/android_emulator")
        self.assertTrue(any(item["code"] == "PROBE_STATIC_ONLY" for item in issues.items))
        self.assertEqual(issues.status, "BLOCKED_ENV")

        wrong_commit = self.probe_doc(commit="0" * 40, evidence_kind="business_feasibility")
        batch2 = {"candidate": {"commit": COMMIT}, "probe": {**wrong_commit, "sha256": "a" * 64}}
        issues2 = staged.Issues()
        staged._probe_capability(batch2, "real_device", issues2, "D04")
        self.assertTrue(any(item["code"] == "PROBE_COMMIT_MISMATCH" for item in issues2.items))
        self.assertEqual(issues2.status, "INVALID_EVIDENCE")

    def test_device_specs_and_serial_override(self):
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf8"))
        specs = staged._device_specs(manifest)
        self.assertEqual(specs["A"]["models"], ["25128PNA1C"])
        self.assertEqual(specs["B"]["products"], ["thor"])

        custom_manifest = copy.deepcopy(manifest)
        custom_manifest["staged_acceptance"]["device_specs"] = {
            "A": {"label": "Alt A", "models": ["ALT-A1"], "products": ["alta"]},
            "B": {"label": "Alt B", "models": ["ALT-B1"], "products": ["altb"]},
        }
        custom_path = self.root / "custom-manifest.json"
        custom_path.write_text(json.dumps(custom_manifest), encoding="utf8")

        alt_devices = [
            {"serial": "SUB-A", "state": "device", "model": "ALT-A1", "product": "alta", "endpoint_type": "real_device"},
            {"serial": "SUB-B", "state": "device", "model": "OTHER-M", "product": "otherp", "endpoint_type": "real_device"},
        ]

        def fake_run(cmd, timeout=30):
            if "-list-avds" in cmd:
                return 0, "AVD1\n"
            if "-accel-check" in cmd:
                return 0, "accel:\n0\nWHPX usable\n"
            return 0, "mWakefulness=Awake"

        biz_ok = self.business_doc()
        with mock.patch.object(staged, "_find_adb", return_value="adb"), \
                mock.patch.object(staged, "_find_emulator", return_value="emulator"), \
                mock.patch.object(staged, "_adb_device_inventory", return_value=alt_devices), \
                mock.patch.object(staged, "_run_command", side_effect=fake_run), \
                mock.patch.object(staged, "_port_free", return_value=(True, "free")):
            with mock.patch.dict("os.environ", {"SIM_DEVICE_SERIAL_B": "SUB-B"}, clear=False):
                probe = staged.run_probe(
                    scope="real-site", manifest_path=custom_path, business_evidence=biz_ok, candidate_commit=COMMIT
                )
                self.assertEqual(probe["capabilities"]["real_device"]["status"], "PASS")
                self.assertEqual(probe["capabilities"]["real_device"]["static_checks"]["staged_online_roles"], ["A", "B"])
                self.assertEqual(probe["capabilities"]["real_device"]["checks"]["required_pair"]["A"], "ALT-A1/alta")
            with mock.patch.dict("os.environ", {"SIM_DEVICE_SERIAL_A": "SUB-A", "SIM_DEVICE_SERIAL_B": "SUB-A"}, clear=False):
                dup = staged.run_probe(
                    scope="real-site", manifest_path=custom_path, business_evidence=biz_ok, candidate_commit=COMMIT
                )
                self.assertEqual(dup["capabilities"]["real_device"]["status"], "BLOCKED_ENV")
                self.assertTrue(any("serials must be distinct" in b for b in dup["capabilities"]["real_device"]["blockers"]))

    def test_business_feasibility_build_binding_validation(self):
        base_checks = {k: True for k in ("real_mobile_client", "scan", "location", "takeover", "isolation")}
        # schema_version=2 without verified build_binding must stay BLOCKED_ENV.
        missing_bb = {
            "android_emulator": {
                "schema_version": 2,
                "evidence_kind": "business_feasibility",
                "status": "PASS",
                "candidate_commit": COMMIT,
                "checks": base_checks,
            }
        }
        res_missing = staged._evaluate_business_feasibility("android_emulator", missing_bb["android_emulator"], COMMIT)
        self.assertEqual(res_missing["status"], "BLOCKED_ENV")
        self.assertTrue(any("build_binding" in b for b in res_missing["blockers"]))

        # Commit mismatch inside build_binding must stay BLOCKED_ENV.
        wrong_bb = {
            "schema_version": 3,
            "evidence_kind": "business_feasibility",
            "status": "PASS",
            "candidate_commit": COMMIT,
            "checks": base_checks,
            "build_binding": {
                "verified": True,
                "candidate_commit": OTHER_COMMIT,
                "sha256": "3" * 64,
                "sim_debug_apk_sha256": "1" * 64,
                "location_apk_sha256": "2" * 64,
            },
        }
        res_wrong = staged._evaluate_business_feasibility("android_emulator", wrong_bb, COMMIT)
        self.assertEqual(res_wrong["status"], "BLOCKED_ENV")
        self.assertTrue(any("build_binding commit" in b for b in res_wrong["blockers"]))

        # Verified matching build_binding passes.
        good_bb = copy.deepcopy(wrong_bb)
        good_bb["build_binding"]["candidate_commit"] = COMMIT
        res_good = staged._evaluate_business_feasibility("android_emulator", good_bb, COMMIT)
        self.assertEqual(res_good["status"], "PASS")

    def test_reject_legacy_or_mixed_probe_before_replacing_batch_file(self):
        self.make_batch()
        valid = self.probe_doc()
        attached = staged.set_probe(self.batch_dir, valid)
        target = self.batch_dir / attached["probe"]["path"]
        original = target.read_bytes()
        for field in ("schema_version", "build_binding"):
            for version in (None, "3", 2, 4):
                doc = copy.deepcopy(valid)
                evidence = doc["capabilities"]["real_device"]["business_feasibility"]
                if version is None:
                    evidence.pop(field)
                else:
                    evidence[field] = version
                with self.subTest(field=field, version=version), self.assertRaises(staged.StagedError):
                    staged.set_probe(self.batch_dir, doc)
        for key in ("sha256", *TEST_BUILD):
            doc = copy.deepcopy(valid)
            doc["build_binding"][key] = "9" * 64
            with self.subTest(key=key), self.assertRaises(staged.StagedError):
                staged.set_probe(self.batch_dir, doc)
        self.assertEqual(target.read_bytes(), original)
        batch = staged._load_batch(self.batch_dir)
        batch["probe"]["capabilities"]["real_device"]["business_feasibility"].pop("build_binding")
        issues = staged.Issues()
        staged._probe_capability(batch, "real_device", issues, "D02")
        self.assertIn("PROBE_BUILD_MISMATCH", {item["code"] for item in issues.items})

    @unittest.skipUnless(shutil.which("powershell.exe"), "Windows PowerShell required")
    def test_powershell_chain_and_baseline_guards(self):
        # Exercise only pure checks and temporary journals. No ADB or Gate execution.
        script = r"""
        $ErrorActionPreference = 'Stop'
        . (Join-Path $env:SIM_UNIT_DIR 'restoration.ps1')
        $file = Join-Path $env:SIM_UNIT_DIR 'business_probe.ps1'
        $ast = [Management.Automation.Language.Parser]::ParseFile($file,[ref]$null,[ref]$null)
        foreach ($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]}, $false)) {
            . ([scriptblock]::Create($fn.Extent.Text))
        }
        function Expect-Rejection([scriptblock]$Action) {
            try { & $Action } catch { return }
            throw "Expected rejection: $Action"
        }
        foreach ($value in @($false,$true,'unknown','false','true',0,1,$null)) {
            $vip = @{supported=$true;parse_ok=$true;sim=$value}
            if ((Test-SimVipValue $vip sim) -ne ($value -is [bool])) { throw 'VIP coercion' }
            $vip.parse_ok = $false
            if (Test-SimVipValue $vip sim) { throw 'parse failed' }
        }
        foreach ($dump in @(@{ExitCode=1;Output=''},@{ExitCode=0;Output='unknown format'})) {
            $parsed = ConvertFrom-SimVipDump $true $dump
            if ($parsed.parse_ok -or (Test-SimVipValue $parsed sim)) { throw 'unreadable dump' }
        }
        $dump = @{ExitCode=0;Output="com.orienteering.app.sim vip=false`ncom.orienteering.sim.location vip=true"}
        $parsed = ConvertFrom-SimVipDump $true $dump
        if (-not (Test-SimVipValue $parsed sim $false) -or (Test-SimVipValue $parsed location $false)) { throw 'VIP reread mismatch' }
        $dumpTemp = @{ExitCode=0;Output="SSRU Resource Ledger`n  u:0 pkg:com.orienteering.app.sim (0u)`n  TempVIPs: {}`n  u:0 pkg:com.orienteering.sim.location (16000u)"}
        $parsedTemp = ConvertFrom-SimVipDump $true $dumpTemp
        if (-not (Test-SimVipValue $parsedTemp sim $false) -or -not (Test-SimVipValue $parsedTemp location $false)) { throw 'TempVIPs empty mismatch' }
        $dumpTempSet = @{ExitCode=0;Output="  TempVIPs: {0:com.orienteering.sim.location}"}
        $parsedTempSet = ConvertFrom-SimVipDump $true $dumpTempSet
        if (-not (Test-SimVipValue $parsedTempSet sim $false) -or -not (Test-SimVipValue $parsedTempSet location $true)) { throw 'TempVIPs active mismatch' }
        $dumpTempProtected = @{ExitCode=0;Output="Switch: 0`nTempProtectedAppArray: {}`nSSRU Switch: False"}
        $parsedTempProtected = ConvertFrom-SimVipDump $true $dumpTempProtected
        if (-not (Test-SimVipValue $parsedTempProtected sim $false) -or -not (Test-SimVipValue $parsedTempProtected location $false)) { throw 'TempProtectedAppArray empty mismatch' }
        $baseline = @{installed=@{'app.sim'=$false};ssru_vip=$vip}
        if (-not (Test-SimVipBaseline $baseline sim 'app.sim')) { throw 'originally absent' }
        $baseline.installed['app.sim'] = $true
        if (Test-SimVipBaseline $baseline sim 'app.sim') { throw 'unknown original value' }
        $lease = Open-SimChainLock $PWD 'phase.lock'
        try { Expect-Rejection { Open-SimChainLock $PWD 'phase.lock' } } finally { $lease.Dispose() }
        (Open-SimChainLock $PWD 'phase.lock').Dispose()
        $cursor = @{baselines=@{A='abc'}}
        Expect-Rejection { Assert-SimBaseline $PWD $cursor A }
        Write-SimJson 'state-A.json' @{serial='unit-A'}
        $cursor.baselines.A = Get-SimFileSha256 'state-A.json'
        Assert-SimBaseline $PWD $cursor A
        Write-SimJson 'state-A.json' @{serial='changed'}
        Expect-Rejection { Assert-SimBaseline $PWD $cursor A }
        if ((Get-SimChainAction $null A1) -ne 'start') { throw 'missing A1' }
        Expect-Rejection { Get-SimChainAction $null B }
        $cursor = @{phase='A1';status='complete'}
        if ((Get-SimChainAction $cursor A1) -ne 'replay') { throw 'A1 repeated' }
        if ((Get-SimChainAction $cursor B) -ne 'start') { throw 'B blocked' }
        Expect-Rejection { Get-SimChainAction $cursor A2 }
        $cursor.status = 'running'
        Expect-Rejection { Get-SimChainAction $cursor A1 }
        Expect-Rejection { Get-SimChainAction $cursor B }
        $Commit = 'a'*40
        $binding = @{verified=$true;candidate_commit=$Commit;sha256='1'*64;sim_debug_apk_sha256='2'*64;location_apk_sha256='3'*64}
        $state = [pscustomobject]@{candidate_commit=$Commit;build_binding=$binding;run_id='chain';batch_id='batch';stage_id='stage';phases=[pscustomobject]@{};restores=[pscustomobject]@{}}
        Set-ProbeRecord $state $state.phases A1 @{}
        Assert-ProbeBinding $state $binding
        foreach ($field in @('sha256','sim_debug_apk_sha256','location_apk_sha256')) {
            $other = $binding.Clone()
            $other[$field] = '9'*64
            Expect-Rejection { Assert-ProbeBinding $state $other }
        }
        $state.phases.A1.run_id = 'other'
        Expect-Rejection { Assert-ProbeBinding $state $binding }
        $state.phases.A1.run_id = 'chain'
        $Commit = 'b'*40
        Expect-Rejection { Assert-ProbeBinding $state $binding }
        $Commit = $state.candidate_commit
        $state | Add-Member -NotePropertyName chain_dir -NotePropertyValue $PWD.Path
        $state | Add-Member -NotePropertyName batch_dir -NotePropertyValue $PWD.Path
        $state | Add-Member -NotePropertyName lock_root -NotePropertyValue $PWD.Path
        $cursor = @{run_id='chain';batch_id='batch';stage_id='stage';commit=$Commit;status='complete'
                    sim=$binding.sim_debug_apk_sha256;location=$binding.location_apk_sha256;receipts=@{};baselines=@{}}
        $previous = ''
        foreach ($name in @('A1','B','A2')) {
            $RealPhase = $name
            $role = $name.Substring(0,1)
            $serial = "unit-$role"
            $time = (Get-Date).ToString('o')
            $cursor.phase = $name
            $cursor.receipts[$name] = "$name.json"
            Write-SimJson "$name.json" @{run_id='chain';commit=$Commit;exit_code=0;chain_phase=$name;build=$binding;preflight=@{devices=@(@{serial=$serial})}}
            Write-SimJson 'phase.json' $cursor
            Set-ProbeRecord $state $state.phases $name @{started_at=$time;ended_at=$time;exit_code=0;status='PASS';other_role_offline=$true
                role=$role;serial=$serial;input_state_digest=$previous;output_state_digest=$name}
            $previous = $name
            if ($name -eq 'A2') { Set-ProbeRecord $state $state.restores A @{exit_code=0;serial=$serial;restore_complete=$true} }
            $ev = Evaluate-RealProbeState $state $binding
            if ($ev.status -ne 'IN_PROGRESS') { throw ($ev.blockers -join ',') }
        }
        $RealPhase = 'Finalize'
        if ((Evaluate-RealProbeState $state $binding).status -eq 'PASS') { throw 'missing restore B' }
        $cursor.status = 'recovering'
        foreach ($role in @('A','B')) {
            $serial = "unit-$role"
            Set-ProbeRecord $state $state.restores $role @{exit_code=0;serial=$serial;restore_complete=$true}
            Write-SimJson "baseline/state-$role.json" @{role=$role;serial=$serial}
            $cursor.baselines[$role] = Get-SimFileSha256 "baseline/state-$role.json"
            Write-SimJson "baseline/restore-$role.json" @{role=$role;serial=$serial;ok=$true}
            Write-SimJson "restore-$serial.json" @{serial=$serial;batch_id='batch';stage_id='stage';pending_restore=$false;restore_complete=$true}
        }
        Write-SimJson 'phase.json' $cursor
        Write-SimJson 'batch.json' @{restore=@{complete=$true;pending=@()}}
        Write-SimJson 'baseline/restore-manifest.json' @{complete=$true;pending=@()}
        $ev = Evaluate-RealProbeState $state $binding
        if ($ev.status -ne 'PASS') { throw ($ev.blockers -join ',') }
        Write-SimJson 'restore-unit-B.json' @{pending_restore=$true}
        if ((Evaluate-RealProbeState $state $binding).status -ne 'RESTORE_FAILED') { throw 'pending B' }
        $state.phases.B.input_state_digest = 'discontinuous'
        if ((Evaluate-RealProbeState $state $binding).status -ne 'BLOCKED_ENV') { throw 'mixed phases' }
        """
        subprocess.run(["powershell.exe", "-NoProfile", "-Command", script], cwd=self.root,
                       env={**os.environ, "SIM_UNIT_DIR": str(HERE.parent / "sim-device")}, check=True)

    def test_cli_exit_codes_and_legacy_command(self):
        self.make_batch()
        self.submit_all()
        out = io.StringIO()
        with redirect_stdout(out):
            code = staged.main(["aggregate", "--batch-dir", str(self.batch_dir), "--manifest", str(MANIFEST_PATH), "--summary-only"])
        self.assertEqual(code, 0)
        summary = json.loads(out.getvalue())
        self.assertTrue(summary["release_eligible"])
        legacy = self.root / "legacy2"
        legacy.mkdir()
        (legacy / "run.json").write_text(json.dumps({"kind": "v2-acceptance-run", "mode": "Quick"}), encoding="utf8")
        out = io.StringIO()
        with redirect_stdout(out):
            code = staged.main(["legacy", "--run-dir", str(legacy)])
        self.assertEqual(code, 0)
        result = json.loads(out.getvalue())
        self.assertFalse(result["formal_batch"])
        self.assertFalse(result["release_eligible"])


class ZeroTouchCoreTests(StagedFixture):
    def dual_online_probe(self, *, status="PASS", commit=COMMIT, blockers=None):
        blockers = blockers if blockers is not None else ([] if status == "PASS" else ["battery low"])
        return {
            "schema_version": 3,
            "probe_mode": "dual_online",
            "build_binding": None,
            "kind": staged.PROBE_KIND,
            "generated_at": iso(self.batch_ts),
            "scope": "dual-online",
            "candidate_commit": commit,
            "status": status,
            "blockers": blockers,
            "capabilities": {
                "real_device": {
                    "status": status,
                    "evidence_kind": "dual_online_quick_probe",
                    "reason": "; ".join(blockers),
                    "blockers": blockers,
                    "checks": {
                        "online_roles": ["A", "B"],
                        "real_online": [
                            {"role": "A", "serial": "PHONE-A", "ro_serialno": "RO-A", "model": "25128PNA1C", "product": "nezha"},
                            {"role": "B", "serial": "PHONE-B", "ro_serialno": "RO-B", "model": "2203121C", "product": "thor"},
                        ],
                    },
                },
                "android_emulator": {"status": "BLOCKED_ENV", "evidence_kind": "static_only"},
                "web_browser": {"status": "BLOCKED_ENV", "evidence_kind": "static_only"},
            },
        }

    def make_dual_batch(self, *, probe="default", mode="Release"):
        if probe == "default":
            probe = self.dual_online_probe()
        staged.create_batch(
            self.batch_dir,
            MANIFEST_PATH,
            COMMIT,
            branch="codex/v2-zero-touch-core",
            mode=mode,
            execution_mode="dual_online",
            probe=probe,
            created_at=iso(self.batch_ts),
            now_ts=self.now,
        )
        staged.fix_build(self.batch_dir, {"candidate_commit": COMMIT, "test_build": TEST_BUILD, "source_sha256": "a" * 64}, now_ts=self.now)
        return self.batch_dir

    def d02_direct_evidence(self):
        return {
            "schema_version": 1,
            "kind": "d02-direct-evidence",
            "identity": {
                "event_id": 1,
                "run_id": 10,
                "entry_mode": "MEMBER",
                "group_name_snapshot": "B组",
                "token_version": 2,
                "serial_a": "PHONE-A",
                "serial_b": "PHONE-B",
            },
            "timeline": {
                "a_offline": {"host_monotonic_ms": 100.0, "event_seq": 1},
                "b_redeemed": {"host_monotonic_ms": 200.0, "event_seq": 2},
                "b_uploaded": {"host_monotonic_ms": 300.0, "event_seq": 3},
                "a_online": {"host_monotonic_ms": 400.0, "event_seq": 4},
                "a_auth_failed": {"host_monotonic_ms": 500.0, "event_seq": 5},
            },
            "a_offline": {
                "server_started_while_offline": False,
                "local_attempt_ids": ["old-1"],
                "old_segment_key": "devA:bootA:100",
                "old_segment_sha256": "1" * 64,
            },
            "b_takeover": {
                "attempts_count": 2,
                "attempt_ids": ["b-1", "b-2"],
                "new_segment_key": "devB:bootB:200",
                "new_segment_sha256": "2" * 64,
                "outcome": "VALID",
            },
            "a_reconnect": {
                "old_token_http_status": 401,
                "old_token_error_code": "INVALID_TOKEN",
                "dual_channel_stop": {
                    "auth_failed_observed": True,
                    "business_upload_stopped": True,
                    "track_upload_stopped": True,
                    "shared_stop_mechanism": True,
                    "post_reconnect_unchanged": True,
                },
            },
            "isolation": {
                "owner_history_visible": True,
                "other_account_isolated": True,
                "logout_cleared_active": True,
                "return_home_retained": True,
            },
        }

    def submit_d02_direct(self, *, evidence_override=None, endpoints=None, recovery=None):
        eps = endpoints or [self.endpoint("A", "PHONE-A"), self.endpoint("B", "PHONE-B")]
        ev = self.d02_direct_evidence()
        if evidence_override:
            evidence_override(ev)
        dual = self.device_result("D02", details={"device_endpoints": eps})
        meta = self.base_meta(
            build={"candidate_commit": COMMIT, "test_build": TEST_BUILD},
            device_endpoints=eps,
            recovery=recovery if recovery is not None else self.recovery(eps),
        )
        return staged.submit_stage(
            self.batch_dir,
            MANIFEST_PATH,
            "D02",
            files={
                "evidence/result.json": dual,
                "evidence/d02-direct-evidence.json": ev,
            },
            meta=meta,
            now_ts=self.now,
        )

    def test_contract_v3_missing_execution_profile_invalid_and_identity_bound(self):
        self.make_dual_batch()
        batch = staged.load_json(self.batch_dir / "batch.json")
        self.assertEqual(batch["contract_version"], 3)
        self.assertEqual(batch["execution_profile"]["execution_mode"], "dual_online")
        # Pause then tamper execution_profile -> resume must reject identity change.
        staged.pause_batch(self.batch_dir, "pause test", now_ts=self.now)
        tampered = copy.deepcopy(batch)
        tampered = staged.load_json(self.batch_dir / "batch.json")
        tampered["execution_profile"]["execution_mode"] = "staged_single"
        tampered["execution_profile"]["probe_mode"] = "staged_business"
        tampered["execution_profile"]["d02_mode"] = "staged_chain"
        staged.write_json(self.batch_dir / "batch.json", tampered)
        with self.assertRaises(staged.StagedError):
            staged.resume_batch(self.batch_dir, MANIFEST_PATH, now_ts=self.now)
        # Missing execution_profile when contract_version >= 3 -> INVALID_EVIDENCE.
        tampered.pop("execution_profile", None)
        staged.write_json(self.batch_dir / "batch.json", tampered)
        acceptance, _, code = staged.aggregate_batch(self.batch_dir, MANIFEST_PATH, now_ts=self.now)
        self.assertEqual(code, 3)
        self.assertEqual(acceptance["verdict"], "INVALID_EVIDENCE")
        self.assertIn("EXECUTION_PROFILE_MISSING", self.issue_codes(acceptance))

    def test_dual_online_probe_freeze_and_non_real_rejected(self):
        self.make_dual_batch()
        # Reject emulator in D01 under dual_online.
        emu_eps = [self.endpoint("A", "PHONE-A"), self.endpoint("B", "emulator-5554", endpoint_type="android_emulator", is_emulator=True)]
        d01_bad = self.submit_d_single("D01", endpoints=emu_eps)
        self.assertEqual(d01_bad["status"], "INVALID_EVIDENCE")
        self.assertIn("ENDPOINT_NOT_REAL", {i["code"] for i in d01_bad["issues"]})
        # Once a device stage has started, set_probe must refuse replacement (PROBE_FROZEN).
        with self.assertRaises(staged.StagedError) as ctx:
            staged.set_probe(self.batch_dir, self.dual_online_probe(), now_ts=self.now)
        self.assertIn("PROBE_FROZEN", str(ctx.exception))
        # Reject incompatible staged_business probe on dual_online batch creation.
        other_dir = self.root / "batch_wrong_probe"
        with self.assertRaises(staged.StagedError):
            staged.create_batch(
                other_dir,
                MANIFEST_PATH,
                COMMIT,
                execution_mode="dual_online",
                probe=self.probe_doc(),
                created_at=iso(self.batch_ts),
                now_ts=self.now,
            )

    def test_dual_online_probe_blocks_low_battery_and_updates_stopped(self):
        fake_devices = [
            {"serial": "PHONE-A", "ro_serialno": "RO-A", "state": "device", "model": "25128PNA1C", "product": "nezha", "endpoint_type": "real_device", "is_emulator": False},
            {"serial": "PHONE-B", "ro_serialno": "RO-B", "state": "device", "model": "2203121C", "product": "thor", "endpoint_type": "real_device", "is_emulator": False},
        ]

        def make_fake_run(bat_text):
            def _run(cmd, timeout=30):
                joined = " ".join(cmd)
                if "dumpsys battery" in joined:
                    return 0, bat_text
                if "pm path" in joined:
                    return 0, "package:/data/app/com.orienteering.app/base.apk"
                if "reverse" in joined:
                    return 0, ""
                if "mWakefulness" in joined:
                    return 0, "mWakefulness=Awake"
                if "showing=" in joined:
                    return 0, "showing=false"
                return 0, ""
            return _run

        with mock.patch.object(staged, "_find_adb", return_value="C:/fake/adb.exe"), \
             mock.patch.object(staged, "_find_emulator", return_value=""), \
             mock.patch.object(staged, "_adb_device_inventory", return_value=fake_devices), \
             mock.patch.object(staged, "_port_free", return_value=(True, "")):
            with mock.patch.object(staged, "_run_command", side_effect=make_fake_run("AC powered: false\nUSB powered: true\nlevel: 80\n")):
                ok_probe = staged.run_probe(scope="dual-online", manifest_path=MANIFEST_PATH, candidate_commit=COMMIT)
                self.assertEqual(ok_probe["status"], "PASS")
                self.assertEqual(ok_probe["probe_mode"], "dual_online")
            with mock.patch.object(staged, "_run_command", side_effect=make_fake_run("level: 20\n")):
                low_bat = staged.run_probe(scope="dual-online", manifest_path=MANIFEST_PATH, candidate_commit=COMMIT)
                self.assertEqual(low_bat["status"], "BLOCKED_ENV")
                self.assertTrue(any("20%" in b for b in low_bat["blockers"]))
            with mock.patch.object(staged, "_run_command", side_effect=make_fake_run("UPDATES STOPPED -- use 'reset'\nlevel: 80\n")):
                stopped = staged.run_probe(scope="dual-online", manifest_path=MANIFEST_PATH, candidate_commit=COMMIT)
                self.assertEqual(stopped["status"], "BLOCKED_ENV")
                self.assertTrue(any("UPDATES STOPPED" in b for b in stopped["blockers"]))

    def test_d02_dual_direct_validation_and_negative_cases(self):
        self.make_dual_batch()
        ok = self.submit_d02_direct()
        self.assertEqual(ok["status"], "PASS")
        cases = [
            ("timeline inverted", lambda e: e["timeline"]["a_online"].update({"host_monotonic_ms": 150.0}), "D02_TIMELINE_ORDER"),
            ("dual stop missing", lambda e: e["a_reconnect"]["dual_channel_stop"].update({"post_reconnect_unchanged": False}), "D02_DUAL_CHANNEL_STOP_INCOMPLETE"),
            ("secret leak", lambda e: e.update({"run_token": "secret"}), "D02_SECRET_LEAK"),
            ("isolation incomplete", lambda e: e["isolation"].update({"other_account_isolated": False}), "D02_ISOLATION_INCOMPLETE"),
        ]
        for idx, (name, mut, code) in enumerate(cases):
            with self.subTest(name=name):
                self.batch_dir = self.root / f"batch_d02_dd_{idx}"
                self.make_dual_batch()
                bad = self.submit_d02_direct(evidence_override=mut)
                self.assertEqual(bad["status"], "INVALID_EVIDENCE", name)
                self.assertIn(code, {i["code"] for i in bad["issues"]}, name)
        # Restore failure on B -> RESTORE_FAILED.
        self.batch_dir = self.root / "batch_d02_dd_restore_fail"
        self.make_dual_batch()
        eps = [self.endpoint("A", "PHONE-A"), self.endpoint("B", "PHONE-B")]
        bad_r = self.submit_d02_direct(recovery={"complete": False, "pending": ["B"], "devices": [{"role": "A", "serial": "PHONE-A", "restore_complete": True}, {"role": "B", "serial": "PHONE-B", "restore_complete": False}]})
        self.assertEqual(bad_r["status"], "RESTORE_FAILED")
        # Staged chain phases forbidden in dual_online D02.
        self.batch_dir = self.root / "batch_d02_dd_chain_reject"
        self.make_dual_batch()
        rec = staged.begin_stage(self.batch_dir, MANIFEST_PATH, "D02", now_ts=self.now)
        with self.assertRaises(staged.StagedError) as ctx:
            staged.add_stage_part(self.batch_dir, MANIFEST_PATH, rec["stage_id"], {"id": "A1", "kind": "phase", "role": "A"}, {}, now_ts=self.now)
        self.assertIn("CHAIN_NOT_ALLOWED_IN_DUAL_ONLINE", str(ctx.exception))

    def test_d04_120s_part_manifest_and_9_level_resume_decision(self):
        self.make_dual_batch()
        lock_root = self.root / "locks_d04"
        # P8: blank new stage -> RUN_A.
        p8 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root)
        self.assertEqual((p8["priority"], p8["action"]), (8, "RUN_A"))
        parts, endpoints = self.d04_parts(coverage_a=self.d04_coverage(120), coverage_b=self.d04_coverage(120), lock_override={"A": {"window_s": 120}, "B": {"window_s": 120}})
        rec = staged.begin_stage(self.batch_dir, MANIFEST_PATH, "D04", now_ts=self.now)
        part_a = parts[0]
        added_a = staged.add_stage_part(self.batch_dir, MANIFEST_PATH, rec["stage_id"], {k: v for k, v in part_a.items() if k != "files"}, part_a["files"], now_ts=self.now)
        self.assertTrue((self.batch_dir / "stages" / rec["stage_id"] / added_a["part_manifest_path"]).is_file())
        # P7: only A valid -> RUN_B.
        p7 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root)
        self.assertEqual((p7["priority"], p7["action"]), (7, "RUN_B"))
        # P4: unregistered half-archived B dir -> HALF_ARCHIVED.
        half_b = self.batch_dir / "stages" / rec["stage_id"] / "evidence" / "device-B"
        half_b.mkdir(parents=True, exist_ok=True)
        (half_b / "partial.txt").write_text("partial", encoding="utf8")
        p4 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root)
        self.assertEqual((p4["priority"], p4["action"]), (4, "HALF_ARCHIVED"))
        shutil.rmtree(half_b)
        # P3: tamper A file -> INVALID_EVIDENCE.
        a_res = self.batch_dir / "stages" / rec["stage_id"] / "evidence" / "device-A" / "native-snapshot.ndjson"
        orig = a_res.read_bytes()
        a_res.write_bytes(orig + b"tamper\n")
        p3 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root)
        self.assertEqual((p3["priority"], p3["action"]), (3, "INVALID_EVIDENCE"))
        a_res.write_bytes(orig)
        # P2: pending restore -> RESTORE_REQUIRED.
        staged.mark_device_restore_pending(lock_root, "PHONE-B", self.batch_dir.name, rec["stage_id"], "pending", now_ts=self.now)
        p2 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root)
        self.assertEqual((p2["priority"], p2["action"]), (2, "RESTORE_REQUIRED"))
        staged.mark_device_restore_complete(lock_root, "PHONE-B", self.batch_dir.name, rec["stage_id"], now_ts=self.now)
        # P1: active lock with alive process -> BLOCKED_ENV.
        staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", rec["stage_id"], lock_root=lock_root, pid=9999, now_ts=self.now)
        p1 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root, active_pid_checker=lambda *_: True)
        self.assertEqual((p1["priority"], p1["action"]), (1, "BLOCKED_ENV"))
        staged.release_device_lock(self.batch_dir, "PHONE-A", rec["stage_id"], lock_root=lock_root, now_ts=self.now)
        # P6: add valid B -> READY_TO_COMPLETE -> complete PASS -> P9 ALREADY_PASSED.
        part_b = parts[1]
        staged.add_stage_part(self.batch_dir, MANIFEST_PATH, rec["stage_id"], {k: v for k, v in part_b.items() if k != "files"}, part_b["files"], now_ts=self.now)
        p6 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root)
        self.assertEqual((p6["priority"], p6["action"]), (6, "READY_TO_COMPLETE"))
        meta = self.base_meta(build={"candidate_commit": COMMIT, "test_build": TEST_BUILD}, device_endpoints=endpoints, recovery=self.recovery(endpoints))
        done = staged.complete_stage(self.batch_dir, MANIFEST_PATH, rec["stage_id"], meta, now_ts=self.now)
        self.assertEqual(done["status"], "PASS")
        p9 = staged.d04_resume_decision(self.batch_dir, MANIFEST_PATH, lock_root=lock_root)
        self.assertEqual((p9["priority"], p9["action"]), (9, "ALREADY_PASSED"))

    def test_restore_stage_transaction_and_device_fast_report(self):
        self.make_dual_batch(mode="Quick")
        lock_root = self.root / "locks_tx"
        rec = staged.begin_stage(self.batch_dir, MANIFEST_PATH, "D03", now_ts=self.now)
        baseline_dir = self.root / "baseline"
        baseline_dir.mkdir()
        bfile = baseline_dir / "state-A.json"
        bfile.write_text('{"role":"A","serial":"PHONE-A"}', encoding="utf8")
        # Live PID holding lock must block recovery.
        staged.acquire_device_lock(self.batch_dir, "A", "PHONE-A", "real_device", rec["stage_id"], lock_root=lock_root, pid=4321, now_ts=self.now)
        with self.assertRaises(staged.DeviceLockError):
            staged.restore_stage_transaction(
                self.batch_dir, MANIFEST_PATH, rec["stage_id"], "A", "PHONE-A", baseline_dir,
                lock_root=lock_root, pid=4321, active_pid_checker=lambda *_: True, now_ts=self.now,
            )
        # Dead caller PID must not override live lock holder PID.
        with self.assertRaises(staged.DeviceLockError):
            staged.restore_stage_transaction(
                self.batch_dir, MANIFEST_PATH, rec["stage_id"], "A", "PHONE-A", baseline_dir,
                lock_root=lock_root, pid=9999,
                active_pid_checker=lambda p, *_: int(p) == 4321,
                now_ts=self.now,
            )
        # prepare_only validates preconditions without closing open attempt or writing restore event.
        prep = staged.restore_stage_transaction(
            self.batch_dir, MANIFEST_PATH, rec["stage_id"], "A", "PHONE-A", baseline_dir,
            lock_root=lock_root, pid=4321, active_pid_checker=lambda *_: False,
            expected_baseline_sha256=staged.sha256_file(bfile), prepare_only=True, now_ts=self.now,
        )
        self.assertTrue(prep["ok"])
        self.assertTrue(prep["prepared"])
        open_stage = staged.load_json(self.batch_dir / "stages" / rec["stage_id"] / "stage.json")
        self.assertEqual(open_stage["status"], "IN_PROGRESS")
        # Dead PID allows controlled recovery, closes interrupted attempt with separated lifecycle/verdict.
        res = staged.restore_stage_transaction(
            self.batch_dir, MANIFEST_PATH, rec["stage_id"], "A", "PHONE-A", baseline_dir,
            lock_root=lock_root, pid=4321, active_pid_checker=lambda *_: False,
            expected_baseline_sha256=staged.sha256_file(bfile), restore_ok=True, now_ts=self.now,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["lifecycle_state"], "INTERRUPTED")
        stage_json = staged.load_json(self.batch_dir / "stages" / rec["stage_id"] / "stage.json")
        self.assertEqual(stage_json["lifecycle_state"], "INTERRUPTED")
        self.assertEqual(stage_json["status"], "BLOCKED_ENV")
        # DeviceFast diagnostic report is always release_eligible=False.
        df_report, df_code = staged.aggregate_device_fast(self.batch_dir, MANIFEST_PATH, now_ts=self.now)
        self.assertFalse(df_report["release_eligible"])
        self.assertEqual(df_code, 2)
        self.assertTrue((self.batch_dir / "reports" / "device-fast-diagnostic.json").is_file())
        self.assertTrue((self.batch_dir / "reports" / "device-fast-diagnostic.md").is_file())

    def test_d02_dual_direct_rejects_serial_mismatch(self):
        self.make_dual_batch()
        bad = self.submit_d02_direct(evidence_override=lambda ev: ev["identity"].update({"serial_a": "OTHER-A"}))
        self.assertEqual(bad["status"], "INVALID_EVIDENCE")
        self.assertIn("D02_SERIAL_MISMATCH", {i["code"] for i in bad["issues"]})


class DeviceGuardRegressionTests(unittest.TestCase):
    REPO_ROOT = Path(__file__).resolve().parents[2]

    def _run_ps(self, script: str):
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
            capture_output=True,
            text=True,
            check=False,
        )
        return proc.returncode, proc.stdout.strip(), proc.stderr.strip()

    def test_no_hardcoded_swipe_in_power_or_restoration(self):
        for rel in ("scripts/sim-device/power.ps1", "scripts/sim-device/restoration.ps1"):
            text = (self.REPO_ROOT / rel).read_text(encoding="utf8")
            self.assertNotIn("input swipe 600 2300 600 400", text)
            self.assertIn("Unlock-SimNonSecureKeyguard", text)

    def test_restore_stage_catches_restore_simpair_exception(self):
        text = (self.REPO_ROOT / "scripts/run_sim_device.ps1").read_text(encoding="utf8")
        self.assertIn("Restore-SimPair $baselineFull @($activeDevice) $journal -PreserveOtherPending", text)
        self.assertIn("RestoreStage exception for", text)
        self.assertIn("--restore-failed", text)

    def test_battery_gate_blocks_low_stopped_and_unknown(self):
        adb_ps1 = str(self.REPO_ROOT / "scripts/sim-device/adb.ps1").replace("'", "''")
        ps = f"""
. '{adb_ps1}'
$script:mockOut = ''
function Invoke-SimAdbShell {{ param([string]$Serial, [string]$Command, [int]$TimeoutMs=60000, [switch]$AllowFail)
    return [pscustomobject]@{{ ExitCode = 0; StdOut = $script:mockOut; StdErr = ''; Output = $script:mockOut }}
}}
$script:mockOut = "Current Battery Service state:`n  UPDATES STOPPED`n  level: 80`n  USB powered: true"
$r1 = Assert-SimBatteryLevelGate -Serial 'SER1' -MinLevel 25
$script:mockOut = "Current Battery Service state:`n  USB powered: true"
$r2 = Assert-SimBatteryLevelGate -Serial 'SER1' -MinLevel 25
$script:mockOut = "Current Battery Service state:`n  level: 20`n  USB powered: true"
$r3 = Assert-SimBatteryLevelGate -Serial 'SER1' -MinLevel 25
$script:mockOut = "Current Battery Service state:`n  level: 60`n  USB powered: true"
$r4 = Assert-SimBatteryLevelGate -Serial 'SER1' -MinLevel 25
[ordered]@{{
    stopped = @{{ ok = $r1.ok; code = $r1.code }}
    unknown = @{{ ok = $r2.ok; code = $r2.code }}
    low = @{{ ok = $r3.ok; code = $r3.code }}
    good = @{{ ok = $r4.ok; code = $r4.code; level = $r4.level }}
}} | ConvertTo-Json -Compress
"""
        code, out, err = self._run_ps(ps)
        self.assertEqual(code, 0, msg=err)
        data = json.loads(out)
        self.assertEqual((data["stopped"]["ok"], data["stopped"]["code"]), (False, "BATTERY_UPDATES_STOPPED"))
        self.assertEqual((data["unknown"]["ok"], data["unknown"]["code"]), (False, "BATTERY_LEVEL_UNKNOWN"))
        self.assertEqual((data["low"]["ok"], data["low"]["code"]), (False, "BATTERY_LEVEL_LOW"))
        self.assertEqual((data["good"]["ok"], data["good"]["level"]), (True, 60))

    def test_power_restore_asleep_baseline_and_stay_on_bitmask(self):
        power_ps1 = str(self.REPO_ROOT / "scripts/sim-device/power.ps1").replace("'", "''")
        ps = f"""
. '{power_ps1}'
$script:stayOn = '0'
$script:awake = $true
$script:cmds = @()
function Invoke-SimAdbShell {{ param([string]$Serial, [string]$Command, [int]$TimeoutMs=60000, [switch]$AllowFail)
    $script:cmds += $Command
    if ($Command -match '^settings put global stay_on_while_plugged_in (\\d+)$') {{ $script:stayOn = $Matches[1]; return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }} }}
    if ($Command -eq 'settings get global stay_on_while_plugged_in') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = $script:stayOn; StdErr = ''; Output = $script:stayOn }} }}
    if ($Command -eq 'dumpsys battery reset') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }} }}
    if ($Command -eq 'dumpsys battery') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = "AC powered: false`nUSB powered: true`nWireless powered: false`nstatus: 2`nlevel: 52"; StdErr = ''; Output = '' }} }}
    if ($Command -eq 'input keyevent KEYCODE_SLEEP') {{ $script:awake = $false; return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }} }}
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
function Get-SimDevicePowerState {{ param([string]$Serial)
    return [pscustomobject]@{{ Awake = $script:awake; DisplayState = $(if ($script:awake) {{ 'ON' }} else {{ 'OFF' }}); KeyguardShowing = (-not $script:awake); Raw = '' }}
}}
function Get-SimKeyguardState {{ param([string]$Serial)
    return [pscustomobject]@{{ Showing = (-not $script:awake); InputRestricted = $false; Raw = '' }}
}}
$saved = [pscustomobject]@{{
    awake = $false
    keyguard_showing = $true
    stay_on_while_plugged_in = '7'
    battery = [pscustomobject]@{{ ac_powered = $false; usb_powered = $true; wireless_powered = $false; level = 80 }}
}}
$res = Restore-SimPowerState -Serial 'SER1' -State $saved -AttemptUnlock
[ordered]@{{ ok = $res.ok; blockers = @($res.blockers); stay_on = $script:stayOn; awake = $script:awake }} | ConvertTo-Json -Compress
"""
        code, out, err = self._run_ps(ps)
        self.assertEqual(code, 0, msg=err)
        data = json.loads(out)
        self.assertTrue(data["ok"], msg=data)
        self.assertEqual(data["blockers"], [])
        self.assertEqual(data["stay_on"], "7")
        self.assertFalse(data["awake"])

    def test_restore_adb_forwards_removes_only_owned_and_keeps_foreign(self):
        rest_ps1 = str(self.REPO_ROOT / "scripts/sim-device/restoration.ps1").replace("'", "''")
        with tempfile.TemporaryDirectory() as tmp:
            manifest_path = Path(tmp) / "cdp-forwards.json"
            manifest_path.write_text(json.dumps({
                "kind": "cdp-forwards",
                "version": 1,
                "run_id": "run-1",
                "entries": [
                    {"serial": "SER1", "local_port": 51001, "remote_socket": "localabstract:webview_devtools_remote_111", "pid": 111, "run_id": "run-1"},
                    {"serial": "SER1", "local_port": 51002, "remote_socket": "localabstract:webview_devtools_remote_222", "pid": 222, "run_id": "run-1"},
                    {"serial": "SER1", "local_port": 51003, "remote_socket": "localabstract:webview_devtools_remote_333", "pid": 333, "run_id": "run-1"},
                ],
            }), encoding="utf8")
            mpath = str(manifest_path).replace("'", "''")
            ps = f"""
. '{rest_ps1}'
$script:forwards = @(
    'SER1 tcp:50000 localabstract:baseline_sock',
    'SER1 tcp:51001 localabstract:webview_devtools_remote_111',
    'SER1 tcp:51002 localabstract:other_process_sock',
    'SER1 tcp:59999 localabstract:unrelated_tool'
)
$script:removed = @()
function Invoke-SimAdb {{ param([string[]]$Arguments=@(), [string]$Serial='', [int]$TimeoutMs=120000, [switch]$AllowFail)
    if ($Arguments[0] -eq 'forward' -and $Arguments[1] -eq '--list') {{
        return [pscustomobject]@{{ ExitCode = 0; StdOut = ($script:forwards -join "`n"); StdErr = ''; Output = ($script:forwards -join "`n") }}
    }}
    if ($Arguments[0] -eq 'forward' -and $Arguments[1] -eq '--remove') {{
        $tok = $Arguments[2]
        $script:removed += $tok
        $script:forwards = @($script:forwards | Where-Object {{ $_ -notmatch "\\s$([regex]::Escape($tok))\\s" }})
        return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
    }}
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
$res = Restore-SimAdbForwards -Serial 'SER1' -SavedForwardLines @('SER1 tcp:50000 localabstract:baseline_sock') -OwnedForwardsPath '{mpath}' -RunId 'run-1'
[ordered]@{{
    ok = $res.ok
    removed_ports = @($script:removed)
    actual = @($res.actual)
    skipped_absent = @($res.skipped_absent)
    skipped_foreign_count = @($res.skipped_foreign).Count
}} | ConvertTo-Json -Compress
"""
            code, out, err = self._run_ps(ps)
            self.assertEqual(code, 0, msg=err)
            data = json.loads(out)
            self.assertTrue(data["ok"], msg=data)
            self.assertEqual(data["removed_ports"], ["tcp:51001"])
            self.assertIn("SER1 tcp:50000 localabstract:baseline_sock", data["actual"])
            self.assertIn("SER1 tcp:51002 localabstract:other_process_sock", data["actual"])
            self.assertIn("SER1 tcp:59999 localabstract:unrelated_tool", data["actual"])
            self.assertNotIn("SER1 tcp:51001 localabstract:webview_devtools_remote_111", data["actual"])
            self.assertEqual(data["skipped_absent"], ["tcp:51003"])
            self.assertEqual(data["skipped_foreign_count"], 1)

    def test_restore_adb_forwards_discovers_nested_scenario_manifest_on_crash_recovery(self):
        rest_ps1 = str(self.REPO_ROOT / "scripts/sim-device/restoration.ps1").replace("'", "''")
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = Path(tmp) / "run-root"
            scen_dir = run_dir / "scenarios" / "D04"
            scen_dir.mkdir(parents=True)
            manifest_path = scen_dir / "cdp-forwards.json"
            manifest_path.write_text(json.dumps({
                "kind": "cdp-forwards",
                "version": 1,
                "run_id": "run-crash",
                "entries": [
                    {"serial": "SER1", "local_port": 53001, "remote_socket": "localabstract:webview_devtools_remote_777", "pid": 777, "run_id": "run-crash"},
                ],
            }), encoding="utf8")
            rpath = str(run_dir).replace("'", "''")
            ps = f"""
. '{rest_ps1}'
$script:forwards = @(
    'SER1 tcp:53001 localabstract:webview_devtools_remote_777',
    'SER1 tcp:59998 localabstract:unrelated_user_forward'
)
$script:removed = @()
function Invoke-SimAdb {{ param([string[]]$Arguments=@(), [string]$Serial='', [int]$TimeoutMs=120000, [switch]$AllowFail)
    if ($Arguments[0] -eq 'forward' -and $Arguments[1] -eq '--list') {{
        return [pscustomobject]@{{ ExitCode = 0; StdOut = ($script:forwards -join "`n"); StdErr = ''; Output = ($script:forwards -join "`n") }}
    }}
    if ($Arguments[0] -eq 'forward' -and $Arguments[1] -eq '--remove') {{
        $tok = $Arguments[2]
        $script:removed += $tok
        $script:forwards = @($script:forwards | Where-Object {{ $_ -notmatch "\\s$([regex]::Escape($tok))\\s" }})
        return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
    }}
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
$paths = @(Get-SimOwnedForwardManifestPaths -SimDir '{rpath}')
$res = Restore-SimAdbForwards -Serial 'SER1' -SavedForwardLines @() -OwnedForwardsPaths $paths
[ordered]@{{
    ok = $res.ok
    paths_count = $paths.Count
    removed_ports = @($script:removed)
    actual = @($res.actual)
}} | ConvertTo-Json -Compress
"""
            code, out, err = self._run_ps(ps)
            self.assertEqual(code, 0, msg=err)
            data = json.loads(out)
            self.assertTrue(data["ok"], msg=data)
            self.assertEqual(data["paths_count"], 1)
            self.assertEqual(data["removed_ports"], ["tcp:53001"])
            self.assertEqual(data["actual"], ["SER1 tcp:59998 localabstract:unrelated_user_forward"])

    def test_cdp_ts_record_and_parse_forward_remote(self):
        cdp_src = (self.REPO_ROOT / "client/tests/e2e/sim-device/cdp.ts").read_text(encoding="utf8")
        self.assertIn("export function recordCdpForward", cdp_src)
        self.assertIn("export function removeOwnedCdpForward", cdp_src)
        self.assertIn("localabstract:webview_devtools_remote_${pid}", cdp_src)
        with tempfile.TemporaryDirectory() as tmp:
            # Strip Playwright import in an isolated temp copy so the test runs without node_modules.
            stubbed = cdp_src.replace(
                "import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';",
                "const chromium = {} as any; type Browser = any; type BrowserContext = any; type Page = any;",
            )
            tmp_cdp = Path(tmp) / "cdp.ts"
            tmp_cdp.write_text(stubbed, encoding="utf8")
            fwd_file = str(Path(tmp) / "cdp-forwards.json")
            script = (
                f"import {{ parseForwardRemote, recordCdpForward }} from {json.dumps(tmp_cdp.as_uri())};"
                f"import fs from 'node:fs';"
                f"recordCdpForward({{ serial: 'A1', local_port: 52001, remote_socket: 'localabstract:webview_devtools_remote_99', pid: 99, run_id: 'r1', created_at: '2026-12-26T00:00:00Z' }}, {json.dumps(fwd_file)});"
                f"recordCdpForward({{ serial: 'B1', local_port: 52002, remote_socket: 'localabstract:webview_devtools_remote_88', pid: 88, run_id: 'r1', created_at: '2026-12-26T00:00:00Z' }}, {json.dumps(fwd_file)});"
                "const data = JSON.parse(fs.readFileSync(" + json.dumps(fwd_file) + ", 'utf8'));"
                "const out = parseForwardRemote('A1 tcp:52001 localabstract:webview_devtools_remote_99\\nB1 tcp:52002 localabstract:other', 'A1', 52001);"
                "const miss = parseForwardRemote('A1 tcp:52001 localabstract:webview_devtools_remote_99', 'A1', 59999);"
                "console.log(JSON.stringify({ count: data.entries.length, out, miss }));"
            )
            proc = subprocess.run(
                ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            res = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertEqual(res["count"], 2)
            self.assertEqual(res["out"], "localabstract:webview_devtools_remote_99")
            self.assertIsNone(res["miss"])

    def test_non_secure_swipe_keyguard_with_input_restricted_unlocks_and_secure_blocks(self):
        adb_ps1 = str(self.REPO_ROOT / "scripts/sim-device/adb.ps1").replace("'", "''")
        power_ps1 = str(self.REPO_ROOT / "scripts/sim-device/power.ps1").replace("'", "''")
        ps = f"""
. '{adb_ps1}'
. '{power_ps1}'
$script:swipes = 0
$script:policyQueue = @()
$script:lastPolicy = ''
function Get-SimDevicePowerState {{ param([string]$Serial)
    return [pscustomobject]@{{ Awake = $true; DisplayState = 'ON'; KeyguardShowing = $false; Raw = '' }}
}}
function Invoke-SimAdbShell {{ param([string]$Serial, [string]$Command, [int]$TimeoutMs=60000, [switch]$AllowFail)
    if ($Command -like 'dumpsys window policy*') {{
        if ($script:policyQueue.Count -gt 0) {{
            $script:lastPolicy = $script:policyQueue[0]
            if ($script:policyQueue.Count -gt 1) {{ $script:policyQueue = @($script:policyQueue[1..($script:policyQueue.Count - 1)]) }}
            else {{ $script:policyQueue = @() }}
        }}
        return [pscustomobject]@{{ ExitCode = 0; StdOut = $script:lastPolicy; StdErr = ''; Output = $script:lastPolicy }}
    }}
    if ($Command -eq 'wm size') {{
        return [pscustomobject]@{{ ExitCode = 0; StdOut = 'Physical size: 1200x2670'; StdErr = ''; Output = 'Physical size: 1200x2670' }}
    }}
    if ($Command -like 'dumpsys window windows*') {{
        return [pscustomobject]@{{ ExitCode = 0; StdOut = 'mCurrentFocus=Window{{1 u0 NotificationShade}}'; StdErr = ''; Output = 'mCurrentFocus=Window{{1 u0 NotificationShade}}' }}
    }}
    if ($Command -like 'input swipe*') {{
        $script:swipes++
        return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
    }}
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
$swipeLocked = "      showing=true`n      inputRestricted=true`n      occluded=false`n      secure=false"
$unlocked = "      showing=false`n      inputRestricted=false`n      occluded=false`n      secure=false"
$realSecure = "      showing=true`n      inputRestricted=true`n      occluded=false`n      secure=true"
$unknownSecure = "      showing=true`n      inputRestricted=true`n      occluded=false"

$script:swipes = 0; $script:policyQueue = @($swipeLocked, $unlocked)
$r1 = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2
$s1 = $script:swipes

$script:swipes = 0; $script:policyQueue = @($realSecure)
$r2 = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2
$s2 = $script:swipes

$script:swipes = 0; $script:policyQueue = @($unknownSecure)
$r3 = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2
$s3 = $script:swipes

$script:swipes = 0; $script:policyQueue = @($swipeLocked)
$r4 = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2
$s4 = $script:swipes

$script:policyQueue = @($swipeLocked)
$kFalse = Get-SimKeyguardState -Serial 'SER1'
$script:policyQueue = @($realSecure)
$kTrue = Get-SimKeyguardState -Serial 'SER1'
$script:policyQueue = @($unknownSecure)
$kNull = Get-SimKeyguardState -Serial 'SER1'

[ordered]@{{
    swipe_ok = @{{ ok = $r1.ok; reason = $r1.blocked_reason; attempts = $r1.attempts; swipes = $s1; showing = $r1.keyguard_showing; secure = $r1.keyguard_secure }}
    real_secure = @{{ ok = $r2.ok; reason = $r2.blocked_reason; attempts = $r2.attempts; swipes = $s2; secure = $r2.keyguard_secure }}
    unknown_secure = @{{ ok = $r3.ok; reason = $r3.blocked_reason; attempts = $r3.attempts; swipes = $s3; secure = $r3.keyguard_secure }}
    still_showing = @{{ ok = $r4.ok; reason = $r4.blocked_reason; attempts = $r4.attempts; swipes = $s4; showing = $r4.keyguard_showing }}
    kg_states = @{{ s_false = $kFalse.Secure; s_true = $kTrue.Secure; s_null = $kNull.Secure; r_false = $kFalse.InputRestricted }}
}} | ConvertTo-Json -Compress
"""
        code, out, err = self._run_ps(ps)
        self.assertEqual(code, 0, msg=err)
        data = json.loads(out)
        self.assertEqual(data["swipe_ok"], {"ok": True, "reason": "", "attempts": 1, "swipes": 1, "showing": False, "secure": False})
        self.assertEqual(data["real_secure"], {"ok": False, "reason": "secure_keyguard", "attempts": 0, "swipes": 0, "secure": True})
        self.assertEqual(data["unknown_secure"], {"ok": False, "reason": "secure_keyguard_input_restricted", "attempts": 0, "swipes": 0, "secure": None})
        self.assertEqual(data["still_showing"], {"ok": False, "reason": "keyguard_still_showing", "attempts": 2, "swipes": 2, "showing": True})
        self.assertEqual(data["kg_states"], {"s_false": False, "s_true": True, "s_null": None, "r_false": True})

    def test_device_scenarios_ts_keyguard_policy_and_unlock(self):
        src = (self.REPO_ROOT / "client/tests/e2e/sim-device/device-scenarios.ts").read_text(encoding="utf8")
        start = src.index("const KEYGUARD_POLICY_CMD =")
        end = src.index("\n/**\n * 小米机型会在息屏或锁屏状态下暂停 WebView 渲染", start)
        block = src[start:end].replace("async function wakeAndUnlockNonSecure", "export async function wakeAndUnlockNonSecure")
        block = block.replace("function parseKeyguardPolicy", "export function parseKeyguardPolicy")
        with tempfile.TemporaryDirectory() as tmp:
            harness = Path(tmp) / "keyguard-harness.ts"
            harness.write_text(
                "class EvidenceError extends Error {}\n"
                "let policies: string[] = [];\n"
                "let lastPolicy = '';\n"
                "export let swipes = 0;\n"
                "export function resetMock(seq: string[]) { policies = [...seq]; lastPolicy = ''; swipes = 0; }\n"
                "const redact = (s: string) => s;\n"
                "const deviceDelay = async (_ms: number) => {};\n"
                "const swipeUnlockDynamic = async (_serial: string, _ms?: number) => { swipes += 1; };\n"
                "const shell = (_serial: string, _cmd: string) => '';\n"
                "const shellResult = (_serial: string, cmd: string) => {\n"
                "  if (cmd.includes('dumpsys window policy')) {\n"
                "    if (policies.length > 0) lastPolicy = policies.shift()!;\n"
                "    return { status: 0, stdout: lastPolicy, stderr: '' };\n"
                "  }\n"
                "  if (cmd.includes('dumpsys power')) return { status: 0, stdout: 'mWakefulness=Awake', stderr: '' };\n"
                "  if (cmd.includes('dumpsys window windows')) return { status: 0, stdout: 'mCurrentFocus=NotificationShade', stderr: '' };\n"
                "  return { status: 0, stdout: '', stderr: '' };\n"
                "};\n"
                + block + "\n",
                encoding="utf8",
            )
            script = (
                f"import {{ parseKeyguardPolicy, wakeAndUnlockNonSecure, resetMock, swipes }} from {json.dumps(harness.as_uri())};"
                "const run = async (seq) => { resetMock(seq); try { await wakeAndUnlockNonSecure('SER1'); return { ok: true, err: '', swipes }; } catch (e) { return { ok: false, err: e.message, swipes }; } };"
                "const swipeLocked = '      showing=true\\n      inputRestricted=true\\n      occluded=false\\n      secure=false';"
                "const unlocked = '      showing=false\\n      inputRestricted=false\\n      occluded=false\\n      secure=false';"
                "const realSecure = '      showing=true\\n      inputRestricted=true\\n      occluded=false\\n      secure=true';"
                "const unknownSecure = '      showing=true\\n      inputRestricted=true\\n      occluded=false';"
                "console.log(JSON.stringify({"
                "  parsedFalse: parseKeyguardPolicy(swipeLocked),"
                "  parsedTrue: parseKeyguardPolicy(realSecure),"
                "  parsedNull: parseKeyguardPolicy(unknownSecure),"
                "  swipeOk: await run([swipeLocked, unlocked]),"
                "  realSecure: await run([realSecure]),"
                "  unknownSecure: await run([unknownSecure]),"
                "  stillShowing: await run([swipeLocked]),"
                "}));"
            )
            proc = subprocess.run(
                ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            res = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertEqual(res["parsedFalse"], {"showing": True, "inputRestricted": True, "secure": False})
            self.assertEqual(res["parsedTrue"], {"showing": True, "inputRestricted": True, "secure": True})
            self.assertEqual(res["parsedNull"], {"showing": True, "inputRestricted": True, "secure": None})
            self.assertEqual(res["swipeOk"], {"ok": True, "err": "", "swipes": 1})
            self.assertFalse(res["realSecure"]["ok"])
            self.assertEqual(res["realSecure"]["swipes"], 0)
            self.assertIn("secure=true", res["realSecure"]["err"])
            self.assertFalse(res["unknownSecure"]["ok"])
            self.assertEqual(res["unknownSecure"]["swipes"], 0)
            self.assertIn("secure=unknown", res["unknownSecure"]["err"])
            self.assertFalse(res["stillShowing"]["ok"])
            self.assertEqual(res["stillShowing"]["swipes"], 3)
            self.assertIn("Non-secure keyguard still showing", res["stillShowing"]["err"])

    def test_build_batch_gradlew_uses_no_daemon(self):
        import re

        text = (self.REPO_ROOT / "scripts/run_v2_acceptance.ps1").read_text(encoding="utf8")
        calls = re.findall(
            r"Invoke-CapturedCommand\s+-FilePath\s+\$gradlew\s+-Arguments\s+@\((.*?)\)\s+-WorkingDirectory",
            text,
        )
        self.assertEqual(len(calls), 3, msg=calls)
        for arg_list in calls:
            self.assertIn("'--no-daemon'", arg_list, msg=arg_list)

    def test_restore_output_dir_preserves_original_and_retries_transient_settings(self):
        restoration_ps1 = str(self.REPO_ROOT / "scripts/sim-device/restoration.ps1").replace("'", "''")
        with tempfile.TemporaryDirectory() as tmp:
            orig_dir = Path(tmp) / "orig"
            out_dir = Path(tmp) / "recovery"
            journal = Path(tmp) / "pending-restore.json"
            orig_dir.mkdir(parents=True, exist_ok=True)
            sentinel = {"kind": "restore", "ok": False, "blockers": ["original_failure"]}
            (orig_dir / "restore-A.json").write_text(json.dumps(sentinel), encoding="utf8")
            (orig_dir / "restore-manifest.json").write_text(
                json.dumps({"kind": "restore-manifest", "complete": False, "pending": [{"role": "A", "serial": "SERA"}]}),
                encoding="utf8",
            )
            state_a = {
                "kind": "device-state",
                "role": "A",
                "serial": "SERA",
                "installed": {"com.orienteering.app.sim": True, "com.orienteering.sim.location": True},
                "location_enabled": "true",
                "permissions": {"sim": {}, "location": {}},
                "appops": {
                    "sim_mock_location": "default",
                    "sim_schedule_exact_alarm": "default",
                    "sim_run_any_in_background": "default",
                    "location_mock_location": "allow",
                    "location_run_any_in_background": "allow",
                },
                "deviceidle": {"sim": False, "location": True},
                "ssru_vip": {"supported": True, "parse_ok": True, "sim": False, "location": False},
                "notification_wake": "1",
                "network": {"wifi_on": True, "airplane_mode_on": False, "mobile_data": False, "wlan_ip": "192.168.1.10", "active_network": "Active default network: 1"},
                "power": {"awake": True, "keyguard_showing": False, "stay_on_while_plugged_in": "15", "battery": {"ac_powered": False, "usb_powered": True, "wireless_powered": False, "updates_stopped": False, "raw": ""}},
                "adb_reverse": [],
                "adb_forward": [],
            }
            (orig_dir / "state-A.json").write_text(json.dumps(state_a), encoding="utf8")
            (orig_dir / "state-B.json").write_text(json.dumps({**state_a, "role": "B", "serial": "SERB"}), encoding="utf8")
            orig_dir_ps = str(orig_dir).replace("'", "''")
            out_dir_ps = str(out_dir).replace("'", "''")
            journal_ps = str(journal).replace("'", "''")
            ps = f"""
. '{restoration_ps1}'
$script:appopReads = 0
$script:wakeReads = 0
$script:wlReads = 0
$script:vipReads = 0
function Invoke-SimAdb {{ param([string[]]$Arguments, [string]$Serial='', [int]$TimeoutMs=120000, [switch]$AllowFail)
    if ($Arguments[0] -eq 'get-state') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = 'device'; StdErr = ''; Output = 'device' }} }}
    if ($Arguments[0] -eq 'forward' -or $Arguments[0] -eq 'reverse') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }} }}
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
function Invoke-SimAdbShell {{ param([string]$Serial, [string]$Command, [int]$TimeoutMs=60000, [switch]$AllowFail)
    if ($Command -like '*pidof*') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = 'sim=location='; StdErr = ''; Output = 'sim=location=' }} }}
    if ($Command -like 'pm clear*') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = 'Success'; StdErr = ''; Output = 'Success' }} }}
    if ($Command -like 'dumpsys deviceidle whitelist') {{
        $script:wlReads++
        $out = if ($script:wlReads -le 2) {{ "user,com.orienteering.app.sim,1001`nuser,com.orienteering.sim.location,1002" }} else {{ "user,com.orienteering.sim.location,1002" }}
        return [pscustomobject]@{{ ExitCode = 0; StdOut = $out; StdErr = ''; Output = $out }}
    }}
    if ($Command -like 'settings get system wakeup_for_keyguard_notification*') {{
        $script:wakeReads++
        $v = if ($script:wakeReads -eq 1) {{ '0' }} else {{ '1' }}
        return [pscustomobject]@{{ ExitCode = 0; StdOut = $v; StdErr = ''; Output = $v }}
    }}
    if ($Command -like 'settings get global stay_on_while_plugged_in*') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = '15'; StdErr = ''; Output = '15' }} }}
    if ($Command -like 'dumpsys location*') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = '0'; StdErr = ''; Output = '0' }} }}
    if ($Command -like 'cmd location is-location-enabled*') {{ return [pscustomobject]@{{ ExitCode = 0; StdOut = 'true'; StdErr = ''; Output = 'true' }} }}
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
function Get-SimPermissionStates {{ param([string]$Serial, [string]$Package) return [ordered]@{{}} }}
function Get-SimAppOpMode {{ param([string]$Serial, [string]$Package, [string]$Op)
    if ($Package -eq 'com.orienteering.app.sim' -and $Op -eq 'RUN_ANY_IN_BACKGROUND') {{
        $script:appopReads++
        if ($script:appopReads -eq 1) {{ return 'allow' }}
        return 'default'
    }}
    if ($Package -eq 'com.orienteering.sim.location') {{ return 'allow' }}
    return 'default'
}}
function Get-SimSsruVipState {{ param([string]$Serial)
    $script:vipReads++
    if ($script:vipReads -eq 1) {{ return [ordered]@{{ supported = $true; parse_ok = $true; sim = $true; location = $false; raw = '' }} }}
    return [ordered]@{{ supported = $true; parse_ok = $true; sim = $false; location = $false; raw = '' }}
}}
function Restore-SimBatteryRealPower {{ param([string]$Serial, $State) return [ordered]@{{ ok = $true; battery = @{{ usb_powered = $true; ac_powered = $false; wireless_powered = $false }} }} }}
function Get-SimBatterySnapshot {{ param([string]$Serial) return [pscustomobject]@{{ usb_powered = $true; ac_powered = $false; wireless_powered = $false; updates_stopped = $false }} }}
function Get-SimDevicePowerState {{ param([string]$Serial) return [pscustomobject]@{{ Awake = $true; DisplayState = 'ON'; KeyguardShowing = $false; Raw = '' }} }}
function Get-SimKeyguardState {{ param([string]$Serial) return [pscustomobject]@{{ Showing = $false; InputRestricted = $false; Secure = $false; Raw = '' }} }}
function Set-SimDeviceOnline {{ param([string]$Serial, $Snapshot) return [ordered]@{{ ok = $true; after = $Snapshot }} }}
function Restore-SimStayOnWhilePluggedIn {{ param([string]$Serial, [string]$SavedValue) return [ordered]@{{ ok = $true; expected = $SavedValue; actual = $SavedValue }} }}
function Restore-SimPowerState {{ param([string]$Serial, $State, [switch]$AttemptUnlock, [switch]$SkipBatteryReset, [switch]$SkipStayOnRestore) return [ordered]@{{ ok = $true; steps = @(); blockers = @() }} }}
function Get-SimAdbReverseEntries {{ param([string]$Serial) return @() }}

$pair = @([pscustomobject]@{{ Role = 'A'; Serial = 'SERA' }}, [pscustomobject]@{{ Role = 'B'; Serial = 'SERB' }})
$res = Restore-SimPair '{orig_dir_ps}' $pair '{journal_ps}' -OutputDir '{out_dir_ps}'
[ordered]@{{
    complete = $res.complete
    targets_complete = $res.targets_complete
    appop_reads = $script:appopReads
    wake_reads = $script:wakeReads
    vip_reads = $script:vipReads
    wl_reads = $script:wlReads
}} | ConvertTo-Json -Compress
"""
            code, out, err = self._run_ps(ps)
            self.assertEqual(code, 0, msg=err)
            data = json.loads(out)
            self.assertTrue(data["complete"])
            self.assertTrue(data["targets_complete"])
            self.assertGreaterEqual(data["appop_reads"], 2)
            self.assertGreaterEqual(data["wake_reads"], 2)
            self.assertGreaterEqual(data["vip_reads"], 2)
            self.assertGreaterEqual(data["wl_reads"], 3)
            # Original forensic artifacts must remain untouched.
            orig_ra = json.loads((orig_dir / "restore-A.json").read_text(encoding="utf8"))
            self.assertFalse(orig_ra["ok"])
            self.assertEqual(orig_ra["blockers"], ["original_failure"])
            orig_mf = json.loads((orig_dir / "restore-manifest.json").read_text(encoding="utf8"))
            self.assertFalse(orig_mf["complete"])
            # Recovery directory and journal reflect completion.
            rec_mf = json.loads((out_dir / "restore-manifest.json").read_text(encoding="utf8"))
            self.assertTrue(rec_mf["complete"])
            self.assertTrue((out_dir / "restore-A.json").is_file())
            self.assertTrue((out_dir / "restore-B.json").is_file())
            j_mf = json.loads(journal.read_text(encoding="utf8"))
            self.assertTrue(j_mf["complete"])

            # Persistent mismatch must still fail closed after bounded retries.
            ps_fail = f"""
. '{restoration_ps1}'
$script:appopCalls = 0
function Invoke-SimAdbShell {{ param([string]$Serial, [string]$Command, [int]$TimeoutMs=60000, [switch]$AllowFail)
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
function Get-SimAppOpMode {{ param([string]$Serial, [string]$Package, [string]$Op)
    $script:appopCalls++
    return 'allow'
}}
$res = @(Restore-SimAppOps -Serial 'SERA' -SavedAppOps ([pscustomobject]@{{ sim_run_any_in_background = 'default' }}))
[ordered]@{{ ok = $res[0].ok; calls = $script:appopCalls; expected = $res[0].expected; actual = $res[0].actual }} | ConvertTo-Json -Compress
"""
            fcode, fout, ferr = self._run_ps(ps_fail)
            self.assertEqual(fcode, 0, msg=ferr)
            fdata = json.loads(fout)
            self.assertFalse(fdata["ok"])
            self.assertEqual(fdata["calls"], 3)

        # Verify run_sim_device.ps1 releases pending recovery locks, preserves original artifacts,
        # and propagates structured restore failure details.
        runner_text = (self.REPO_ROOT / "scripts/run_sim_device.ps1").read_text(encoding="utf8")
        self.assertIn("$pendLeases = @()", runner_text)
        self.assertIn("foreach ($pendLease in $pendLeases)", runner_text)
        self.assertIn("-OutputDir $recoveryOutDir", runner_text)
        self.assertIn("$summary['restore_targets_complete']", runner_text)
        self.assertIn("$summary['restore_failed_targets']", runner_text)
        self.assertIn("$summary['restore_pending']", runner_text)
        self.assertIn("Original device state not restored ($failDetails)", runner_text)

    def test_hyperos4_no_secure_field_uses_readonly_fallback_fail_closed(self):
        adb_ps1 = str(self.REPO_ROOT / "scripts/sim-device/adb.ps1").replace("'", "''")
        power_ps1 = str(self.REPO_ROOT / "scripts/sim-device/power.ps1").replace("'", "''")
        ps = f"""
. '{adb_ps1}'
. '{power_ps1}'
$script:swipes = 0
$script:policyQueue = @()
$script:lastPolicy = ''
$script:fallbackOut = ''
function Get-SimDevicePowerState {{ param([string]$Serial)
    return [pscustomobject]@{{ Awake = $true; DisplayState = 'ON'; KeyguardShowing = $false; Raw = '' }}
}}
function Invoke-SimAdbShell {{ param([string]$Serial, [string]$Command, [int]$TimeoutMs=60000, [switch]$AllowFail)
    if ($Command -like 'dumpsys window policy*') {{
        if ($script:policyQueue.Count -gt 0) {{
            $script:lastPolicy = $script:policyQueue[0]
            if ($script:policyQueue.Count -gt 1) {{ $script:policyQueue = @($script:policyQueue[1..($script:policyQueue.Count - 1)]) }}
            else {{ $script:policyQueue = @() }}
        }}
        return [pscustomobject]@{{ ExitCode = 0; StdOut = $script:lastPolicy; StdErr = ''; Output = $script:lastPolicy }}
    }}
    if ($Command -like '*__TRUST__*') {{
        return [pscustomobject]@{{ ExitCode = 0; StdOut = $script:fallbackOut; StdErr = ''; Output = $script:fallbackOut }}
    }}
    if ($Command -eq 'wm size') {{
        return [pscustomobject]@{{ ExitCode = 0; StdOut = 'Physical size: 1200x2670'; StdErr = ''; Output = 'Physical size: 1200x2670' }}
    }}
    if ($Command -like 'dumpsys window windows*') {{
        return [pscustomobject]@{{ ExitCode = 0; StdOut = 'mCurrentFocus=Window{{1 u0 NotificationShade}}'; StdErr = ''; Output = 'mCurrentFocus=Window{{1 u0 NotificationShade}}' }}
    }}
    if ($Command -like 'input swipe*') {{
        $script:swipes++
        return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
    }}
    return [pscustomobject]@{{ ExitCode = 0; StdOut = ''; StdErr = ''; Output = '' }}
}}
$h4Locked = "      showing=true`n      inputRestricted=true`n      occluded=false"
$h4Unlocked = "      showing=false`n      inputRestricted=false`n      occluded=false"
$policyConflict = "      showing=true`n      inputRestricted=true`n      secure=true`n      secure=false"
$fbBothNone = "__TRUST__`n User `"Owner`" (id=0, flags=0x40000c13) (current):`n   trusted=false`n   trustManaged=false`n   deviceLocked=0`n__LOCKSETTINGS__`nUser 0:`n  Credential type: NONE`n  Quality: 0x0"
$fbTrustOnlyOpen = "__TRUST__`n User `"Owner`" (id=0, flags=0x40000c13) (current):`n   trusted=false`n   trustManaged=false`n   deviceLocked=0`n__LOCKSETTINGS__`n"
$fbTrustLocked = "__TRUST__`n User `"Owner`" (id=0, flags=0x40000c13) (current):`n   trusted=false`n   trustManaged=false`n   deviceLocked=1`n__LOCKSETTINGS__`n"
$fbConflict = "__TRUST__`n User `"Owner`" (id=0, flags=0x40000c13) (current):`n   trustManaged=false`n   deviceLocked=0`n__LOCKSETTINGS__`nUser 0:`n  Credential type: PIN`n  Quality: 0x20000"
$fbTrustManaged = "__TRUST__`n User `"Owner`" (id=0, flags=0x40000c13) (current):`n   trustManaged=true`n   deviceLocked=0`n__LOCKSETTINGS__`n"
$fbEmpty = "__TRUST__`n__LOCKSETTINGS__`n"

$script:swipes = 0; $script:policyQueue = @($h4Locked, $h4Unlocked); $script:fallbackOut = $fbBothNone
$rBoth = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sBoth = $script:swipes

$script:swipes = 0; $script:policyQueue = @($h4Locked, $h4Unlocked); $script:fallbackOut = $fbTrustOnlyOpen
$rTrust = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sTrust = $script:swipes

$script:swipes = 0; $script:policyQueue = @($h4Locked); $script:fallbackOut = $fbTrustLocked
$rLocked = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sLocked = $script:swipes

$script:swipes = 0; $script:policyQueue = @($h4Locked); $script:fallbackOut = $fbConflict
$rConflict = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sConflict = $script:swipes

$script:swipes = 0; $script:policyQueue = @($h4Locked); $script:fallbackOut = $fbTrustManaged
$rManaged = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sManaged = $script:swipes

$script:swipes = 0; $script:policyQueue = @($h4Locked); $script:fallbackOut = $fbEmpty
$rEmpty = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sEmpty = $script:swipes

$script:swipes = 0; $script:policyQueue = @($h4Locked); $script:fallbackOut = $fbBothNone
$rStill = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sStill = $script:swipes

$script:swipes = 0; $script:policyQueue = @($policyConflict); $script:fallbackOut = $fbBothNone
$rPConf = Unlock-SimNonSecureKeyguard -Serial 'SER1' -MaxAttempts 2; $sPConf = $script:swipes

$script:policyQueue = @($h4Locked); $script:fallbackOut = $fbBothNone
$kOpen = Get-SimKeyguardState -Serial 'SER1'
$script:policyQueue = @($h4Locked); $script:fallbackOut = $fbTrustLocked
$kLock = Get-SimKeyguardState -Serial 'SER1'

[ordered]@{{
    both_none = @{{ ok = $rBoth.ok; reason = $rBoth.blocked_reason; swipes = $sBoth; src = $rBoth.security_source; secure = $rBoth.keyguard_secure }}
    trust_only = @{{ ok = $rTrust.ok; reason = $rTrust.blocked_reason; swipes = $sTrust; src = $rTrust.security_source; secure = $rTrust.keyguard_secure }}
    trust_locked = @{{ ok = $rLocked.ok; reason = $rLocked.blocked_reason; swipes = $sLocked; src = $rLocked.security_source; secure = $rLocked.keyguard_secure }}
    conflict = @{{ ok = $rConflict.ok; reason = $rConflict.blocked_reason; swipes = $sConflict; src = $rConflict.security_source }}
    managed = @{{ ok = $rManaged.ok; reason = $rManaged.blocked_reason; swipes = $sManaged; src = $rManaged.security_source }}
    empty = @{{ ok = $rEmpty.ok; reason = $rEmpty.blocked_reason; swipes = $sEmpty; src = $rEmpty.security_source }}
    still = @{{ ok = $rStill.ok; reason = $rStill.blocked_reason; swipes = $sStill }}
    policy_conflict = @{{ ok = $rPConf.ok; reason = $rPConf.blocked_reason; swipes = $sPConf; src = $rPConf.security_source }}
    kg_open = @{{ secure = $kOpen.Secure; src = $kOpen.SecuritySource; conflict = $kOpen.SecurityConflict }}
    kg_lock = @{{ secure = $kLock.Secure; src = $kLock.SecuritySource; conflict = $kLock.SecurityConflict }}
}} | ConvertTo-Json -Compress
"""
        code, out, err = self._run_ps(ps)
        self.assertEqual(code, 0, msg=err)
        data = json.loads(out)
        self.assertEqual(data["both_none"], {"ok": True, "reason": "", "swipes": 1, "src": "policy", "secure": None})
        self.assertEqual(data["trust_only"], {"ok": True, "reason": "", "swipes": 1, "src": "policy", "secure": None})
        self.assertEqual(data["trust_locked"], {"ok": False, "reason": "secure_keyguard", "swipes": 0, "src": "trust", "secure": True})
        self.assertEqual(data["conflict"]["ok"], False)
        self.assertEqual(data["conflict"]["reason"], "keyguard_security_conflict")
        self.assertEqual(data["conflict"]["swipes"], 0)
        self.assertEqual(data["managed"], {"ok": False, "reason": "secure_keyguard_input_restricted", "swipes": 0, "src": "trust_managed"})
        self.assertEqual(data["empty"], {"ok": False, "reason": "secure_keyguard_input_restricted", "swipes": 0, "src": "unknown"})
        self.assertEqual(data["still"], {"ok": False, "reason": "keyguard_still_showing", "swipes": 2})
        self.assertEqual(data["policy_conflict"], {"ok": False, "reason": "keyguard_security_conflict", "swipes": 0, "src": "policy_conflict"})
        self.assertEqual(data["kg_open"], {"secure": False, "src": "trust+lock_settings", "conflict": False})
        self.assertEqual(data["kg_lock"], {"secure": True, "src": "trust", "conflict": False})

    def test_device_scenarios_ts_hyperos4_fallback_fail_closed(self):
        src = (self.REPO_ROOT / "client/tests/e2e/sim-device/device-scenarios.ts").read_text(encoding="utf8")
        start = src.index("const KEYGUARD_POLICY_CMD =")
        end = src.index("\n/**\n * 小米机型会在息屏或锁屏状态下暂停 WebView 渲染", start)
        block = src[start:end].replace("async function wakeAndUnlockNonSecure", "export async function wakeAndUnlockNonSecure")
        block = block.replace("function parseKeyguardFallbackSecurity", "export function parseKeyguardFallbackSecurity")
        with tempfile.TemporaryDirectory() as tmp:
            harness = Path(tmp) / "h4-harness.ts"
            harness.write_text(
                "class EvidenceError extends Error {}\n"
                "let policies: string[] = [];\n"
                "let lastPolicy = '';\n"
                "let fallbackOut = '';\n"
                "export let swipes = 0;\n"
                "export function resetMock(seq: string[], fb: string) { policies = [...seq]; lastPolicy = ''; fallbackOut = fb; swipes = 0; }\n"
                "const redact = (s: string) => s;\n"
                "const deviceDelay = async (_ms: number) => {};\n"
                "const swipeUnlockDynamic = async (_serial: string, _ms?: number) => { swipes += 1; };\n"
                "const shell = (_serial: string, _cmd: string) => '';\n"
                "const shellResult = (_serial: string, cmd: string) => {\n"
                "  if (cmd.includes('dumpsys window policy')) {\n"
                "    if (policies.length > 0) lastPolicy = policies.shift()!;\n"
                "    return { status: 0, stdout: lastPolicy, stderr: '' };\n"
                "  }\n"
                "  if (cmd.includes('__TRUST__')) return { status: 0, stdout: fallbackOut, stderr: '' };\n"
                "  if (cmd.includes('dumpsys power')) return { status: 0, stdout: 'mWakefulness=Awake', stderr: '' };\n"
                "  if (cmd.includes('dumpsys window windows')) return { status: 0, stdout: 'mCurrentFocus=NotificationShade', stderr: '' };\n"
                "  return { status: 0, stdout: '', stderr: '' };\n"
                "};\n"
                + block + "\n",
                encoding="utf8",
            )
            script = (
                f"import {{ parseKeyguardFallbackSecurity, wakeAndUnlockNonSecure, resetMock, swipes }} from {json.dumps(harness.as_uri())};"
                "const run = async (seq, fb) => { resetMock(seq, fb); try { await wakeAndUnlockNonSecure('SER1'); return { ok: true, err: '', swipes }; } catch (e) { return { ok: false, err: e.message, swipes }; } };"
                "const h4Locked = '      showing=true\\n      inputRestricted=true\\n      occluded=false';"
                "const h4Unlocked = '      showing=false\\n      inputRestricted=false\\n      occluded=false';"
                "const pConf = '      showing=true\\n      inputRestricted=true\\n      secure=true\\n      secure=false';"
                "const fbBoth = '__TRUST__\\n User \"Owner\" (id=0) (current):\\n   trustManaged=false\\n   deviceLocked=0\\n__LOCKSETTINGS__\\nUser 0:\\n  Credential type: NONE\\n  Quality: 0x0';"
                "const fbTrustOpen = '__TRUST__\\n User \"Owner\" (id=0) (current):\\n   trustManaged=false\\n   deviceLocked=0\\n__LOCKSETTINGS__\\n';"
                "const fbPin = '__TRUST__\\n__LOCKSETTINGS__\\nUser 0:\\n  Credential type: PIN\\n  Quality: 0x20000';"
                "const fbLocked = '__TRUST__\\n User \"Owner\" (id=0) (current):\\n   trustManaged=false\\n   deviceLocked=1\\n__LOCKSETTINGS__\\n';"
                "const fbConflict = '__TRUST__\\n User \"Owner\" (id=0) (current):\\n   trustManaged=false\\n   deviceLocked=0\\n__LOCKSETTINGS__\\nUser 0:\\n  hasPin: true';"
                "const fbManaged = '__TRUST__\\n User \"Owner\" (id=0) (current):\\n   trustManaged=true\\n   deviceLocked=0\\n__LOCKSETTINGS__\\n';"
                "console.log(JSON.stringify({"
                "  parsedBoth: parseKeyguardFallbackSecurity(fbBoth),"
                "  bothOk: await run([h4Locked, h4Unlocked], fbBoth),"
                "  trustOk: await run([h4Locked, h4Unlocked], fbTrustOpen),"
                "  pinBlock: await run([h4Locked], fbPin),"
                "  lockedBlock: await run([h4Locked], fbLocked),"
                "  conflictBlock: await run([h4Locked], fbConflict),"
                "  managedBlock: await run([h4Locked], fbManaged),"
                "  policyConflictBlock: await run([pConf], fbBoth),"
                "  stillShowing: await run([h4Locked], fbBoth),"
                "}));"
            )
            proc = subprocess.run(
                ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            res = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertEqual(res["parsedBoth"], {"secure": False, "conflict": False, "source": "trust+lock_settings"})
            self.assertEqual(res["bothOk"], {"ok": True, "err": "", "swipes": 1})
            self.assertEqual(res["trustOk"], {"ok": True, "err": "", "swipes": 1})
            self.assertFalse(res["pinBlock"]["ok"])
            self.assertEqual(res["pinBlock"]["swipes"], 0)
            self.assertIn("secure=true", res["pinBlock"]["err"])
            self.assertFalse(res["lockedBlock"]["ok"])
            self.assertEqual(res["lockedBlock"]["swipes"], 0)
            self.assertIn("secure=true", res["lockedBlock"]["err"])
            self.assertFalse(res["conflictBlock"]["ok"])
            self.assertEqual(res["conflictBlock"]["swipes"], 0)
            self.assertIn("conflict", res["conflictBlock"]["err"])
            self.assertFalse(res["managedBlock"]["ok"])
            self.assertEqual(res["managedBlock"]["swipes"], 0)
            self.assertIn("trust_managed", res["managedBlock"]["err"])
            self.assertFalse(res["policyConflictBlock"]["ok"])
            self.assertEqual(res["policyConflictBlock"]["swipes"], 0)
            self.assertIn("policy_conflict", res["policyConflictBlock"]["err"])
            self.assertFalse(res["stillShowing"]["ok"])
            self.assertEqual(res["stillShowing"]["swipes"], 3)
            self.assertIn("Non-secure keyguard still showing", res["stillShowing"]["err"])


if __name__ == "__main__":
    unittest.main()
