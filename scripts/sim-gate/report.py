#!/usr/bin/env python3
"""Unified SIM-GATE report aggregation and verdict for L0/L1/L2/R.

Reads the isolated runtime layout produced by scripts/run_v2_acceptance.ps1:
  run.json
  l0/base/pre-device-gates-report.json
  l0/g27/pre-device-gates-report.json
  l0/g28/pre-device-gates-report.json
  l1/pc/pc.json (+ pc-run.json)
  l2/device/device.json (+ scenarios/Dxx/result.json)
  release/release-audit.json (+ build-meta.json)
and writes reports/{acceptance.md,acceptance.json,coverage.json,
release-audit.json,evidence.sha256}.

Exit codes: 0 PASS, 1 NEEDS_FIX, 2 BLOCKED_ENV, 3 INVALID_EVIDENCE,
4 RESTORE_FAILED (severity order 4 > 3 > 2 > 1 > 0).
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import re
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    import release_audit
except ImportError:  # pragma: no cover - direct script execution always has it beside us
    release_audit = None  # type: ignore[assignment]

VERDICT_EXIT = {
    "PASS": 0,
    "NEEDS_FIX": 1,
    "BLOCKED_ENV": 2,
    "INVALID_EVIDENCE": 3,
    "RESTORE_FAILED": 4,
}
EXIT_VERDICT = {value: key for key, value in VERDICT_EXIT.items()}
_STATUS_SEVERITY = {
    "PASS": 0,
    "NEEDS_FIX": 1,
    "BLOCKED_ENV": 2,
    "INVALID_EVIDENCE": 3,
    "RESTORE_FAILED": 4,
    "NOT_RUN": 0,
    "NOT_EVALUATED": 0,
}
_FRESH_TOLERANCE_S = 60.0
_OLD_TOLERANCE_S = 300.0


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_iso(value: Any) -> float | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    text = re.sub(r"(\.\d{6})\d+", r"\1", text)
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def load_json(path: str | Path) -> Any:
    return json.loads(Path(path).read_text(encoding="utf8"))


def write_json(path: str | Path, value: Any) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf8")


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _is_within(path: Path, root: Path) -> bool:
    try:
        resolved = path.resolve()
        root_resolved = root.resolve()
    except OSError:
        return False
    try:
        resolved.relative_to(root_resolved)
        return True
    except ValueError:
        return False


def _max_status(statuses: list[str]) -> str:
    return max(statuses, key=lambda item: _STATUS_SEVERITY.get(item, 3)) if statuses else "PASS"


class Section:
    def __init__(self, name: str) -> None:
        self.name = name
        self.statuses: list[str] = []
        self.issues: list[dict[str, Any]] = []
        self.warnings: list[dict[str, Any]] = []
        self.data: dict[str, Any] = {}
        self.duration_s = 0.0

    def flag(self, status: str, code: str, message: str, **extra: Any) -> None:
        self.statuses.append(status)
        self.issues.append({"level": status, "code": code, "message": message, **extra})

    def warn(self, code: str, message: str, **extra: Any) -> None:
        self.warnings.append({"code": code, "message": message, **extra})

    @property
    def status(self) -> str:
        return _max_status(self.statuses)

    @property
    def exit_code(self) -> int:
        return VERDICT_EXIT.get(self.status, 3)


def _check_fresh(
    section: Section,
    path: Path,
    started_ts: float | None,
    now_ts: float,
    generated_at: Any,
    label: str,
) -> None:
    if started_ts is not None:
        try:
            mtime = path.stat().st_mtime
        except OSError:
            mtime = 0.0
        if mtime < started_ts - _FRESH_TOLERANCE_S:
            section.flag("INVALID_EVIDENCE", "STALE_REPORT", f"{label} file mtime precedes run start", path=str(path))
    if generated_at is not None:
        ts = parse_iso(generated_at)
        if ts is None:
            section.flag("INVALID_EVIDENCE", "INVALID_TIMESTAMP", f"{label} generated_at is not ISO-8601", value=str(generated_at))
        else:
            if started_ts is not None and ts < started_ts - _FRESH_TOLERANCE_S:
                section.flag("INVALID_EVIDENCE", "STALE_REPORT", f"{label} generated_at precedes run start", value=str(generated_at))
            if ts > now_ts + _OLD_TOLERANCE_S:
                section.flag("INVALID_EVIDENCE", "FUTURE_REPORT", f"{label} generated_at is in the future", value=str(generated_at))


def _exact_assertions(
    section: Section,
    actual: Any,
    expected: list[str],
    label: str,
) -> tuple[bool, list[str]]:
    if not isinstance(actual, list) or any(not isinstance(item, str) or not item.strip() for item in actual):
        section.flag("INVALID_EVIDENCE", "ASSERTIONS_INVALID", f"{label} assertion_ids must be non-empty strings", actual=actual)
        return False, []
    values = [item.strip() for item in actual]
    if len(values) != len(set(values)):
        section.flag("INVALID_EVIDENCE", "ASSERTIONS_DUPLICATE", f"{label} has duplicate assertion_ids", actual=values)
        return False, []
    if set(values) != set(expected) or len(values) != len(expected):
        section.flag(
            "INVALID_EVIDENCE",
            "ASSERTIONS_MISMATCH",
            f"{label} assertion_ids do not match manifest",
            expected=expected,
            actual=values,
        )
        return False, []
    return True, values


def _stage_info(run_meta: dict[str, Any], name: str) -> dict[str, Any]:
    stages = run_meta.get("stages")
    if isinstance(stages, dict) and isinstance(stages.get(name), dict):
        return stages[name]
    return {}


# ---------------------------------------------------------------------------
# L0: G01-G31 from three separate invocations (base, G27, G28)
# ---------------------------------------------------------------------------
def _validate_gate_metrics(
    section: Section,
    manifest: dict[str, Any],
    gate: dict[str, Any],
    gate_id: str,
) -> dict[str, Any]:
    thresholds = manifest.get("thresholds", {})
    metrics = gate.get("metrics")
    if gate_id == "G27":
        if not isinstance(metrics, dict):
            section.flag("INVALID_EVIDENCE", "G27_METRICS_MISSING", "G27 report has no metrics object")
            return {}
        expected_runners = int(thresholds.get("g27_runners", 50))
        threshold_results = metrics.get("threshold_results")
        valid = (
            str(metrics.get("status", "")).lower() == "passed"
            and int(metrics.get("runners", -1)) == expected_runners
            and isinstance(threshold_results, dict)
            and bool(threshold_results)
            and all(value is True for value in threshold_results.values())
            and isinstance(metrics.get("thresholds"), dict)
            and int(metrics.get("member_runs", 0)) + int(metrics.get("lightweight_runs", 0)) == expected_runners
        )
        if not valid:
            section.flag("INVALID_EVIDENCE", "G27_METRICS_INVALID", "G27 metrics do not satisfy runner/threshold invariants", metrics=metrics)
        return {"metrics": metrics, "thresholds": metrics.get("thresholds")}
    if gate_id == "G28":
        if not isinstance(metrics, dict):
            section.flag("INVALID_EVIDENCE", "G28_METRICS_MISSING", "G28 report has no metrics object")
            return {}
        p95 = metrics.get("p95_ms")
        peak = metrics.get("native_peak_mb")
        mt = metrics.get("thresholds")
        tr = metrics.get("threshold_results")
        max_p95 = float(thresholds.get("g28_p95_ms_max", 1500))
        max_peak = float(thresholds.get("g28_sqlite_native_peak_mb_max", 64))
        valid = (
            str(metrics.get("status", "")).lower() == "passed"
            and isinstance(p95, (int, float))
            and isinstance(peak, (int, float))
            and isinstance(mt, dict)
            and isinstance(tr, dict)
            and float(mt.get("p95_ms_max", 0)) <= max_p95 + 1e-9
            and float(mt.get("sqlite_native_peak_mb_max", 0)) <= max_peak + 1e-9
            and float(p95) < float(mt.get("p95_ms_max", 0))
            and float(peak) < float(mt.get("sqlite_native_peak_mb_max", 0))
            and bool(tr)
            and all(value is True for value in tr.values())
        )
        if not valid:
            section.flag("INVALID_EVIDENCE", "G28_METRICS_INVALID", "G28 metrics do not satisfy p95/memory thresholds", metrics=metrics)
        return {"metrics": metrics, "thresholds": mt}
    return {"metrics": metrics, "thresholds": gate.get("thresholds")}


def evaluate_l0(
    manifest: dict[str, Any],
    workspace: Path,
    run_meta: dict[str, Any],
    started_ts: float | None,
    now_ts: float,
) -> Section:
    section = Section("l0")
    if run_meta.get("mode") == "Diagnostic":
        section.statuses.append("NOT_RUN")
        section.data["skipped_by_mode"] = True
        return section
    stage = _stage_info(run_meta, "l0")
    section.duration_s = float(stage.get("duration_s", 0.0) or 0.0)
    reports = stage.get("reports") if isinstance(stage.get("reports"), dict) else {}
    default_paths = {
        "base": "l0/base/pre-device-gates-report.json",
        "g27": "l0/g27/pre-device-gates-report.json",
        "g28": "l0/g28/pre-device-gates-report.json",
    }
    commit = str(run_meta.get("commit", ""))
    expected_gates = list(manifest.get("required", {}).get("gates", []))
    expected_set = set(expected_gates)
    seen: set[str] = set()
    gates: dict[str, Any] = {}
    warnings: list[Any] = []
    raw_summary: list[dict[str, Any]] = []
    for part_name, default_rel in default_paths.items():
        rel = reports.get(part_name) or default_rel
        path = (workspace / rel) if not Path(str(rel)).is_absolute() else Path(str(rel))
        if not path.is_file():
            section.flag("INVALID_EVIDENCE", "L0_REPORT_MISSING", f"L0 report '{part_name}' missing", path=str(path))
            continue
        try:
            report = load_json(path)
        except (OSError, ValueError) as exc:
            section.flag("INVALID_EVIDENCE", "L0_REPORT_INVALID", f"L0 report '{part_name}' invalid JSON: {exc}", path=str(path))
            continue
        if not isinstance(report, dict) or not isinstance(report.get("summary"), dict) or not isinstance(report.get("gates"), list):
            section.flag("INVALID_EVIDENCE", "L0_REPORT_SHAPE", f"L0 report '{part_name}' has unexpected shape", path=str(path))
            continue
        summary = report["summary"]
        if str(summary.get("commit", "")) != commit:
            section.flag("INVALID_EVIDENCE", "COMMIT_MISMATCH", f"L0 report '{part_name}' commit mismatch", expected=commit, actual=summary.get("commit"))
        _check_fresh(section, path, started_ts, now_ts, summary.get("generated_at"), f"L0/{part_name}")
        env = summary.get("environment")
        if isinstance(env, dict) and int(env.get("working_tree_dirty_files", 0) or 0) != 0:
            section.flag("INVALID_EVIDENCE", "L0_DIRTY", f"L0 report '{part_name}' was produced from a dirty tree", dirty=env.get("working_tree_dirty_files"))
        raw_summary.append({"part": part_name, "path": str(path), "generated_at": summary.get("generated_at"), "duration_s": summary.get("duration_s"), "exit_code": summary.get("exit_code")})
        if isinstance(summary.get("warnings"), list):
            warnings.extend(summary["warnings"])
        for gate in report["gates"]:
            if not isinstance(gate, dict) or not isinstance(gate.get("id"), str):
                section.flag("INVALID_EVIDENCE", "L0_GATE_SHAPE", f"L0 report '{part_name}' has malformed gate entry")
                continue
            gate_id = gate["id"]
            if gate_id in seen:
                section.flag("INVALID_EVIDENCE", "L0_GATE_DUPLICATE", f"duplicate gate report: {gate_id}")
                continue
            seen.add(gate_id)
            if gate_id not in expected_set:
                section.flag("INVALID_EVIDENCE", "L0_GATE_UNKNOWN", f"unexpected gate id: {gate_id}")
                continue
            entry = _evaluate_single_gate(section, manifest, gate, gate_id)
            gates[gate_id] = entry
    missing = [gate_id for gate_id in expected_gates if gate_id not in gates]
    if missing:
        section.flag("INVALID_EVIDENCE", "L0_GATES_MISSING", f"missing required gates: {', '.join(missing)}", missing=missing)
    stage_exit = int(stage.get("exit_code", 0) or 0)
    if stage_exit != 0 and not any(status != "PASS" and status != "NOT_RUN" for status in section.statuses):
        if all(entry.get("status") == "PASS" for entry in gates.values()) and len(gates) == len(expected_gates):
            section.flag("INVALID_EVIDENCE", "L0_EXIT_MISMATCH", f"L0 stage exit code {stage_exit} contradicts all-PASS gates")
    section.data = {
        "status": section.status,
        "duration_s": section.duration_s,
        "exit_code": stage_exit,
        "parts": raw_summary,
        "gates": gates,
        "warnings": warnings,
        "counts": {
            "required": len(expected_gates),
            "present": len(gates),
            "passed": sum(1 for entry in gates.values() if entry.get("passed")),
            "failed": sum(1 for entry in gates.values() if not entry.get("passed")),
            "missing": len(missing),
        },
    }
    return section


def _evaluate_single_gate(section: Section, manifest: dict[str, Any], gate: dict[str, Any], gate_id: str) -> dict[str, Any]:
    status_text = str(gate.get("status", ""))
    passed_count = int(gate.get("passed_count", 0) or 0)
    failed_count = int(gate.get("failed_count", 0) or 0)
    skipped_count = int(gate.get("skipped_count", 0) or 0)
    total = int(gate.get("total", 0) or 0)
    steps = gate.get("steps") if isinstance(gate.get("steps"), list) else []
    step_ok = bool(steps) and all(
        isinstance(step, dict)
        and bool(step.get("passed"))
        and int(step.get("skipped_count", 0) or 0) == 0
        and int(step.get("total", 0) or 0) > 0
        for step in steps
    )
    consistent = True
    if status_text == "PASS":
        if failed_count != 0 or skipped_count != 0 or passed_count <= 0 or total != passed_count + failed_count + skipped_count or not step_ok:
            section.flag("INVALID_EVIDENCE", "L0_GATE_INCONSISTENT", f"{gate_id} marked PASS with inconsistent counts/steps", gate_id=gate_id)
            consistent = False
    if isinstance(gate.get("passed"), bool) and (status_text == "PASS") != gate.get("passed"):
        section.flag("INVALID_EVIDENCE", "L0_GATE_INCONSISTENT", f"{gate_id} status/passed disagree", gate_id=gate_id)
        consistent = False
    if skipped_count != 0:
        section.flag("INVALID_EVIDENCE", "L0_SKIPPED_NOT_ZERO", f"{gate_id} skipped_count={skipped_count}", gate_id=gate_id)
    passed = status_text == "PASS" and consistent and not skipped_count
    if status_text != "PASS" or not passed:
        section.flag("NEEDS_FIX", "L0_GATE_FAILED", f"{gate_id} did not pass", gate_id=gate_id, gate_status=status_text)
    metrics_info = _validate_gate_metrics(section, manifest, gate, gate_id) if status_text == "PASS" else {"metrics": gate.get("metrics"), "thresholds": gate.get("thresholds")}
    return {
        "id": gate_id,
        "title": gate.get("title", ""),
        "status": status_text,
        "passed": passed,
        "passed_count": passed_count,
        "failed_count": failed_count,
        "skipped_count": skipped_count,
        "total": total,
        "duration_s": gate.get("duration_s", 0),
        "threshold_summary": gate.get("threshold_summary", ""),
        "note": gate.get("note", ""),
        "warnings": gate.get("warnings", []) if isinstance(gate.get("warnings"), list) else [],
        "metrics": metrics_info.get("metrics"),
        "thresholds": metrics_info.get("thresholds"),
        "steps": [
            {
                "name": step.get("name", ""),
                "kind": step.get("kind", ""),
                "passed": bool(step.get("passed")),
                "passed_count": step.get("passed_count", 0),
                "failed_count": step.get("failed_count", 0),
                "skipped_count": step.get("skipped_count", 0),
                "total": step.get("total", 0),
                "duration_s": step.get("duration_s", 0),
            }
            for step in steps
            if isinstance(step, dict)
        ],
    }


# ---------------------------------------------------------------------------
# L1: SIM-PC S01-S06
# ---------------------------------------------------------------------------
def _validate_playwright_tests(section: Section, path: Path, label: str) -> None:
    if not path.is_file():
        section.flag("INVALID_EVIDENCE", "PC_TESTS_MISSING", f"{label} tests.json missing", path=str(path), scenario=label)
        return
    try:
        data = load_json(path)
        stats = data.get("stats") if isinstance(data, dict) else None
        if not isinstance(stats, dict):
            raise ValueError("stats missing")
        expected = int(stats.get("expected", 0))
        unexpected = int(stats.get("unexpected", 0))
        skipped = int(stats.get("skipped", 0))
        flaky = int(stats.get("flaky", 0))
    except (OSError, ValueError, TypeError) as exc:
        section.flag("INVALID_EVIDENCE", "PC_TESTS_INVALID", f"{label} tests.json invalid: {exc}", path=str(path), scenario=label)
        return
    if expected < 1:
        section.flag("INVALID_EVIDENCE", "PC_TESTS_EMPTY", f"{label} has no expected tests", scenario=label)
    if unexpected != 0 or flaky != 0:
        section.flag("NEEDS_FIX", "PC_TESTS_FAILED", f"{label} unexpected={unexpected} flaky={flaky}", scenario=label)
    if skipped != 0:
        section.flag("INVALID_EVIDENCE", "PC_SKIPPED_NOT_ZERO", f"{label} skipped={skipped}", scenario=label)


def evaluate_l1(
    manifest: dict[str, Any],
    workspace: Path,
    run_meta: dict[str, Any],
    started_ts: float | None,
    now_ts: float,
) -> Section:
    section = Section("l1")
    if run_meta.get("mode") == "Diagnostic":
        section.statuses.append("NOT_RUN")
        section.data["skipped_by_mode"] = True
        return section
    stage = _stage_info(run_meta, "l1")
    section.duration_s = float(stage.get("duration_s", 0.0) or 0.0)
    commit = str(run_meta.get("commit", ""))
    report_rel = stage.get("report") or "l1/pc/pc.json"
    envelope_rel = stage.get("envelope") or "l1/pc/pc-run.json"
    report_path = workspace / report_rel
    envelope_path = workspace / envelope_rel
    envelope: dict[str, Any] = {}
    if envelope_path.is_file():
        try:
            loaded = load_json(envelope_path)
            if isinstance(loaded, dict):
                envelope = loaded
        except (OSError, ValueError) as exc:
            section.flag("INVALID_EVIDENCE", "PC_ENVELOPE_INVALID", f"pc-run.json invalid: {exc}")
    stage_exit = int(stage.get("exit_code", 0) or 0)
    if not report_path.is_file():
        env_exit = int(envelope.get("exit_code", 0) or 0) if envelope else 0
        if stage_exit == 2 or env_exit == 2:
            section.flag("BLOCKED_ENV", "PC_STAGE_BLOCKED", "SIM-PC stage blocked before producing pc.json")
        else:
            section.flag("INVALID_EVIDENCE", "PC_REPORT_MISSING", "pc.json missing", path=str(report_path))
        section.data = {
            "status": section.status,
            "duration_s": section.duration_s,
            "exit_code": stage_exit,
            "report_path": str(report_path),
            "stories": {},
            "counts": {
                "required": len(manifest.get("required", {}).get("stories", [])),
                "present": 0,
                "passed": 0,
                "failed": 0,
                "missing": len(manifest.get("required", {}).get("stories", [])),
            },
        }
        return section
    try:
        report = load_json(report_path)
        if not isinstance(report, dict):
            raise ValueError("pc.json must be an object")
    except (OSError, ValueError) as exc:
        section.flag("INVALID_EVIDENCE", "PC_REPORT_INVALID", f"pc.json invalid: {exc}", path=str(report_path))
        return section
    if str(report.get("commit", "")) != commit:
        section.flag("INVALID_EVIDENCE", "COMMIT_MISMATCH", "pc.json commit mismatch", expected=commit, actual=report.get("commit"))
    if envelope:
        if str(envelope.get("commit", "")) != commit:
            section.flag("INVALID_EVIDENCE", "COMMIT_MISMATCH", "pc-run.json commit mismatch", expected=commit, actual=envelope.get("commit"))
        if str(envelope.get("mode", "PC")) != "PC":
            section.flag("INVALID_EVIDENCE", "PC_MODE_INVALID", f"pc-run mode {envelope.get('mode')!r} != 'PC'")
        _check_fresh(section, envelope_path, started_ts, now_ts, envelope.get("generated_at"), "L1/pc-run")
    else:
        _check_fresh(section, report_path, started_ts, now_ts, None, "L1/pc.json")
    required_stories = list(manifest.get("required", {}).get("stories", []))
    expected_assertions = manifest.get("assertions", {})
    stories_raw = report.get("stories") if isinstance(report.get("stories"), list) else []
    by_story: dict[str, dict[str, Any]] = {}
    for story in stories_raw:
        if not isinstance(story, dict) or not isinstance(story.get("scenario"), str):
            section.flag("INVALID_EVIDENCE", "PC_STORY_SHAPE", "pc.json has malformed story entry")
            continue
        sid = story["scenario"]
        if sid in by_story:
            section.flag("INVALID_EVIDENCE", "PC_STORY_DUPLICATE", f"duplicate story {sid}")
            continue
        if sid not in required_stories:
            section.flag("INVALID_EVIDENCE", "PC_STORY_UNKNOWN", f"unexpected story {sid}")
            continue
        by_story[sid] = story
    missing = [sid for sid in required_stories if sid not in by_story]
    if missing:
        section.flag("INVALID_EVIDENCE", "PC_STORIES_MISSING", f"missing stories: {', '.join(missing)}", missing=missing)

    stories: dict[str, Any] = {}
    any_needs_fix = False
    for sid in required_stories:
        story = by_story.get(sid)
        if not story:
            continue
        status_text = str(story.get("status", ""))
        passed = int(story.get("passed", 0) or 0)
        failed = int(story.get("failed", 0) or 0)
        skipped = int(story.get("skipped", 0) or 0)
        duration = float(story.get("duration_s", 0.0) or 0.0)
        if duration < 0:
            section.flag("INVALID_EVIDENCE", "PC_DURATION_INVALID", f"{sid} negative duration", scenario=sid)
        if skipped != 0:
            section.flag("INVALID_EVIDENCE", "PC_SKIPPED_NOT_ZERO", f"{sid} skipped={skipped}", scenario=sid)
        assertion_ids: list[str] = []
        evidence_dir = Path(str(story.get("evidence", "")))
        evidence_ok = bool(str(story.get("evidence", ""))) and _is_within(evidence_dir, workspace) and evidence_dir.is_dir()
        if not evidence_ok:
            section.flag("INVALID_EVIDENCE", "PC_EVIDENCE_MISSING", f"{sid} evidence directory missing or outside workspace", path=str(evidence_dir), scenario=sid)
        if status_text == "PASS":
            if failed != 0 or skipped != 0 or passed <= 0:
                section.flag("INVALID_EVIDENCE", "PC_STORY_INCONSISTENT", f"{sid} PASS with passed={passed}, failed={failed}, skipped={skipped}", scenario=sid)
            if evidence_ok:
                checks_path = evidence_dir / "checks.json"
                if not checks_path.is_file():
                    section.flag("INVALID_EVIDENCE", "PC_CHECKS_MISSING", f"{sid} checks.json missing", path=str(checks_path), scenario=sid)
                else:
                    try:
                        checks = load_json(checks_path)
                        if not isinstance(checks, dict) or checks.get("scenario") != sid:
                            raise ValueError("scenario mismatch or malformed")
                        ok_assertions, values = _exact_assertions(
                            section, checks.get("assertion_ids"), list(expected_assertions.get(sid, [])), f"{sid}/checks"
                        )
                        if ok_assertions:
                            assertion_ids = values
                    except (OSError, ValueError) as exc:
                        section.flag("INVALID_EVIDENCE", "PC_CHECKS_INVALID", f"{sid} checks.json invalid: {exc}", scenario=sid)
                _validate_playwright_tests(section, evidence_dir / "tests.json", sid)
        elif status_text == "NEEDS_FIX":
            any_needs_fix = True
            section.flag("NEEDS_FIX", "PC_STORY_FAILED", f"{sid} NEEDS_FIX", scenario=sid)
        elif status_text == "INVALID_EVIDENCE":
            section.flag("INVALID_EVIDENCE", "PC_STORY_INVALID", f"{sid} INVALID_EVIDENCE", scenario=sid)
        else:
            section.flag("INVALID_EVIDENCE", "PC_STORY_STATUS", f"{sid} unexpected status {status_text!r}", scenario=sid)
        if status_text == "PASS":
            assertion_ids = list(story.get("assertion_ids", assertion_ids)) if not assertion_ids and isinstance(story.get("assertion_ids"), list) else assertion_ids
        stories[sid] = {
            "scenario": sid,
            "status": status_text,
            "passed": passed,
            "failed": failed,
            "skipped": skipped,
            "duration_s": duration,
            "assertions": assertion_ids,
            "evidence": str(evidence_dir),
        }
    if envelope and "exit_code" in envelope:
        exit_code = int(envelope.get("exit_code", 0) or 0)
        computed_non_pass = any_needs_fix or any(
            entry["status"] != "PASS" for entry in stories.values()
        ) or bool(missing)
        if exit_code == 0 and computed_non_pass:
            section.flag("INVALID_EVIDENCE", "PC_EXIT_MISMATCH", "pc-run exit_code 0 contradicts non-PASS stories")
        if exit_code != 0 and not computed_non_pass and not section.issues:
            section.flag("INVALID_EVIDENCE", "PC_EXIT_MISMATCH", f"pc-run exit_code {exit_code} contradicts all-PASS stories")
    elif stage and int(stage.get("exit_code", 0) or 0) != 0 and all(entry["status"] == "PASS" for entry in stories.values()) and len(stories) == len(required_stories):
        section.flag("INVALID_EVIDENCE", "PC_EXIT_MISMATCH", f"L1 stage exit code {stage.get('exit_code')} contradicts all-PASS stories")
    if any_needs_fix and not any(item["level"] == "NEEDS_FIX" for item in section.issues):
        section.flag("NEEDS_FIX", "PC_STORY_FAILED", "SIM-PC reported failure")
    section.data = {
        "status": section.status,
        "duration_s": section.duration_s,
        "exit_code": int(stage.get("exit_code", 0) or 0),
        "report_path": str(report_path),
        "stories": stories,
        "counts": {
            "required": len(required_stories),
            "present": len(stories),
            "passed": sum(1 for entry in stories.values() if entry["status"] == "PASS" and not any(i["level"] == "INVALID_EVIDENCE" and i.get("scenario") == entry["scenario"] for i in section.issues)),
            "failed": sum(1 for entry in stories.values() if entry["status"] != "PASS"),
            "missing": len(missing),
        },
    }
    return section


# ---------------------------------------------------------------------------
# L2: SIM-DEVICE D01-D06
# ---------------------------------------------------------------------------
def _validate_d04(
    section: Section,
    manifest: dict[str, Any],
    scenario: dict[str, Any],
    mode: str,
    device_identity: dict[str, Any],
) -> dict[str, Any]:
    thresholds = manifest.get("thresholds", {})
    details = scenario.get("details") if isinstance(scenario.get("details"), dict) else {}
    required_duration = float(
        thresholds.get("release_d04_duration_s" if mode == "Release" else "quick_d04_duration_s", 1800 if mode == "Release" else 120)
    )
    result: dict[str, Any] = {"required_duration_s": required_duration, "devices": {}}
    if len(device_identity.get("devices", [])) != 2 or not device_identity.get("distinct", False):
        section.flag("INVALID_EVIDENCE", "DEVICE_PAIR_INVALID", "D04 requires two distinct devices", devices=device_identity.get("devices"))
    for role in ("A", "B"):
        coverage = details.get("coverage_" + role)
        label = f"D04/coverage_{role}"
        if not isinstance(coverage, dict):
            section.flag("INVALID_EVIDENCE", "D04_COVERAGE_MISSING", f"{label} missing")
            continue
        window = coverage.get("window") if isinstance(coverage.get("window"), dict) else {}
        samples = coverage.get("samples") if isinstance(coverage.get("samples"), dict) else {}
        windows = coverage.get("windows") if isinstance(coverage.get("windows"), dict) else {}
        injection = coverage.get("injection") if isinstance(coverage.get("injection"), dict) else {}
        cthresholds = coverage.get("thresholds") if isinstance(coverage.get("thresholds"), dict) else {}
        distance = window.get("duration_s")
        start_ns = window.get("start_elapsed_ns")
        end_ns = window.get("end_elapsed_ns")
        span_s = None
        if isinstance(start_ns, (int, float)) and isinstance(end_ns, (int, float)):
            span_s = (float(end_ns) - float(start_ns)) / 1e9
        expected_duration = window.get("expected_duration_s")
        if not isinstance(expected_duration, (int, float)) or float(expected_duration) < required_duration - 1e-6:
            section.flag(
                "INVALID_EVIDENCE",
                "D04_DURATION_SHORT",
                f"{label} expected duration {expected_duration!r} < {required_duration}",
            )
        if span_s is None or span_s < required_duration - 1.5:
            section.flag("INVALID_EVIDENCE", "D04_WINDOW_SHORT", f"{label} fixed window span {span_s!r}s < {required_duration}s")
        for key, min_ratio_key in (("samples", "coverage_min_ratio"), ("windows", "coverage_min_ratio"), ("injection", "injection_min_ratio")):
            block = coverage.get(key) if isinstance(coverage.get(key), dict) else {}
            ratio = block.get("ratio")
            min_ratio = float(thresholds.get(min_ratio_key, 0.95 if key != "injection" else 0.99))
            if not isinstance(ratio, (int, float)):
                section.flag("INVALID_EVIDENCE", "D04_METRIC_MISSING", f"{label}.{key}.ratio missing")
            elif float(ratio) < min_ratio - 1e-9:
                if scenario.get("status") == "PASS":
                    section.flag("INVALID_EVIDENCE", "D04_METRIC_BELOW_THRESHOLD", f"{label}.{key}.ratio {ratio} < {min_ratio}")
                else:
                    section.warn("D04_METRIC_BELOW_THRESHOLD", f"{label}.{key}.ratio {ratio} < {min_ratio}")
        max_gap = coverage.get("max_gap_s")
        max_gap_limit = float(thresholds.get("max_gap_s", 30.0))
        if not isinstance(max_gap, (int, float)) or float(max_gap) > max_gap_limit + 1e-9:
            if scenario.get("status") == "PASS":
                section.flag("INVALID_EVIDENCE", "D04_MAX_GAP", f"{label} max_gap_s {max_gap!r} > {max_gap_limit}")
            else:
                section.warn("D04_MAX_GAP", f"{label} max_gap_s {max_gap!r} > {max_gap_limit}")
        if mode == "Release":
            exp_samples = int(thresholds.get("release_expected_samples", 1800))
            req_samples = int(thresholds.get("release_required_samples", 1710))
            exp_windows = int(thresholds.get("release_expected_windows", 360))
            req_windows = int(thresholds.get("release_required_windows", 342))
            if int(samples.get("expected", 0) or 0) < exp_samples:
                section.flag("INVALID_EVIDENCE", "D04_SAMPLE_DENOMINATOR_SHORT", f"{label} samples.expected {samples.get('expected')} < {exp_samples}")
            if int(samples.get("valid", 0) or 0) < req_samples and scenario.get("status") == "PASS":
                section.flag("INVALID_EVIDENCE", "D04_SAMPLES_SHORT", f"{label} valid samples {samples.get('valid')} < {req_samples}")
            if int(windows.get("expected", 0) or 0) < exp_windows:
                section.flag("INVALID_EVIDENCE", "D04_WINDOW_DENOMINATOR_SHORT", f"{label} windows.expected {windows.get('expected')} < {exp_windows}")
            if int(windows.get("valid", 0) or 0) < req_windows and scenario.get("status") == "PASS":
                section.flag("INVALID_EVIDENCE", "D04_WINDOWS_SHORT", f"{label} valid windows {windows.get('valid')} < {req_windows}")
            if int(cthresholds.get("required_samples", 0) or 0) < req_samples:
                section.flag("INVALID_EVIDENCE", "D04_SAMPLE_REQUIRED_SHORT", f"{label} required_samples {cthresholds.get('required_samples')} < {req_samples}")
            if int(cthresholds.get("required_windows", 0) or 0) < req_windows:
                section.flag("INVALID_EVIDENCE", "D04_WINDOW_REQUIRED_SHORT", f"{label} required_windows {cthresholds.get('required_windows')} < {req_windows}")
        if scenario.get("status") == "PASS" and coverage.get("pass") is not True:
            section.flag("INVALID_EVIDENCE", "D04_NOT_PASSING", f"{label} coverage.pass is not true for a PASS scenario")
        result["devices"][role] = {
            "coverage": coverage,
            "max_gap_s": max_gap,
            "window_s": span_s if span_s is not None else distance,
            "pass": coverage.get("pass") is True,
        }
    result["thresholds"] = {
        "min_sample_ratio": thresholds.get("coverage_min_ratio", 0.95),
        "min_window_ratio": thresholds.get("coverage_min_ratio", 0.95),
        "min_injection_ratio": thresholds.get("injection_min_ratio", 0.99),
        "max_gap_s": thresholds.get("max_gap_s", 30.0),
    }
    return result


def evaluate_l2(
    manifest: dict[str, Any],
    workspace: Path,
    run_meta: dict[str, Any],
    started_ts: float | None,
    now_ts: float,
) -> Section:
    section = Section("l2")
    stage = _stage_info(run_meta, "l2")
    section.duration_s = float(stage.get("duration_s", 0.0) or 0.0)
    commit = str(run_meta.get("commit", ""))
    mode = str(run_meta.get("device_mode") or ("Release" if run_meta.get("mode") == "Release" else "Quick"))
    report_rel = stage.get("report") or "l2/device/device.json"
    report_path = workspace / report_rel
    if not report_path.is_file():
        section.flag("INVALID_EVIDENCE", "DEVICE_REPORT_MISSING", "device.json missing", path=str(report_path))
        return section
    try:
        report = load_json(report_path)
        if not isinstance(report, dict):
            raise ValueError("device.json must be an object")
    except (OSError, ValueError) as exc:
        section.flag("INVALID_EVIDENCE", "DEVICE_REPORT_INVALID", f"device.json invalid: {exc}", path=str(report_path))
        return section
    if str(report.get("commit", "")) != commit:
        section.flag("INVALID_EVIDENCE", "COMMIT_MISMATCH", "device.json commit mismatch", expected=commit, actual=report.get("commit"))
    if str(report.get("mode", "")) != mode:
        section.flag("INVALID_EVIDENCE", "DEVICE_MODE_INVALID", f"device.json mode {report.get('mode')!r} != {mode!r}")
    _check_fresh(section, report_path, started_ts, now_ts, report.get("generated_at"), "L2/device")
    restore_complete = report.get("restore_complete")
    if restore_complete is not True:
        section.flag("RESTORE_FAILED", "RESTORE_INCOMPLETE", "device.json restore_complete is not true")
    preflight = report.get("preflight") if isinstance(report.get("preflight"), dict) else {}
    preflight_devices = preflight.get("devices") if isinstance(preflight.get("devices"), list) else []
    stage_exit = int(stage.get("exit_code", 0) or 0)
    scenarios_raw = report.get("scenarios") if isinstance(report.get("scenarios"), list) else []
    preflight_blocked = stage_exit == 2 and not scenarios_raw
    if preflight_blocked:
        section.flag(
            "BLOCKED_ENV",
            "DEVICE_STAGE_BLOCKED",
            "SIM-DEVICE stage blocked before running scenarios",
            error=report.get("error"),
            blockers=preflight.get("blockers"),
        )
    identity: dict[str, Any] = {"devices": [], "distinct": False}
    serials: list[str] = []
    roles: list[str] = []
    for device in preflight_devices:
        if not isinstance(device, dict):
            continue
        serial = str(device.get("serial", ""))
        role = str(device.get("role", ""))
        serials.append(serial)
        roles.append(role)
        identity["devices"].append(
            {
                "role": role,
                "serial": serial,
                "model": device.get("model", ""),
                "label": device.get("label", ""),
                "android_release": device.get("android_release") or device.get("android", ""),
                "sdk": device.get("sdk", ""),
                "webview": device.get("webview", ""),
            }
        )
    identity["distinct"] = (
        len(identity["devices"]) == 2
        and sorted(roles) == ["A", "B"]
        and len(set(serials)) == 2
        and all(serials)
    )
    if not preflight_blocked and not identity["distinct"]:
        section.flag("INVALID_EVIDENCE", "DEVICE_PAIR_INVALID", "preflight does not prove two distinct devices A/B", devices=identity["devices"])

    required_all = list(manifest.get("required", {}).get("device_scenarios", []))
    if run_meta.get("mode") == "Diagnostic":
        selected_raw = run_meta.get("diagnostic_scenarios")
        if not isinstance(selected_raw, list):
            selected_raw = str(run_meta.get("scenario", "")).split(",")
        selected_ids = [str(item).strip().upper() for item in selected_raw if str(item).strip()]
        if not selected_ids or len(selected_ids) != len(set(selected_ids)) or any(item not in required_all for item in selected_ids):
            section.flag("INVALID_EVIDENCE", "DIAGNOSTIC_SCENARIO_INVALID", f"invalid diagnostic scenarios: {selected_ids}")
        required_ids = selected_ids
    else:
        required_ids = required_all
    expected_assertions = manifest.get("assertions", {})
    by_scenario: dict[str, dict[str, Any]] = {}
    for item in scenarios_raw:
        if not isinstance(item, dict) or not isinstance(item.get("scenario"), str):
            section.flag("INVALID_EVIDENCE", "DEVICE_SCENARIO_SHAPE", "device.json has malformed scenario entry")
            continue
        sid = item["scenario"]
        if sid in by_scenario:
            section.flag("INVALID_EVIDENCE", "DEVICE_SCENARIO_DUPLICATE", f"duplicate scenario {sid}")
            continue
        if sid not in required_all:
            section.flag("INVALID_EVIDENCE", "DEVICE_SCENARIO_UNKNOWN", f"unexpected scenario {sid}")
            continue
        by_scenario[sid] = item
    missing = [sid for sid in required_ids if sid not in by_scenario]
    if missing and not preflight_blocked:
        section.flag("INVALID_EVIDENCE", "DEVICE_SCENARIOS_MISSING", f"missing scenarios: {', '.join(missing)}", missing=missing)

    scenarios: dict[str, Any] = {}
    d04_data: dict[str, Any] | None = None
    any_needs_fix = False
    for sid in required_ids:
        summary = by_scenario.get(sid)
        if not summary:
            continue
        status_text = str(summary.get("status", ""))
        passed = int(summary.get("passed", 0) or 0)
        failed = int(summary.get("failed", 0) or 0)
        skipped = int(summary.get("skipped", 0) or 0)
        duration = float(summary.get("duration_s", 0.0) or 0.0)
        if skipped != 0:
            section.flag("INVALID_EVIDENCE", "DEVICE_SKIPPED_NOT_ZERO", f"{sid} skipped={skipped}")
        evidence_dir = Path(str(summary.get("evidence", "")))
        evidence_ok = bool(str(summary.get("evidence", ""))) and _is_within(evidence_dir, workspace) and evidence_dir.is_dir()
        if not evidence_ok:
            section.flag("INVALID_EVIDENCE", "DEVICE_EVIDENCE_MISSING", f"{sid} evidence directory missing or outside workspace", path=str(evidence_dir))
        if summary.get("restore_ok") is False:
            section.flag("RESTORE_FAILED", "DEVICE_SCENARIO_RESTORE_FAILED", f"{sid} restore failed", blockers=summary.get("restore_blockers"))
        assertions: list[str] = []
        details: dict[str, Any] = {}
        checks: list[dict[str, Any]] = []
        if status_text in ("PASS", "NEEDS_FIX", "BLOCKED_ENV", "INVALID_EVIDENCE"):
            result_path = evidence_dir / "result.json"
            if not result_path.is_file():
                section.flag("INVALID_EVIDENCE", "DEVICE_RESULT_MISSING", f"{sid} result.json missing", path=str(result_path))
            else:
                try:
                    result = load_json(result_path)
                    if not isinstance(result, dict):
                        raise ValueError("result.json must be an object")
                except (OSError, ValueError) as exc:
                    section.flag("INVALID_EVIDENCE", "DEVICE_RESULT_INVALID", f"{sid} result.json invalid: {exc}")
                    result = None
                if result is not None:
                    if str(result.get("commit", "")) != commit:
                        section.flag("INVALID_EVIDENCE", "COMMIT_MISMATCH", f"{sid} result commit mismatch", expected=commit, actual=result.get("commit"))
                    if str(result.get("mode", "")) != mode:
                        section.flag("INVALID_EVIDENCE", "DEVICE_MODE_INVALID", f"{sid} result mode mismatch", expected=mode, actual=result.get("mode"))
                    if result.get("scenario") != sid:
                        section.flag("INVALID_EVIDENCE", "DEVICE_RESULT_SCENARIO", f"{sid} result scenario mismatch")
                    for field in ("status", "passed", "failed", "skipped"):
                        if result.get(field) != summary.get(field):
                            section.flag("INVALID_EVIDENCE", "DEVICE_RESULT_MISMATCH", f"{sid} result {field} differs from device.json", result=result.get(field), summary=summary.get(field))
                    run_id = str(result.get("run_id", ""))
                    if not run_id or not run_id.endswith("-" + sid):
                        section.flag("INVALID_EVIDENCE", "DEVICE_RUN_ID", f"{sid} result run_id {run_id!r} does not match scenario")
                    ok_assertions, assertions = _exact_assertions(
                        section, result.get("assertion_ids"), list(expected_assertions.get(sid, [])), f"{sid}/result"
                    )
                    del ok_assertions
                    raw_checks = result.get("checks") if isinstance(result.get("checks"), list) else []
                    seen_checks: set[str] = set()
                    for check in raw_checks:
                        if not isinstance(check, dict):
                            section.flag("INVALID_EVIDENCE", "DEVICE_CHECK_SHAPE", f"{sid} malformed check")
                            continue
                        cid = check.get("id")
                        ok = check.get("ok")
                        evidence = check.get("evidence")
                        if not isinstance(cid, str) or not cid.strip():
                            section.flag("INVALID_EVIDENCE", "DEVICE_CHECK_EMPTY", f"{sid} check id missing")
                            continue
                        if cid in seen_checks:
                            section.flag("INVALID_EVIDENCE", "DEVICE_CHECK_DUPLICATE", f"{sid} duplicate check {cid}")
                            continue
                        seen_checks.add(cid)
                        if not isinstance(ok, bool):
                            section.flag("INVALID_EVIDENCE", "DEVICE_CHECK_INVALID", f"{sid} check {cid} ok is not bool")
                            continue
                        if not isinstance(evidence, str) or not evidence.strip():
                            section.flag("INVALID_EVIDENCE", "DEVICE_CHECK_EMPTY_EVIDENCE", f"{sid} check {cid} evidence empty")
                        checks.append({"id": cid, "ok": ok, "evidence": evidence if isinstance(evidence, str) else ""})
                    if status_text == "PASS":
                        if failed != 0 or skipped != 0 or passed <= 0:
                            section.flag("INVALID_EVIDENCE", "DEVICE_SCENARIO_INCONSISTENT", f"{sid} PASS with passed={passed}, failed={failed}, skipped={skipped}")
                        if seen_checks != set(assertions) or len(checks) != len(assertions) or any(not check["ok"] for check in checks):
                            section.flag("INVALID_EVIDENCE", "DEVICE_CHECKS_MISMATCH", f"{sid} PASS checks do not exactly match assertions")
                    if isinstance(result.get("details"), dict):
                        details = result["details"]
                        if sid == "D04":
                            d04_data = _validate_d04(section, manifest, result, mode, identity)
        if status_text == "NEEDS_FIX":
            any_needs_fix = True
            section.flag("NEEDS_FIX", "DEVICE_SCENARIO_FAILED", f"{sid} NEEDS_FIX")
        elif status_text == "BLOCKED_ENV":
            section.flag("BLOCKED_ENV", "DEVICE_SCENARIO_BLOCKED", f"{sid} BLOCKED_ENV", error=summary.get("error"))
        elif status_text == "RESTORE_FAILED":
            section.flag("RESTORE_FAILED", "DEVICE_SCENARIO_RESTORE_FAILED", f"{sid} RESTORE_FAILED")
        elif status_text == "INVALID_EVIDENCE":
            section.flag("INVALID_EVIDENCE", "DEVICE_SCENARIO_INVALID", f"{sid} INVALID_EVIDENCE", error=summary.get("error"))
        elif status_text != "PASS":
            section.flag("INVALID_EVIDENCE", "DEVICE_SCENARIO_STATUS", f"{sid} unexpected status {status_text!r}")
        scenarios[sid] = {
            "scenario": sid,
            "mode": mode,
            "status": status_text,
            "passed": passed,
            "failed": failed,
            "skipped": skipped,
            "duration_s": duration,
            "assertions": assertions,
            "checks": checks,
            "details": details,
            "evidence": str(evidence_dir),
            "error": summary.get("error"),
            "restore_ok": summary.get("restore_ok"),
        }
    if any_needs_fix and not any(item["level"] == "NEEDS_FIX" for item in section.issues):
        section.flag("NEEDS_FIX", "DEVICE_SCENARIO_FAILED", "SIM-DEVICE reported failure")
    section.data = {
        "status": section.status,
        "duration_s": section.duration_s,
        "exit_code": int(stage.get("exit_code", 0) or 0),
        "report_path": str(report_path),
        "mode": mode,
        "device_identity": identity,
        "scenarios": scenarios,
        "d04": d04_data,
        "restore_complete": restore_complete,
        "counts": {
            "required": len(required_ids),
            "present": len(scenarios),
            "passed": sum(1 for entry in scenarios.values() if entry["status"] == "PASS"),
            "failed": sum(1 for entry in scenarios.values() if entry["status"] != "PASS"),
            "missing": len(missing),
        },
    }
    return section


# ---------------------------------------------------------------------------
# R: release APK build and audit
# ---------------------------------------------------------------------------
def evaluate_release(
    manifest: dict[str, Any],
    workspace: Path,
    run_meta: dict[str, Any],
    started_ts: float | None,
    now_ts: float,
) -> Section:
    section = Section("release")
    if run_meta.get("mode") == "Diagnostic":
        section.statuses.append("NOT_RUN")
        section.data["skipped_by_mode"] = True
        return section
    stage = _stage_info(run_meta, "release")
    section.duration_s = float(stage.get("duration_s", 0.0) or 0.0)
    commit = str(run_meta.get("commit", ""))
    report_rel = stage.get("report") or "release/release-audit.json"
    report_path = workspace / report_rel
    if stage.get("build_blocked"):
        section.flag("BLOCKED_ENV", "RELEASE_BUILD_BLOCKED", str(stage.get("error") or "release build environment unavailable"))
        section.data = {"status": "BLOCKED_ENV", "build_blocked": True, "duration_s": section.duration_s, "checks": {}, "report_path": str(report_path)}
        return section
    if stage.get("build_failed"):
        section.flag("NEEDS_FIX", "RELEASE_BUILD_FAILED", str(stage.get("error") or "assembleRelease failed"))
        section.data = {"status": "NEEDS_FIX", "build_failed": True, "duration_s": section.duration_s, "checks": {}, "report_path": str(report_path)}
        return section
    if not report_path.is_file():
        section.flag("INVALID_EVIDENCE", "RELEASE_AUDIT_MISSING", "release-audit.json missing", path=str(report_path))
        return section
    try:
        audit = load_json(report_path)
        if not isinstance(audit, dict):
            raise ValueError("release-audit.json must be an object")
    except (OSError, ValueError) as exc:
        section.flag("INVALID_EVIDENCE", "RELEASE_AUDIT_INVALID", f"release-audit.json invalid: {exc}", path=str(report_path))
        return section
    if audit.get("kind") != "release-apk-audit":
        section.flag("INVALID_EVIDENCE", "RELEASE_AUDIT_KIND", "release-audit kind mismatch")
    audit_commit = audit.get("commit") if isinstance(audit.get("commit"), dict) else {}
    if str(audit_commit.get("full", "")) != commit:
        section.flag("INVALID_EVIDENCE", "COMMIT_MISMATCH", "release audit commit mismatch", expected=commit, actual=audit.get("commit"))
    _check_fresh(section, report_path, started_ts, now_ts, audit.get("generated_at"), "R/release-audit")
    audit_status = str(audit.get("status", ""))
    if audit_status == "BLOCKED_ENV":
        section.flag("BLOCKED_ENV", "RELEASE_AUDIT_BLOCKED", "release audit reported BLOCKED_ENV", blockers=audit.get("issues"))
    elif audit_status == "FAIL":
        section.flag("NEEDS_FIX", "RELEASE_AUDIT_FAILED", "release audit failed", issues=audit.get("issues"))
    elif audit_status not in ("PASS", "DIAGNOSTIC"):
        section.flag("INVALID_EVIDENCE", "RELEASE_AUDIT_STATUS", f"unexpected audit status {audit_status!r}")
    apk_info = audit.get("apk") if isinstance(audit.get("apk"), dict) else {}
    apk_path = Path(str(apk_info.get("path", "")))
    apk_sha = str(apk_info.get("sha256", ""))
    if not apk_sha or len(apk_sha) != 64:
        section.flag("INVALID_EVIDENCE", "RELEASE_APK_SHA_MISSING", "release audit APK SHA-256 missing")
    elif not apk_path.is_file():
        section.flag("INVALID_EVIDENCE", "RELEASE_APK_MISSING", "release APK referenced by audit is missing", path=str(apk_path))
    else:
        try:
            actual_sha = sha256_file(apk_path)
        except OSError:
            actual_sha = ""
        if actual_sha != apk_sha:
            section.flag("INVALID_EVIDENCE", "RELEASE_APK_SHA_MISMATCH", "APK SHA-256 differs from audit binding", expected=apk_sha, actual=actual_sha)
    binding = audit.get("binding")
    expected_digest = str(audit.get("binding_digest", ""))
    if not isinstance(binding, dict) or not expected_digest:
        section.flag("INVALID_EVIDENCE", "RELEASE_BINDING_MISSING", "release audit binding/binding_digest missing")
    elif release_audit is not None:
        actual_digest = release_audit.binding_digest(binding)
        if actual_digest != expected_digest:
            section.flag("INVALID_EVIDENCE", "RELEASE_BINDING_TAMPERED", "release binding digest does not match binding payload", expected=expected_digest, actual=actual_digest)
    if binding is not None and isinstance(binding, dict):
        if str(binding.get("commit_full", "")) != commit:
            section.flag("INVALID_EVIDENCE", "COMMIT_MISMATCH", "release binding commit mismatch")
    required_checks = list(manifest.get("required", {}).get("release_checks", []))
    checks_raw = audit.get("checks") if isinstance(audit.get("checks"), list) else []
    checks: dict[str, Any] = {}
    for check in checks_raw:
        if not isinstance(check, dict) or not isinstance(check.get("id"), str):
            section.flag("INVALID_EVIDENCE", "RELEASE_CHECK_SHAPE", "malformed release audit check")
            continue
        cid = check["id"]
        if cid in checks:
            section.flag("INVALID_EVIDENCE", "RELEASE_CHECK_DUPLICATE", f"duplicate release check {cid}")
            continue
        if cid not in required_checks:
            section.flag("INVALID_EVIDENCE", "RELEASE_CHECK_UNKNOWN", f"unexpected release check {cid}")
            continue
        checks[cid] = check
        status_text = str(check.get("status", ""))
        if status_text == "FAIL":
            section.flag("NEEDS_FIX", "RELEASE_CHECK_FAILED", f"{cid} failed", issues=check.get("issues"))
        elif status_text == "DIAGNOSTIC":
            section.warn("RELEASE_CHECK_DIAGNOSTIC", f"{cid} diagnostic only", diagnostics=check.get("diagnostics") or check.get("issues"))
        elif status_text != "PASS":
            section.flag("INVALID_EVIDENCE", "RELEASE_CHECK_STATUS", f"{cid} unexpected status {status_text!r}")
    missing_checks = [cid for cid in required_checks if cid not in checks]
    if missing_checks:
        section.flag("INVALID_EVIDENCE", "RELEASE_CHECKS_MISSING", f"missing release checks: {', '.join(missing_checks)}", missing=missing_checks)
    signature = audit.get("signature") if isinstance(audit.get("signature"), dict) else {}
    r03 = checks.get("R03")
    r03_diagnostic = (r03 is not None and r03.get("status") == "DIAGNOSTIC") or audit.get("diagnostic_only") is True
    if r03_diagnostic:
        if run_meta.get("mode") == "Release":
            section.flag("BLOCKED_ENV", "RELEASE_SIGNATURE_UNAVAILABLE", "Release 模式缺少可验证签名材料，仅诊断，不能签收", reason=signature.get("reason"))
        else:
            section.warn("RELEASE_SIGNATURE_DIAGNOSTIC", "非 Release 或缺少签名材料，发布审计仅诊断", reason=signature.get("reason"))
    if audit_status == "PASS" and signature.get("verified") is not True:
        section.flag("INVALID_EVIDENCE", "RELEASE_SIGNATURE_STATE", "audit PASS without verified signature")
    if audit_status == "DIAGNOSTIC" and run_meta.get("mode") == "Release":
        section.flag("BLOCKED_ENV", "RELEASE_DIAGNOSTIC_ONLY", "Release 模式审计结果为仅诊断")
    section.data = {
        "status": section.status,
        "duration_s": section.duration_s,
        "exit_code": int(stage.get("exit_code", 0) or 0),
        "report_path": str(report_path),
        "audit_status": audit_status,
        "diagnostic_only": bool(audit.get("diagnostic_only")),
        "release_eligible": bool(audit.get("release_eligible")),
        "apk": apk_info,
        "signature": signature,
        "binding_digest": expected_digest,
        "checks": {
            cid: {
                "id": cid,
                "title": check.get("title", ""),
                "status": check.get("status", ""),
                "passed": bool(check.get("passed")),
                "status_details": check.get("details"),
                "issues": check.get("issues", []),
                "diagnostics": check.get("diagnostics", []),
            }
            for cid, check in checks.items()
        },
        "inventory": audit.get("inventory", {}),
        "baseline": audit.get("baseline", {}),
        "toolchain": audit.get("toolchain", {}),
        "warnings": audit.get("warnings", []) if isinstance(audit.get("warnings"), list) else [],
    }
    return section


# ---------------------------------------------------------------------------
# Gate criteria, coverage and acceptance report
# ---------------------------------------------------------------------------
def _collect_assertion_sources(l1: Section, l2: Section) -> dict[str, list[dict[str, Any]]]:
    sources: dict[str, list[dict[str, Any]]] = {}
    for sid, story in (l1.data.get("stories") or {}).items():
        for aid in story.get("assertions", []):
            sources.setdefault(aid, []).append({"scenario": sid, "layer": "L1", "status": story["status"], "passed": story["status"] == "PASS"})
    for sid, scenario in (l2.data.get("scenarios") or {}).items():
        check_map = {check["id"]: check for check in scenario.get("checks", [])}
        for aid in scenario.get("assertions", []):
            check = check_map.get(aid)
            passed = scenario["status"] == "PASS" and bool(check and check.get("ok"))
            sources.setdefault(aid, []).append({"scenario": sid, "layer": "L2", "status": scenario["status"], "passed": passed})
    return sources


def evaluate_gates(
    manifest: dict[str, Any],
    run_meta: dict[str, Any],
    l0: Section,
    l1: Section,
    l2: Section,
    release: Section,
    release_eligible: bool,
) -> dict[str, Any]:
    gates_data = l0.data.get("gates", {})
    stories = l1.data.get("stories", {})
    scenarios = l2.data.get("scenarios", {})
    release_checks = release.data.get("checks", {})
    assertion_sources = _collect_assertion_sources(l1, l2)
    mode = str(run_meta.get("mode", ""))
    results: dict[str, Any] = {}
    for gate_id, criteria in (manifest.get("gate_criteria") or {}).items():
        missing: list[str] = []
        failed: list[str] = []
        for auto_gate in criteria.get("auto_gates", []):
            entry = gates_data.get(auto_gate)
            if not entry:
                missing.append(f"gate:{auto_gate}")
            elif not entry.get("passed"):
                failed.append(f"gate:{auto_gate}")
        for sid in criteria.get("stories", []):
            entry = stories.get(sid)
            if not entry:
                missing.append(f"story:{sid}")
            elif entry.get("status") != "PASS":
                failed.append(f"story:{sid}")
        for sid in criteria.get("device_scenarios", []):
            entry = scenarios.get(sid)
            if not entry:
                missing.append(f"device:{sid}")
            elif entry.get("status") != "PASS":
                failed.append(f"device:{sid}")
        for cid in criteria.get("release_checks", []):
            entry = release_checks.get(cid)
            if not entry:
                missing.append(f"release:{cid}")
            elif entry.get("status") != "PASS":
                failed.append(f"release:{cid}")
        for aid in criteria.get("assertions", []):
            sources = assertion_sources.get(aid, [])
            if not sources:
                missing.append(f"assertion:{aid}")
            elif not any(source.get("passed") for source in sources):
                failed.append(f"assertion:{aid}")
        if criteria.get("require_release_eligibility") and not release_eligible:
            failed.append("release_eligible")
        status = "PASS" if not missing and not failed else "FAIL"
        signable = mode == "Release" and status == "PASS" and release_eligible
        if mode == "Diagnostic":
            status = "NOT_EVALUATED"
            signable = False
        results[gate_id] = {
            "id": gate_id,
            "title": criteria.get("title", ""),
            "status": status,
            "passed": status == "PASS",
            "signable": signable,
            "missing": missing,
            "failed": failed,
            "criteria": {
                "auto_gates": list(criteria.get("auto_gates", [])),
                "stories": list(criteria.get("stories", [])),
                "device_scenarios": list(criteria.get("device_scenarios", [])),
                "release_checks": list(criteria.get("release_checks", [])),
                "assertions": list(criteria.get("assertions", [])),
                "require_release_eligibility": bool(criteria.get("require_release_eligibility", False)),
            },
        }
    return results


def build_coverage(
    manifest: dict[str, Any],
    run_meta: dict[str, Any],
    l0: Section,
    l1: Section,
    l2: Section,
    release: Section,
    gate_results: dict[str, Any],
    generated_at: str,
) -> dict[str, Any]:
    assertion_sources = _collect_assertion_sources(l1, l2)
    requirements: dict[str, Any] = {}
    for group, ids in (manifest.get("requirements") or {}).items():
        for aid in ids:
            sources = assertion_sources.get(aid, [])
            covered_by = [source["scenario"] for source in sources]
            if not sources:
                status = "MISSING"
                passed = False
            elif all(source["passed"] for source in sources):
                status = "PASS"
                passed = True
            else:
                status = "FAIL"
                passed = False
            requirements[aid] = {
                "group": group,
                "covered_by": covered_by,
                "sources": sources,
                "status": status,
                "passed": passed,
            }
    l0_gates = l0.data.get("gates", {})
    g27 = l0_gates.get("G27", {})
    g28 = l0_gates.get("G28", {})
    g29 = l0_gates.get("G29", {})
    l2_scenarios = l2.data.get("scenarios", {})
    return {
        "schema_version": 1,
        "kind": "v2-acceptance-coverage",
        "generated_at": generated_at,
        "commit": run_meta.get("commit", ""),
        "mode": run_meta.get("mode", ""),
        "diagnostic": run_meta.get("mode") == "Diagnostic",
        "requirements": requirements,
        "counts": {
            "W": {"required": len((manifest.get("requirements") or {}).get("W", [])), "passed": sum(1 for aid in (manifest.get("requirements") or {}).get("W", []) if requirements.get(aid, {}).get("passed"))},
            "M": {"required": len((manifest.get("requirements") or {}).get("M", [])), "passed": sum(1 for aid in (manifest.get("requirements") or {}).get("M", []) if requirements.get(aid, {}).get("passed"))},
            "F": {"required": len((manifest.get("requirements") or {}).get("F", [])), "passed": sum(1 for aid in (manifest.get("requirements") or {}).get("F", []) if requirements.get(aid, {}).get("passed"))},
        },
        "gates": {
            gate_id: {"status": entry["status"], "signable": entry["signable"], "missing": entry["missing"], "failed": entry["failed"]}
            for gate_id, entry in gate_results.items()
        },
        "g27": g27.get("metrics"),
        "g28": g28.get("metrics"),
        "g29": {"status": g29.get("status"), "passed": g29.get("passed"), "threshold_summary": g29.get("threshold_summary")},
        "device": {
            "mode": l2.data.get("mode"),
            "identity": l2.data.get("device_identity"),
            "d04": l2.data.get("d04"),
            "scenarios": {
                sid: {
                    "status": entry.get("status"),
                    "mode": entry.get("mode"),
                    "duration_s": entry.get("duration_s"),
                    "passed": entry.get("passed"),
                    "failed": entry.get("failed"),
                    "skipped": entry.get("skipped"),
                    "assertions": entry.get("assertions"),
                    "checks": entry.get("checks"),
                }
                for sid, entry in l2_scenarios.items()
            },
        },
        "release": {
            "audit_status": release.data.get("audit_status"),
            "diagnostic_only": release.data.get("diagnostic_only"),
            "apk": release.data.get("apk"),
            "signature": release.data.get("signature"),
            "binding_digest": release.data.get("binding_digest"),
            "checks": {cid: {"status": check.get("status"), "passed": check.get("passed")} for cid, check in (release.data.get("checks") or {}).items()},
        },
        "thresholds": manifest.get("thresholds", {}),
    }


def build_acceptance(
    manifest: dict[str, Any],
    workspace: Path,
    run_meta: dict[str, Any],
    now_ts: float | None = None,
    generated_at: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    now_ts = time.time() if now_ts is None else float(now_ts)
    generated_at = generated_at or datetime.fromtimestamp(now_ts, timezone.utc).isoformat()
    started_ts = parse_iso(run_meta.get("started_at"))
    mode = str(run_meta.get("mode", ""))
    commit = str(run_meta.get("commit", ""))
    precheck = run_meta.get("precheck") if isinstance(run_meta.get("precheck"), dict) else {}
    l0 = evaluate_l0(manifest, workspace, run_meta, started_ts, now_ts)
    l1 = evaluate_l1(manifest, workspace, run_meta, started_ts, now_ts)
    l2 = evaluate_l2(manifest, workspace, run_meta, started_ts, now_ts)
    release = evaluate_release(manifest, workspace, run_meta, started_ts, now_ts)

    restore_meta = run_meta.get("restore") if isinstance(run_meta.get("restore"), dict) else {}
    l2_restore = l2.data.get("restore_complete")
    restore_complete = bool(restore_meta.get("complete", True)) and (l2_restore is not False)
    if l2.status == "RESTORE_FAILED":
        restore_complete = False
    restore = {
        "complete": restore_complete,
        "l2_restore_complete": l2_restore,
        "pending": restore_meta.get("pending", []),
        "error": restore_meta.get("error", ""),
        "scenarios": {
            sid: entry.get("restore_ok")
            for sid, entry in (l2.data.get("scenarios") or {}).items()
        },
    }
    verdict_statuses: list[str] = []
    if mode != "Diagnostic":
        verdict_statuses.extend([l0.status, l1.status, l2.status, release.status])
    else:
        verdict_statuses.append(l2.status)
    if not restore_complete:
        verdict_statuses.append("RESTORE_FAILED")
    if precheck.get("ok") is False or run_meta.get("aborted"):
        verdict_statuses.append("BLOCKED_ENV")
    verdict = _max_status(verdict_statuses)
    if precheck.get("ok") is False or run_meta.get("aborted"):
        # Preconditions failed before any candidate stage could produce valid evidence.
        if verdict != "RESTORE_FAILED":
            verdict = "BLOCKED_ENV"
    exit_code = VERDICT_EXIT[verdict]

    release_audit_ok = (
        release.data.get("audit_status") == "PASS"
        and isinstance(release.data.get("signature"), dict)
        and release.data["signature"].get("verified") is True
    )
    all_mandatory_pass = (
        l0.status == "PASS"
        and l1.status == "PASS"
        and l2.status == "PASS"
        and release.status == "PASS"
        and l0.data.get("counts", {}).get("passed", 0) == len(manifest.get("required", {}).get("gates", []))
        and l1.data.get("counts", {}).get("passed", 0) == len(manifest.get("required", {}).get("stories", []))
        and l2.data.get("counts", {}).get("passed", 0) == len(manifest.get("required", {}).get("device_scenarios", []))
        and all(entry.get("status") == "PASS" for entry in (release.data.get("checks") or {}).values())
    )
    release_eligible = (
        mode == "Release"
        and verdict == "PASS"
        and restore_complete
        and release_audit_ok
        and all_mandatory_pass
    )
    gate_results = evaluate_gates(manifest, run_meta, l0, l1, l2, release, release_eligible)
    coverage = build_coverage(manifest, run_meta, l0, l1, l2, release, gate_results, generated_at)

    warnings: list[Any] = []
    for section in (l0, l1, l2, release):
        warnings.extend(section.warnings)
    if isinstance(run_meta.get("warnings"), list):
        warnings.extend(run_meta["warnings"])
    issues: list[dict[str, Any]] = []
    for section in (l0, l1, l2, release):
        issues.extend(copy.deepcopy(section.issues))
    if precheck.get("ok") is False:
        for blocker in precheck.get("blockers", []):
            issues.append({"level": "BLOCKED_ENV", "code": "PRECHECK_BLOCKED", "message": str(blocker)})

    counts = {
        "gates": l0.data.get("counts", {"required": 31, "present": 0, "passed": 0, "failed": 0, "missing": 31}),
        "stories": l1.data.get("counts", {"required": 6, "present": 0, "passed": 0, "failed": 0, "missing": 6}),
        "device_scenarios": l2.data.get("counts", {"required": 6, "present": 0, "passed": 0, "failed": 0, "missing": 6}),
        "release_checks": {
            "required": len(manifest.get("required", {}).get("release_checks", [])),
            "present": len(release.data.get("checks") or {}),
            "passed": sum(1 for check in (release.data.get("checks") or {}).values() if check.get("status") == "PASS"),
            "failed": sum(1 for check in (release.data.get("checks") or {}).values() if check.get("status") != "PASS"),
            "missing": max(0, len(manifest.get("required", {}).get("release_checks", [])) - len(release.data.get("checks") or {})),
        },
        "requirements": coverage["counts"],
    }
    total_duration = 0.0
    if started_ts is not None:
        total_duration = max(0.0, round(now_ts - started_ts, 2))
    acceptance = {
        "schema_version": 1,
        "kind": "v2-acceptance-report",
        "generated_at": generated_at,
        "run_id": run_meta.get("run_id", workspace.name),
        "mode": mode,
        "diagnostic": mode == "Diagnostic",
        "diagnostic_scenarios": run_meta.get("diagnostic_scenarios", []),
        "commit": commit,
        "short_commit": commit[:8],
        "branch": run_meta.get("branch", ""),
        "started_at": run_meta.get("started_at"),
        "completed_at": run_meta.get("completed_at"),
        "verdict": verdict,
        "exit_code": exit_code,
        "release_eligible": release_eligible,
        "release_eligibility_reasons": [
            reason
            for reason, ok in (
                ("mode is not Release", mode == "Release"),
                ("overall verdict is not PASS", verdict == "PASS"),
                ("restore incomplete", restore_complete),
                ("release audit not PASS with verified signature", release_audit_ok),
                ("mandatory acceptance set incomplete", all_mandatory_pass),
            )
            if not ok
        ],
        "gates": gate_results,
        "sections": {
            "l0": l0.data,
            "l1": l1.data,
            "l2": l2.data,
            "release": release.data,
        },
        "counts": counts,
        "duration_s": {
            "total": total_duration,
            "l0": l0.duration_s,
            "l1": l1.duration_s,
            "l2": l2.duration_s,
            "release": release.duration_s,
        },
        "metrics": {
            "g27": (l0.data.get("gates", {}).get("G27") or {}).get("metrics"),
            "g28": (l0.data.get("gates", {}).get("G28") or {}).get("metrics"),
            "g29": {
                "status": (l0.data.get("gates", {}).get("G29") or {}).get("status"),
                "threshold_summary": (l0.data.get("gates", {}).get("G29") or {}).get("threshold_summary"),
            },
            "device_identity": l2.data.get("device_identity"),
            "d04": l2.data.get("d04"),
            "thresholds": manifest.get("thresholds", {}),
        },
        "release": {
            "audit_status": release.data.get("audit_status"),
            "diagnostic_only": release.data.get("diagnostic_only"),
            "release_eligible": release.data.get("release_eligible"),
            "apk": release.data.get("apk"),
            "signature": release.data.get("signature"),
            "binding_digest": release.data.get("binding_digest"),
            "checks": release.data.get("checks"),
            "toolchain": release.data.get("toolchain"),
            "baseline": release.data.get("baseline"),
        },
        "restore": restore,
        "precheck": precheck,
        "warnings": warnings,
        "issues": issues,
        "evidence": {
            "workspace": str(workspace),
            "l0_reports": (l0.data.get("parts") or []),
            "l1_report": l1.data.get("report_path"),
            "l2_report": l2.data.get("report_path"),
            "release_report": release.data.get("report_path"),
            "release_apk": (release.data.get("apk") or {}).get("path"),
        },
        "integrity": {},
    }
    return acceptance, coverage


def _md_cell(value: Any) -> str:
    if value is None:
        return "—"
    text = str(value).replace("|", "\\|").replace("\r", " ").replace("\n", " ")
    return text if text else "—"


def render_markdown(acceptance: dict[str, Any], coverage: dict[str, Any]) -> str:
    lines: list[str] = []
    add = lines.append
    add("# V2 统一无人值守功能验收报告")
    add("")
    add(f"- 生成时间：{acceptance['generated_at']}")
    add(f"- 运行 ID：{acceptance['run_id']}｜模式：{acceptance['mode']}｜分支：{acceptance['branch']}")
    add(f"- 候选提交：`{acceptance['commit']}`")
    add(f"- 结论：**{acceptance['verdict']}**（退出码 {acceptance['exit_code']}）｜release_eligible={str(acceptance['release_eligible']).lower()}")
    if acceptance.get("release_eligibility_reasons"):
        add(f"- 不可放行原因：{'；'.join(acceptance['release_eligibility_reasons'])}")
    if acceptance.get("diagnostic"):
        add(f"- 诊断场景：{', '.join(acceptance.get('diagnostic_scenarios') or [])}（仅聚焦诊断，不签收）")
    add(f"- 运行隔离根：`{acceptance['evidence']['workspace']}`")
    add(f"- 总耗时：{acceptance['duration_s']['total']} s（L0 {acceptance['duration_s']['l0']} s｜L1 {acceptance['duration_s']['l1']} s｜L2 {acceptance['duration_s']['l2']} s｜R {acceptance['duration_s']['release']} s）")
    add("")
    add("## 三 Gate 判定")
    add("")
    add("| Gate | 名称 | 判定 | 可签收 | 缺失项 | 失败项 |")
    add("| --- | --- | --- | --- | --- | --- |")
    for gate_id, gate in acceptance["gates"].items():
        add(
            f"| {gate_id} | {_md_cell(gate['title'])} | {gate['status']} | {str(gate['signable']).lower()} | "
            f"{_md_cell(', '.join(gate['missing']) or '—')} | {_md_cell(', '.join(gate['failed']) or '—')} |"
        )
    add("")
    add("## 强制项数量")
    add("")
    add("| 类别 | 必需 | 已产出 | 通过 | 失败 | 缺失 |")
    add("| --- | --- | --- | --- | --- | --- |")
    for key, label in (("gates", "L0 G01–G31"), ("stories", "L1 S01–S06"), ("device_scenarios", "L2 D01–D06"), ("release_checks", "R01–R03")):
        item = acceptance["counts"][key]
        add(f"| {label} | {item.get('required', 0)} | {item.get('present', 0)} | {item.get('passed', 0)} | {item.get('failed', 0)} | {item.get('missing', 0)} |")
    req_counts = acceptance["counts"]["requirements"]
    add(f"| W/M/F 映射 | {sum(v['required'] for v in req_counts.values())} | — | {sum(v['passed'] for v in req_counts.values())} | — | — |")
    add("")
    add("## L0 自动化门禁")
    add("")
    add("| Gate | 状态 | 通过/总数 | 跳过 | 耗时(s) | 阈值与实测 |")
    add("| --- | --- | --- | --- | --- | --- |")
    for gate_id in sorted((acceptance["sections"]["l0"].get("gates") or {}).keys()):
        gate = acceptance["sections"]["l0"]["gates"][gate_id]
        add(
            f"| {gate_id} | {gate['status']} | {gate['passed_count']}/{gate['total']} | {gate['skipped_count']} | "
            f"{gate['duration_s']} | {_md_cell(gate.get('threshold_summary') or '—')} |"
        )
    metrics = acceptance["metrics"]
    if metrics.get("g27"):
        m = metrics["g27"]
        add(f"\n- G27：runners={m.get('runners')}，member={m.get('member_runs')}，lightweight={m.get('lightweight_runs')}，elapsed={m.get('elapsed_s')} s")
    if metrics.get("g28"):
        m = metrics["g28"]
        add(f"- G28：p95={m.get('p95_ms')} ms（阈值 < {((m.get('thresholds') or {}).get('p95_ms_max'))} ms），SQLite 原生峰值={m.get('native_peak_mb')} MB（阈值 < {((m.get('thresholds') or {}).get('sqlite_native_peak_mb_max'))} MB）")
    add("")
    add("## L1 SIM-PC 故事")
    add("")
    add("| 故事 | 状态 | 通过 | 失败 | 跳过 | 耗时(s) | 断言 |")
    add("| --- | --- | --- | --- | --- | --- | --- |")
    for sid, story in sorted((acceptance["sections"]["l1"].get("stories") or {}).items()):
        add(f"| {sid} | {story['status']} | {story['passed']} | {story['failed']} | {story['skipped']} | {story['duration_s']} | {_md_cell(', '.join(story['assertions']) or '—')} |")
    add("")
    add("## L2 SIM-DEVICE 真机场景")
    add("")
    identity = (acceptance["metrics"].get("device_identity") or {}).get("devices") or []
    if identity:
        add("| 角色 | 序列号 | 型号 | Android | SDK |")
        add("| --- | --- | --- | --- | --- |")
        for device in identity:
            add(f"| {device.get('role')} | {device.get('serial')} | {_md_cell(device.get('model'))} | {device.get('android_release')} | {device.get('sdk')} |")
        add("")
    add("| 场景 | 模式 | 状态 | 通过 | 失败 | 跳过 | 耗时(s) | 断言 |")
    add("| --- | --- | --- | --- | --- | --- | --- | --- |")
    for sid, scenario in sorted((acceptance["sections"]["l2"].get("scenarios") or {}).items()):
        add(
            f"| {sid} | {scenario.get('mode')} | {scenario['status']} | {scenario['passed']} | {scenario['failed']} | "
            f"{scenario['skipped']} | {scenario['duration_s']} | {_md_cell(', '.join(scenario['assertions']) or '—')} |"
        )
    d04 = metrics.get("d04")
    if d04 and isinstance(d04.get("devices"), dict):
        add("")
        add("### D04 锁屏覆盖（双机独立分母）")
        add("")
        add("| 角色 | 状态 | 期望时长(s) | 窗口(s) | 采样 | 5s 窗 | 注入 | 最长缺失(s) |")
        add("| --- | --- | --- | --- | --- | --- | --- | --- |")
        for role in ("A", "B"):
            item = d04["devices"].get(role) or {}
            cov = item.get("coverage") or {}
            samples = cov.get("samples") or {}
            windows = cov.get("windows") or {}
            injection = cov.get("injection") or {}
            window = cov.get("window") or {}
            add(
                f"| {role} | {'PASS' if item.get('pass') else 'FAIL'} | {window.get('expected_duration_s')} | "
                f"{item.get('window_s')} | {samples.get('valid')}/{samples.get('expected')} ({samples.get('ratio')}) | "
                f"{windows.get('valid')}/{windows.get('expected')} ({windows.get('ratio')}) | "
                f"{injection.get('count')}/{injection.get('expected')} ({injection.get('ratio')}) | {cov.get('max_gap_s')} |"
            )
    add("")
    add("## R Release APK 审计")
    add("")
    rel = acceptance["sections"]["release"]
    if rel.get("build_failed"):
        add("- 正式构建失败，未产出可审计 APK。")
    elif rel.get("checks"):
        add("| 检查 | 状态 | 问题数 |")
        add("| --- | --- | --- |")
        for cid, check in sorted(rel["checks"].items()):
            add(f"| {cid} | {check.get('status')} | {len(check.get('issues') or [])} |")
        apk = rel.get("apk") or {}
        add("")
        add(f"- APK：`{apk.get('path')}`")
        add(f"- applicationId={apk.get('application_id')}，versionCode={apk.get('version_code')}，versionName={apk.get('version_name')}")
        add(f"- APK SHA-256：`{apk.get('sha256')}`")
        sig = rel.get("signature") or {}
        add(f"- 签名验证：verified={str(sig.get('verified')).lower()}，reason={sig.get('reason') or '—'}，证书={', '.join(sig.get('certificates_sha256') or []) or '—'}")
        add(f"- 绑定摘要：`{rel.get('binding_digest')}`")
        add(f"- 审计状态：{rel.get('audit_status')}（diagnostic_only={str(rel.get('diagnostic_only')).lower()}）")
    else:
        add("- 未执行或缺少审计报告。")
    add("")
    add("## 恢复与告警")
    add("")
    restore = acceptance.get("restore") or {}
    add(f"- 设备恢复：complete={str(restore.get('complete')).lower()}，pending={restore.get('pending') or []}")
    if acceptance.get("warnings"):
        add(f"- 告警（{len(acceptance['warnings'])} 项）：")
        for warning in acceptance["warnings"][:30]:
            add(f"  - {warning.get('code', 'WARNING') if isinstance(warning, dict) else warning}")
    else:
        add("- 告警：无")
    if acceptance.get("issues"):
        add(f"- 阻断/问题（{len(acceptance['issues'])} 项）：")
        for issue in acceptance["issues"][:50]:
            add(f"  - [{issue.get('level')}] {issue.get('code')}：{_md_cell(issue.get('message'))}")
    else:
        add("- 阻断/问题：无")
    add("")
    add("## 证据与完整性")
    add("")
    add(f"- 证据根：`{acceptance['evidence']['workspace']}`")
    add(f"- 报告摘要：`{acceptance['integrity'].get('report_digest', '')}`")
    add(f"- 证据清单：`reports/evidence.sha256`（{acceptance['integrity'].get('evidence_files', 0)} 个文件）")
    add("- 报告文件：`reports/acceptance.md`、`acceptance.json`、`coverage.json`、`release-audit.json`、`evidence.sha256`")
    add("")
    return "\n".join(lines)


def _is_clone_source_path(rel_parts: tuple[str, ...]) -> bool:
    if not rel_parts:
        return False
    if rel_parts[0] == "candidate":
        return True
    if len(rel_parts) >= 2 and rel_parts[0] == "release" and rel_parts[1] == "src":
        return True
    if len(rel_parts) >= 3 and rel_parts[0] in ("l1", "l2") and rel_parts[2] == "src":
        return True
    return False


def _collect_evidence_files(workspace: Path) -> list[Path]:
    files: list[Path] = []
    for path in workspace.rglob("*"):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(workspace).parts
        if rel_parts and rel_parts[0] == "reports":
            if len(rel_parts) == 2 and rel_parts[1] in ("coverage.json", "release-audit.json"):
                files.append(path)
            continue
        if _is_clone_source_path(rel_parts):
            continue
        if path.name.endswith(".tmp"):
            continue
        files.append(path)
    files.sort(key=lambda item: item.relative_to(workspace).as_posix())
    return files


def write_reports(
    workspace_path: str | Path,
    manifest_path: str | Path,
    now_ts: float | None = None,
    generated_at: str | None = None,
) -> tuple[dict[str, Any], int]:
    workspace = Path(workspace_path).resolve()
    manifest = load_json(manifest_path)
    run_path = workspace / "run.json"
    if not run_path.is_file():
        raise ValueError(f"run.json missing: {run_path}")
    run_meta = load_json(run_path)
    if not isinstance(run_meta, dict):
        raise ValueError("run.json must be an object")
    now_ts = time.time() if now_ts is None else float(now_ts)
    generated_at = generated_at or datetime.fromtimestamp(now_ts, timezone.utc).isoformat()
    acceptance, coverage = build_acceptance(manifest, workspace, run_meta, now_ts, generated_at)
    reports_dir = workspace / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)
    coverage_path = reports_dir / "coverage.json"
    write_json(coverage_path, coverage)
    audit_src = workspace / "release" / "release-audit.json"
    audit_dst = reports_dir / "release-audit.json"
    if audit_src.is_file():
        shutil.copyfile(audit_src, audit_dst)
    else:
        write_json(
            audit_dst,
            {
                "schema_version": 1,
                "kind": "release-audit-missing",
                "generated_at": generated_at,
                "status": "NOT_RUN",
                "diagnostic_only": True,
                "release_eligible": False,
                "checks": [],
                "issues": [{"code": "RELEASE_AUDIT_MISSING", "message": "release/release-audit.json was not produced"}],
            },
        )
    evidence_lines: list[str] = []
    evidence_files = _collect_evidence_files(workspace)
    for path in evidence_files:
        rel = path.relative_to(workspace).as_posix()
        evidence_lines.append(f"{sha256_file(path)}  {rel}")
    evidence_path = reports_dir / "evidence.sha256"
    evidence_text = "\n".join(evidence_lines) + ("\n" if evidence_lines else "")
    evidence_path.write_text(evidence_text, encoding="utf8")
    digest = hashlib.sha256(
        evidence_path.read_bytes() + coverage_path.read_bytes() + audit_dst.read_bytes()
    ).hexdigest()
    acceptance["integrity"] = {
        "evidence_manifest": "reports/evidence.sha256",
        "evidence_files": len(evidence_files),
        "evidence_sha256": sha256_file(evidence_path),
        "report_digest": digest,
        "hash_algorithm": "sha256",
    }
    acceptance_path = reports_dir / "acceptance.json"
    acceptance_md_path = reports_dir / "acceptance.md"
    write_json(acceptance_path, acceptance)
    acceptance_md_path.write_text(render_markdown(acceptance, coverage), encoding="utf8")
    return acceptance, acceptance["exit_code"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Aggregate SIM-GATE acceptance reports and verdict")
    parser.add_argument("--workspace", required=True, help="SIM-GATE runtime workspace")
    parser.add_argument("--manifest", default=str(Path(__file__).with_name("manifest.json")), help="Acceptance manifest JSON")
    args = parser.parse_args(argv)
    try:
        acceptance, exit_code = write_reports(args.workspace, args.manifest)
    except (OSError, ValueError) as exc:
        print(f"report: {exc}", file=sys.stderr)
        return 3
    print(
        json.dumps(
            {
                "verdict": acceptance["verdict"],
                "exit_code": exit_code,
                "release_eligible": acceptance["release_eligible"],
                "gates": {gate_id: gate["status"] for gate_id, gate in acceptance["gates"].items()},
                "counts": acceptance["counts"],
            },
            ensure_ascii=False,
        )
    )
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
