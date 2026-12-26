"""Staged V2 formal acceptance: per-item stages, immutable evidence packages,
same-batch aggregation, pause/resume, per-device locks and probes.

This module implements docs/testing/v2-staged-acceptance-plan.md. It never
replaces or rewrites historical run directories or reports; legacy run
directories are parsed read-only by ``legacy_readonly_status``.

A formal batch fixes the candidate commit, tool/manifest identity, build
binding, device identities and pre-declared item plan. Every formally required
item (G01-G31, S01-S06, D01-D06, R01-R03) is executed, validated and archived
independently. A failed or invalid item may be retested inside the same batch;
all historical attempts are retained and exactly one adopted attempt per item
is allowed. Only a complete, fully valid, restore-complete batch of mode
Release can set release_eligible=true.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    import report as legacy_report
    import release_audit
except ImportError:  # pragma: no cover - direct script execution always has them beside us
    legacy_report = None  # type: ignore[assignment]
    release_audit = None  # type: ignore[assignment]

TOOL_VERSION = "v2-staged-acceptance-r1"
CONTRACT_VERSION = 3
BATCH_KIND = "v2-staged-acceptance-batch"
STAGE_KIND = "v2-staged-acceptance-stage"
REPORT_KIND = "v2-staged-acceptance-report"
PROBE_KIND = "v2-staged-acceptance-probe"
DEVICE_FAST_KIND = "v2-device-fast-diagnostic"
DEVICE_FAST_ITEMS = ("D01", "D02", "D03", "D04", "D05", "D06")
LIFECYCLE_STATES = ("COMPLETED", "INTERRUPTED", "FAILED")
EXECUTION_MODES = ("dual_online", "staged_single")
_DEFAULT_FORBIDDEN_SECRET_FIELDS = (
    "run_token", "runToken", "admin_password", "adminPassword",
    "pin", "code", "takeover_code", "app_secret_key",
)

VERDICT_EXIT = {
    "PASS": 0,
    "NEEDS_FIX": 1,
    "BLOCKED_ENV": 2,
    "IN_PROGRESS": 2,
    "INVALID_EVIDENCE": 3,
    "RESTORE_FAILED": 4,
}
EXIT_VERDICT = {0: "PASS", 1: "NEEDS_FIX", 2: "BLOCKED_ENV", 3: "INVALID_EVIDENCE", 4: "RESTORE_FAILED"}
_SEVERITY = {
    "PASS": 0,
    "NEEDS_FIX": 1,
    "BLOCKED_ENV": 2,
    "IN_PROGRESS": 2,
    "INVALID_EVIDENCE": 3,
    "RESTORE_FAILED": 4,
}
_ITEM_RE = re.compile(r"^(G\d{2}|S\d{2}|D\d{2}|R\d{2})$")
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_FRESH_TOLERANCE_S = 60.0
_FUTURE_TOLERANCE_S = 300.0


class StagedError(RuntimeError):
    """A lifecycle precondition or integrity error prevented an operation."""


class DeviceLockError(StagedError):
    """A device is locked by another stage or batch."""


class PendingRestoreError(StagedError):
    """A device has an incomplete restoration and cannot be used."""


# ---------------------------------------------------------------------------
# Small utilities
# ---------------------------------------------------------------------------
def now_iso(ts: float | None = None) -> str:
    value = datetime.fromtimestamp(time.time() if ts is None else float(ts), timezone.utc)
    return value.isoformat()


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
    text = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
    tmp = target.with_name(target.name + ".tmp-" + uuid.uuid4().hex)
    tmp.write_text(text, encoding="utf8")
    tmp.replace(target)


def _write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp-" + uuid.uuid4().hex)
    tmp.write_text(text, encoding="utf8")
    tmp.replace(path)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def canonical_digest(value: Any) -> str:
    payload = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf8")
    return hashlib.sha256(payload).hexdigest()


def _resolve_within(path: Path, roots: list[Path]) -> Path:
    resolved = path.resolve()
    for root in roots:
        try:
            resolved.relative_to(root.resolve())
            return resolved
        except ValueError:
            continue
    raise StagedError(f"path escapes allowed roots: {path}")


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (OSError, ValueError):
        return False


def _safe_rel(rel: str) -> Path:
    candidate = Path(rel)
    if candidate.is_absolute() or any(part == ".." for part in candidate.parts):
        raise StagedError(f"unsafe relative path: {rel}")
    return candidate


def _load_manifest(manifest_path: str | Path) -> tuple[dict[str, Any], str]:
    path = Path(manifest_path)
    if not path.is_file():
        raise StagedError(f"manifest not found: {path}")
    manifest = load_json(path)
    if not isinstance(manifest, dict) or "staged_acceptance" not in manifest:
        raise StagedError("manifest is missing staged_acceptance configuration")
    return manifest, sha256_file(path)


def required_items(manifest: dict[str, Any]) -> list[str]:
    required = manifest.get("required", {})
    items = list(required.get("gates", []))
    items += list(required.get("stories", []))
    items += list(required.get("device_scenarios", []))
    items += list(required.get("release_checks", []))
    staged_items = (manifest.get("staged_acceptance") or {}).get("items")
    if isinstance(staged_items, dict):
        staged_flat = []
        for key in ("gates", "stories", "device_scenarios", "release_checks"):
            staged_flat.extend(staged_items.get(key, []))
        if set(staged_flat) != set(items):
            raise StagedError("staged_acceptance.items disagrees with required item sets")
    return items


def item_layer(item: str) -> str:
    if not _ITEM_RE.match(item):
        raise StagedError(f"invalid item id: {item}")
    prefix = item[0]
    return {"G": "gate", "S": "story", "D": "device", "R": "release"}[prefix]


def item_expected_assertions(manifest: dict[str, Any], item: str) -> list[str]:
    layer = item_layer(item)
    if layer in ("story", "device"):
        return list((manifest.get("assertions") or {}).get(item, []))
    return []


class Issues:
    def __init__(self) -> None:
        self.items: list[dict[str, Any]] = []

    def add(self, level: str, code: str, message: str, **extra: Any) -> None:
        self.items.append({"level": level, "code": code, "message": message, **extra})

    def has_level(self, *levels: str) -> bool:
        return any(issue["level"] in levels for issue in self.items)

    @property
    def status(self) -> str:
        if not self.items:
            return "PASS"
        return max((issue["level"] for issue in self.items), key=lambda value: _SEVERITY.get(value, 3))

    def to_list(self) -> list[dict[str, Any]]:
        return [dict(issue) for issue in self.items]


def _max_status(statuses: list[str]) -> str:
    if not statuses:
        return "PASS"
    return max(statuses, key=lambda value: _SEVERITY.get(value, 3))


# ---------------------------------------------------------------------------
# Batch lifecycle
# ---------------------------------------------------------------------------
def _batch_dir(batch_dir: str | Path) -> Path:
    return Path(batch_dir).resolve()


def _batch_json(batch_dir: str | Path) -> Path:
    return _batch_dir(batch_dir) / "batch.json"


def _append_event(batch_dir: str | Path, event: dict[str, Any]) -> None:
    path = _batch_dir(batch_dir) / "events.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf8") as handle:
        handle.write(json.dumps(event, ensure_ascii=False, sort_keys=True) + "\n")


def _load_batch(batch_dir: str | Path) -> dict[str, Any]:
    path = _batch_json(batch_dir)
    if not path.is_file():
        raise StagedError(f"batch.json missing: {path}")
    batch = load_json(path)
    if not isinstance(batch, dict) or batch.get("kind") != BATCH_KIND:
        raise StagedError(f"not a staged acceptance batch: {path}")
    return batch


def _save_batch(batch_dir: str | Path, batch: dict[str, Any], now_ts: float | None = None) -> None:
    batch["updated_at"] = now_iso(now_ts)
    write_json(_batch_json(batch_dir), batch)


def _resolve_execution_profile(manifest: dict[str, Any], execution_mode: str) -> dict[str, Any]:
    profiles = (manifest.get("staged_acceptance") or {}).get("execution_profiles") or {}
    if not isinstance(execution_mode, str) or execution_mode not in EXECUTION_MODES:
        raise StagedError(f"unsupported execution_mode: {execution_mode!r}")
    raw = profiles.get(execution_mode)
    if not isinstance(raw, dict):
        if execution_mode == "dual_online":
            raw = {
                "contract_version": CONTRACT_VERSION,
                "execution_mode": "dual_online",
                "probe_mode": "dual_online",
                "d02_mode": "dual_direct",
                "d04_mode": "staged_serial",
                "real_devices_only": True,
                "allow_non_real": False,
            }
        else:
            raw = {
                "contract_version": CONTRACT_VERSION,
                "execution_mode": "staged_single",
                "probe_mode": "staged_business",
                "d02_mode": "staged_chain",
                "d04_mode": "staged_serial",
                "real_devices_only": False,
                "allow_non_real": True,
            }
    return {
        "contract_version": int(raw.get("contract_version", CONTRACT_VERSION)),
        "execution_mode": str(raw.get("execution_mode", execution_mode)),
        "probe_mode": str(raw.get("probe_mode", "dual_online" if execution_mode == "dual_online" else "staged_business")),
        "d02_mode": str(raw.get("d02_mode", "dual_direct" if execution_mode == "dual_online" else "staged_chain")),
        "d04_mode": str(raw.get("d04_mode", "staged_serial")),
        "real_devices_only": bool(raw.get("real_devices_only", execution_mode == "dual_online")),
        "allow_non_real": bool(raw.get("allow_non_real", execution_mode != "dual_online")),
    }


def _batch_execution_profile(batch: dict[str, Any], issues: Issues | None = None) -> dict[str, Any]:
    contract_ver = batch.get("contract_version")
    profile = batch.get("execution_profile")
    if isinstance(contract_ver, int) and contract_ver >= CONTRACT_VERSION:
        if not isinstance(profile, dict):
            if issues is not None:
                issues.add(
                    "INVALID_EVIDENCE",
                    "EXECUTION_PROFILE_MISSING",
                    f"contract_version {contract_ver} requires explicit execution_profile; refusing default fallback",
                )
            return {}
        mode = profile.get("execution_mode")
        probe_mode = profile.get("probe_mode")
        d02_mode = profile.get("d02_mode")
        d04_mode = profile.get("d04_mode")
        expected_map = {
            "dual_online": ("dual_online", "dual_direct", "staged_serial"),
            "staged_single": ("staged_business", "staged_chain", "staged_serial"),
        }
        if mode not in expected_map or (probe_mode, d02_mode, d04_mode) != expected_map[mode]:
            if issues is not None:
                issues.add(
                    "INVALID_EVIDENCE",
                    "EXECUTION_PROFILE_INVALID",
                    f"invalid execution_profile combination: {profile!r}",
                )
            return {}
        return dict(profile)
    # Historical pre-v3 batches remain readable with their original staged_single semantics.
    if isinstance(profile, dict) and profile.get("execution_mode") in EXECUTION_MODES:
        return dict(profile)
    return {
        "contract_version": int(contract_ver or 0),
        "execution_mode": "staged_single",
        "probe_mode": "staged_business",
        "d02_mode": "staged_chain",
        "d04_mode": "staged_serial",
        "real_devices_only": False,
        "allow_non_real": True,
    }


def _is_dual_online_batch(batch: dict[str, Any]) -> bool:
    profile = batch.get("execution_profile")
    return isinstance(profile, dict) and profile.get("execution_mode") == "dual_online"


def _has_device_stage_started(batch: dict[str, Any]) -> bool:
    for rec in batch.get("stages", []) or []:
        if not isinstance(rec, dict):
            continue
        if rec.get("layer") == "device" or str(rec.get("item", "")).startswith("D"):
            return True
    return False


def _validate_dual_online_probe_binding(probe: dict[str, Any], commit: str = "") -> None:
    if probe.get("schema_version") != 3:
        raise StagedError("dual_online probe requires schema_version=3")
    if probe.get("probe_mode") != "dual_online":
        raise StagedError(f"expected probe_mode='dual_online', got {probe.get('probe_mode')!r}")
    if commit and probe.get("candidate_commit") and probe.get("candidate_commit") != commit:
        raise StagedError("dual_online probe candidate_commit mismatch")
    caps = probe.get("capabilities")
    real_cap = caps.get("real_device") if isinstance(caps, dict) else None
    if not isinstance(real_cap, dict) or real_cap.get("status") != "PASS":
        raise StagedError("dual_online probe real_device capability did not pass")
    checks = real_cap.get("checks") if isinstance(real_cap.get("checks"), dict) else {}
    real_online = checks.get("real_online") if isinstance(checks.get("real_online"), list) else []
    roles = checks.get("online_roles") if isinstance(checks.get("online_roles"), list) else []
    if len(real_online) < 2 or set(roles) != {"A", "B"}:
        raise StagedError("dual_online probe requires both real devices A and B online")


def _store_probe(
    root: Path,
    source,
    commit: str,
    fixed=None,
    *,
    execution_profile: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if source is None:
        return {"required": True, "status": "MISSING", "capabilities": {}, "path": "", "sha256": "", "probe_mode": ""}
    try:
        doc = load_json(source) if isinstance(source, (str, Path)) else source
    except (OSError, ValueError) as exc:
        raise StagedError(f"unreadable probe: {exc}") from exc
    if not isinstance(doc, dict) or doc.get("kind") != PROBE_KIND:
        raise StagedError("probe document has unexpected kind")
    expected_probe_mode = execution_profile.get("probe_mode") if isinstance(execution_profile, dict) else None
    actual_probe_mode = str(doc.get("probe_mode") or "")
    if expected_probe_mode == "dual_online" and actual_probe_mode != "dual_online":
        raise StagedError(f"dual_online batch requires probe_mode='dual_online', got {actual_probe_mode!r}")
    if expected_probe_mode == "staged_business" and actual_probe_mode == "dual_online":
        raise StagedError("staged_single batch cannot accept a dual_online quick probe")
    if doc.get("status") == "PASS":
        if actual_probe_mode == "dual_online":
            _validate_dual_online_probe_binding(doc, commit)
        else:
            _validate_probe_binding(doc, commit, fixed)
    target = root / "probes" / "probe.json"
    if isinstance(source, (str, Path)):
        if Path(source).resolve() != target.resolve():
            shutil.copyfile(source, target)
    else:
        write_json(target, doc)
    fields = ("schema_version", "probe_mode", "candidate_commit", "scope", "generated_at", "status", "capabilities", "build_binding")
    return {**{key: doc.get(key) for key in fields}, "required": True,
            "path": "probes/probe.json", "sha256": sha256_file(target)}


def create_batch(
    batch_dir: str | Path,
    manifest_path: str | Path,
    commit: str,
    *,
    branch: str = "",
    clean: bool = True,
    dirty_files: list[str] | None = None,
    mode: str = "Release",
    execution_mode: str = "staged_single",
    campaign_id: str | None = None,
    probe: str | dict[str, Any] | None = None,
    approvals: dict[str, list[str]] | None = None,
    created_at: str | None = None,
    now_ts: float | None = None,
    tool_version: str = TOOL_VERSION,
) -> dict[str, Any]:
    """Create a new isolated batch root pre-declaring every required item stage.

    The batch root must not already contain files. Historical run directories
    are never reused as new batch roots.
    """
    manifest, manifest_sha = _load_manifest(manifest_path)
    if not isinstance(commit, str) or not _SHA_RE.match(commit):
        raise StagedError(f"candidate commit must be a full 40-character SHA: {commit!r}")
    if not clean:
        raise StagedError("candidate worktree must be clean: " + "; ".join(dirty_files or []))
    allowed_modes = (manifest.get("staged_acceptance", {}).get("binding", {}).get("allowed_modes") or ["Release", "Quick"])
    if mode not in allowed_modes:
        raise StagedError(f"unsupported batch mode: {mode}")
    execution_profile = _resolve_execution_profile(manifest, execution_mode)
    root = _batch_dir(batch_dir)
    if root.exists() and any(root.iterdir()):
        raise StagedError(f"batch directory must be new or empty: {root}")
    for name in ("stages", "locks", "probes", "reports", "logs"):
        (root / name).mkdir(parents=True, exist_ok=True)
    created = created_at or now_iso(now_ts)
    batch_id = root.name
    campaign = campaign_id or ("campaign-" + batch_id)
    plan = []
    for item in required_items(manifest):
        layer = item_layer(item)
        layer_key = {"gate": "gates", "story": "stories", "device": "device_scenarios", "release": "release_checks"}[layer]
        plan.append(
            {
                "item": item,
                "layer": layer,
                "layer_key": layer_key,
                "attempt": 1,
                "stage_id": f"{batch_id}-{item}-a1",
                "expected_assertions": item_expected_assertions(manifest, item),
                "status": "planned",
            }
        )
    probe_info = _store_probe(root, probe, commit, execution_profile=execution_profile)
    batch = {
        "schema_version": 2,
        "contract_version": CONTRACT_VERSION,
        "kind": BATCH_KIND,
        "tool_version": tool_version,
        "batch_id": batch_id,
        "campaign_id": campaign,
        "mode": mode,
        "execution_profile": execution_profile,
        "created_at": created,
        "updated_at": created,
        "candidate": {
            "commit": commit,
            "branch": branch,
            "clean": True,
            "dirty_files": list(dirty_files or []),
            "manifest_sha256": manifest_sha,
        },
        "build": {"status": "pending"},
        "approvals": {key: list(value) for key, value in (approvals or {}).items()},
        "probe": probe_info,
        "devices": [],
        "restore": {"complete": True, "pending": []},
        "pause": {"active": False},
        "finalized": False,
        "plan": plan,
        "stages": [],
        "warnings": [],
    }
    _save_batch(root, batch, now_ts)
    _append_event(root, {
        "type": "batch_created",
        "at": created,
        "batch_id": batch_id,
        "commit": commit,
        "mode": mode,
        "execution_mode": execution_profile["execution_mode"],
        "contract_version": CONTRACT_VERSION,
    })
    return batch


def fix_build(
    batch_dir: str | Path,
    build: dict[str, Any],
    *,
    manifest_path: str | Path | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Freeze the batch build binding (test APKs and release APK/signature)."""
    batch = _load_batch(batch_dir)
    commit = str(batch["candidate"]["commit"])
    if manifest_path is not None:
        _, manifest_sha = _load_manifest(manifest_path)
        if manifest_sha != batch["candidate"]["manifest_sha256"]:
            raise StagedError("manifest changed since batch creation")
    if not isinstance(build, dict):
        raise StagedError("build binding must be an object")
    test_build = build.get("test_build") if isinstance(build.get("test_build"), dict) else None
    release = build.get("release") if isinstance(build.get("release"), dict) else None
    if test_build is not None:
        for key in ("sim_debug_apk_sha256", "location_apk_sha256"):
            value = str(test_build.get(key, ""))
            if not _SHA256_RE.match(value):
                raise StagedError(f"test_build.{key} must be a sha256")
    if release is not None:
        apk_sha = str(release.get("apk_sha256", ""))
        if not _SHA256_RE.match(apk_sha):
            raise StagedError("release.apk_sha256 must be a sha256")
        if release.get("signature_verified") is not True:
            raise StagedError("release build binding requires signature_verified=true")
        certs = release.get("certificates_sha256")
        if not isinstance(certs, list) or not certs:
            raise StagedError("release build binding requires certificates_sha256")
        if not str(release.get("binding_digest", "")):
            raise StagedError("release build binding requires binding_digest")
    if build.get("candidate_commit") != commit:
        raise StagedError("fixed build candidate mismatch")
    fixed = {
        "source_sha256": build.get("source_sha256"),
        "status": "fixed",
        "candidate_commit": commit,
        "fixed_at": now_iso(now_ts),
        "test_build": test_build,
        "release": release,
        "artifacts": build.get("artifacts", {}) if isinstance(build.get("artifacts"), dict) else {},
    }
    if batch["probe"].get("status") == "PASS":
        if batch["probe"].get("probe_mode") == "dual_online":
            _validate_dual_online_probe_binding(batch["probe"], commit)
        else:
            _validate_probe_binding(batch["probe"], commit, fixed)
    batch["build"] = fixed
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "build_fixed", "at": fixed["fixed_at"], "batch_id": batch["batch_id"]})
    return batch


def finalize_batch(batch_dir: str | Path, *, now_ts: float | None = None) -> dict[str, Any]:
    """Mark a batch finalized so missing required items become INVALID_EVIDENCE."""
    batch = _load_batch(batch_dir)
    batch["finalized"] = True
    batch["finalized_at"] = now_iso(now_ts)
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "batch_finalized", "at": batch["finalized_at"]})
    return batch


def set_probe(
    batch_dir: str | Path,
    probe: str | dict[str, Any],
    *,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Attach or replace a probe report before any device stage starts."""
    batch = _load_batch(batch_dir)
    if _has_device_stage_started(batch):
        raise StagedError("PROBE_FROZEN: cannot replace probe after first device stage has started")
    profile = _batch_execution_profile(batch)
    root = _batch_dir(batch_dir)
    batch["probe"] = _store_probe(root, probe, batch["candidate"]["commit"], batch["build"], execution_profile=profile)
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "probe_attached", "at": now_iso(now_ts), "status": batch["probe"]["status"], "probe_mode": batch["probe"].get("probe_mode", "")})
    return batch


# ---------------------------------------------------------------------------
# Pause / resume and restoration state
# ---------------------------------------------------------------------------
def _batch_identity_digest(batch: dict[str, Any]) -> str:
    identity = {
        "batch_id": batch.get("batch_id"),
        "campaign_id": batch.get("campaign_id"),
        "mode": batch.get("mode"),
        "contract_version": batch.get("contract_version"),
        "execution_profile": batch.get("execution_profile"),
        "candidate": {
            "commit": (batch.get("candidate") or {}).get("commit"),
            "manifest_sha256": (batch.get("candidate") or {}).get("manifest_sha256"),
        },
        "tool_version": batch.get("tool_version"),
        "build": batch.get("build"),
    }
    return canonical_digest(identity)


def pause_batch(
    batch_dir: str | Path,
    reason: str = "",
    *,
    continuity: dict[str, Any] | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    batch = _load_batch(batch_dir)
    at = now_iso(now_ts)
    batch["pause"] = {
        "active": True,
        "reason": reason,
        "paused_at": at,
        "continuity": continuity if isinstance(continuity, dict) else {},
        "identity_digest": _batch_identity_digest(batch),
        "resumable": bool(continuity) if continuity is not None else True,
    }
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "batch_paused", "at": at, "reason": reason, "continuity": batch["pause"]["continuity"]})
    return batch


def resume_batch(
    batch_dir: str | Path,
    manifest_path: str | Path,
    *,
    continuity: dict[str, Any] | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Resume a paused batch only when identity and continuity match.

    If continuity fails, paused/in-progress stages are marked INVALID_EVIDENCE
    with RESUME_CONTINUITY_MISMATCH so the affected items must be retested.
    """
    batch = _load_batch(batch_dir)
    _, manifest_sha = _load_manifest(manifest_path)
    if manifest_sha != batch["candidate"]["manifest_sha256"]:
        raise StagedError("manifest changed; cannot resume batch")
    pause = batch.get("pause") if isinstance(batch.get("pause"), dict) else {}
    if not pause.get("active"):
        return batch
    stored_digest = str(pause.get("identity_digest", ""))
    current_digest = _batch_identity_digest(batch)
    if stored_digest and stored_digest != current_digest:
        raise StagedError("batch identity changed while paused")
    stored_continuity = pause.get("continuity") if isinstance(pause.get("continuity"), dict) else {}
    at = now_iso(now_ts)
    resumed = True
    issues = []
    if stored_continuity:
        if not isinstance(continuity, dict) or not continuity:
            resumed = False
            issues.append("continuity missing")
        else:
            for key, expected in stored_continuity.items():
                if continuity.get(key) != expected:
                    resumed = False
                    issues.append(f"continuity mismatch: {key}")
    if resumed:
        batch["pause"] = {"active": False, "resumed_at": at, "reason": pause.get("reason", "")}
        for record in batch.get("stages", []):
            if record.get("status") == "PAUSED":
                record["status"] = "IN_PROGRESS"
                stage_path = _batch_dir(batch_dir) / "stages" / record["stage_id"] / "stage.json"
                if stage_path.is_file():
                    stage = load_json(stage_path)
                    stage["status"] = "IN_PROGRESS"
                    _write_text_atomic(stage_path, json.dumps(stage, ensure_ascii=False, indent=2) + "\n")
                    record["stage_record_sha256"] = sha256_file(stage_path)
        _append_event(batch_dir, {"type": "batch_resumed", "at": at})
    else:
        batch["pause"] = {"active": False, "resumed_at": at, "resume_invalidated": True, "details": issues}
        for record in batch.get("stages", []):
            if record.get("status") in ("PAUSED", "IN_PROGRESS"):
                record["status"] = "INVALID_EVIDENCE"
                record["resume_invalidated"] = True
                stage_path = _batch_dir(batch_dir) / "stages" / record["stage_id"] / "stage.json"
                if stage_path.is_file():
                    stage = load_json(stage_path)
                    stage["status"] = "INVALID_EVIDENCE"
                    stage.setdefault("issues", []).append(
                        {"level": "INVALID_EVIDENCE", "code": "RESUME_CONTINUITY_MISMATCH", "message": "; ".join(issues)}
                    )
                    _write_text_atomic(stage_path, json.dumps(stage, ensure_ascii=False, indent=2) + "\n")
                    record["stage_record_sha256"] = sha256_file(stage_path)
        _append_event(batch_dir, {"type": "batch_resume_invalidated", "at": at, "details": issues})
    _save_batch(batch_dir, batch, now_ts)
    return batch


def register_device(
    batch_dir: str | Path,
    role: str,
    serial: str,
    endpoint_type: str,
    *,
    model: str = "",
    android_release: str = "",
    sdk: str = "",
    is_emulator: bool | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    if role not in ("A", "B"):
        raise StagedError(f"invalid device role: {role}")
    if not serial:
        raise StagedError("device serial is required")
    batch = _load_batch(batch_dir)
    identity = {
        "role": role,
        "serial": serial,
        "model": model,
        "android_release": android_release,
        "sdk": sdk,
        "endpoint_type": endpoint_type,
        "is_emulator": is_emulator,
    }
    identity["identity_digest"] = canonical_digest({k: identity[k] for k in ("role", "serial", "model", "endpoint_type")})
    existing = next((d for d in batch.get("devices", []) if isinstance(d, dict) and d.get("role") == role), None)
    if existing is not None:
        for key in ("serial", "endpoint_type"):
            if str(existing.get(key, "")) != str(identity[key]):
                raise StagedError(
                    f"device identity mismatch for role {role}: {key} {existing.get(key)!r} != {identity[key]!r}"
                )
        if existing.get("model") and model and str(existing.get("model")) != model:
            raise StagedError(f"device identity mismatch for role {role}: model {existing.get('model')!r} != {model!r}")
    for other in batch.get("devices", []):
        if not isinstance(other, dict) or other.get("role") == role:
            continue
        if serial and str(other.get("serial", "")) == serial:
            raise StagedError(f"device identity mismatch: role {role} serial {serial} duplicates role {other.get('role')}")
    restore_state = existing.get("restore_state", "unknown") if existing is not None else "unknown"
    devices = [d for d in batch.get("devices", []) if d.get("role") != role]
    devices.append({**identity, "restore_state": restore_state})
    devices.sort(key=lambda item: item.get("role", ""))
    batch["devices"] = devices
    _save_batch(batch_dir, batch, now_ts)
    return identity


def mark_batch_restore_pending(
    batch_dir: str | Path,
    serial: str,
    role: str = "",
    detail: str = "",
    *,
    now_ts: float | None = None,
) -> dict[str, Any]:
    batch = _load_batch(batch_dir)
    restore = batch.get("restore") if isinstance(batch.get("restore"), dict) else {}
    pending = [item for item in restore.get("pending", []) if item.get("serial") != serial]
    pending.append({"serial": serial, "role": role, "detail": detail, "marked_at": now_iso(now_ts)})
    batch["restore"] = {"complete": False, "pending": pending}
    for device in batch.get("devices", []):
        if device.get("serial") == serial:
            device["restore_state"] = "pending_restore"
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "restore_pending", "at": now_iso(now_ts), "serial": serial, "role": role, "detail": detail})
    return batch


def mark_batch_restore_complete(
    batch_dir: str | Path,
    serial: str,
    role: str = "",
    *,
    now_ts: float | None = None,
) -> dict[str, Any]:
    batch = _load_batch(batch_dir)
    restore = batch.get("restore") if isinstance(batch.get("restore"), dict) else {}
    pending = [item for item in restore.get("pending", []) if item.get("serial") != serial]
    complete = len(pending) == 0
    batch["restore"] = {"complete": complete, "pending": pending}
    for device in batch.get("devices", []):
        if device.get("serial") == serial:
            device["restore_state"] = "complete"
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "restore_complete", "at": now_iso(now_ts), "serial": serial, "role": role})
    return batch


# ---------------------------------------------------------------------------
# Per-device locks and pending restore journal (shared across batches)
# ---------------------------------------------------------------------------
def _lock_root(batch_dir: str | Path, lock_root: str | Path | None) -> Path:
    root = Path(lock_root).resolve() if lock_root else (_batch_dir(batch_dir) / "locks")
    root.mkdir(parents=True, exist_ok=True)
    return root


def _lock_path(lock_root: Path, serial: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", serial)
    return lock_root / f"device-{safe}.lock.json"


def _restore_path(lock_root: Path, serial: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", serial)
    return lock_root / f"restore-{safe}.json"


def lock_status(lock_root: str | Path) -> dict[str, Any]:
    root = Path(lock_root)
    locks = []
    restores = []
    if root.is_dir():
        for path in sorted(root.glob("device-*.lock.json")):
            try:
                locks.append(load_json(path))
            except (OSError, ValueError):
                locks.append({"path": str(path), "corrupt": True})
        for path in sorted(root.glob("restore-*.json")):
            try:
                restores.append(load_json(path))
            except (OSError, ValueError):
                restores.append({"path": str(path), "corrupt": True})
    return {"locks": locks, "restore": restores}


def check_process_alive(pid: int | None, expected_start_time: str = "") -> bool:
    """Return True if *pid* is currently alive and matches *expected_start_time* (when known).

    If the OS reports a different process creation time than *expected_start_time*,
    the PID has been reused by an unrelated process so we return False.
    """
    if pid is None or not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        code, out = _run_command(
            [
                "powershell.exe",
                "-NoProfile",
                "-Command",
                f"$p = Get-Process -Id {pid} -ErrorAction SilentlyContinue; if ($p) {{ try {{ $p.StartTime.ToUniversalTime().ToString('o') }} catch {{ 'ALIVE' }} }}",
            ],
            10,
        )
        if code != 0 or not out.strip():
            return False
        actual_start = out.strip().splitlines()[-1].strip()
        if expected_start_time and actual_start and actual_start != "ALIVE":
            exp_ts = parse_iso(expected_start_time)
            act_ts = parse_iso(actual_start)
            if exp_ts is not None and act_ts is not None and abs(exp_ts - act_ts) > 2.0:
                return False
        return True
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def acquire_device_lock(
    batch_dir: str | Path,
    role: str,
    serial: str,
    endpoint_type: str,
    stage_id: str,
    *,
    lock_root: str | Path | None = None,
    chain_id: str = "",
    restore_only: bool = False,
    lease_id: str = "",
    pid: int | None = None,
    process_start_time: str = "",
    now_ts: float | None = None,
) -> dict[str, Any]:
    batch = _load_batch(batch_dir)
    root = _lock_root(batch_dir, lock_root)
    restore_file = _restore_path(root, serial)
    if restore_file.is_file():
        try:
            restore = load_json(restore_file)
        except (OSError, ValueError) as exc:
            raise PendingRestoreError(f"restore journal unreadable for {serial}: {exc}") from exc
        if restore.get("pending_restore"):
            same_batch = str(restore.get("batch_id", "")) == str(batch["batch_id"])
            stored_chain = str(restore.get("chain_id", ""))
            continuation = (
                restore.get("pending_resume") is True
                and bool(chain_id)
                and same_batch
                and stored_chain == chain_id
            )
            allowed_restore = (
                restore_only is True
                and same_batch
                and (not stored_chain or stored_chain == chain_id)
            )
            if not continuation and not allowed_restore:
                raise PendingRestoreError(f"device {serial} has pending restoration; recover before use")
    path = _lock_path(root, serial)
    if path.is_file():
        try:
            existing = load_json(path)
        except (OSError, ValueError) as exc:
            raise DeviceLockError(f"device lock unreadable for {serial}: {exc}") from exc
        if not existing.get("released_at") and not (
            existing.get("batch_id") == batch["batch_id"] and existing.get("stage_id") == stage_id
        ):
            raise DeviceLockError(
                f"device {serial} is locked by batch {existing.get('batch_id')} stage {existing.get('stage_id')}"
            )
    lock = {
        "schema_version": 1,
        "kind": "v2-staged-device-lock",
        "serial": serial,
        "role": role,
        "endpoint_type": endpoint_type,
        "batch_id": batch["batch_id"],
        "stage_id": stage_id,
        "lease_id": lease_id,
        "pid": pid,
        "process_start_time": process_start_time,
        "acquired_at": now_iso(now_ts),
        "released_at": "",
    }
    write_json(path, lock)
    _append_event(batch_dir, {"type": "device_lock_acquired", "at": lock["acquired_at"], "serial": serial, "role": role, "stage_id": stage_id, "lease_id": lease_id})
    return lock


def release_device_lock(
    batch_dir: str | Path,
    serial: str,
    stage_id: str,
    *,
    lock_root: str | Path | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    root = _lock_root(batch_dir, lock_root)
    path = _lock_path(root, serial)
    if not path.is_file():
        raise StagedError(f"device lock missing for {serial}")
    lock = load_json(path)
    if lock.get("stage_id") != stage_id:
        raise DeviceLockError(f"device {serial} lock owner mismatch: {lock.get('stage_id')} != {stage_id}")
    lock["released_at"] = now_iso(now_ts)
    write_json(path, lock)
    _append_event(batch_dir, {"type": "device_lock_released", "at": lock["released_at"], "serial": serial, "stage_id": stage_id})
    return lock


def mark_device_restore_pending(
    lock_root: str | Path,
    serial: str,
    batch_id: str,
    stage_id: str,
    detail: str = "",
    *,
    pending_resume: bool = False,
    chain_id: str = "",
    now_ts: float | None = None,
) -> dict[str, Any]:
    root = Path(lock_root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    state = {
        "schema_version": 1,
        "kind": "v2-staged-device-restore-state",
        "serial": serial,
        "batch_id": batch_id,
        "stage_id": stage_id,
        "pending_restore": True,
        "pending_resume": bool(pending_resume),
        "chain_id": chain_id,
        "detail": detail,
        "marked_at": now_iso(now_ts),
    }
    write_json(_restore_path(root, serial), state)
    return state


def mark_device_restore_complete(
    lock_root: str | Path,
    serial: str,
    batch_id: str,
    stage_id: str,
    *,
    now_ts: float | None = None,
) -> dict[str, Any]:
    root = Path(lock_root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    state = {
        "schema_version": 1,
        "kind": "v2-staged-device-restore-state",
        "serial": serial,
        "batch_id": batch_id,
        "stage_id": stage_id,
        "pending_restore": False,
        "restore_complete": True,
        "completed_at": now_iso(now_ts),
    }
    write_json(_restore_path(root, serial), state)
    return state


# ---------------------------------------------------------------------------
# Stage lifecycle
# ---------------------------------------------------------------------------
def _stage_dir(batch_dir: str | Path, stage_id: str) -> Path:
    if not re.match(r"^[A-Za-z0-9_.-]+$", stage_id):
        raise StagedError(f"invalid stage id: {stage_id}")
    return _batch_dir(batch_dir) / "stages" / stage_id


def _file_value(value: Any) -> bytes:
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        return value.encode("utf8")
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf8")


def _write_stage_file(stage_dir: Path, rel: str, value: Any) -> str:
    rel_path = _safe_rel(rel)
    target = stage_dir / rel_path
    if target.exists():
        raise StagedError(f"stage evidence is immutable; refusing to overwrite {rel}")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(_file_value(value))
    return rel_path.as_posix()


def _write_files(stage_dir: Path, files: dict[str, Any] | None) -> list[str]:
    written: list[str] = []
    for rel, value in (files or {}).items():
        written.append(_write_stage_file(stage_dir, rel, value))
    return written


def begin_stage(
    batch_dir: str | Path,
    manifest_path: str | Path,
    item: str,
    *,
    mode: str | None = None,
    stage_id: str | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    manifest, _ = _load_manifest(manifest_path)
    batch = _load_batch(batch_dir)
    if item not in required_items(manifest):
        raise StagedError(f"unknown or non-required item: {item}")
    if batch.get("finalized"):
        raise StagedError("batch is finalized; cannot start new stages")
    if isinstance(batch.get("pause"), dict) and batch["pause"].get("active"):
        raise StagedError("batch is paused; resume before starting stages")
    stage_mode = mode or batch.get("mode") or "Release"
    if stage_mode != batch.get("mode"):
        raise StagedError(f"stage mode {stage_mode!r} must equal batch mode {batch.get('mode')!r}")
    item_stages = [record for record in batch.get("stages", []) if record.get("item") == item]
    if any(record.get("status") == "PASS" for record in item_stages):
        raise StagedError(f"DUPLICATE_ADOPTION: item {item} already has a valid PASS stage; retest rejected")
    open_stages = [record for record in item_stages if record.get("status") in ("IN_PROGRESS", "PAUSED")]
    if open_stages:
        if stage_id and stage_id != open_stages[-1]["stage_id"]:
            raise StagedError(f"item {item} already has open stage {open_stages[-1]['stage_id']}")
        return dict(open_stages[-1])
    attempt = max([int(record.get("attempt", 0)) for record in item_stages] + [0]) + 1
    if stage_id is None:
        stage_id = f"{batch['batch_id']}-{item}-a{attempt}"
    elif any(record.get("stage_id") == stage_id for record in batch.get("stages", [])):
        raise StagedError(f"stage id already exists: {stage_id}")
    stage_dir = _stage_dir(batch_dir, stage_id)
    if stage_dir.exists():
        raise StagedError(f"stage directory already exists: {stage_dir}")
    (stage_dir / "evidence").mkdir(parents=True)
    layer = item_layer(item)
    layer_key = {"gate": "gates", "story": "stories", "device": "device_scenarios", "release": "release_checks"}[layer]
    created = now_iso(now_ts)
    stage = {
        "schema_version": 2,
        "kind": STAGE_KIND,
        "batch_id": batch["batch_id"],
        "campaign_id": batch["campaign_id"],
        "stage_id": stage_id,
        "item": item,
        "layer": layer,
        "layer_key": layer_key,
        "attempt": attempt,
        "retest_of": item_stages[-1]["stage_id"] if item_stages else "",
        "mode": stage_mode,
        "status": "IN_PROGRESS",
        "created_at": created,
        "started_at": created,
        "completed_at": "",
        "expected_assertions": item_expected_assertions(manifest, item),
        "assertions": [],
        "checks": [],
        "parts": [],
        "meta": {},
        "binding": {},
        "endpoints": [],
        "recovery": {"complete": True, "pending": []},
        "issues": [],
        "warnings": [],
        "evidence_files": [],
        "manifest_sha256": "",
    }
    _write_text_atomic(stage_dir / "stage.json", json.dumps(stage, ensure_ascii=False, indent=2) + "\n")
    record = {
        "stage_id": stage_id,
        "item": item,
        "layer": layer,
        "attempt": attempt,
        "status": "IN_PROGRESS",
        "retest_of": stage["retest_of"],
        "created_at": created,
        "completed_at": "",
        "stage_record_sha256": sha256_file(stage_dir / "stage.json"),
    }
    batch.setdefault("stages", []).append(record)
    batch.setdefault("plan", []).append(
        {
            "item": item,
            "layer": layer,
            "layer_key": layer_key,
            "attempt": attempt,
            "stage_id": stage_id,
            "expected_assertions": stage["expected_assertions"],
            "status": "started",
        }
    )
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "stage_started", "at": created, "stage_id": stage_id, "item": item, "attempt": attempt})
    return dict(record)


def _write_part_manifest(stage_dir: Path, part_id: str, file_rels: list[str]) -> tuple[str, str, dict[str, str]]:
    """Write ``evidence/device-<part_id>/part-manifest.sha256`` atomically.

    The manifest file itself is never included in its own per-file hash set.
    """
    part_dir_rel = Path("evidence") / f"device-{part_id}"
    part_dir = stage_dir / part_dir_rel
    manifest_rel = (part_dir_rel / "part-manifest.sha256").as_posix()
    manifest_path = stage_dir / manifest_rel
    rels_to_hash: list[str] = []
    if part_dir.is_dir():
        for path in part_dir.rglob("*"):
            if not path.is_file():
                continue
            if path.name == "part-manifest.sha256" or ".tmp-" in path.name:
                continue
            rels_to_hash.append(path.relative_to(stage_dir).as_posix())
    for rel in file_rels:
        if rel not in rels_to_hash and Path(rel).name != "part-manifest.sha256":
            rels_to_hash.append(rel)
    rels_to_hash.sort()
    files_sha: dict[str, str] = {}
    lines: list[str] = []
    for rel in rels_to_hash:
        full = stage_dir / rel
        if not full.is_file():
            continue
        digest = sha256_file(full)
        files_sha[rel] = digest
        lines.append(f"{digest}  {rel}")
    text = "\n".join(lines) + ("\n" if lines else "")
    _write_text_atomic(manifest_path, text)
    return manifest_rel, sha256_file(manifest_path), files_sha


def verify_stage_parts(batch_dir: str | Path, stage_id: str) -> list[dict[str, Any]]:
    """Re-verify every registered D04 device part's content hashes and manifest."""
    stage_dir = _stage_dir(batch_dir, stage_id)
    stage_path = stage_dir / "stage.json"
    if not stage_path.is_file():
        return [{"level": "INVALID_EVIDENCE", "code": "STAGE_RECORD_MISSING", "message": f"stage.json missing: {stage_id}"}]
    try:
        stage = load_json(stage_path)
    except (OSError, ValueError) as exc:
        return [{"level": "INVALID_EVIDENCE", "code": "STAGE_RECORD_INVALID", "message": f"stage.json unreadable: {exc}"}]
    if stage.get("item") != "D04":
        return []
    found_issues: list[dict[str, Any]] = []
    for part in stage.get("parts", []) or []:
        if not isinstance(part, dict) or part.get("kind") != "device":
            continue
        pid = str(part.get("id", ""))
        manifest_rel = str(part.get("part_manifest_path") or f"evidence/device-{pid}/part-manifest.sha256")
        expected_manifest_sha = str(part.get("part_manifest_sha256") or "")
        expected_files = part.get("files_sha256") if isinstance(part.get("files_sha256"), dict) else {}
        manifest_file = stage_dir / manifest_rel
        if expected_manifest_sha:
            if not manifest_file.is_file():
                found_issues.append({"level": "INVALID_EVIDENCE", "code": "PART_MANIFEST_MISSING", "message": f"D04/{pid} part-manifest.sha256 missing"})
                continue
            actual_manifest_sha = sha256_file(manifest_file)
            if actual_manifest_sha != expected_manifest_sha:
                found_issues.append({"level": "INVALID_EVIDENCE", "code": "PART_MANIFEST_TAMPERED", "message": f"D04/{pid} part-manifest.sha256 hash mismatch"})
                continue
        if expected_files:
            part_dir = stage_dir / "evidence" / f"device-{pid}"
            actual_rels = []
            if part_dir.is_dir():
                for path in part_dir.rglob("*"):
                    if not path.is_file() or path.name == "part-manifest.sha256" or ".tmp-" in path.name:
                        continue
                    actual_rels.append(path.relative_to(stage_dir).as_posix())
            if sorted(actual_rels) != sorted(expected_files.keys()):
                found_issues.append({
                    "level": "INVALID_EVIDENCE",
                    "code": "PART_FILES_MISMATCH",
                    "message": f"D04/{pid} part evidence file set changed",
                })
                continue
            for rel, exp_sha in expected_files.items():
                full = stage_dir / rel
                if not full.is_file():
                    found_issues.append({"level": "INVALID_EVIDENCE", "code": "PART_FILE_MISSING", "message": f"D04/{pid} missing file {rel}"})
                elif sha256_file(full) != exp_sha:
                    found_issues.append({"level": "INVALID_EVIDENCE", "code": "PART_FILE_TAMPERED", "message": f"D04/{pid} file hash mismatch: {rel}"})
    return found_issues


def add_stage_part(
    batch_dir: str | Path,
    manifest_path: str | Path,
    stage_id: str,
    part: dict[str, Any],
    files: dict[str, Any] | None = None,
    *,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Append an ordered sub-run (D04 device or D02 chain phase) to a stage."""
    manifest, _ = _load_manifest(manifest_path)
    batch = _load_batch(batch_dir)
    if isinstance(batch.get("pause"), dict) and batch["pause"].get("active"):
        raise StagedError("batch is paused; resume before adding stage parts")
    record = next((r for r in batch.get("stages", []) if r.get("stage_id") == stage_id), None)
    if not record:
        raise StagedError(f"unknown stage: {stage_id}")
    if record.get("status") not in ("IN_PROGRESS", "PAUSED"):
        raise StagedError(f"stage {stage_id} is not open (status={record.get('status')})")
    stage_dir = _stage_dir(batch_dir, stage_id)
    stage = load_json(stage_dir / "stage.json")
    if record.get("stage_record_sha256") and sha256_file(stage_dir / "stage.json") != record["stage_record_sha256"]:
        raise StagedError(f"stage.json was modified outside the lifecycle: {stage_id}")
    item = stage["item"]
    part_id = str(part.get("id", "")).strip()
    kind = str(part.get("kind", "")).strip()
    if not part_id or kind not in ("device", "phase", "dual"):
        raise StagedError("part requires id and kind (device|phase|dual)")
    if item == "D02" and kind == "phase" and _is_dual_online_batch(batch):
        raise StagedError("CHAIN_NOT_ALLOWED_IN_DUAL_ONLINE: D02 staged chain phases are forbidden in dual_online mode")
    if any(existing.get("id") == part_id for existing in stage.get("parts", [])):
        raise StagedError(f"duplicate part id {part_id} in stage {stage_id}")
    existing_parts = stage.get("parts", [])
    if item == "D04" and kind == "device":
        if part_id not in ("A", "B"):
            raise StagedError(f"invalid D04 device part id: {part_id}")
        done_roles = {p.get("id") for p in existing_parts if p.get("kind") == "device"}
        if done_roles and part.get("role") in done_roles:
            raise StagedError(f"duplicate D04 role part: {part.get('role')}")
        part_issues = verify_stage_parts(batch_dir, stage_id)
        if part_issues:
            raise StagedError("existing D04 part integrity check failed: " + "; ".join(i["message"] for i in part_issues))
    if item == "D02" and kind == "phase":
        chain = manifest.get("staged_acceptance", {}).get("cross_device_chain", {})
        expected_ids = [phase["id"] for phase in chain.get("phases", [])]
        done_ids = [p.get("id") for p in existing_parts if p.get("kind") == "phase"]
        if len(done_ids) >= len(expected_ids) or expected_ids[len(done_ids)] != part_id:
            raise StagedError(f"D02 chain phase order must follow {expected_ids}; next is not {part_id}")
    written = _write_files(stage_dir, files)
    part_meta = part.get("meta", {}) if isinstance(part.get("meta"), dict) else {}
    part_record: dict[str, Any] = {
        "id": part_id,
        "kind": kind,
        "role": part.get("role", ""),
        "result": part.get("result", ""),
        "meta": part_meta,
        "files": written,
        "added_at": now_iso(now_ts),
    }
    if item == "D04" and kind == "device":
        manifest_rel, manifest_sha, files_sha = _write_part_manifest(stage_dir, part_id, written)
        result_status = str(part_meta.get("result_status") or "")
        if not result_status:
            res_rel = part.get("result") or f"evidence/device-{part_id}/result.json"
            res_path = stage_dir / res_rel
            if res_path.is_file():
                try:
                    res_obj = load_json(res_path)
                    if isinstance(res_obj, dict):
                        result_status = str(res_obj.get("status") or "")
                except (OSError, ValueError):
                    result_status = "INVALID_EVIDENCE"
        part_record["part_manifest_path"] = manifest_rel
        part_record["part_manifest_sha256"] = manifest_sha
        part_record["files_sha256"] = files_sha
        part_record["result_status"] = result_status
        part_record["restore_complete"] = part_meta.get("restore_complete")
    stage.setdefault("parts", []).append(part_record)
    stage["stage_state"] = "AWAITING_PARTS"
    _write_text_atomic(stage_dir / "stage.json", json.dumps(stage, ensure_ascii=False, indent=2) + "\n")
    record["stage_record_sha256"] = sha256_file(stage_dir / "stage.json")
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {"type": "stage_part_added", "at": part_record["added_at"], "stage_id": stage_id, "part": part_id})
    return dict(part_record)


def close_stage_attempt(
    batch_dir: str | Path,
    stage_id: str,
    *,
    lifecycle_state: str = "INTERRUPTED",
    verdict: str = "RESTORE_FAILED",
    code: str = "STAGE_INTERRUPTED",
    message: str = "",
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Close an open stage attempt with separated lifecycle and 6-level verdict."""
    if lifecycle_state not in LIFECYCLE_STATES:
        raise StagedError(f"invalid lifecycle_state: {lifecycle_state!r}")
    if verdict not in VERDICT_EXIT:
        raise StagedError(f"invalid verdict: {verdict!r}")
    batch = _load_batch(batch_dir)
    record = next((r for r in batch.get("stages", []) if r.get("stage_id") == stage_id), None)
    if not record:
        raise StagedError(f"unknown stage: {stage_id}")
    if record.get("status") not in ("IN_PROGRESS", "PAUSED"):
        return dict(record)
    stage_dir = _stage_dir(batch_dir, stage_id)
    stage_path = stage_dir / "stage.json"
    at = now_iso(now_ts)
    issue = {"level": verdict, "code": code, "message": message or f"stage closed as {lifecycle_state}"}
    if stage_path.is_file():
        stage = load_json(stage_path)
        stage["lifecycle_state"] = lifecycle_state
        stage["status"] = verdict
        stage["completed_at"] = at
        stage.setdefault("issues", []).append(issue)
        # Seal existing files into manifest.sha256 without overwriting any evidence file.
        files = [
            path for path in stage_dir.rglob("*")
            if path.is_file() and path.name not in ("stage.json", "manifest.sha256") and ".tmp-" not in path.name
        ]
        files.sort(key=lambda p: p.relative_to(stage_dir).as_posix())
        evidence_entries = []
        lines = []
        for path in files:
            rel = path.relative_to(stage_dir).as_posix()
            digest = sha256_file(path)
            evidence_entries.append({"path": rel, "sha256": digest, "size": path.stat().st_size})
            lines.append(f"{digest}  {rel}")
        manifest_file = stage_dir / "manifest.sha256"
        _write_text_atomic(manifest_file, "\n".join(lines) + ("\n" if lines else ""))
        stage["evidence_files"] = evidence_entries
        stage["manifest_sha256"] = sha256_file(manifest_file)
        _write_text_atomic(stage_path, json.dumps(stage, ensure_ascii=False, indent=2) + "\n")
        record["manifest_sha256"] = stage["manifest_sha256"]
        record["stage_record_sha256"] = sha256_file(stage_path)
        record["issues"] = stage["issues"]
    record["lifecycle_state"] = lifecycle_state
    record["status"] = verdict
    record["completed_at"] = at
    for plan in batch.get("plan", []):
        if plan.get("stage_id") == stage_id:
            plan["status"] = "closed"
    _save_batch(batch_dir, batch, now_ts)
    _append_event(batch_dir, {
        "type": "stage_attempt_closed",
        "at": at,
        "stage_id": stage_id,
        "item": record.get("item"),
        "lifecycle_state": lifecycle_state,
        "verdict": verdict,
        "code": code,
    })
    return dict(record)


def d04_resume_decision(
    batch_dir: str | Path,
    manifest_path: str | Path,
    *,
    lock_root: str | Path | None = None,
    active_pid_checker: Any = None,
) -> dict[str, Any]:
    """Evaluate the 9-level deterministic resume decision table for D04."""
    _load_manifest(manifest_path)
    batch = _load_batch(batch_dir)
    root = _lock_root(batch_dir, lock_root)
    pid_alive = active_pid_checker or check_process_alive

    # P9: D04 already passed.
    d04_records = [r for r in batch.get("stages", []) if r.get("item") == "D04"]
    if any(r.get("status") == "PASS" for r in d04_records):
        passed = next(r for r in d04_records if r.get("status") == "PASS")
        return {
            "priority": 9,
            "action": "ALREADY_PASSED",
            "stage_id": passed.get("stage_id"),
            "attempt": passed.get("attempt"),
            "reason": "D04 already has a valid PASS stage",
            "issues": [],
            "valid_parts": ["A", "B"],
        }

    # P1: Active lock held by a live process / unreleased lock.
    if root.is_dir():
        for lp in sorted(root.glob("device-*.lock.json")):
            try:
                lock = load_json(lp)
            except (OSError, ValueError):
                return {
                    "priority": 1,
                    "action": "BLOCKED_ENV",
                    "stage_id": "",
                    "attempt": None,
                    "reason": f"unreadable device lock file: {lp.name}",
                    "issues": [],
                    "valid_parts": [],
                }
            if lock.get("released_at"):
                continue
            lpid = lock.get("pid")
            lstart = str(lock.get("process_start_time") or "")
            if lpid is None or pid_alive(int(lpid), lstart):
                return {
                    "priority": 1,
                    "action": "BLOCKED_ENV",
                    "stage_id": str(lock.get("stage_id") or ""),
                    "attempt": None,
                    "reason": f"device {lock.get('serial')} has active lock held by stage {lock.get('stage_id')}",
                    "issues": [],
                    "valid_parts": [],
                }

    # P2: Pending restore for A or B in shared lock root or batch restore state.
    batch_pending = list((batch.get("restore") or {}).get("pending") or [])
    if batch_pending:
        roles = [str(p.get("role") or "") for p in batch_pending if isinstance(p, dict)]
        return {
            "priority": 2,
            "action": "RESTORE_REQUIRED",
            "stage_id": "",
            "attempt": None,
            "reason": f"batch has pending device restoration: {roles or batch_pending}",
            "issues": [],
            "valid_parts": [],
        }
    if root.is_dir():
        for rp in sorted(root.glob("restore-*.json")):
            try:
                rstate = load_json(rp)
            except (OSError, ValueError):
                return {
                    "priority": 2,
                    "action": "RESTORE_REQUIRED",
                    "stage_id": "",
                    "attempt": None,
                    "reason": f"unreadable restore journal: {rp.name}",
                    "issues": [],
                    "valid_parts": [],
                }
            if rstate.get("pending_restore"):
                return {
                    "priority": 2,
                    "action": "RESTORE_REQUIRED",
                    "stage_id": str(rstate.get("stage_id") or ""),
                    "attempt": None,
                    "reason": f"device {rstate.get('serial')} has pending restoration",
                    "issues": [],
                    "valid_parts": [],
                }

    open_records = [r for r in d04_records if r.get("status") in ("IN_PROGRESS", "PAUSED")]
    if not open_records:
        # P8: Blank new stage.
        return {
            "priority": 8,
            "action": "RUN_A",
            "stage_id": "",
            "attempt": max([int(r.get("attempt", 0)) for r in d04_records] + [0]) + 1,
            "reason": "no open D04 stage; start from D04-A",
            "issues": [],
            "valid_parts": [],
        }

    open_rec = open_records[-1]
    stage_id = str(open_rec["stage_id"])
    attempt = int(open_rec.get("attempt", 1))
    stage_dir = _stage_dir(batch_dir, stage_id)
    stage_path = stage_dir / "stage.json"
    if not stage_path.is_file():
        return {
            "priority": 4,
            "action": "HALF_ARCHIVED",
            "stage_id": stage_id,
            "attempt": attempt,
            "reason": "open D04 stage.json missing",
            "issues": [{"level": "INVALID_EVIDENCE", "code": "STAGE_RECORD_MISSING", "message": f"stage.json missing: {stage_id}"}],
            "valid_parts": [],
        }
    expected_sha = str(open_rec.get("stage_record_sha256") or "")
    if expected_sha and sha256_file(stage_path) != expected_sha:
        return {
            "priority": 4,
            "action": "HALF_ARCHIVED",
            "stage_id": stage_id,
            "attempt": attempt,
            "reason": "stage.json hash differs from batch ledger",
            "issues": [{"level": "INVALID_EVIDENCE", "code": "STAGE_RECORD_TAMPERED", "message": f"stage.json hash mismatch: {stage_id}"}],
            "valid_parts": [],
        }

    stage = load_json(stage_path)
    parts = [p for p in stage.get("parts", []) if isinstance(p, dict) and p.get("kind") == "device"]
    registered_roles = {str(p.get("id") or p.get("role")) for p in parts}

    # P3: Registered part integrity check.
    part_issues = verify_stage_parts(batch_dir, stage_id)
    if part_issues:
        return {
            "priority": 3,
            "action": "INVALID_EVIDENCE",
            "stage_id": stage_id,
            "attempt": attempt,
            "reason": "registered D04 part digest or file set invalid",
            "issues": part_issues,
            "valid_parts": [],
        }

    # P4: Check for unregistered/half-archived device directories or .tmp- files under evidence/.
    evidence_dir = stage_dir / "evidence"
    if evidence_dir.is_dir():
        for role in ("A", "B"):
            role_dir = evidence_dir / f"device-{role}"
            if role_dir.is_dir() and role not in registered_roles:
                if any(role_dir.iterdir()):
                    return {
                        "priority": 4,
                        "action": "HALF_ARCHIVED",
                        "stage_id": stage_id,
                        "attempt": attempt,
                        "reason": f"unregistered half-archived evidence exists for D04-{role}",
                        "issues": [{"level": "INVALID_EVIDENCE", "code": "HALF_ARCHIVED_PART", "message": f"evidence/device-{role} exists but is not registered in stage.json"}],
                        "valid_parts": sorted(registered_roles),
                    }
        tmp_files = [p for p in evidence_dir.rglob("*") if p.is_file() and ".tmp-" in p.name]
        if tmp_files:
            return {
                "priority": 4,
                "action": "HALF_ARCHIVED",
                "stage_id": stage_id,
                "attempt": attempt,
                "reason": "incomplete temporary files found under D04 evidence",
                "issues": [{"level": "INVALID_EVIDENCE", "code": "HALF_ARCHIVED_TMP", "message": f"found {len(tmp_files)} temporary file(s)"}],
                "valid_parts": sorted(registered_roles),
            }

    # P5: Business failure or restore failure in any registered part.
    for part in parts:
        pid = str(part.get("id") or part.get("role"))
        pmeta = part.get("meta") if isinstance(part.get("meta"), dict) else {}
        rstatus = str(part.get("result_status") or pmeta.get("result_status") or "")
        restore_ok = part.get("restore_complete") if "restore_complete" in part else pmeta.get("restore_complete")
        if restore_ok is False:
            return {
                "priority": 5,
                "action": "PART_FAILED",
                "stage_id": stage_id,
                "attempt": attempt,
                "reason": f"D04-{pid} restore failed",
                "issues": [{"level": "RESTORE_FAILED", "code": "PART_RESTORE_FAILED", "message": f"D04-{pid} restore_complete=false"}],
                "valid_parts": [],
            }
        if rstatus and rstatus != "PASS":
            return {
                "priority": 5,
                "action": "PART_FAILED",
                "stage_id": stage_id,
                "attempt": attempt,
                "reason": f"D04-{pid} part status is {rstatus}",
                "issues": [{"level": rstatus if rstatus in VERDICT_EXIT else "NEEDS_FIX", "code": "PART_FAILED", "message": f"D04-{pid} status={rstatus}"}],
                "valid_parts": [],
            }

    # P6: Both A and B valid and non-overlapping.
    if {"A", "B"}.issubset(registered_roles):
        intervals: list[tuple[float, float]] = []
        for part in parts:
            pmeta = part.get("meta") if isinstance(part.get("meta"), dict) else {}
            s_ts = parse_iso(pmeta.get("started_at"))
            e_ts = parse_iso(pmeta.get("ended_at"))
            if s_ts is not None and e_ts is not None and e_ts >= s_ts:
                intervals.append((s_ts, e_ts))
        if len(intervals) == 2:
            intervals.sort()
            if intervals[1][0] < intervals[0][1] - 1e-6:
                return {
                    "priority": 3,
                    "action": "INVALID_EVIDENCE",
                    "stage_id": stage_id,
                    "attempt": attempt,
                    "reason": "D04-A and D04-B time windows overlap",
                    "issues": [{"level": "INVALID_EVIDENCE", "code": "D04_OVERLAP", "message": "D04 parts overlap"}],
                    "valid_parts": [],
                }
        return {
            "priority": 6,
            "action": "READY_TO_COMPLETE",
            "stage_id": stage_id,
            "attempt": attempt,
            "reason": "both D04-A and D04-B are valid, archived, and non-overlapping",
            "issues": [],
            "valid_parts": ["A", "B"],
        }

    # P7: Only A valid and no B leftover/failure/pending.
    if registered_roles == {"A"}:
        return {
            "priority": 7,
            "action": "RUN_B",
            "stage_id": stage_id,
            "attempt": attempt,
            "reason": "D04-A is valid and intact with no D04-B leftover; resume at D04-B",
            "issues": [],
            "valid_parts": ["A"],
        }

    # P8: Open stage with no parts yet.
    return {
        "priority": 8,
        "action": "RUN_A",
        "stage_id": stage_id,
        "attempt": attempt,
        "reason": "open D04 stage has no parts yet; start from D04-A",
        "issues": [],
        "valid_parts": [],
    }


def restore_stage_transaction(
    batch_dir: str | Path,
    manifest_path: str | Path,
    stage_id: str,
    role: str,
    serial: str,
    baseline_dir: str | Path | None = None,
    *,
    lock_root: str | Path | None = None,
    lease_id: str = "",
    pid: int | None = None,
    process_start_time: str = "",
    expected_baseline_sha256: str = "",
    restore_ok: bool = True,
    restore_detail: str = "",
    prepare_only: bool = False,
    active_pid_checker: Any = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Execute the 10-step controlled restoration transaction for ordinary device stages.

    Refuses cross-batch recovery, live holder interruption, and baseline digest mismatch.
    Closes any open interrupted/failed attempt with separated lifecycle/verdict while
    retaining all historical evidence. When ``prepare_only`` is True, validates ownership,
    PID liveness, baseline digest, and recovery-lock acquisition without mutating batch
    stage/event state or restore journals.
    """
    _load_manifest(manifest_path)
    batch = _load_batch(batch_dir)
    root = _lock_root(batch_dir, lock_root)
    pid_alive = active_pid_checker or check_process_alive

    # Step 1 & 2: Check existing lease / lock ownership and verify original process exited.
    lock_file = _lock_path(root, serial)
    lock_pid: Any = None
    lock_start = ""
    if lock_file.is_file():
        try:
            existing_lock = load_json(lock_file)
        except (OSError, ValueError) as exc:
            raise DeviceLockError(f"device lock unreadable for {serial}: {exc}") from exc
        if not existing_lock.get("released_at"):
            if str(existing_lock.get("batch_id", "")) != str(batch["batch_id"]):
                raise PendingRestoreError(
                    f"cross-batch restore rejected: device {serial} locked by batch {existing_lock.get('batch_id')}"
                )
            lock_pid = existing_lock.get("pid")
            lock_start = str(existing_lock.get("process_start_time") or "")
            if lock_pid is not None and pid_alive(int(lock_pid), lock_start):
                raise DeviceLockError(f"original process {lock_pid} holding {serial} is still alive")
            if pid is not None and str(pid) != str(lock_pid) and pid_alive(int(pid), process_start_time):
                raise DeviceLockError(f"original process {pid} holding {serial} is still alive")
    elif pid is not None and pid_alive(int(pid), process_start_time):
        raise DeviceLockError(f"original process {pid} holding {serial} is still alive")

    # Step 3: Verify batch/stage/device ownership.
    record = next((r for r in batch.get("stages", []) if r.get("stage_id") == stage_id), None)
    if not record:
        raise StagedError(f"stage {stage_id} does not belong to batch {batch['batch_id']}")
    restore_file = _restore_path(root, serial)
    if restore_file.is_file():
        try:
            rstate = load_json(restore_file)
        except (OSError, ValueError) as exc:
            raise PendingRestoreError(f"restore journal unreadable for {serial}: {exc}") from exc
        if rstate.get("pending_restore") and str(rstate.get("batch_id", "")) != str(batch["batch_id"]):
            raise PendingRestoreError(
                f"cross-batch restore rejected: device {serial} pending restore belongs to batch {rstate.get('batch_id')}"
            )

    # Step 4: Verify baseline file digest if supplied.
    if baseline_dir:
        bpath = Path(baseline_dir) / f"state-{role}.json"
        if not bpath.is_file():
            raise StagedError(f"baseline state file missing: {bpath}")
        actual_bsha = sha256_file(bpath)
        if expected_baseline_sha256 and actual_bsha.lower() != expected_baseline_sha256.lower():
            raise StagedError(f"baseline digest mismatch for {role}: {actual_bsha} != {expected_baseline_sha256}")

    # Step 5: Acquire controlled recovery lock (and re-verify PID liveness after locking).
    recovery_stage_id = f"{stage_id}-restore-{role}"
    acquire_device_lock(
        batch_dir,
        role,
        serial,
        "real_device",
        stage_id,
        lock_root=root,
        restore_only=True,
        lease_id=lease_id or f"restore-{uuid.uuid4().hex[:12]}",
        pid=os.getpid(),
        process_start_time="",
        now_ts=now_ts,
    )
    try:
        if lock_pid is not None and pid_alive(int(lock_pid), lock_start):
            raise DeviceLockError(f"original process {lock_pid} detected alive after acquiring recovery lock")
        if pid is not None and str(pid) != str(lock_pid) and pid_alive(int(pid), process_start_time):
            raise DeviceLockError(f"original process {pid} detected alive after acquiring recovery lock")
        if prepare_only:
            return {
                "ok": True,
                "prepared": True,
                "stage_id": stage_id,
                "recovery_id": recovery_stage_id,
                "role": role,
                "serial": serial,
            }

        # Step 6 & 7: Append independent restore event.
        at = now_iso(now_ts)
        _append_event(batch_dir, {
            "type": "stage_restore_event",
            "at": at,
            "batch_id": batch["batch_id"],
            "stage_id": stage_id,
            "role": role,
            "serial": serial,
            "restore_ok": bool(restore_ok),
            "detail": restore_detail,
            "lease_id": lease_id,
        })

        # Step 8: Close open interrupted/failed attempt with separated lifecycle/verdict.
        if record.get("status") in ("IN_PROGRESS", "PAUSED"):
            close_stage_attempt(
                batch_dir,
                stage_id,
                lifecycle_state="INTERRUPTED" if restore_ok else "FAILED",
                verdict="BLOCKED_ENV" if restore_ok else "RESTORE_FAILED",
                code="STAGE_INTERRUPTED_RECOVERED" if restore_ok else "STAGE_RESTORE_FAILED",
                message=restore_detail or ("recovered interrupted stage" if restore_ok else "stage restoration failed"),
                now_ts=now_ts,
            )

        # Step 9: Sync shared restore journal and batch pending state.
        if restore_ok:
            mark_device_restore_complete(root, serial, batch["batch_id"], stage_id, now_ts=now_ts)
            mark_batch_restore_complete(batch_dir, serial, role, now_ts=now_ts)
        else:
            mark_device_restore_pending(root, serial, batch["batch_id"], stage_id, restore_detail or "restore failed", now_ts=now_ts)
            mark_batch_restore_pending(batch_dir, serial, role, restore_detail or "restore failed", now_ts=now_ts)

        return {
            "ok": bool(restore_ok),
            "stage_id": stage_id,
            "recovery_id": recovery_stage_id,
            "role": role,
            "serial": serial,
            "lifecycle_state": "INTERRUPTED" if restore_ok else "FAILED",
            "verdict": "PASS" if restore_ok else "RESTORE_FAILED",
        }
    finally:
        # Step 10: Release recovery lock.
        try:
            release_device_lock(batch_dir, serial, stage_id, lock_root=root, now_ts=now_ts)
        except StagedError:
            pass


def complete_stage(
    batch_dir: str | Path,
    manifest_path: str | Path,
    stage_id: str,
    meta: dict[str, Any] | None = None,
    *,
    now_ts: float | None = None,
) -> dict[str, Any]:
    manifest, manifest_sha = _load_manifest(manifest_path)
    batch = _load_batch(batch_dir)
    record = next((r for r in batch.get("stages", []) if r.get("stage_id") == stage_id), None)
    if not record:
        raise StagedError(f"unknown stage: {stage_id}")
    if record.get("status") not in ("IN_PROGRESS", "PAUSED"):
        raise StagedError(f"stage {stage_id} is already sealed: {record.get('status')}")
    stage_dir = _stage_dir(batch_dir, stage_id)
    stage = load_json(stage_dir / "stage.json")
    if record.get("stage_record_sha256") and sha256_file(stage_dir / "stage.json") != record["stage_record_sha256"]:
        raise StagedError(f"stage.json was modified outside the lifecycle: {stage_id}")
    stage_meta = dict(stage.get("meta") or {})
    if isinstance(meta, dict):
        stage_meta.update(meta)
    stage_meta.setdefault("tool_version", batch.get("tool_version", TOOL_VERSION))
    stage_meta.setdefault("manifest_sha256", manifest_sha)
    stage_meta.setdefault("commit", batch["candidate"]["commit"])
    stage_meta.setdefault("mode", stage.get("mode"))
    started_at = stage_meta.get("started_at") or stage.get("started_at") or now_iso(now_ts)
    completed_at = stage_meta.get("completed_at") or now_iso(now_ts)
    stage_meta["started_at"] = started_at
    stage_meta["completed_at"] = completed_at
    stage["meta"] = stage_meta
    stage["started_at"] = started_at
    stage["completed_at"] = completed_at
    issues = Issues()
    assertions, checks, binding, endpoints = _validate_stage_content(batch, manifest, stage, stage_dir, issues, now_ts)
    status = issues.status
    stage["status"] = status
    stage["assertions"] = assertions
    stage["checks"] = checks
    stage["binding"] = binding
    stage["endpoints"] = endpoints
    stage["issues"] = issues.to_list()
    stage["warnings"] = []
    stage["completed_at"] = completed_at
    if isinstance(stage_meta.get("recovery"), dict):
        stage["recovery"] = stage_meta["recovery"]
    else:
        stage["recovery"] = {"complete": status != "RESTORE_FAILED", "pending": []}
    # Immutable ordered evidence manifest: hash every file except stage.json and manifest.sha256.
    files = [
        path for path in stage_dir.rglob("*") if path.is_file() and path.name not in ("stage.json", "manifest.sha256")
        and ".tmp-" not in path.name
    ]
    files.sort(key=lambda p: p.relative_to(stage_dir).as_posix())
    evidence_entries = []
    lines = []
    for path in files:
        rel = path.relative_to(stage_dir).as_posix()
        digest = sha256_file(path)
        evidence_entries.append({"path": rel, "sha256": digest, "size": path.stat().st_size})
        lines.append(f"{digest}  {rel}")
    manifest_text = "\n".join(lines) + ("\n" if lines else "")
    manifest_file = stage_dir / "manifest.sha256"
    _write_text_atomic(manifest_file, manifest_text)
    stage["evidence_files"] = evidence_entries
    stage["manifest_sha256"] = sha256_file(manifest_file)
    _write_text_atomic(stage_dir / "stage.json", json.dumps(stage, ensure_ascii=False, indent=2) + "\n")
    record.update(
        {
            "status": status,
            "completed_at": completed_at,
            "assertions": assertions,
            "manifest_sha256": stage["manifest_sha256"],
            "stage_record_sha256": sha256_file(stage_dir / "stage.json"),
            "issues": stage["issues"],
        }
    )
    for plan in batch.get("plan", []):
        if plan.get("stage_id") == stage_id:
            plan["status"] = "completed"
    _save_batch(batch_dir, batch, now_ts)
    _append_event(
        batch_dir,
        {"type": "stage_completed", "at": completed_at, "stage_id": stage_id, "item": stage["item"], "status": status},
    )
    return dict(stage)


def submit_stage(
    batch_dir: str | Path,
    manifest_path: str | Path,
    item: str,
    files: dict[str, Any] | None = None,
    meta: dict[str, Any] | None = None,
    parts: list[dict[str, Any]] | None = None,
    *,
    mode: str | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Convenience for runners/tests: begin, write files/parts, seal."""
    record = begin_stage(batch_dir, manifest_path, item, mode=mode, now_ts=now_ts)
    stage_id = record["stage_id"]
    stage_dir = _stage_dir(batch_dir, stage_id)
    _write_files(stage_dir, files)
    for part in parts or []:
        add_stage_part(
            batch_dir,
            manifest_path,
            stage_id,
            {k: v for k, v in part.items() if k != "files"},
            part.get("files"),
            now_ts=now_ts,
        )
    return complete_stage(batch_dir, manifest_path, stage_id, meta, now_ts=now_ts)


# ---------------------------------------------------------------------------
# Stage content validation
# ---------------------------------------------------------------------------
def _stage_started_ts(stage: dict[str, Any]) -> float | None:
    return parse_iso(stage.get("started_at")) or parse_iso((stage.get("meta") or {}).get("started_at"))


def _check_generated_at(
    issues: Issues,
    value: Any,
    stage: dict[str, Any],
    now_ts: float,
    label: str,
    *,
    optional: bool = False,
) -> None:
    if value is None or value == "":
        if not optional:
            issues.add("INVALID_EVIDENCE", "TIMESTAMP_MISSING", f"{label} generated_at missing")
        return
    ts = parse_iso(value)
    if ts is None:
        issues.add("INVALID_EVIDENCE", "INVALID_TIMESTAMP", f"{label} generated_at is not ISO-8601", value=str(value))
        return
    start = _stage_started_ts(stage)
    if start is not None and ts < start - _FRESH_TOLERANCE_S:
        issues.add("INVALID_EVIDENCE", "STALE_EVIDENCE", f"{label} evidence precedes stage start", value=str(value))
    if ts > now_ts + _FUTURE_TOLERANCE_S:
        issues.add("INVALID_EVIDENCE", "FUTURE_EVIDENCE", f"{label} evidence timestamp is in the future", value=str(value))


def _check_stage_window(issues: Issues, batch: dict[str, Any], stage: dict[str, Any], now_ts: float) -> None:
    created = parse_iso(batch.get("created_at"))
    start = parse_iso(stage.get("started_at"))
    end = parse_iso(stage.get("completed_at"))
    if start is None or end is None:
        issues.add("INVALID_EVIDENCE", "STAGE_TIME_INVALID", "stage start/completed timestamps are invalid")
        return
    if end + 1e-6 < start:
        issues.add("INVALID_EVIDENCE", "STAGE_TIME_ORDER", "stage completed_at precedes started_at")
    if created is not None and start < created - _FRESH_TOLERANCE_S:
        issues.add("INVALID_EVIDENCE", "STAGE_STALE", "stage started before batch creation")
    if end > now_ts + _FUTURE_TOLERANCE_S:
        issues.add("INVALID_EVIDENCE", "STAGE_FUTURE", "stage completed in the future")
    meta_started = (stage.get("meta") or {}).get("started_at")
    meta_completed = (stage.get("meta") or {}).get("completed_at")
    if parse_iso(meta_started) is None or parse_iso(meta_completed) is None:
        issues.add("INVALID_EVIDENCE", "STAGE_META_TIME_INVALID", "stage meta start/completed timestamps are invalid")


def _load_stage_file(issues: Issues, stage_dir: Path, rel: str, label: str) -> Any:
    path = _safe_rel(rel)
    full = stage_dir / path
    if not full.is_file():
        issues.add("INVALID_EVIDENCE", f"{label}_MISSING", f"{label} file missing", path=path.as_posix())
        return None
    try:
        return load_json(full)
    except (OSError, ValueError) as exc:
        issues.add("INVALID_EVIDENCE", f"{label}_INVALID", f"{label} file invalid JSON: {exc}", path=path.as_posix())
        return None


def _resolve_inside(stage_dir: Path, value: str | Path) -> Path:
    path = Path(str(value))
    if not path.is_absolute():
        path = stage_dir / path
    return _resolve_within(path, [stage_dir])


def _validate_commit(issues: Issues, value: Any, batch: dict[str, Any], label: str) -> None:
    expected = batch["candidate"]["commit"]
    if str(value or "") != expected:
        issues.add("INVALID_EVIDENCE", "COMMIT_MISMATCH", f"{label} commit mismatch", expected=expected, actual=value)


def _validate_stage_content(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float | None,
) -> tuple[list[str], list[dict[str, Any]], dict[str, Any], list[dict[str, Any]]]:
    now_ts = time.time() if now_ts is None else float(now_ts)
    profile = _batch_execution_profile(batch, issues)
    meta = stage.get("meta") or {}
    if not isinstance(meta, dict):
        issues.add("INVALID_EVIDENCE", "STAGE_META_INVALID", "stage meta must be an object")
        meta = {}
    _check_stage_window(issues, batch, stage, now_ts)
    if meta.get("commit") != batch["candidate"]["commit"]:
        _validate_commit(issues, meta.get("commit"), batch, "stage meta")
    if meta.get("manifest_sha256") and meta.get("manifest_sha256") != batch["candidate"]["manifest_sha256"]:
        issues.add("INVALID_EVIDENCE", "MANIFEST_MISMATCH", "stage manifest_sha256 differs from batch")
    if meta.get("tool_version") and meta.get("tool_version") != batch.get("tool_version"):
        issues.add("INVALID_EVIDENCE", "TOOL_VERSION_MISMATCH", "stage tool_version differs from batch")
    if meta.get("mode") and meta.get("mode") != stage.get("mode"):
        issues.add("INVALID_EVIDENCE", "MODE_MISMATCH", "stage meta mode differs from stage mode")
    if str(meta.get("source_kind", "")) in ("legacy", "v2-acceptance-run", "diagnostic", "quick") or meta.get("legacy_path"):
        issues.add("INVALID_EVIDENCE", "LEGACY_STITCHING", "legacy/quick/diagnostic evidence cannot be adopted into a formal batch stage")
    if meta.get("blocked"):
        issues.add("BLOCKED_ENV", "STAGE_BLOCKED_ENV", str(meta.get("blocked_reason") or "stage reported environment block"))
    recovery = meta.get("recovery") if isinstance(meta.get("recovery"), dict) else {"complete": True, "pending": []}
    if recovery.get("complete") is not True or recovery.get("pending"):
        issues.add("RESTORE_FAILED", "STAGE_RESTORE_INCOMPLETE", "stage recovery is not complete", recovery=recovery)
    layer = stage.get("layer")
    item = stage["item"]
    build = meta.get("build") if isinstance(meta.get("build"), dict) else {}
    if build:
        if build.get("candidate_commit") and build.get("candidate_commit") != batch["candidate"]["commit"]:
            issues.add("INVALID_EVIDENCE", "COMMIT_MISMATCH", "stage build candidate_commit mismatch")
        fixed = batch.get("build") if isinstance(batch.get("build"), dict) else {}
        if fixed.get("status") == "fixed":
            fixed_test = fixed.get("test_build")
            fixed_release = fixed.get("release")
            if fixed_test and (layer == "device" or "test_build" in build) and build.get("test_build") != fixed_test:
                issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "stage test build differs from fixed batch build")
            if fixed_release and (layer == "release" or "release" in build) and build.get("release") != fixed_release:
                issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "stage release build differs from fixed batch build")
    binding = {
        "commit": batch["candidate"]["commit"],
        "manifest_sha256": batch["candidate"]["manifest_sha256"],
        "tool_version": batch.get("tool_version"),
        "execution_mode": profile.get("execution_mode", ""),
        "test_build": build.get("test_build") if isinstance(build.get("test_build"), dict) else None,
        "release": build.get("release") if isinstance(build.get("release"), dict) else None,
        "source_digest": build.get("source_digest", meta.get("source_digest", "")),
    }
    endpoints = meta.get("device_endpoints") if isinstance(meta.get("device_endpoints"), list) else []
    assertions: list[str] = []
    checks: list[dict[str, Any]] = []
    if layer == "gate":
        assertions, checks = _validate_gate_stage(batch, manifest, stage, stage_dir, issues, now_ts)
    elif layer == "story":
        if build.get("test_build"):
            issues.add("INVALID_EVIDENCE", "UNEXPECTED_BUILD_BINDING", "story stage must not bind APK build")
        assertions, checks = _validate_story_stage(batch, manifest, stage, stage_dir, issues, now_ts)
    elif layer == "device":
        if not isinstance(build.get("test_build"), dict):
            issues.add("INVALID_EVIDENCE", "TEST_BUILD_BINDING_MISSING", "device stage requires test_build APK binding")
        else:
            for key in ("sim_debug_apk_sha256", "location_apk_sha256"):
                if not _SHA256_RE.match(str(build["test_build"].get(key, ""))):
                    issues.add("INVALID_EVIDENCE", "TEST_BUILD_BINDING_INVALID", f"test_build.{key} must be sha256")
        assertions, checks, endpoints = _validate_device_stage(batch, manifest, stage, stage_dir, issues, now_ts)
    elif layer == "release":
        if not isinstance(build.get("release"), dict):
            issues.add("INVALID_EVIDENCE", "RELEASE_BINDING_MISSING", "release stage requires release APK/signature binding")
        assertions, checks = _validate_release_stage(batch, manifest, stage, stage_dir, issues, now_ts)
        endpoints = []
    return assertions, checks, binding, endpoints


# --- G items ---------------------------------------------------------------
def _validate_gate_stage(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float,
) -> tuple[list[str], list[dict[str, Any]]]:
    item = stage["item"]
    raw = _load_stage_file(issues, stage_dir, "evidence/pre-device-gates-report.json", "L0_REPORT")
    if not isinstance(raw, dict):
        return [], []
    summary = raw.get("summary") if isinstance(raw.get("summary"), dict) else {}
    gates = raw.get("gates") if isinstance(raw.get("gates"), list) else []
    if not summary or not isinstance(raw.get("gates"), list):
        issues.add("INVALID_EVIDENCE", "L0_REPORT_SHAPE", "gate report has unexpected shape")
        return [], []
    _validate_commit(issues, summary.get("commit"), batch, "L0 report")
    _check_generated_at(issues, summary.get("generated_at"), stage, now_ts, "L0 report")
    env = summary.get("environment")
    if isinstance(env, dict) and int(env.get("working_tree_dirty_files", 0) or 0) != 0:
        issues.add("INVALID_EVIDENCE", "L0_DIRTY", "gate report was produced from a dirty tree")
    gate_entries = [entry for entry in gates if isinstance(entry, dict)]
    if len(gate_entries) != 1 or gate_entries[0].get("id") != item:
        ids = [str(entry.get("id")) for entry in gate_entries]
        issues.add(
            "INVALID_EVIDENCE",
            "GATE_NOT_INDEPENDENT",
            f"gate stage {item} must contain exactly its own single gate result",
            actual=ids,
        )
        return [], []
    gate = gate_entries[0]
    if legacy_report is None:
        raise StagedError("report module unavailable")
    section = legacy_report.Section("gate")
    entry = legacy_report._evaluate_single_gate(section, manifest, gate, item)
    for issue in section.issues:
        issues.add(issue.get("level", "INVALID_EVIDENCE"), issue.get("code", "GATE_INVALID"), issue.get("message", "gate invalid"))
    if entry.get("status") != "PASS" and not issues.has_level("NEEDS_FIX", "INVALID_EVIDENCE"):
        issues.add("NEEDS_FIX", "GATE_FAILED", f"{item} did not pass", gate_status=entry.get("status"))
    exit_code = summary.get("exit_code")
    if exit_code is not None and int(exit_code) != 0 and entry.get("status") == "PASS" and not issues.has_level("INVALID_EVIDENCE"):
        issues.add("INVALID_EVIDENCE", "L0_EXIT_MISMATCH", f"gate report exit_code {exit_code} contradicts PASS gate")
    checks = [
        {"id": item, "ok": entry.get("status") == "PASS", "evidence": "evidence/pre-device-gates-report.json"}
    ]
    return [], checks


# --- S items ---------------------------------------------------------------
def _validate_story_stage(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float,
) -> tuple[list[str], list[dict[str, Any]]]:
    item = stage["item"]
    pc = _load_stage_file(issues, stage_dir, "evidence/pc.json", "PC_REPORT")
    envelope = _load_stage_file(issues, stage_dir, "evidence/pc-run.json", "PC_ENVELOPE")
    if not isinstance(pc, dict) or not isinstance(envelope, dict):
        return [], []
    _validate_commit(issues, pc.get("commit"), batch, "pc.json")
    _validate_commit(issues, envelope.get("commit"), batch, "pc-run.json")
    if str(envelope.get("mode", "PC")) != "PC":
        issues.add("INVALID_EVIDENCE", "PC_MODE_INVALID", "pc-run mode must be PC")
    _check_generated_at(issues, envelope.get("generated_at"), stage, now_ts, "pc-run.json")
    stories = pc.get("stories") if isinstance(pc.get("stories"), list) else []
    story_entries = [story for story in stories if isinstance(story, dict)]
    if len(story_entries) != 1 or story_entries[0].get("scenario") != item:
        issues.add(
            "INVALID_EVIDENCE",
            "STORY_NOT_INDEPENDENT",
            f"story stage {item} must contain exactly its own single story result",
            actual=[str(s.get("scenario")) for s in story_entries],
        )
        return [], []
    story = story_entries[0]
    status_text = str(story.get("status", ""))
    passed = int(story.get("passed", 0) or 0)
    failed = int(story.get("failed", 0) or 0)
    skipped = int(story.get("skipped", 0) or 0)
    if skipped != 0:
        issues.add("INVALID_EVIDENCE", "PC_SKIPPED_NOT_ZERO", f"{item} skipped={skipped}")
    assertions: list[str] = []
    evidence_ok = False
    evidence_dir = None
    try:
        evidence_dir = _resolve_inside(stage_dir, str(story.get("evidence", "")))
        evidence_ok = bool(str(story.get("evidence", ""))) and evidence_dir.is_dir()
    except StagedError:
        evidence_ok = False
    if not evidence_ok or evidence_dir is None:
        issues.add("INVALID_EVIDENCE", "PC_EVIDENCE_MISSING", f"{item} evidence directory missing or outside stage")
    if status_text == "PASS":
        if failed != 0 or skipped != 0 or passed <= 0:
            issues.add("INVALID_EVIDENCE", "PC_STORY_INCONSISTENT", f"{item} PASS counts inconsistent")
        if evidence_ok and evidence_dir is not None:
            checks_file = evidence_dir / "checks.json"
            if not checks_file.is_file():
                issues.add("INVALID_EVIDENCE", "PC_CHECKS_MISSING", f"{item} checks.json missing")
            else:
                try:
                    checks_data = load_json(checks_file)
                    if not isinstance(checks_data, dict) or checks_data.get("scenario") != item:
                        raise ValueError("scenario mismatch or malformed")
                    expected = item_expected_assertions(manifest, item)
                    actual = checks_data.get("assertion_ids")
                    if not isinstance(actual, list) or len(actual) != len(set(actual)) or set(actual) != set(expected) or len(actual) != len(expected):
                        issues.add("INVALID_EVIDENCE", "ASSERTIONS_MISMATCH", f"{item} assertion ids do not match manifest", expected=expected, actual=actual)
                    else:
                        assertions = list(actual)
                except (OSError, ValueError) as exc:
                    issues.add("INVALID_EVIDENCE", "PC_CHECKS_INVALID", f"{item} checks.json invalid: {exc}")
            tests_file = evidence_dir / "tests.json"
            if not tests_file.is_file():
                issues.add("INVALID_EVIDENCE", "PC_TESTS_MISSING", f"{item} tests.json missing")
            else:
                try:
                    stats = (load_json(tests_file) or {}).get("stats") or {}
                    expected_count = int(stats.get("expected", 0))
                    unexpected = int(stats.get("unexpected", 0))
                    skipped_count = int(stats.get("skipped", 0))
                    flaky = int(stats.get("flaky", 0))
                    if expected_count < 1:
                        issues.add("INVALID_EVIDENCE", "PC_TESTS_EMPTY", f"{item} has no expected tests")
                    if unexpected != 0 or flaky != 0:
                        issues.add("NEEDS_FIX", "PC_TESTS_FAILED", f"{item} unexpected={unexpected} flaky={flaky}")
                    if skipped_count != 0:
                        issues.add("INVALID_EVIDENCE", "PC_SKIPPED_NOT_ZERO", f"{item} tests skipped={skipped_count}")
                except (OSError, ValueError, TypeError) as exc:
                    issues.add("INVALID_EVIDENCE", "PC_TESTS_INVALID", f"{item} tests.json invalid: {exc}")
    elif status_text == "NEEDS_FIX":
        issues.add("NEEDS_FIX", "STORY_FAILED", f"{item} NEEDS_FIX")
    elif status_text == "BLOCKED_ENV":
        issues.add("BLOCKED_ENV", "STORY_BLOCKED", f"{item} BLOCKED_ENV")
    else:
        issues.add("INVALID_EVIDENCE", "STORY_STATUS", f"{item} unexpected status {status_text!r}")
    checks = [{"id": assertion, "ok": status_text == "PASS", "evidence": "evidence/pc.json"} for assertion in item_expected_assertions(manifest, item)]
    return assertions if status_text == "PASS" else [], checks


# --- R items ---------------------------------------------------------------
def _validate_release_stage(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float,
) -> tuple[list[str], list[dict[str, Any]]]:
    item = stage["item"]
    meta = stage.get("meta") or {}
    build = meta.get("build") if isinstance(meta.get("build"), dict) else {}
    release_binding = build.get("release") if isinstance(build.get("release"), dict) else {}
    audit = _load_stage_file(issues, stage_dir, "evidence/release-audit.json", "RELEASE_AUDIT")
    if not isinstance(audit, dict):
        return [], []
    if audit.get("kind") != "release-apk-audit":
        issues.add("INVALID_EVIDENCE", "RELEASE_AUDIT_KIND", "release-audit kind mismatch")
    audit_commit = audit.get("commit") if isinstance(audit.get("commit"), dict) else {}
    _validate_commit(issues, audit_commit.get("full"), batch, "release audit")
    _check_generated_at(issues, audit.get("generated_at"), stage, now_ts, "release audit")
    audit_status = str(audit.get("status", ""))
    if audit_status == "BLOCKED_ENV":
        issues.add("BLOCKED_ENV", "RELEASE_AUDIT_BLOCKED", "release audit reported BLOCKED_ENV")
    elif audit_status == "FAIL":
        issues.add("NEEDS_FIX", "RELEASE_AUDIT_FAILED", "release audit failed")
    elif audit_status != "PASS":
        issues.add("INVALID_EVIDENCE", "RELEASE_AUDIT_STATUS", f"unexpected audit status {audit_status!r}")
    if audit.get("diagnostic_only") is True:
        issues.add("BLOCKED_ENV", "RELEASE_DIAGNOSTIC_ONLY", "release audit is diagnostic-only")
    signature = audit.get("signature") if isinstance(audit.get("signature"), dict) else {}
    apk_info = audit.get("apk") if isinstance(audit.get("apk"), dict) else {}
    apk_sha = str(apk_info.get("sha256", ""))
    binding = audit.get("binding") if isinstance(audit.get("binding"), dict) else {}
    expected_digest = str(audit.get("binding_digest", ""))
    if not _SHA256_RE.match(apk_sha):
        issues.add("INVALID_EVIDENCE", "RELEASE_APK_SHA_MISSING", "release audit APK SHA-256 missing")
    binding_ok = False
    if not binding or not expected_digest:
        issues.add("INVALID_EVIDENCE", "RELEASE_BINDING_MISSING", "release audit binding/binding_digest missing")
    elif release_audit is not None:
        actual_digest = release_audit.binding_digest(binding)
        if actual_digest != expected_digest:
            issues.add("INVALID_EVIDENCE", "RELEASE_BINDING_TAMPERED", "release binding digest mismatch")
        else:
            binding_ok = True
    if str(binding.get("commit_full", "")) != batch["candidate"]["commit"]:
        issues.add("INVALID_EVIDENCE", "COMMIT_MISMATCH", "release binding commit mismatch")
    if str(binding.get("apk_sha256", "")) != apk_sha:
        issues.add("INVALID_EVIDENCE", "RELEASE_APK_SHA_MISMATCH", "release binding APK sha differs from audit APK")
    apk_ref = str(apk_info.get("path", ""))
    apk_path = None
    apk_outside = False
    if apk_ref:
        candidate = Path(apk_ref)
        if not candidate.is_absolute():
            candidate = stage_dir / candidate
        try:
            apk_path = _resolve_within(candidate, [stage_dir, _batch_dir(batch_dir_from_stage(stage_dir))])
        except StagedError:
            apk_path = None
            apk_outside = True
    if apk_outside:
        issues.add("INVALID_EVIDENCE", "RELEASE_APK_NOT_ARCHIVED", "release APK path escapes the batch/stage roots")
        apk_path = None
    elif apk_path is None or not apk_path.is_file():
        issues.add("INVALID_EVIDENCE", "RELEASE_APK_MISSING", "release APK referenced by audit is missing")
    else:
        try:
            actual_sha = sha256_file(apk_path)
        except OSError:
            actual_sha = ""
        if actual_sha != apk_sha:
            issues.add("INVALID_EVIDENCE", "RELEASE_APK_SHA_MISMATCH", "APK SHA-256 differs from audit binding", expected=apk_sha, actual=actual_sha)
        # APK must be archived inside the immutable stage evidence package.
        if not _is_within(apk_path, stage_dir):
            issues.add("INVALID_EVIDENCE", "RELEASE_APK_NOT_ARCHIVED", "release APK must be contained in the independent stage package")
    # Release binding declared by the stage must match the audit and be signable.
    if not release_binding:
        issues.add("INVALID_EVIDENCE", "RELEASE_BINDING_MISSING", "stage meta release binding missing")
    else:
        if str(release_binding.get("apk_sha256", "")) != apk_sha:
            issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "stage release binding APK differs from audit")
        if str(release_binding.get("binding_digest", "")) != expected_digest:
            issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "stage release binding digest differs from audit")
        if release_binding.get("signature_verified") is not True:
            issues.add("INVALID_EVIDENCE", "RELEASE_SIGNATURE_UNVERIFIED", "stage release binding signature not verified")
        certs = release_binding.get("certificates_sha256")
        if not isinstance(certs, list) or not certs:
            issues.add("INVALID_EVIDENCE", "RELEASE_CERT_MISSING", "stage release binding certificates missing")
        if binding_ok and isinstance(binding.get("signature_certificates_sha256"), list):
            if sorted(map(str, certs or [])) != sorted(map(str, binding.get("signature_certificates_sha256", []))):
                issues.add("INVALID_EVIDENCE", "RELEASE_CERT_MISMATCH", "stage release certificates differ from audit binding")
    if signature.get("verified") is not True:
        issues.add("INVALID_EVIDENCE", "RELEASE_SIGNATURE_STATE", "audit PASS without verified signature")
    if audit_status == "PASS" and not signature.get("certificates_sha256"):
        issues.add("INVALID_EVIDENCE", "RELEASE_CERT_MISSING", "audit PASS without signature certificates")
    required_checks = list(manifest.get("required", {}).get("release_checks", []))
    checks_raw = audit.get("checks") if isinstance(audit.get("checks"), list) else []
    check_map: dict[str, dict[str, Any]] = {}
    for check in checks_raw:
        if not isinstance(check, dict) or not isinstance(check.get("id"), str):
            issues.add("INVALID_EVIDENCE", "RELEASE_CHECK_SHAPE", "malformed release audit check")
            continue
        cid = check["id"]
        if cid in check_map:
            issues.add("INVALID_EVIDENCE", "RELEASE_CHECK_DUPLICATE", f"duplicate release check {cid}")
            continue
        if cid not in required_checks:
            issues.add("INVALID_EVIDENCE", "RELEASE_CHECK_UNKNOWN", f"unexpected release check {cid}")
            continue
        check_map[cid] = check
        check_status = str(check.get("status", ""))
        if check_status == "FAIL":
            issues.add("NEEDS_FIX", "RELEASE_CHECK_FAILED", f"{cid} failed")
        elif check_status == "DIAGNOSTIC":
            issues.add("BLOCKED_ENV", "RELEASE_CHECK_DIAGNOSTIC", f"{cid} diagnostic only")
        elif check_status != "PASS":
            issues.add("INVALID_EVIDENCE", "RELEASE_CHECK_STATUS", f"{cid} unexpected status {check_status!r}")
    target = check_map.get(item)
    if target is None:
        issues.add("INVALID_EVIDENCE", "RELEASE_ITEM_MISSING", f"release check {item} missing from audit")
    elif str(target.get("status")) != "PASS":
        if str(target.get("status")) == "FAIL":
            issues.add("NEEDS_FIX", "RELEASE_CHECK_FAILED", f"{item} failed")
        else:
            issues.add("BLOCKED_ENV" if str(target.get("status")) == "DIAGNOSTIC" else "INVALID_EVIDENCE", "RELEASE_ITEM_STATUS", f"{item} status {target.get('status')}")
    # Each stage is independently executable/archived but the audit must contain the item check.
    if item == "R03" and signature.get("verified") is not True:
        issues.add("INVALID_EVIDENCE", "RELEASE_SIGNATURE_STATE", "R03 requires verified signature")
    checks = [
        {
            "id": item,
            "ok": bool(target and target.get("status") == "PASS"),
            "evidence": "evidence/release-audit.json",
        }
    ]
    return [], checks


def batch_dir_from_stage(stage_dir: Path) -> Path:
    # stages/<stage_id> -> batch root
    return stage_dir.parent.parent


# --- Device endpoints, D04, D02 chain and other D items --------------------
def _endpoint_is_emulator(endpoint: dict[str, Any]) -> bool | None:
    if isinstance(endpoint.get("is_emulator"), bool):
        return endpoint["is_emulator"]
    markers = endpoint.get("hardware_markers")
    if isinstance(markers, dict) and isinstance(markers.get("is_emulator"), bool):
        return markers["is_emulator"]
    return None


def _probe_capability(batch: dict[str, Any], endpoint_type: str, issues: Issues, label: str) -> None:
    probe = batch.get("probe") if isinstance(batch.get("probe"), dict) else {}
    if not probe or probe.get("status") == "MISSING" or not probe.get("sha256"):
        issues.add("BLOCKED_ENV", "PROBE_MISSING", f"{label} requires an accepted feasibility probe before formal execution")
        return
    if probe.get("status") != "PASS":
        issues.add("BLOCKED_ENV", "PROBE_BLOCKED", f"batch probe status is {probe.get('status')!r}; formal stages are blocked")
    capabilities = probe.get("capabilities") if isinstance(probe.get("capabilities"), dict) else {}
    cap = capabilities.get(endpoint_type) if isinstance(capabilities.get(endpoint_type), dict) else {}
    if cap.get("status") != "PASS":
        issues.add(
            "BLOCKED_ENV",
            "PROBE_CAPABILITY_BLOCKED",
            f"probe does not prove endpoint capability {endpoint_type}",
            detail=cap.get("reason") or cap.get("blockers") or cap,
        )
        return
    if endpoint_type in ("android_emulator", "real_device"):
        # In dual_online mode, a verified read-only quick probe satisfies the real_device precondition.
        if (
            endpoint_type == "real_device"
            and probe.get("probe_mode") == "dual_online"
            and _is_dual_online_batch(batch)
        ):
            try:
                _validate_dual_online_probe_binding(probe, str((batch.get("candidate") or {}).get("commit", "")))
            except StagedError as exc:
                issues.add("INVALID_EVIDENCE", "PROBE_BUILD_MISMATCH", str(exc))
            return
        business = cap.get("business_feasibility") if isinstance(cap.get("business_feasibility"), dict) else {}
        if cap.get("evidence_kind") != "business_feasibility" or business.get("status") != "PASS":
            issues.add(
                "BLOCKED_ENV",
                "PROBE_STATIC_ONLY",
                f"probe for {endpoint_type} only records static checks; business feasibility evidence is required",
                detail=business.get("blockers") or business or cap.get("static_checks"),
            )
            return
        expected_commit = str((batch.get("candidate") or {}).get("commit", ""))
        probe_commit = str(business.get("candidate_commit") or probe.get("candidate_commit") or "")
        if expected_commit and probe_commit != expected_commit:
            issues.add(
                "INVALID_EVIDENCE",
                "PROBE_COMMIT_MISMATCH",
                f"business feasibility probe commit {probe_commit!r} does not match candidate {expected_commit!r}",
            )
            return
        try:
            _validate_probe_binding(probe, expected_commit, batch.get("build", {}))
        except StagedError as exc:
            issues.add("INVALID_EVIDENCE", "PROBE_BUILD_MISMATCH", str(exc))


def _validate_probe_binding(probe, commit, fixed=None):
    binding = probe.get("build_binding")
    if probe.get("schema_version") != 3 or probe.get("candidate_commit") != commit or not isinstance(binding, dict):
        raise StagedError("probe version, candidate or build binding missing/mismatched")
    caps = probe.get("capabilities")
    if not isinstance(caps, dict) or not any(
        isinstance(caps.get(name), dict) and caps[name].get("status") == "PASS"
        for name in ("android_emulator", "real_device")
    ):
        raise StagedError("missing probe capabilities")
    for name in ("android_emulator", "real_device"):
        cap = caps.get(name)
        if not isinstance(cap, dict) or cap.get("status") != "PASS":
            continue
        result = _evaluate_business_feasibility(name, cap.get("business_feasibility"), commit)
        if cap.get("evidence_kind") != "business_feasibility" or result["status"] != "PASS" or result["build_binding"] != binding:
            raise StagedError(f"{name} business evidence is incomplete or inconsistent")
    if fixed is not None:
        expected = fixed.get("test_build") or {}
        if (fixed.get("status") != "fixed" or fixed.get("candidate_commit") != commit
                or binding.get("sha256") != fixed.get("source_sha256")
                or any(binding.get(k) != expected.get(k) for k in ("sim_debug_apk_sha256", "location_apk_sha256"))):
            raise StagedError("probe does not match fixed batch build")


def _verify_probe_file(batch: dict[str, Any], batch_dir: Path, issues: Issues) -> None:
    probe = batch.get("probe") if isinstance(batch.get("probe"), dict) else {}
    rel = str(probe.get("path", ""))
    expected = str(probe.get("sha256", ""))
    if not rel and probe.get("status") == "MISSING":
        return
    if not rel or not expected:
        return
    path = batch_dir / rel
    if not path.is_file():
        issues.add("INVALID_EVIDENCE", "PROBE_TAMPERED", "probe document referenced by batch is missing", path=str(path))
        return
    if sha256_file(path) != expected:
        issues.add("INVALID_EVIDENCE", "PROBE_TAMPERED", "probe document hash differs from batch binding")
        return
    doc = load_json(path)
    if not isinstance(doc, dict) or any(doc.get(key) != probe.get(key) for key in ("status", "candidate_commit", "capabilities", "build_binding", "schema_version")):
        issues.add("INVALID_EVIDENCE", "PROBE_TAMPERED", "batch projection differs from probe file")


def _validate_endpoint_policy(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    item: str,
    endpoints_raw: Any,
    issues: Issues,
    *,
    label: str,
    require_roles: list[str] | None = None,
    only_real: bool = False,
    at_least_real: int = 1,
) -> dict[str, dict[str, Any]]:
    config = (manifest.get("staged_acceptance") or {}).get("endpoints") or {}
    if not isinstance(endpoints_raw, list) or not endpoints_raw:
        issues.add("INVALID_EVIDENCE", "ENDPOINTS_MISSING", f"{label} endpoints missing")
        return {}
    normalized: dict[str, dict[str, Any]] = {}
    serials: list[str] = []
    non_real: list[str] = []
    for raw in endpoints_raw:
        if not isinstance(raw, dict):
            issues.add("INVALID_EVIDENCE", "ENDPOINT_SHAPE", f"{label} endpoint malformed")
            continue
        role = str(raw.get("role", ""))
        serial = str(raw.get("serial", "")).strip()
        endpoint_type = str(raw.get("endpoint_type", "")).strip()
        if role not in ("A", "B"):
            issues.add("INVALID_EVIDENCE", "ENDPOINT_ROLE", f"{label} endpoint role invalid: {role!r}")
            continue
        if role in normalized:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_DUPLICATE_ROLE", f"{label} duplicate endpoint role {role}")
            continue
        if not serial:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_SERIAL_MISSING", f"{label} endpoint {role} serial missing")
            continue
        if not endpoint_type:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_TYPE_MISSING", f"{label} endpoint {role} endpoint_type missing (non-real must never impersonate real device)")
            continue
        if endpoint_type not in config:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_TYPE_UNKNOWN", f"{label} endpoint type unknown: {endpoint_type!r}")
            continue
        is_emulator = _endpoint_is_emulator(raw)
        if is_emulator is None:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_CLASSIFICATION_MISSING", f"{label} endpoint {role} lacks hardware emulator classification")
            continue
        info = config[endpoint_type]
        is_real = bool(info.get("is_real_device"))
        if endpoint_type == "real_device" and is_emulator:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_MISCLASSIFIED", f"{label} endpoint {role} claims real_device but hardware markers indicate emulator")
            continue
        if endpoint_type == "android_emulator" and not is_emulator:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_MISCLASSIFIED", f"{label} endpoint {role} claims android_emulator but hardware markers do not")
            continue
        if item not in (info.get("allowed_items") or []) and not (is_real and item[:1] == "D"):
            issues.add("INVALID_EVIDENCE", "ENDPOINT_NOT_ALLOWED", f"{label} endpoint type {endpoint_type} not allowed for {item}")
            continue
        if only_real and not is_real:
            issues.add("INVALID_EVIDENCE", "ENDPOINT_NOT_REAL", f"{label} {item} requires only real devices; got {endpoint_type}")
            continue
        if not is_real:
            non_real.append(endpoint_type)
            max_non_real = int(info.get("max_per_item", 1))
            if len(non_real) > max_non_real:
                issues.add("INVALID_EVIDENCE", "ENDPOINT_NON_REAL_COUNT", f"{label} at most {max_non_real} non-real endpoint allowed")
            if info.get("requires_approval"):
                approvals = (batch.get("approvals") or {}).get(item, [])
                if endpoint_type not in approvals:
                    issues.add("INVALID_EVIDENCE", "ENDPOINT_NOT_APPROVED", f"{label} endpoint type {endpoint_type} requires explicit item approval")
            if info.get("requires_probe") or True:
                _probe_capability(batch, endpoint_type, issues, f"{label}/{endpoint_type}")
        else:
            _probe_capability(batch, "real_device", issues, label)
        normalized[role] = {
            **raw,
            "role": role,
            "serial": serial,
            "endpoint_type": endpoint_type,
            "is_emulator": is_emulator,
            "is_real_device": is_real,
        }
        serials.append(serial)
    if len(set(serials)) != len(serials):
        issues.add("INVALID_EVIDENCE", "ENDPOINT_DUPLICATE_SERIAL", f"{label} devices must have distinct serials", serials=serials)
    if require_roles is not None and sorted(normalized.keys()) != sorted(require_roles):
        issues.add("INVALID_EVIDENCE", "ENDPOINT_ROLES", f"{label} roles must be {require_roles}", actual=sorted(normalized.keys()))
    real_count = sum(1 for ep in normalized.values() if ep.get("is_real_device"))
    if real_count < at_least_real:
        issues.add("INVALID_EVIDENCE", "ENDPOINT_REAL_REQUIRED", f"{label} requires at least {at_least_real} real device endpoint")
    if non_real and real_count < 1:
        issues.add("INVALID_EVIDENCE", "ENDPOINT_NON_REAL_PAIR", f"{label} non-real endpoint requires the other end to be a real device")
    return normalized


def _find_restore_entry(recovery: Any, role: str, serial: str) -> dict[str, Any] | None:
    if not isinstance(recovery, dict):
        return None
    for entry in recovery.get("devices", []) or []:
        if not isinstance(entry, dict):
            continue
        if str(entry.get("role", "")) == role and str(entry.get("serial", "")) == serial:
            return entry
        if str(entry.get("serial", "")) == serial and not entry.get("role"):
            return entry
    return None


def _require_device_restore(
    issues: Issues,
    recovery: Any,
    endpoints: dict[str, dict[str, Any]],
    label: str,
) -> None:
    if not isinstance(recovery, dict) or recovery.get("complete") is not True or recovery.get("pending"):
        issues.add("RESTORE_FAILED", "DEVICE_RESTORE_INCOMPLETE", f"{label} recovery incomplete", recovery=recovery)
        return
    for role, endpoint in endpoints.items():
        entry = _find_restore_entry(recovery, role, endpoint["serial"])
        if entry is None:
            issues.add("RESTORE_FAILED", "DEVICE_RESTORE_MISSING", f"{label} lacks restore record for {role}/{endpoint['serial']}")
        elif entry.get("restore_complete") is not True:
            issues.add("RESTORE_FAILED", "DEVICE_RESTORE_FAILED", f"{label} restore failed for {role}/{endpoint['serial']}")


def _validate_device_result(
    issues: Issues,
    stage_dir: Path,
    result_path: Path,
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    *,
    scenario: str,
    expected_assertions: list[str],
    label: str,
) -> tuple[dict[str, Any] | None, list[str], list[dict[str, Any]]]:
    if not _is_within(result_path, stage_dir) or not result_path.is_file():
        issues.add("INVALID_EVIDENCE", "DEVICE_RESULT_MISSING", f"{label} result.json missing or outside stage")
        return None, [], []
    try:
        result = load_json(result_path)
        if not isinstance(result, dict):
            raise ValueError("result.json must be an object")
    except (OSError, ValueError) as exc:
        issues.add("INVALID_EVIDENCE", "DEVICE_RESULT_INVALID", f"{label} result.json invalid: {exc}")
        return None, [], []
    _validate_commit(issues, result.get("commit"), batch, label)
    if str(result.get("mode", "")) != stage.get("mode"):
        issues.add("INVALID_EVIDENCE", "DEVICE_MODE_INVALID", f"{label} result mode mismatch", expected=stage.get("mode"), actual=result.get("mode"))
    if result.get("scenario") != scenario:
        issues.add("INVALID_EVIDENCE", "DEVICE_SCENARIO_MISMATCH", f"{label} result scenario mismatch", expected=scenario, actual=result.get("scenario"))
    if not str(result.get("run_id", "")).strip():
        issues.add("INVALID_EVIDENCE", "DEVICE_RUN_ID", f"{label} result run_id missing")
    start = _stage_started_ts(stage)
    try:
        mtime = result_path.stat().st_mtime
    except OSError:
        mtime = 0.0
    if start is not None and mtime < start - _FRESH_TOLERANCE_S:
        issues.add("INVALID_EVIDENCE", "DEVICE_RESULT_STALE", f"{label} result file precedes stage start")
    status_text = str(result.get("status", ""))
    passed = int(result.get("passed", 0) or 0)
    failed = int(result.get("failed", 0) or 0)
    skipped = int(result.get("skipped", 0) or 0)
    assertions: list[str] = []
    checks: list[dict[str, Any]] = []
    if status_text == "PASS":
        if failed != 0 or skipped != 0 or passed <= 0:
            issues.add("INVALID_EVIDENCE", "DEVICE_INCONSISTENT", f"{label} PASS with passed={passed}, failed={failed}, skipped={skipped}")
        actual_assertions = result.get("assertion_ids")
        if not isinstance(actual_assertions, list) or not actual_assertions or any(not isinstance(a, str) or not a.strip() for a in actual_assertions):
            issues.add("INVALID_EVIDENCE", "ASSERTIONS_INVALID", f"{label} assertion_ids empty or invalid")
        elif len(actual_assertions) != len(set(actual_assertions)) or set(actual_assertions) != set(expected_assertions) or len(actual_assertions) != len(expected_assertions):
            issues.add("INVALID_EVIDENCE", "ASSERTIONS_MISMATCH", f"{label} assertion_ids do not match manifest", expected=expected_assertions, actual=actual_assertions)
        else:
            assertions = list(actual_assertions)
        raw_checks = result.get("checks") if isinstance(result.get("checks"), list) else []
        seen: set[str] = set()
        valid_checks = True
        for check in raw_checks:
            if not isinstance(check, dict):
                issues.add("INVALID_EVIDENCE", "DEVICE_CHECK_SHAPE", f"{label} malformed check")
                valid_checks = False
                continue
            cid = check.get("id")
            if not isinstance(cid, str) or not cid.strip() or cid in seen:
                issues.add("INVALID_EVIDENCE", "DEVICE_CHECK_INVALID", f"{label} check id missing or duplicate")
                valid_checks = False
                continue
            seen.add(cid)
            ok = check.get("ok")
            evidence = check.get("evidence")
            if not isinstance(ok, bool) or not isinstance(evidence, str) or not evidence.strip():
                issues.add("INVALID_EVIDENCE", "DEVICE_CHECK_INVALID", f"{label} check {cid} malformed or empty evidence")
                valid_checks = False
                continue
            checks.append({"id": cid, "ok": ok, "evidence": evidence})
        if valid_checks and (seen != set(expected_assertions) or len(checks) != len(expected_assertions)):
            issues.add("INVALID_EVIDENCE", "DEVICE_CHECKS_MISMATCH", f"{label} checks do not exactly match assertions")
        elif any(not check["ok"] for check in checks):
            issues.add("INVALID_EVIDENCE", "DEVICE_CHECKS_MISMATCH", f"{label} PASS with failed check")
    elif status_text == "NEEDS_FIX":
        issues.add("NEEDS_FIX", "DEVICE_SCENARIO_FAILED", f"{label} NEEDS_FIX")
    elif status_text == "BLOCKED_ENV":
        issues.add("BLOCKED_ENV", "DEVICE_SCENARIO_BLOCKED", f"{label} BLOCKED_ENV", error=result.get("error"))
    elif status_text == "INVALID_EVIDENCE":
        issues.add("INVALID_EVIDENCE", "DEVICE_SCENARIO_INVALID", f"{label} INVALID_EVIDENCE")
    else:
        issues.add("INVALID_EVIDENCE", "DEVICE_SCENARIO_STATUS", f"{label} unexpected status {status_text!r}")
    return result, assertions, checks


def _validate_d04_coverage(
    issues: Issues,
    manifest: dict[str, Any],
    coverage: Any,
    role: str,
    label: str,
) -> None:
    staged_d04 = (manifest.get("staged_acceptance") or {}).get("d04") or {}
    thresholds = manifest.get("thresholds") or {}
    required_duration = float(max(float(staged_d04.get("duration_s", 120)), float(thresholds.get("release_d04_duration_s", 120))))
    exp_samples = int(max(int(staged_d04.get("expected_samples", 120)), int(thresholds.get("release_expected_samples", 120))))
    req_samples = int(max(int(staged_d04.get("required_samples", 114)), int(thresholds.get("release_required_samples", 114))))
    exp_windows = int(max(int(staged_d04.get("expected_windows", 24)), int(thresholds.get("release_expected_windows", 24))))
    req_windows = int(max(int(staged_d04.get("required_windows", 23)), int(thresholds.get("release_required_windows", 23))))
    min_ratio = float(max(float(staged_d04.get("coverage_min_ratio", 0.95)), float(thresholds.get("coverage_min_ratio", 0.95))))
    min_injection = float(max(float(staged_d04.get("injection_min_ratio", 0.99)), float(thresholds.get("injection_min_ratio", 0.99))))
    max_gap_limit = float(min(float(staged_d04.get("max_gap_s", 30.0)), float(thresholds.get("max_gap_s", 30.0))))
    if not isinstance(coverage, dict):
        issues.add("INVALID_EVIDENCE", "D04_COVERAGE_MISSING", f"{label} coverage missing")
        return
    window = coverage.get("window") if isinstance(coverage.get("window"), dict) else {}
    samples = coverage.get("samples") if isinstance(coverage.get("samples"), dict) else {}
    windows = coverage.get("windows") if isinstance(coverage.get("windows"), dict) else {}
    injection = coverage.get("injection") if isinstance(coverage.get("injection"), dict) else {}
    cthresholds = coverage.get("thresholds") if isinstance(coverage.get("thresholds"), dict) else {}
    expected_duration = window.get("expected_duration_s")
    if not isinstance(expected_duration, (int, float)) or float(expected_duration) < required_duration - 1e-6:
        issues.add("INVALID_EVIDENCE", "D04_DURATION_SHORT", f"{label} expected duration {expected_duration!r} < {required_duration}")
    start_ns = window.get("start_elapsed_ns")
    end_ns = window.get("end_elapsed_ns")
    span_s = (float(end_ns) - float(start_ns)) / 1e9 if isinstance(start_ns, (int, float)) and isinstance(end_ns, (int, float)) else None
    if span_s is None or span_s < required_duration - 1.5:
        issues.add("INVALID_EVIDENCE", "D04_WINDOW_SHORT", f"{label} fixed window span {span_s!r}s < {required_duration}s")
    exp_samples_block = samples.get("expected")
    valid_samples = samples.get("valid")
    if not isinstance(exp_samples_block, (int, float)) or int(exp_samples_block) < exp_samples:
        issues.add("INVALID_EVIDENCE", "D04_SAMPLE_DENOMINATOR_SHORT", f"{label} samples.expected {exp_samples_block!r} < {exp_samples}")
    if not isinstance(valid_samples, (int, float)) or int(valid_samples) < req_samples:
        issues.add("INVALID_EVIDENCE", "D04_SAMPLES_SHORT", f"{label} valid samples {valid_samples!r} < {req_samples}")
    exp_windows_block = windows.get("expected")
    valid_windows = windows.get("valid")
    if not isinstance(exp_windows_block, (int, float)) or int(exp_windows_block) < exp_windows:
        issues.add("INVALID_EVIDENCE", "D04_WINDOW_DENOMINATOR_SHORT", f"{label} windows.expected {exp_windows_block!r} < {exp_windows}")
    if not isinstance(valid_windows, (int, float)) or int(valid_windows) < req_windows:
        issues.add("INVALID_EVIDENCE", "D04_WINDOWS_SHORT", f"{label} valid windows {valid_windows!r} < {req_windows}")
    for key, block in (("samples", samples), ("windows", windows)):
        ratio = block.get("ratio")
        if not isinstance(ratio, (int, float)):
            issues.add("INVALID_EVIDENCE", "D04_METRIC_MISSING", f"{label}.{key}.ratio missing")
        elif float(ratio) < min_ratio - 1e-9:
            issues.add("INVALID_EVIDENCE", "D04_METRIC_BELOW_THRESHOLD", f"{label}.{key}.ratio {ratio} < {min_ratio}")
        expected = block.get("expected")
        valid = block.get("valid")
        if isinstance(expected, (int, float)) and expected > 0 and isinstance(valid, (int, float)):
            computed = float(valid) / float(expected)
            if computed < min_ratio - 1e-9 or abs(computed - float(ratio or 0)) > 1e-3:
                issues.add("INVALID_EVIDENCE", "D04_RATIO_INCONSISTENT", f"{label}.{key} ratio {ratio} disagrees with {valid}/{expected}")
    injection_ratio = injection.get("ratio")
    if not isinstance(injection_ratio, (int, float)):
        issues.add("INVALID_EVIDENCE", "D04_METRIC_MISSING", f"{label}.injection.ratio missing")
    elif float(injection_ratio) < min_injection - 1e-9:
        issues.add("INVALID_EVIDENCE", "D04_INJECTION_BELOW_THRESHOLD", f"{label}.injection.ratio {injection_ratio} < {min_injection}")
    inj_expected = injection.get("expected")
    inj_count = injection.get("count")
    if isinstance(inj_expected, (int, float)) and inj_expected > 0 and isinstance(inj_count, (int, float)):
        computed_inj = float(inj_count) / float(inj_expected)
        if computed_inj < min_injection - 1e-9 or abs(computed_inj - float(injection_ratio or 0)) > 1e-3:
            issues.add("INVALID_EVIDENCE", "D04_RATIO_INCONSISTENT", f"{label}.injection ratio {injection_ratio} disagrees with {inj_count}/{inj_expected}")
    max_gap = coverage.get("max_gap_s")
    if not isinstance(max_gap, (int, float)) or float(max_gap) > max_gap_limit + 1e-9:
        issues.add("INVALID_EVIDENCE", "D04_MAX_GAP", f"{label} max_gap_s {max_gap!r} > {max_gap_limit}")
    if int(cthresholds.get("required_samples", 0) or 0) < req_samples:
        issues.add("INVALID_EVIDENCE", "D04_SAMPLE_REQUIRED_SHORT", f"{label} required_samples {cthresholds.get('required_samples')!r} < {req_samples}")
    if int(cthresholds.get("required_windows", 0) or 0) < req_windows:
        issues.add("INVALID_EVIDENCE", "D04_WINDOW_REQUIRED_SHORT", f"{label} required_windows {cthresholds.get('required_windows')!r} < {req_windows}")
    if coverage.get("pass") is not True:
        issues.add("INVALID_EVIDENCE", "D04_NOT_PASSING", f"{label} coverage.pass is not true")


def _validate_d04_stage(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float,
) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    meta = stage.get("meta") or {}
    endpoints = _validate_endpoint_policy(
        batch,
        manifest,
        "D04",
        meta.get("device_endpoints"),
        issues,
        label="D04",
        require_roles=["A", "B"],
        only_real=True,
        at_least_real=2,
    )
    _require_device_restore(issues, meta.get("recovery"), endpoints, "D04")
    for p_issue in verify_stage_parts(batch_dir_from_stage(stage_dir), stage["stage_id"]):
        issues.add(p_issue["level"], p_issue["code"], p_issue["message"])
    parts = [part for part in stage.get("parts", []) if part.get("kind") == "device"]
    by_role = {str(part.get("role") or part.get("id")): part for part in parts}
    missing_parts = [role for role in ("A", "B") if role not in by_role]
    if missing_parts:
        issues.add("INVALID_EVIDENCE", "D04_DEVICE_PARTS_MISSING", f"D04 requires staged evidence for both devices; missing {missing_parts}")
    intervals: list[tuple[float, float, str]] = []
    assertions_all: list[str] = []
    checks_all: list[dict[str, Any]] = []
    expected_assertions = item_expected_assertions(manifest, "D04")
    for role in ("A", "B"):
        part = by_role.get(role)
        if not part:
            continue
        result_rel = part.get("result") or f"evidence/device-{role}/result.json"
        try:
            result_path = _resolve_inside(stage_dir, result_rel)
        except StagedError:
            issues.add("INVALID_EVIDENCE", "D04_RESULT_OUTSIDE", f"D04 {role} result outside stage")
            continue
        result, assertions, checks = _validate_device_result(
            issues, stage_dir, result_path, batch, manifest, stage,
            scenario="D04", expected_assertions=expected_assertions, label=f"D04/{role}",
        )
        if result is None:
            continue
        assertions_all.extend(assertions)
        checks_all.extend(checks)
        details = result.get("details") if isinstance(result.get("details"), dict) else {}
        coverage = details.get("coverage_" + role)
        _validate_d04_coverage(issues, manifest, coverage, role, f"D04/{role}")
        if isinstance(coverage, dict) and coverage.get("pass") is not True:
            issues.add("INVALID_EVIDENCE", "D04_NOT_PASSING", f"D04/{role} coverage.pass is not true")
        # Independent lock/power/time/native/injection/server-segment evidence must exist inside the part package.
        part_dir = result_path.parent
        required_files = {
            "lock-proof.json": "lock proof",
            "native-snapshot.ndjson": "native snapshot",
            "injection.ndjson": "independent injection log",
            "server-segments.json": "server segment manifest evidence",
        }
        for filename, desc in required_files.items():
            evidence_path = part_dir / filename
            if not evidence_path.is_file() or evidence_path.stat().st_size == 0:
                issues.add("INVALID_EVIDENCE", "D04_INDEPENDENT_EVIDENCE_MISSING", f"D04/{role} missing {desc} evidence", file=filename)
        lock_path = part_dir / "lock-proof.json"
        if lock_path.is_file():
            try:
                lock = load_json(lock_path)
                if not isinstance(lock, dict):
                    raise ValueError("lock proof must be an object")
                if lock.get("role") not in (None, role):
                    issues.add("INVALID_EVIDENCE", "D04_LOCK_PROOF_ROLE", f"D04/{role} lock proof role mismatch")
                if lock.get("keyguard_showing") is not True or lock.get("screen_asleep") is not True:
                    issues.add("INVALID_EVIDENCE", "D04_LOCK_PROOF_INVALID", f"D04/{role} lacks real locked-screen proof")
                if lock.get("battery_unplugged") is not True:
                    issues.add("INVALID_EVIDENCE", "D04_POWER_PROOF_INVALID", f"D04/{role} lacks battery unplugged proof")
                window_s = lock.get("window_s")
                staged_d04_cfg = (manifest.get("staged_acceptance") or {}).get("d04") or {}
                thresholds_cfg = manifest.get("thresholds") or {}
                req_lock_s = float(max(float(staged_d04_cfg.get("duration_s", 120)), float(thresholds_cfg.get("release_d04_duration_s", 120))))
                if not isinstance(window_s, (int, float)) or float(window_s) < req_lock_s - 1.5:
                    issues.add("INVALID_EVIDENCE", "D04_LOCK_WINDOW_SHORT", f"D04/{role} lock window {window_s!r} < {req_lock_s:g}s")
                if not str(lock.get("boot_id", "")).strip() or not str(lock.get("pid", "")).strip():
                    issues.add("INVALID_EVIDENCE", "D04_LOCK_PROOF_INVALID", f"D04/{role} lock proof missing boot/pid identity")
            except (OSError, ValueError) as exc:
                issues.add("INVALID_EVIDENCE", "D04_LOCK_PROOF_INVALID", f"D04/{role} lock proof invalid: {exc}")
        part_meta = part.get("meta") if isinstance(part.get("meta"), dict) else {}
        if part_meta.get("restore_complete") is False:
            issues.add("RESTORE_FAILED", "DEVICE_RESTORE_FAILED", f"D04/{role} restore reported failure")
        part_start = parse_iso(part_meta.get("started_at"))
        part_end = parse_iso(part_meta.get("ended_at"))
        if part_start is None or part_end is None or part_end < part_start:
            issues.add("INVALID_EVIDENCE", "D04_TIMING_INVALID", f"D04/{role} staged run start/end timestamps missing or invalid")
        else:
            intervals.append((part_start, part_end, role))
        ep = part_meta.get("endpoint") if isinstance(part_meta.get("endpoint"), dict) else None
        if ep is not None:
            if str(ep.get("role", "")) not in ("", role) or str(ep.get("serial", "")) != endpoints.get(role, {}).get("serial", ep.get("serial")):
                issues.add("INVALID_EVIDENCE", "D04_ENDPOINT_MISMATCH", f"D04/{role} part endpoint differs from stage device endpoint")
            if str(ep.get("endpoint_type", "real_device")) != "real_device":
                issues.add("INVALID_EVIDENCE", "ENDPOINT_NOT_REAL", f"D04/{role} part endpoint must be real_device")
    if len(intervals) == 2:
        intervals.sort()
        if intervals[1][0] < intervals[0][1] - 1e-6:
            issues.add("INVALID_EVIDENCE", "D04_OVERLAP", "D04 per-device staged windows overlap; devices must run staged (not simultaneous)")
    unique_assertions = sorted(set(assertions_all))
    if set(unique_assertions) != set(expected_assertions):
        issues.add("INVALID_EVIDENCE", "ASSERTIONS_MISMATCH", "D04 device parts do not collectively cover exact assertions", expected=expected_assertions, actual=unique_assertions)
    dedup_checks = {check["id"]: check for check in checks_all}
    return expected_assertions if len(unique_assertions) == len(expected_assertions) else [], list(dedup_checks.values()), [
        normalized for normalized in endpoints.values()
    ]


def _scan_forbidden_secret_keys(obj: Any, forbidden: set[str], prefix: str = "") -> list[str]:
    hits: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            key_str = str(k)
            path = f"{prefix}.{key_str}" if prefix else key_str
            if key_str in forbidden and v not in (None, "", False):
                hits.append(path)
            hits.extend(_scan_forbidden_secret_keys(v, forbidden, path))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            hits.extend(_scan_forbidden_secret_keys(item, forbidden, f"{prefix}[{idx}]"))
    return hits


def _validate_d02_dual_direct_stage(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float,
) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    meta = stage.get("meta") or {}
    expected_assertions = item_expected_assertions(manifest, "D02")
    endpoints = _validate_endpoint_policy(
        batch,
        manifest,
        "D02",
        meta.get("device_endpoints"),
        issues,
        label="D02/dual-direct",
        require_roles=["A", "B"],
        only_real=True,
        at_least_real=2,
    )
    if any(p.get("kind") == "phase" for p in stage.get("parts", []) or []):
        issues.add(
            "INVALID_EVIDENCE",
            "CHAIN_NOT_ALLOWED_IN_DUAL_ONLINE",
            "D02 dual_direct must not mix staged A->B->A chain phases",
        )
    _require_device_restore(issues, meta.get("recovery"), endpoints, "D02/dual-direct")
    dual_path = stage_dir / "evidence" / "result.json"
    dual, dual_assertions, dual_checks = _validate_device_result(
        issues, stage_dir, dual_path, batch, manifest, stage,
        scenario="D02", expected_assertions=expected_assertions, label="D02/dual-direct",
    )
    d02_cfg = ((manifest.get("staged_acceptance") or {}).get("d02") or {}).get("dual_direct") or {}
    biz_rel = str(d02_cfg.get("business_evidence_file") or "evidence/d02-direct-evidence.json")
    biz = _load_stage_file(issues, stage_dir, biz_rel, "D02_DIRECT_EVIDENCE")
    if isinstance(biz, dict):
        forbidden = set(d02_cfg.get("forbidden_secret_fields") or _DEFAULT_FORBIDDEN_SECRET_FIELDS)
        secret_hits = _scan_forbidden_secret_keys(biz, forbidden)
        if secret_hits:
            issues.add(
                "INVALID_EVIDENCE",
                "D02_SECRET_LEAK",
                f"D02 direct evidence contains forbidden plaintext secret fields: {secret_hits}",
            )
        identity = biz.get("identity") if isinstance(biz.get("identity"), dict) else {}
        if not identity.get("run_id") or not identity.get("event_id"):
            issues.add("INVALID_EVIDENCE", "D02_IDENTITY_MISSING", "D02 direct evidence missing identity run_id/event_id")
        if int(identity.get("token_version", 0) or 0) < 2:
            issues.add("INVALID_EVIDENCE", "D02_TOKEN_VERSION", "D02 direct evidence requires rotated token_version >= 2")
        expected_serial_a = (endpoints.get("A") or {}).get("serial")
        expected_serial_b = (endpoints.get("B") or {}).get("serial")
        if expected_serial_a and identity.get("serial_a") != expected_serial_a:
            issues.add(
                "INVALID_EVIDENCE",
                "D02_SERIAL_MISMATCH",
                f"D02 direct evidence serial_a ({identity.get('serial_a')!r}) does not match stage endpoint A ({expected_serial_a!r})",
            )
        if expected_serial_b and identity.get("serial_b") != expected_serial_b:
            issues.add(
                "INVALID_EVIDENCE",
                "D02_SERIAL_MISMATCH",
                f"D02 direct evidence serial_b ({identity.get('serial_b')!r}) does not match stage endpoint B ({expected_serial_b!r})",
            )
        # Timeline strict monotonic order on host coordinator clock.
        timeline = biz.get("timeline") if isinstance(biz.get("timeline"), dict) else {}
        order = list(d02_cfg.get("timeline_order") or ["a_offline", "b_redeemed", "b_uploaded", "a_online", "a_auth_failed"])
        monotonic_vals: list[float] = []
        seq_vals: list[int] = []
        for step in order:
            entry = timeline.get(step)
            if not isinstance(entry, dict):
                issues.add("INVALID_EVIDENCE", "D02_TIMELINE_MISSING", f"D02 direct evidence timeline missing step {step}")
                continue
            mono = entry.get("host_monotonic_ms")
            seq = entry.get("event_seq")
            if not isinstance(mono, (int, float)) or not isinstance(seq, int):
                issues.add("INVALID_EVIDENCE", "D02_TIMELINE_INVALID", f"D02 timeline step {step} requires host_monotonic_ms and integer event_seq")
                continue
            monotonic_vals.append(float(mono))
            seq_vals.append(seq)
        if len(monotonic_vals) == len(order):
            if any(monotonic_vals[i] >= monotonic_vals[i + 1] for i in range(len(monotonic_vals) - 1)):
                issues.add("INVALID_EVIDENCE", "D02_TIMELINE_ORDER", f"D02 timeline monotonic order violated for {order}")
            if any(seq_vals[i] >= seq_vals[i + 1] for i in range(len(seq_vals) - 1)):
                issues.add("INVALID_EVIDENCE", "D02_EVENT_SEQ_ORDER", f"D02 timeline event_seq order violated for {order}")
        # Dual-channel stop 3 conditions & post-reconnect immutability.
        a_offline = biz.get("a_offline") if isinstance(biz.get("a_offline"), dict) else {}
        b_takeover = biz.get("b_takeover") if isinstance(biz.get("b_takeover"), dict) else {}
        a_reconnect = biz.get("a_reconnect") if isinstance(biz.get("a_reconnect"), dict) else {}
        isolation = biz.get("isolation") if isinstance(biz.get("isolation"), dict) else {}
        if not a_offline.get("old_segment_sha256") or a_offline.get("server_started_while_offline") is not False:
            issues.add("INVALID_EVIDENCE", "D02_A_OFFLINE_INVALID", "D02 a_offline missing old segment digest or server received offline start")
        if int(b_takeover.get("attempts_count", 0) or 0) != 2 or b_takeover.get("outcome") != "VALID":
            issues.add("INVALID_EVIDENCE", "D02_B_TAKEOVER_INVALID", "D02 b_takeover requires 2 B attempts and VALID outcome")
        if not b_takeover.get("new_segment_key") or b_takeover.get("new_segment_key") == a_offline.get("old_segment_key"):
            issues.add("INVALID_EVIDENCE", "D02_SEGMENT_GAP_MISSING", "D02 b_takeover requires distinct new segment key")
        dual_stop = a_reconnect.get("dual_channel_stop") if isinstance(a_reconnect.get("dual_channel_stop"), dict) else {}
        if a_reconnect.get("old_token_http_status") != 401 or a_reconnect.get("old_token_error_code") != "INVALID_TOKEN":
            issues.add("INVALID_EVIDENCE", "D02_OLD_TOKEN_NOT_INVALIDATED", "D02 a_reconnect must observe 401 INVALID_TOKEN")
        cond1 = dual_stop.get("auth_failed_observed") is True
        cond2 = (
            (dual_stop.get("business_upload_stopped") is True and dual_stop.get("track_upload_stopped") is True)
            or dual_stop.get("shared_stop_mechanism") is True
        )
        cond3 = dual_stop.get("post_reconnect_unchanged") is True
        if not (cond1 and cond2 and cond3):
            issues.add(
                "INVALID_EVIDENCE",
                "D02_DUAL_CHANNEL_STOP_INCOMPLETE",
                f"D02 dual-channel stop conditions not met (cond1={cond1}, cond2={cond2}, cond3={cond3})",
            )
        if not all(isolation.get(k) is True for k in ("owner_history_visible", "other_account_isolated", "logout_cleared_active", "return_home_retained")):
            issues.add("INVALID_EVIDENCE", "D02_ISOLATION_INCOMPLETE", "D02 account/cache isolation checks incomplete")
    if isinstance(dual, dict):
        details_eps = dual.get("details", {}).get("device_endpoints") if isinstance(dual.get("details"), dict) else None
        if isinstance(details_eps, list):
            by_role = {str(item.get("role")): item for item in details_eps if isinstance(item, dict)}
            for role, ep in endpoints.items():
                if role in by_role and str(by_role[role].get("endpoint_type", "")) != ep["endpoint_type"]:
                    issues.add("INVALID_EVIDENCE", "ENDPOINT_SOURCE_MISMATCH", f"D02 role {role} result endpoint source differs from stage metadata")
    return dual_assertions, list(dual_checks), list(endpoints.values())


def _validate_d02_stage(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float,
) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    profile = _batch_execution_profile(batch)
    if profile.get("d02_mode") == "dual_direct":
        return _validate_d02_dual_direct_stage(batch, manifest, stage, stage_dir, issues, now_ts)
    meta = stage.get("meta") or {}
    expected_assertions = item_expected_assertions(manifest, "D02")
    endpoints = _validate_endpoint_policy(
        batch,
        manifest,
        "D02",
        meta.get("device_endpoints"),
        issues,
        label="D02/dual-end",
        require_roles=["A", "B"],
        at_least_real=1,
    )
    _require_device_restore(issues, meta.get("recovery"), endpoints, "D02/dual-end")
    dual_path = stage_dir / "evidence" / "result.json"
    dual, dual_assertions, dual_checks = _validate_device_result(
        issues, stage_dir, dual_path, batch, manifest, stage,
        scenario="D02", expected_assertions=expected_assertions, label="D02/dual-end",
    )
    dual_run_id = str((dual or {}).get("run_id", ""))
    # Enforce endpoint source markers against actual result details when present.
    if isinstance(dual, dict):
        details_eps = dual.get("details", {}).get("device_endpoints") if isinstance(dual.get("details"), dict) else None
        if isinstance(details_eps, list):
            by_role = {str(item.get("role")): item for item in details_eps if isinstance(item, dict)}
            for role, ep in endpoints.items():
                if role in by_role and str(by_role[role].get("endpoint_type", "")) != ep["endpoint_type"]:
                    issues.add("INVALID_EVIDENCE", "ENDPOINT_SOURCE_MISMATCH", f"D02 role {role} result endpoint source differs from stage metadata")
    chain = (manifest.get("staged_acceptance") or {}).get("cross_device_chain") or {}
    expected_phases = chain.get("phases") if isinstance(chain.get("phases"), list) else []
    phase_parts = [part for part in stage.get("parts", []) if part.get("kind") == "phase"]
    phase_ids = [part.get("id") for part in phase_parts]
    expected_ids = [phase.get("id") for phase in expected_phases]
    if phase_ids != expected_ids:
        issues.add(
            "INVALID_EVIDENCE",
            "CHAIN_PHASES_MISSING",
            f"D02 A->B->A staged chain requires ordered phases {expected_ids}",
            actual=phase_ids,
        )
        return expected_assertions, dual_checks, list(endpoints.values())
    chain_assertions: list[str] = []
    phase_times: list[tuple[float, float, str]] = []
    chain_ids: set[str] = set()
    run_ids: set[str] = set()
    prev_output: str | None = None
    serials_by_role: dict[str, set[str]] = {"A": set(), "B": set()}
    for index, (spec, part) in enumerate(zip(expected_phases, phase_parts)):
        pid = spec["id"]
        part_meta = part.get("meta") if isinstance(part.get("meta"), dict) else {}
        result_rel = part.get("result") or f"evidence/chain/{pid}/result.json"
        try:
            result_path = _resolve_inside(stage_dir, result_rel)
        except StagedError:
            issues.add("INVALID_EVIDENCE", "CHAIN_RESULT_OUTSIDE", f"D02 phase {pid} result outside stage")
            continue
        result, assertions, checks = _validate_device_result(
            issues, stage_dir, result_path, batch, manifest, stage,
            scenario="D02", expected_assertions=list(spec.get("assertions", [])), label=f"D02/{pid}",
        )
        if result is None:
            continue
        chain_assertions.extend(assertions)
        if result.get("partial_scope") != "d02_chain_phase" or result.get("chain_phase") != pid:
            issues.add("INVALID_EVIDENCE", "CHAIN_PHASE_EVIDENCE", f"D02 phase {pid} result is not marked as staged chain phase evidence")
        chain_id = str(part_meta.get("chain_id") or result.get("chain_id") or "")
        if not chain_id:
            issues.add("INVALID_EVIDENCE", "CHAIN_ID_MISSING", f"D02 phase {pid} chain_id missing")
        chain_ids.add(chain_id)
        run_id = str(result.get("run_id", ""))
        run_ids.add(run_id)
        if dual_run_id and run_id != dual_run_id:
            issues.add("INVALID_EVIDENCE", "CHAIN_RUN_MISMATCH", f"D02 phase {pid} run_id {run_id!r} != dual run {dual_run_id!r}")
        details = result.get("details") if isinstance(result.get("details"), dict) else {}
        output_digest = str(part_meta.get("output_state_digest") or details.get("output_state_digest") or "")
        input_digest = str(part_meta.get("input_state_digest") or details.get("input_state_digest") or "")
        if not output_digest:
            issues.add("INVALID_EVIDENCE", "CHAIN_STATE_MISSING", f"D02 phase {pid} output state digest missing")
        if index > 0 and not input_digest:
            issues.add("INVALID_EVIDENCE", "CHAIN_STATE_MISSING", f"D02 phase {pid} input state digest missing")
        if index > 0 and prev_output is not None and input_digest != prev_output:
            issues.add("INVALID_EVIDENCE", "CHAIN_STATE_DISCONTINUITY", f"D02 phase {pid} input state does not match previous output")
        prev_output = output_digest or prev_output
        endpoint_raw = part_meta.get("endpoint") if isinstance(part_meta.get("endpoint"), dict) else None
        if endpoint_raw is None:
            issues.add("INVALID_EVIDENCE", "CHAIN_ENDPOINT_MISSING", f"D02 phase {pid} real device identity missing")
        else:
            phase_ep = dict(endpoint_raw)
            phase_ep["role"] = str(phase_ep.get("role") or spec.get("role"))
            phase_issues = Issues()
            normalized = _validate_endpoint_policy(
                batch,
                manifest,
                "D02-chain",
                [phase_ep],
                phase_issues,
                label=f"D02/{pid}",
                only_real=False,
                at_least_real=1,
            )
            for issue in phase_issues.items:
                issues.add(issue["level"], issue["code"], issue["message"], phase=pid)
            ep = normalized.get(str(phase_ep["role"]))
            if ep:
                if not ep.get("is_real_device"):
                    issues.add("INVALID_EVIDENCE", "CHAIN_REQUIRES_REAL_DEVICE", f"D02 phase {pid} must run on real devices")
                if ep["role"] != spec.get("role"):
                    issues.add("INVALID_EVIDENCE", "CHAIN_ROLE_MISMATCH", f"D02 phase {pid} endpoint role mismatch")
                serials_by_role.setdefault(ep["role"], set()).add(ep["serial"])
        pstart = parse_iso(part_meta.get("started_at"))
        pend = parse_iso(part_meta.get("ended_at"))
        if pstart is None or pend is None or pend < pstart:
            issues.add("INVALID_EVIDENCE", "CHAIN_TIMING_INVALID", f"D02 phase {pid} timing missing or invalid")
        else:
            phase_times.append((pstart, pend, pid))
        if part_meta.get("restore_complete") is False:
            issues.add("RESTORE_FAILED", "DEVICE_RESTORE_FAILED", f"D02 phase {pid} restore reported failure")
    if len(chain_ids) > 1:
        issues.add("INVALID_EVIDENCE", "CHAIN_ID_MISMATCH", "D02 chain phases have different chain_id values")
    if len(run_ids) > 1:
        issues.add("INVALID_EVIDENCE", "CHAIN_RUN_MISMATCH", "D02 chain phases have different run_id values")
    if len(phase_times) == len(expected_phases):
        phase_times.sort()
        for i in range(1, len(phase_times)):
            if phase_times[i][0] < phase_times[i - 1][1] - 1e-6:
                issues.add("INVALID_EVIDENCE", "CHAIN_OVERLAP", "D02 chain phases overlap in time; A->B->A must be staged")
        if [item[2] for item in sorted(phase_times, key=lambda x: x[0])] != expected_ids:
            issues.add("INVALID_EVIDENCE", "CHAIN_ORDER", "D02 chain phase timing is not A1->B->A2")
    serials_a = serials_by_role.get("A", set())
    serials_b = serials_by_role.get("B", set())
    if len(serials_a) != 1 or len(serials_b) != 1:
        issues.add("INVALID_EVIDENCE", "CHAIN_DEVICES", "D02 chain requires one stable real device A and one real device B")
    elif serials_a == serials_b:
        issues.add("INVALID_EVIDENCE", "CHAIN_DEVICES_NOT_DISTINCT", "D02 chain A and B must be different real devices")
    chain_expected = [aid for phase in expected_phases for aid in phase.get("assertions", [])]
    if len(chain_expected) != len(set(chain_expected)):
        issues.add("INVALID_EVIDENCE", "CHAIN_ASSERTIONS_CONFIG", "chain phase assertion mapping has duplicates")
    if set(chain_assertions) != set(chain_expected) or len(chain_assertions) != len(set(chain_assertions)):
        issues.add(
            "INVALID_EVIDENCE",
            "CHAIN_ASSERTIONS_MISMATCH",
            "D02 chain phases do not cover exact M12/M13/M14 assertions without duplicates",
            expected=chain_expected,
            actual=chain_assertions,
        )
    all_checks = list(dual_checks)
    seen_ids = {check["id"] for check in all_checks}
    for part in phase_parts:
        pid = part.get("id")
        for aid in next((spec.get("assertions", []) for spec in expected_phases if spec.get("id") == pid), []):
            if aid not in seen_ids:
                seen_ids.add(aid)
                all_checks.append({"id": aid, "ok": True, "evidence": f"evidence/chain/{pid}/result.json"})
    return dual_assertions, all_checks, list(endpoints.values())


def _validate_device_stage(
    batch: dict[str, Any],
    manifest: dict[str, Any],
    stage: dict[str, Any],
    stage_dir: Path,
    issues: Issues,
    now_ts: float,
) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    _verify_probe_file(batch, batch_dir_from_stage(stage_dir), issues)
    item = stage["item"]
    if item == "D04":
        return _validate_d04_stage(batch, manifest, stage, stage_dir, issues, now_ts)
    if item == "D02":
        return _validate_d02_stage(batch, manifest, stage, stage_dir, issues, now_ts)
    meta = stage.get("meta") or {}
    expected_assertions = item_expected_assertions(manifest, item)
    endpoints = _validate_endpoint_policy(
        batch,
        manifest,
        item,
        meta.get("device_endpoints"),
        issues,
        label=item,
        require_roles=["A", "B"] if item == "D01" else None,
        only_real=(_is_dual_online_batch(batch) or item in ("D03", "D05", "D06")),
        at_least_real=2 if (_is_dual_online_batch(batch) and item == "D01") else 1,
    )
    _require_device_restore(issues, meta.get("recovery"), endpoints, item)
    result_path = stage_dir / "evidence" / "result.json"
    result, assertions, checks = _validate_device_result(
        issues, stage_dir, result_path, batch, manifest, stage,
        scenario=item, expected_assertions=expected_assertions, label=item,
    )
    if isinstance(result, dict):
        details_eps = result.get("details", {}).get("device_endpoints") if isinstance(result.get("details"), dict) else None
        if isinstance(details_eps, list):
            by_role = {str(ep.get("role")): ep for ep in details_eps if isinstance(ep, dict)}
            for role, ep in endpoints.items():
                if role in by_role and str(by_role[role].get("endpoint_type", "")) != ep["endpoint_type"]:
                    issues.add("INVALID_EVIDENCE", "ENDPOINT_SOURCE_MISMATCH", f"{item} role {role} result endpoint source differs from stage metadata")
    return assertions, checks, list(endpoints.values())


# ---------------------------------------------------------------------------
# Aggregation
# ---------------------------------------------------------------------------
def _verify_stage_evidence(stage_dir: Path, stage: dict[str, Any], issues: Issues) -> None:
    manifest_file = stage_dir / "manifest.sha256"
    if not manifest_file.is_file():
        issues.add("INVALID_EVIDENCE", "STAGE_MANIFEST_MISSING", f"stage manifest missing: {stage.get('stage_id')}")
        return
    stored_manifest_sha = str(stage.get("manifest_sha256", ""))
    if not stored_manifest_sha or sha256_file(manifest_file) != stored_manifest_sha:
        issues.add("INVALID_EVIDENCE", "STAGE_MANIFEST_TAMPERED", f"stage manifest hash mismatch: {stage.get('stage_id')}")
    expected_entries = stage.get("evidence_files") if isinstance(stage.get("evidence_files"), list) else []
    expected = {str(entry.get("path")): entry for entry in expected_entries if isinstance(entry, dict)}
    actual_files = [
        path for path in stage_dir.rglob("*")
        if path.is_file() and path.name not in ("stage.json", "manifest.sha256") and ".tmp-" not in path.name
    ]
    actual_files.sort(key=lambda p: p.relative_to(stage_dir).as_posix())
    actual_rels = [path.relative_to(stage_dir).as_posix() for path in actual_files]
    if sorted(expected.keys()) != actual_rels:
        issues.add(
            "INVALID_EVIDENCE",
            "STAGE_EVIDENCE_FILES_MISMATCH",
            f"stage evidence file set changed: {stage.get('stage_id')}",
            missing=sorted(set(expected.keys()) - set(actual_rels)),
            unexpected=sorted(set(actual_rels) - set(expected.keys())),
        )
    lines = []
    for path in actual_files:
        rel = path.relative_to(stage_dir).as_posix()
        digest = sha256_file(path)
        lines.append(f"{digest}  {rel}")
        entry = expected.get(rel)
        if entry is None:
            continue
        if str(entry.get("sha256")) != digest or int(entry.get("size", -1)) != path.stat().st_size:
            issues.add("INVALID_EVIDENCE", "STAGE_EVIDENCE_TAMPERED", f"stage evidence file modified: {rel}", stage_id=stage.get("stage_id"))
    expected_text = "\n".join(lines) + ("\n" if lines else "")
    try:
        actual_text = manifest_file.read_text(encoding="utf8")
    except OSError:
        actual_text = ""
    if actual_text != expected_text:
        issues.add("INVALID_EVIDENCE", "STAGE_MANIFEST_TAMPERED", f"stage manifest content disagrees with files: {stage.get('stage_id')}")


def _stage_public_summary(stage: dict[str, Any]) -> dict[str, Any]:
    return {
        "stage_id": stage.get("stage_id"),
        "item": stage.get("item"),
        "attempt": stage.get("attempt"),
        "retest_of": stage.get("retest_of", ""),
        "status": stage.get("status"),
        "mode": stage.get("mode"),
        "started_at": stage.get("started_at"),
        "completed_at": stage.get("completed_at"),
        "assertions": stage.get("assertions", []),
        "endpoints": stage.get("endpoints", []),
        "binding": stage.get("binding", {}),
        "recovery": stage.get("recovery", {}),
        "evidence_dir": f"stages/{stage.get('stage_id')}",
        "manifest_sha256": stage.get("manifest_sha256", ""),
        "issues": stage.get("issues", []),
    }


def _evaluate_gate_criteria(
    manifest: dict[str, Any],
    item_entries: dict[str, dict[str, Any]],
    requirements: dict[str, Any],
    release_eligible: bool,
) -> dict[str, Any]:
    results: dict[str, Any] = {}
    for gate_id, criteria in (manifest.get("gate_criteria") or {}).items():
        missing: list[str] = []
        failed: list[str] = []
        for auto_gate in criteria.get("auto_gates", []):
            entry = item_entries.get(auto_gate)
            if not entry or entry.get("status") == "MISSING":
                missing.append(f"gate:{auto_gate}")
            elif entry.get("status") != "PASS":
                failed.append(f"gate:{auto_gate}")
        for sid in criteria.get("stories", []):
            entry = item_entries.get(sid)
            if not entry or entry.get("status") == "MISSING":
                missing.append(f"story:{sid}")
            elif entry.get("status") != "PASS":
                failed.append(f"story:{sid}")
        for sid in criteria.get("device_scenarios", []):
            entry = item_entries.get(sid)
            if not entry or entry.get("status") == "MISSING":
                missing.append(f"device:{sid}")
            elif entry.get("status") != "PASS":
                failed.append(f"device:{sid}")
        for cid in criteria.get("release_checks", []):
            entry = item_entries.get(cid)
            if not entry or entry.get("status") == "MISSING":
                missing.append(f"release:{cid}")
            elif entry.get("status") != "PASS":
                failed.append(f"release:{cid}")
        for aid in criteria.get("assertions", []):
            req = requirements.get(aid)
            if not req or req.get("status") == "MISSING":
                missing.append(f"assertion:{aid}")
            elif req.get("status") != "PASS":
                failed.append(f"assertion:{aid}")
        if criteria.get("require_release_eligibility") and not release_eligible:
            failed.append("release_eligible")
        status = "PASS" if not missing and not failed else "FAIL"
        results[gate_id] = {
            "id": gate_id,
            "title": criteria.get("title", ""),
            "status": status,
            "passed": status == "PASS",
            "signable": bool(release_eligible and status == "PASS"),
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


def _render_batch_markdown(acceptance: dict[str, Any], coverage: dict[str, Any]) -> str:
    lines: list[str] = []
    add = lines.append
    add("# V2 分项无人值守正式验收批次报告")
    add("")
    add(f"- 生成时间：{acceptance['generated_at']}")
    add(f"- 批次：`{acceptance['batch_id']}`｜campaign：`{acceptance['campaign_id']}`｜模式：{acceptance['mode']}｜分支：{acceptance.get('branch', '')}")
    add(f"- 候选提交：`{acceptance['commit']}`")
    add(f"- 结论：**{acceptance['verdict']}**（退出码 {acceptance['exit_code']}）｜release_eligible={str(acceptance['release_eligible']).lower()}")
    add(f"- 批次状态：{acceptance['batch_status']}｜已采纳强制项 {acceptance['counts']['items']['passed']}/{acceptance['counts']['items']['required']}")
    if acceptance.get("release_eligibility_reasons"):
        add(f"- 不可放行原因：{'；'.join(acceptance['release_eligibility_reasons'])}")
    add("")
    add("## 强制项分项执行与采纳")
    add("")
    add("| 项 | 层 | 状态 | 采纳轮次 | 历史尝试 | 断言 | 证据 |")
    add("| --- | --- | --- | --- | --- | --- | --- |")
    for item_id, entry in acceptance["items"].items():
        history = ", ".join(f"a{h['attempt']}:{h['status']}" for h in entry.get("history", [])) or "—"
        add(
            f"| {item_id} | {entry['layer']} | {entry['status']} | {entry.get('adopted_attempt') or '—'} | "
            f"{_md_cell(history)} | {_md_cell(', '.join(entry.get('assertions') or []) or '—')} | {_md_cell(entry.get('evidence_dir') or '—')} |"
        )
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
    add("## W/M/F 断言覆盖")
    add("")
    add("| 组 | 必需 | 通过 |")
    add("| --- | --- | --- |")
    for key in ("W", "M", "F"):
        item = coverage["counts"].get(key, {})
        add(f"| {key} | {item.get('required', 0)} | {item.get('passed', 0)} |")
    add("")
    add("## 构建、设备、探针与恢复")
    add("")
    build = acceptance.get("build_binding") or {}
    add(f"- 固定构建：fixed={str(build.get('fixed')).lower()}｜测试 APK 绑定={_md_cell(json.dumps(build.get('test_build'), ensure_ascii=False))}")
    add(f"- 正式 APK 绑定={_md_cell(json.dumps(build.get('release'), ensure_ascii=False))}")
    probe = acceptance.get("probe") or {}
    add(f"- 探针：status={probe.get('status')}｜capabilities={_md_cell(json.dumps(probe.get('capabilities'), ensure_ascii=False))}")
    devices = acceptance.get("devices") or []
    if devices:
        add("")
        add("| 角色 | 序列号 | 型号 | 端点类型 | 非真机 | 恢复 |")
        add("| --- | --- | --- | --- | --- | --- |")
        for dev in devices:
            add(f"| {dev.get('role')} | {dev.get('serial')} | {_md_cell(dev.get('model'))} | {dev.get('endpoint_type')} | {str(dev.get('is_emulator')).lower()} | {dev.get('restore_state', '')} |")
    restore = acceptance.get("restore") or {}
    add("")
    add(f"- 恢复：complete={str(restore.get('complete')).lower()}，pending={restore.get('pending') or []}")
    add(f"- 历史失败与重测记录：保留 {acceptance['history']['retained_attempts']} 条阶段包，历史失败未删除")
    add("")
    if acceptance.get("issues"):
        add("## 阻断/问题")
        add("")
        for issue in acceptance["issues"][:80]:
            add(f"- [{issue.get('level')}] {issue.get('code')}：{_md_cell(issue.get('message'))}")
        add("")
    add("## 证据与完整性")
    add("")
    add(f"- 证据根：`{acceptance['evidence']['workspace']}`")
    add(f"- 证据清单：`reports/batch-evidence.sha256`（{acceptance['integrity'].get('evidence_files', 0)} 个文件）")
    add(f"- 报告摘要：`{acceptance['integrity'].get('report_digest', '')}`")
    add("- 报告文件：`reports/batch-acceptance.md`、`batch-acceptance.json`、`batch-coverage.json`、`batch-evidence.sha256`")
    add("- 说明：历史 Quick / Diagnostic / 单场景 / 跨提交报告仅用于追溯诊断，不构成本批次签收。")
    add("")
    return "\n".join(lines)


def _md_cell(value: Any) -> str:
    if value is None:
        return "—"
    text = str(value).replace("|", "\\|").replace("\r", " ").replace("\n", " ")
    return text if text else "—"


def aggregate_batch(
    batch_dir: str | Path,
    manifest_path: str | Path,
    *,
    now_ts: float | None = None,
    generated_at: str | None = None,
    write: bool = True,
) -> tuple[dict[str, Any], dict[str, Any], int]:
    now_ts = time.time() if now_ts is None else float(now_ts)
    generated_at = generated_at or now_iso(now_ts)
    manifest, manifest_sha = _load_manifest(manifest_path)
    root = _batch_dir(batch_dir)
    batch = _load_batch(root)
    issues = Issues()
    profile = _batch_execution_profile(batch, issues)
    if batch.get("candidate", {}).get("manifest_sha256") != manifest_sha:
        issues.add("INVALID_EVIDENCE", "MANIFEST_MISMATCH", "manifest changed since batch creation")
    if batch.get("tool_version") != TOOL_VERSION:
        issues.add("INVALID_EVIDENCE", "TOOL_VERSION_MISMATCH", f"batch tool_version {batch.get('tool_version')!r} != {TOOL_VERSION!r}")
    commit = str((batch.get("candidate") or {}).get("commit", ""))
    if not _SHA_RE.match(commit) or (batch.get("candidate") or {}).get("clean") is not True:
        issues.add("INVALID_EVIDENCE", "CANDIDATE_INVALID", "candidate commit/clean state invalid")
    _verify_probe_file(batch, root, issues)
    probe = batch.get("probe") if isinstance(batch.get("probe"), dict) else {}
    if probe.get("status") == "MISSING" or not probe.get("sha256"):
        issues.add("BLOCKED_ENV", "PROBE_MISSING", "feasibility probe was not recorded for this batch")
    elif probe.get("status") != "PASS":
        issues.add("BLOCKED_ENV", "PROBE_BLOCKED", f"batch probe status is {probe.get('status')!r}")
    capabilities = probe.get("capabilities") if isinstance(probe.get("capabilities"), dict) else {}
    real_cap = capabilities.get("real_device") if isinstance(capabilities.get("real_device"), dict) else {}
    if probe.get("status") != "MISSING" and real_cap.get("status") != "PASS":
        issues.add("BLOCKED_ENV", "PROBE_REAL_SITE_BLOCKED", "probe does not prove real-device feasibility", detail=real_cap)
    if probe.get("status") == "PASS":
        _probe_capability(batch, "real_device", issues, "aggregate")
    restore_info = batch.get("restore") if isinstance(batch.get("restore"), dict) else {}
    if restore_info.get("complete") is not True or restore_info.get("pending"):
        issues.add("RESTORE_FAILED", "BATCH_RESTORE_INCOMPLETE", "batch has pending or failed device restoration", restore=restore_info)
    pause = batch.get("pause") if isinstance(batch.get("pause"), dict) else {}
    if pause.get("active"):
        issues.add("BLOCKED_ENV", "BATCH_PAUSED", "batch is paused; resume before aggregation")
    # Stage directory scan catches untracked/forged stage packages.
    stages_root = root / "stages"
    tracked_ids = {record.get("stage_id") for record in batch.get("stages", [])}
    if stages_root.is_dir():
        for path in sorted(stages_root.iterdir()):
            if path.is_dir() and (path / "stage.json").is_file() and path.name not in tracked_ids:
                issues.add("INVALID_EVIDENCE", "UNTRACKED_STAGE", f"stage directory not declared in batch: {path.name}")
    sealed_stages: dict[str, dict[str, Any]] = {}
    open_stages: dict[str, list[dict[str, Any]]] = {}
    stage_records_by_item: dict[str, list[dict[str, Any]]] = {}
    for record in batch.get("stages", []):
        sid = str(record.get("stage_id", ""))
        item = str(record.get("item", ""))
        stage_dir = root / "stages" / sid
        stage_file = stage_dir / "stage.json"
        stage_records_by_item.setdefault(item, []).append(record)
        if not stage_file.is_file():
            issues.add("INVALID_EVIDENCE", "STAGE_RECORD_MISSING", f"stage.json missing for {sid}")
            continue
        expected_hash = str(record.get("stage_record_sha256", ""))
        if expected_hash and sha256_file(stage_file) != expected_hash:
            issues.add("INVALID_EVIDENCE", "STAGE_RECORD_TAMPERED", f"stage.json hash differs from batch ledger: {sid}")
            continue
        try:
            stage = load_json(stage_file)
        except (OSError, ValueError) as exc:
            issues.add("INVALID_EVIDENCE", "STAGE_RECORD_INVALID", f"stage.json invalid for {sid}: {exc}")
            continue
        if (
            stage.get("kind") != STAGE_KIND
            or stage.get("batch_id") != batch.get("batch_id")
            or stage.get("stage_id") != sid
            or stage.get("item") != item
            or stage.get("attempt") != record.get("attempt")
        ):
            issues.add("INVALID_EVIDENCE", "STAGE_IDENTITY_MISMATCH", f"stage identity/batch mismatch for {sid}")
            continue
        if stage.get("status") in ("IN_PROGRESS", "PAUSED"):
            open_stages.setdefault(item, []).append(stage)
            continue
        _verify_stage_evidence(stage_dir, stage, issues)
        sealed_stages[sid] = stage
    required = required_items(manifest)
    item_entries: dict[str, dict[str, Any]] = {}
    item_failure_statuses: list[str] = []
    incomplete_items: list[str] = []
    adopted_stages: dict[str, dict[str, Any]] = {}
    for item in required:
        layer = item_layer(item)
        records = sorted(stage_records_by_item.get(item, []), key=lambda r: int(r.get("attempt", 0)))
        history = []
        stages_for_item = []
        for record in records:
            sid = str(record.get("stage_id"))
            stage = sealed_stages.get(sid)
            if stage is None:
                open_stage = next((s for s in open_stages.get(item, []) if s.get("stage_id") == sid), None)
                history.append({"stage_id": sid, "attempt": record.get("attempt"), "status": open_stage.get("status") if open_stage else record.get("status", "IN_PROGRESS")})
                continue
            stages_for_item.append(stage)
            history.append({"stage_id": sid, "attempt": stage.get("attempt"), "status": stage.get("status"), "completed_at": stage.get("completed_at"), "retest_of": stage.get("retest_of", "")})
        pass_stages = [stage for stage in stages_for_item if stage.get("status") == "PASS"]
        has_open = item in open_stages
        entry: dict[str, Any] = {
            "item": item,
            "layer": layer,
            "status": "MISSING",
            "adopted_stage": "",
            "adopted_attempt": None,
            "assertions": [],
            "checks": [],
            "history": history,
            "evidence_dir": "",
            "issues": [],
        }
        if len(pass_stages) > 1 or (pass_stages and any(int(s.get("attempt", 0)) > int(pass_stages[0].get("attempt", 0)) for s in stages_for_item)):
            entry["status"] = "INVALID_EVIDENCE"
            entry["issues"].append({"level": "INVALID_EVIDENCE", "code": "DUPLICATE_ADOPTION", "message": f"item {item} has duplicate or post-PASS adopted results"})
            issues.add("INVALID_EVIDENCE", "DUPLICATE_ADOPTION", f"item {item} has duplicate or post-PASS adopted results")
        elif pass_stages:
            adopted = pass_stages[0]
            adopted_stages[item] = adopted
            entry.update(
                {
                    "status": "PASS",
                    "adopted_stage": adopted.get("stage_id"),
                    "adopted_attempt": adopted.get("attempt"),
                    "assertions": adopted.get("assertions", []),
                    "checks": adopted.get("checks", []),
                    "evidence_dir": f"stages/{adopted.get('stage_id')}",
                }
            )
            if item in open_stages:
                issues.add("INVALID_EVIDENCE", "STAGE_AFTER_PASS", f"item {item} has an open stage after PASS")
        elif stages_for_item:
            latest = stages_for_item[-1]
            raw_status = str(latest.get("status", "INVALID_EVIDENCE"))
            status = raw_status if raw_status in VERDICT_EXIT else "INVALID_EVIDENCE"
            entry["status"] = status
            entry["lifecycle_state"] = latest.get("lifecycle_state", "")
            entry["adopted_stage"] = latest.get("stage_id")
            entry["adopted_attempt"] = latest.get("attempt")
            entry["evidence_dir"] = f"stages/{latest.get('stage_id')}"
            entry["issues"] = list(latest.get("issues", []))
            item_failure_statuses.append(status)
            issues.add(status, f"ITEM_{status}", f"item {item} latest attempt {latest.get('stage_id')} is {status}", issues=latest.get("issues"))
        elif has_open:
            entry["status"] = "IN_PROGRESS"
            incomplete_items.append(item)
        else:
            entry["status"] = "MISSING"
            incomplete_items.append(item)
            if batch.get("finalized"):
                issues.add("INVALID_EVIDENCE", "MISSING_ITEM", f"required item {item} has no stage evidence in finalized batch")
        item_entries[item] = entry
    if incomplete_items and not batch.get("finalized"):
        issues.add("IN_PROGRESS", "BATCH_IN_PROGRESS", f"batch incomplete; missing/open items: {', '.join(incomplete_items)}")
    elif incomplete_items and batch.get("finalized") and not issues.has_level("INVALID_EVIDENCE"):
        issues.add("INVALID_EVIDENCE", "MISSING_ITEM", f"required items missing: {', '.join(incomplete_items)}")
    # Build binding consistency across adopted stages.
    test_builds: list[dict[str, Any]] = []
    release_builds: list[dict[str, Any]] = []
    for item, stage in adopted_stages.items():
        binding = stage.get("binding") if isinstance(stage.get("binding"), dict) else {}
        if binding.get("commit") != commit or binding.get("manifest_sha256") != manifest_sha:
            issues.add("INVALID_EVIDENCE", "STAGE_BINDING_MISMATCH", f"adopted stage {stage.get('stage_id')} binding mismatch")
        if binding.get("execution_mode") and profile.get("execution_mode") and binding.get("execution_mode") != profile.get("execution_mode"):
            issues.add("INVALID_EVIDENCE", "EXECUTION_MODE_MISMATCH", f"adopted stage {stage.get('stage_id')} execution_mode differs from batch")
        if item_layer(item) == "device":
            if profile.get("execution_mode") == "dual_online":
                for ep in stage.get("endpoints", []) or []:
                    if not isinstance(ep, dict):
                        continue
                    if ep.get("endpoint_type") != "real_device" or ep.get("is_emulator") is True:
                        issues.add("INVALID_EVIDENCE", "ENDPOINT_NOT_REAL", f"dual_online batch rejects non-real endpoint in {item}")
                if item == "D02" and any(p.get("kind") == "phase" for p in stage.get("parts", []) or []):
                    issues.add("INVALID_EVIDENCE", "CHAIN_NOT_ALLOWED_IN_DUAL_ONLINE", "dual_online batch rejects D02 staged chain phases")
            tb = binding.get("test_build")
            if not isinstance(tb, dict):
                issues.add("INVALID_EVIDENCE", "MISSING_TEST_BUILD", f"device stage {item} lacks test build binding")
            else:
                test_builds.append(tb)
        if item_layer(item) == "release":
            rb = binding.get("release")
            if not isinstance(rb, dict):
                issues.add("INVALID_EVIDENCE", "MISSING_RELEASE_BUILD", f"release stage {item} lacks release binding")
            else:
                release_builds.append(rb)
    test_build_common: dict[str, Any] | None = None
    if test_builds:
        canonical = [canonical_digest(tb) for tb in test_builds]
        if len(set(canonical)) != 1:
            issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "adopted device stages disagree on test APK build binding")
        test_build_common = test_builds[0]
    release_common: dict[str, Any] | None = None
    if release_builds:
        canonical = [canonical_digest(rb) for rb in release_builds]
        if len(set(canonical)) != 1:
            issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "adopted release stages disagree on release APK/signature binding")
        release_common = release_builds[0]
        if release_common.get("signature_verified") is not True:
            issues.add("INVALID_EVIDENCE", "RELEASE_SIGNATURE_UNVERIFIED", "adopted release build signature is not verified")
    fixed_build = batch.get("build") if isinstance(batch.get("build"), dict) else {}
    if fixed_build.get("status") == "fixed":
        if fixed_build.get("test_build") is not None and test_build_common is not None and canonical_digest(fixed_build["test_build"]) != canonical_digest(test_build_common):
            issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "observed test build differs from fixed batch build")
        if fixed_build.get("release") is not None and release_common is not None and canonical_digest(fixed_build["release"]) != canonical_digest(release_common):
            issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "observed release build differs from fixed batch build")
    build_fixed = (
        test_build_common is not None
        and release_common is not None
        and (fixed_build.get("status") != "fixed" or (
            (fixed_build.get("test_build") is None or canonical_digest(fixed_build["test_build"]) == canonical_digest(test_build_common))
            and (fixed_build.get("release") is None or canonical_digest(fixed_build["release"]) == canonical_digest(release_common))
        ))
    )
    if fixed_build.get("status") == "fixed" and not build_fixed and len(adopted_stages) == len(required):
        issues.add("INVALID_EVIDENCE", "MIXED_BUILD", "fixed batch build incomplete or inconsistent with observed stages")
    # Assertions / W-M-F coverage
    assertion_sources: dict[str, list[dict[str, Any]]] = {}
    for item, stage in adopted_stages.items():
        layer = item_layer(item)
        if layer not in ("story", "device"):
            continue
        for aid in item_expected_assertions(manifest, item):
            assertion_sources.setdefault(aid, []).append(
                {
                    "item": item,
                    "stage_id": stage.get("stage_id"),
                    "layer": layer,
                    "status": stage.get("status"),
                    "passed": stage.get("status") == "PASS",
                }
            )
    requirements: dict[str, Any] = {}
    assertion_mapping: dict[str, Any] = {}
    for sid, aids in (manifest.get("assertions") or {}).items():
        for aid in aids:
            assertion_mapping.setdefault(aid, {"required_by_scenarios": []})["required_by_scenarios"].append(sid)
    for group, ids in (manifest.get("requirements") or {}).items():
        for aid in ids:
            sources = assertion_sources.get(aid, [])
            covered_by = sorted({source["item"] for source in sources})
            if not sources:
                status = "MISSING"
                passed = False
            elif all(source["passed"] for source in sources):
                status = "PASS"
                passed = True
            else:
                status = "FAIL"
                passed = False
            requirements[aid] = {"group": group, "covered_by": covered_by, "sources": sources, "status": status, "passed": passed}
            mapping = assertion_mapping.setdefault(aid, {"required_by_scenarios": []})
            mapping.update({"group": group, "covered_by": covered_by, "sources": sources, "status": status, "passed": passed})
    coverage_counts = {
        group: {
            "required": len(ids),
            "passed": sum(1 for aid in ids if requirements.get(aid, {}).get("passed")),
            "missing": sum(1 for aid in ids if requirements.get(aid, {}).get("status") == "MISSING"),
            "failed": sum(1 for aid in ids if requirements.get(aid, {}).get("status") == "FAIL"),
        }
        for group, ids in (manifest.get("requirements") or {}).items()
    }
    all_requirements_pass = all(
        requirements.get(aid, {}).get("passed") for ids in (manifest.get("requirements") or {}).values() for aid in ids
    )
    all_items_pass = all(entry["status"] == "PASS" for entry in item_entries.values())
    item_counts = {
        "required": len(required),
        "passed": sum(1 for entry in item_entries.values() if entry["status"] == "PASS"),
        "failed": sum(1 for entry in item_entries.values() if entry["status"] not in ("PASS", "MISSING", "IN_PROGRESS")),
        "missing": sum(1 for entry in item_entries.values() if entry["status"] == "MISSING"),
        "incomplete": len(incomplete_items),
        "by_layer": {
            "gates": {"required": len(manifest.get("required", {}).get("gates", [])), "passed": sum(1 for i in manifest.get("required", {}).get("gates", []) if item_entries.get(i, {}).get("status") == "PASS")},
            "stories": {"required": len(manifest.get("required", {}).get("stories", [])), "passed": sum(1 for i in manifest.get("required", {}).get("stories", []) if item_entries.get(i, {}).get("status") == "PASS")},
            "device_scenarios": {"required": len(manifest.get("required", {}).get("device_scenarios", [])), "passed": sum(1 for i in manifest.get("required", {}).get("device_scenarios", []) if item_entries.get(i, {}).get("status") == "PASS")},
            "release_checks": {"required": len(manifest.get("required", {}).get("release_checks", [])), "passed": sum(1 for i in manifest.get("required", {}).get("release_checks", []) if item_entries.get(i, {}).get("status") == "PASS")},
        },
    }
    # Overall verdict precedence: RESTORE_FAILED > INVALID_EVIDENCE > BLOCKED_ENV > IN_PROGRESS > NEEDS_FIX > PASS
    issue_levels = {issue["level"] for issue in issues.items}
    issue_levels.update(item_failure_statuses)
    if "INPROGRESS" in issue_levels:
        issue_levels.add("IN_PROGRESS")
    if "RESTORE_FAILED" in issue_levels:
        verdict = "RESTORE_FAILED"
    elif "INVALID_EVIDENCE" in issue_levels:
        verdict = "INVALID_EVIDENCE"
    elif "BLOCKED_ENV" in issue_levels:
        verdict = "BLOCKED_ENV"
    elif "IN_PROGRESS" in issue_levels:
        verdict = "IN_PROGRESS"
    elif "NEEDS_FIX" in issue_levels:
        verdict = "NEEDS_FIX"
    else:
        verdict = "PASS"
    exit_code = VERDICT_EXIT[verdict]
    # Device summary from adopted stages and batch registry.
    device_summary: list[dict[str, Any]] = []
    seen_devices: set[tuple[str, str]] = set()
    for record in batch.get("devices", []):
        if isinstance(record, dict):
            key = (str(record.get("role", "")), str(record.get("serial", "")))
            if key not in seen_devices:
                seen_devices.add(key)
                device_summary.append({
                    "role": record.get("role"),
                    "serial": record.get("serial"),
                    "model": record.get("model", ""),
                    "endpoint_type": record.get("endpoint_type", ""),
                    "is_emulator": record.get("is_emulator"),
                    "restore_state": record.get("restore_state", "unknown"),
                    "source": "batch_registry",
                })
    for item, stage in adopted_stages.items():
        if item_layer(item) != "device":
            continue
        for ep in stage.get("endpoints", []):
            role = str(ep.get("role", ""))
            serial = str(ep.get("serial", ""))
            key = (role, serial)
            if key in seen_devices:
                continue
            seen_devices.add(key)
            device_summary.append({
                "role": role,
                "serial": serial,
                "model": ep.get("model", ""),
                "endpoint_type": ep.get("endpoint_type"),
                "is_emulator": ep.get("is_emulator"),
                "restore_state": "complete" if (stage.get("recovery") or {}).get("complete") is True else "unknown",
                "source": f"stage:{stage.get('stage_id')}",
            })
    restore_complete = (
        restore_info.get("complete") is True
        and not restore_info.get("pending")
        and not any(
            (stage.get("recovery") or {}).get("complete") is not True or (stage.get("recovery") or {}).get("pending")
            for stage in adopted_stages.values()
        )
        and "RESTORE_FAILED" not in issue_levels
    )
    reasons: list[str] = []
    if batch.get("mode") != "Release":
        reasons.append("batch mode is not Release")
    if pause.get("active"):
        reasons.append("batch is paused")
    if verdict != "PASS":
        reasons.append(f"overall verdict is {verdict}")
    if incomplete_items:
        reasons.append("mandatory items incomplete: " + ", ".join(incomplete_items))
    if not all_items_pass:
        reasons.append("mandatory item set has failures or missing results")
    if not all_requirements_pass:
        reasons.append("W/M/F assertion coverage incomplete")
    if not restore_complete:
        reasons.append("device restoration incomplete or failed")
    if probe.get("status") != "PASS":
        reasons.append("feasibility probe not PASS")
    if not build_fixed:
        reasons.append("fixed test/release build binding is not complete and consistent")
    if issues.items:
        reasons.append("batch has blocking issues")
    release_eligible = not reasons
    gate_results = _evaluate_gate_criteria(manifest, item_entries, requirements, release_eligible)
    coverage = {
        "schema_version": 2,
        "kind": "v2-staged-acceptance-coverage",
        "generated_at": generated_at,
        "batch_id": batch.get("batch_id"),
        "campaign_id": batch.get("campaign_id"),
        "commit": commit,
        "mode": batch.get("mode"),
        "requirements": requirements,
        "assertion_mapping": assertion_mapping,
        "counts": coverage_counts,
        "gates": {gid: {"status": g["status"], "signable": g["signable"], "missing": g["missing"], "failed": g["failed"]} for gid, g in gate_results.items()},
        "device": {
            "devices": device_summary,
            "d04": {
                "item": "D04",
                "staged": True,
                "per_device": {
                    item: entry for item, entry in item_entries.items() if item == "D04"
                },
            },
        },
        "build_binding": {
            "fixed": build_fixed,
            "batch_build": fixed_build,
            "test_build": test_build_common,
            "release": release_common,
        },
        "probe": probe,
        "thresholds": manifest.get("thresholds", {}),
    }
    total_attempts = len(batch.get("stages", []))
    retried_items = sorted({item for item, entry in item_entries.items() if len(entry["history"]) > 1})
    acceptance: dict[str, Any] = {
        "schema_version": 2,
        "contract_version": batch.get("contract_version", 2),
        "execution_profile": profile,
        "kind": REPORT_KIND,
        "generated_at": generated_at,
        "batch_id": batch.get("batch_id"),
        "campaign_id": batch.get("campaign_id"),
        "run_id": batch.get("batch_id"),
        "mode": batch.get("mode"),
        "commit": commit,
        "short_commit": commit[:8],
        "branch": (batch.get("candidate") or {}).get("branch", ""),
        "created_at": batch.get("created_at"),
        "completed_at": now_iso(now_ts),
        "batch_status": "PAUSED" if pause.get("active") else ("COMPLETED" if not incomplete_items else "IN_PROGRESS"),
        "verdict": verdict,
        "status": verdict,
        "exit_code": exit_code,
        "release_eligible": release_eligible,
        "release_eligibility_reasons": reasons,
        "items": item_entries,
        "gates": gate_results,
        "counts": {
            "items": item_counts,
            "gates": item_counts["by_layer"]["gates"],
            "stories": item_counts["by_layer"]["stories"],
            "device_scenarios": item_counts["by_layer"]["device_scenarios"],
            "release_checks": item_counts["by_layer"]["release_checks"],
            "requirements": coverage_counts,
        },
        "history": {
            "retained_attempts": total_attempts,
            "retried_items": retried_items,
            "all_attempts": [
                {"stage_id": stage.get("stage_id"), "item": stage.get("item"), "attempt": stage.get("attempt"), "status": stage.get("status"), "retest_of": stage.get("retest_of", "")}
                for stage in sorted(sealed_stages.values(), key=lambda s: (str(s.get("item")), int(s.get("attempt", 0))))
            ],
        },
        "build_binding": {
            "fixed": build_fixed,
            "batch_build": fixed_build,
            "test_build": test_build_common,
            "release": release_common,
        },
        "probe": probe,
        "devices": device_summary,
        "restore": {
            "complete": restore_complete,
            "pending": restore_info.get("pending", []),
            "error": restore_info.get("error", ""),
            "stages": {sid: stage.get("recovery", {}) for sid, stage in adopted_stages.items() if item_layer(sid) == "device"},
        },
        "pause": pause,
        "approvals": batch.get("approvals", {}),
        "warnings": batch.get("warnings", []),
        "issues": issues.to_list(),
        "coverage": {
            "path": "reports/batch-coverage.json",
            "counts": coverage_counts,
            "requirements": {aid: req["status"] for aid, req in requirements.items()},
        },
        "legacy_compatibility": {
            "historical_reports_read_only": True,
            "stitching_rejected": True,
            "note": "Historical Quick/Diagnostic/single-scenario/cross-commit reports are diagnostic only and cannot be adopted into a staged formal batch.",
        },
        "evidence": {
            "workspace": str(root),
            "batch": "batch.json",
            "events": "events.jsonl",
            "stages": {sid: f"stages/{sid}" for sid in sorted(sealed_stages.keys())},
            "coverage_report": "reports/batch-coverage.json",
        },
        "integrity": {},
    }
    if write:
        reports_dir = root / "reports"
        reports_dir.mkdir(parents=True, exist_ok=True)
        coverage_path = reports_dir / "batch-coverage.json"
        write_json(coverage_path, coverage)
        evidence_files: list[Path] = []
        for path in root.rglob("*"):
            if not path.is_file():
                continue
            parts = path.relative_to(root).parts
            if parts and parts[0] == "reports":
                if len(parts) == 2 and parts[1] == "batch-coverage.json":
                    evidence_files.append(path)
                continue
            if any(part in ("src", "node_modules", ".venv", "__pycache__") for part in parts):
                continue
            if path.name.endswith(".tmp") or ".tmp-" in path.name:
                continue
            # Locks are runtime coordination files; include batch-local locks for audit unless released temp.
            evidence_files.append(path)
        evidence_files.sort(key=lambda p: p.relative_to(root).as_posix())
        lines = []
        for path in evidence_files:
            rel = path.relative_to(root).as_posix()
            lines.append(f"{sha256_file(path)}  {rel}")
        evidence_path = reports_dir / "batch-evidence.sha256"
        _write_text_atomic(evidence_path, "\n".join(lines) + ("\n" if lines else ""))
        acceptance["integrity"] = {
            "evidence_manifest": "reports/batch-evidence.sha256",
            "evidence_files": len(evidence_files),
            "evidence_sha256": sha256_file(evidence_path),
            "report_digest": sha256_bytes(evidence_path.read_bytes() + coverage_path.read_bytes()),
            "hash_algorithm": "sha256",
        }
        write_json(reports_dir / "batch-acceptance.json", acceptance)
        _write_text_atomic(reports_dir / "batch-acceptance.md", _render_batch_markdown(acceptance, coverage) + "\n")
    return acceptance, coverage, exit_code


# ---------------------------------------------------------------------------
# Legacy reports: read-only compatibility and anti-stitching
# ---------------------------------------------------------------------------
def legacy_readonly_status(run_dir: str | Path) -> dict[str, Any]:
    """Parse a historical v2 run directory without modifying any file."""
    root = Path(run_dir).resolve()
    if not root.is_dir():
        raise StagedError(f"legacy run directory missing: {root}")
    run_path = root / "run.json"
    run_meta: dict[str, Any] = {}
    if run_path.is_file():
        run_meta = load_json(run_path)
    if isinstance(run_meta, dict) and run_meta.get("kind") == BATCH_KIND:
        raise StagedError("directory is a staged batch, not a legacy run")
    acceptance_path = root / "reports" / "acceptance.json"
    legacy_acceptance: dict[str, Any] | None = None
    if acceptance_path.is_file():
        try:
            loaded = load_json(acceptance_path)
            if isinstance(loaded, dict):
                legacy_acceptance = loaded
        except (OSError, ValueError):
            legacy_acceptance = None
    report_files = []
    for rel in ("reports/acceptance.md", "reports/acceptance.json", "reports/coverage.json", "reports/release-audit.json", "reports/evidence.sha256"):
        path = root / rel
        if path.is_file():
            stat = path.stat()
            report_files.append({"path": rel, "sha256": sha256_file(path), "size": stat.st_size})
    mode = str((run_meta or {}).get("mode") or (legacy_acceptance or {}).get("mode") or "")
    verdict = None
    source = None
    if legacy_acceptance:
        verdict = legacy_acceptance.get("verdict")
        source = "reports/acceptance.json"
    elif isinstance(run_meta, dict):
        stages = run_meta.get("stages") if isinstance(run_meta.get("stages"), dict) else {}
        exit_codes = [int((value or {}).get("exit_code", 0) or 0) for value in stages.values() if isinstance(value, dict)]
        worst = max(exit_codes + [0])
        verdict = EXIT_VERDICT.get(worst, "INVALID_EVIDENCE")
        source = "run.json"
    notes = [
        "legacy run parsed read-only; no files were created or modified",
        "historical Quick/Diagnostic/single-scenario/cross-commit reports are diagnostic only and cannot replace or be stitched into a staged formal batch",
    ]
    return {
        "schema_version": 2,
        "kind": "v2-legacy-readonly-status",
        "path": str(root),
        "formal_batch": False,
        "release_eligible": False,
        "legacy_release_eligible": bool((legacy_acceptance or {}).get("release_eligible")) if legacy_acceptance else False,
        "detected_mode": mode,
        "detected_kind": (run_meta or {}).get("kind") or (legacy_acceptance or {}).get("kind"),
        "verdict": verdict or "NOT_EVALUATED",
        "verdict_source": source or "none",
        "commit": (run_meta or {}).get("commit") or (legacy_acceptance or {}).get("commit"),
        "report_files": report_files,
        "notes": notes,
    }


# ---------------------------------------------------------------------------
# Feasibility probe (read-only environment inspection)
# ---------------------------------------------------------------------------
def _run_command(command: list[str], timeout: int = 30) -> tuple[int, str]:
    try:
        proc = subprocess.run(command, capture_output=True, text=True, timeout=timeout, encoding="utf8", errors="replace")
        return proc.returncode, ((proc.stdout or "") + (proc.stderr or "")).strip()
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, str(exc)


def _find_adb(explicit: str = "", android_home: str = "") -> str:
    candidates = []
    if explicit:
        candidates.append(explicit)
    if android_home:
        candidates.append(str(Path(android_home) / "platform-tools" / "adb.exe"))
        candidates.append(str(Path(android_home) / "platform-tools" / "adb"))
    if shutil.which("adb"):
        candidates.append(str(shutil.which("adb")))
    local = Path.home() / "AppData" / "Local" / "Android" / "Sdk" / "platform-tools" / "adb.exe"
    candidates.append(str(local))
    return next((c for c in candidates if c and Path(c).is_file()), "")


def _find_emulator(android_home: str = "") -> str:
    candidates = []
    if android_home:
        candidates.append(str(Path(android_home) / "emulator" / "emulator.exe"))
        candidates.append(str(Path(android_home) / "emulator" / "emulator"))
    local = Path.home() / "AppData" / "Local" / "Android" / "Sdk" / "emulator" / "emulator.exe"
    candidates.append(str(local))
    return next((c for c in candidates if c and Path(c).is_file()), "")


def _port_free(port: int) -> tuple[bool, str]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("0.0.0.0", port))
        return True, ""
    except OSError as exc:
        return False, str(exc)
    finally:
        sock.close()


def _adb_device_inventory(adb: str) -> list[dict[str, Any]]:
    code, output = _run_command([adb, "devices", "-l"], 20)
    if code != 0:
        return []
    devices = []
    for line in output.splitlines():
        text = line.strip()
        if not text or text.startswith("List of devices") or text.startswith("*"):
            continue
        parts = text.split()
        if len(parts) < 2:
            continue
        serial, state = parts[0], parts[1]
        entry: dict[str, Any] = {"serial": serial, "state": state, "model": "", "product": "", "android_release": "", "sdk": ""}
        if state != "device":
            devices.append(entry)
            continue
        props_code, props_out = _run_command(
            [
                adb, "-s", serial, "shell",
                "getprop ro.product.model; getprop ro.product.name; getprop ro.build.version.release; getprop ro.build.version.sdk; getprop ro.kernel.qemu; getprop ro.boot.qemu; getprop ro.build.characteristics; getprop ro.serialno",
            ],
            25,
        )
        if props_code == 0:
            lines = [item.strip() for item in props_out.replace("\r", "").splitlines()]
            lines += [""] * (8 - len(lines))
            entry.update({
                "model": lines[0],
                "product": lines[1],
                "android_release": lines[2],
                "sdk": lines[3],
                "ro_serialno": lines[7],
            })
            is_emu = lines[4] == "1" or lines[5] == "1" or "emulator" in lines[6].lower() or lines[1].startswith("sdk_")
            entry["hardware_markers"] = {
                "ro_kernel_qemu": lines[4],
                "ro_boot_qemu": lines[5],
                "ro_build_characteristics": lines[6],
                "is_emulator": bool(is_emu),
            }
            entry["endpoint_type"] = "android_emulator" if is_emu else "real_device"
            entry["is_emulator"] = bool(is_emu)
        devices.append(entry)
    return devices


def _evaluate_business_feasibility(
    cap_name: str,
    evidence: dict[str, Any] | None,
    candidate_commit: str,
) -> dict[str, Any]:
    required_checks = {
        "android_emulator": ("real_mobile_client", "scan", "location", "takeover", "isolation"),
        "real_device": ("staged_a_b_a_continuity", "natural_token_ttl", "non_concurrent_roles"),
    }[cap_name]
    blockers: list[str] = []
    checks: dict[str, Any] = {}
    ev_commit = ""
    if not isinstance(evidence, dict) or not evidence:
        blockers.append(
            "emulator business feasibility probe not executed (requires real mobile client scan/location/takeover/isolation)"
            if cap_name == "android_emulator"
            else "cross-stage A->B->A real-site business feasibility probe not executed"
        )
    else:
        ev_commit = str(evidence.get("candidate_commit", "")).strip()
        if evidence.get("evidence_kind") != "business_feasibility":
            blockers.append("business feasibility evidence_kind must be 'business_feasibility'")
        if evidence.get("status") != "PASS":
            blockers.append(f"business feasibility status is {evidence.get('status')!r}")
        if not ev_commit or not _SHA_RE.match(ev_commit):
            blockers.append("business feasibility candidate_commit must be a full 40-char SHA")
        elif candidate_commit and ev_commit != candidate_commit:
            blockers.append(f"business feasibility commit {ev_commit} does not match candidate {candidate_commit}")
        raw_checks = evidence.get("checks") if isinstance(evidence.get("checks"), dict) else {}
        checks = dict(raw_checks)
        missing = [key for key in required_checks if raw_checks.get(key) is not True]
        if missing:
            blockers.append("business feasibility checks not passed: " + ", ".join(missing))
        build_binding = evidence.get("build_binding")
        if evidence.get("schema_version") != 3:
            blockers.append("unsupported business feasibility schema_version")
        if not isinstance(build_binding, dict) or build_binding.get("verified") is not True:
            blockers.append("business feasibility build_binding is missing or not verified")
        else:
            if build_binding.get("candidate_commit") != ev_commit:
                blockers.append("business feasibility build_binding commit mismatch")
            for key in ("sha256", "sim_debug_apk_sha256", "location_apk_sha256"):
                if not isinstance(build_binding.get(key), str) or not _SHA256_RE.fullmatch(build_binding[key]):
                    blockers.append(f"business feasibility build_binding {key} must be a sha256")
    return {
        "schema_version": 3,
        "build_binding": evidence.get("build_binding") if isinstance(evidence, dict) else None,
        "status": "PASS" if not blockers else "BLOCKED_ENV",
        "evidence_kind": "business_feasibility",
        "candidate_commit": ev_commit,
        "checks": checks,
        "blockers": blockers,
        "reason": "; ".join(blockers),
    }


def _device_specs(manifest: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    defaults: dict[str, dict[str, Any]] = {
        "A": {"label": "Xiaomi 17 Ultra", "models": ["25128PNA1C"], "products": ["nezha"]},
        "B": {"label": "Xiaomi 12 Ultra", "models": ["2203121C"], "products": ["thor"]},
    }
    if not isinstance(manifest, dict):
        return defaults
    cfg = ((manifest.get("staged_acceptance") or {}).get("device_specs")) or {}
    if not isinstance(cfg, dict):
        return defaults
    specs: dict[str, dict[str, Any]] = {}
    for role in ("A", "B"):
        raw = cfg.get(role) if isinstance(cfg.get(role), dict) else {}
        fallback = defaults[role]
        models = [str(m) for m in (raw.get("models") or []) if m] or list(fallback["models"])
        products = [str(p) for p in (raw.get("products") or []) if p] or list(fallback["products"])
        label = str(raw.get("label") or fallback["label"])
        specs[role] = {"label": label, "models": models, "products": products}
    return specs


def _match_real_role_devices(
    real_online: list[dict[str, Any]],
    role: str,
    spec: dict[str, Any],
    override_serial: str = "",
) -> list[dict[str, Any]]:
    if override_serial:
        return [d for d in real_online if d.get("serial") == override_serial]
    models = set(spec.get("models") or [])
    products = set(spec.get("products") or [])
    return [d for d in real_online if d.get("model") in models or d.get("product") in products]


def run_probe(
    *,
    scope: str = "all",
    manifest_path: str | Path | None = None,
    android_home: str = "",
    adb: str = "",
    evidence_root: str | Path | None = None,
    output: str | Path | None = None,
    business_evidence: dict[str, Any] | str | Path | None = None,
    candidate_commit: str = "",
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Read-only feasibility probe for emulator and staged real-device site.

    Splits ``static_checks`` (local tool/device readiness) from
    ``business_feasibility`` (traceable same-candidate business probe evidence).
    Without passed business feasibility evidence, capabilities stay BLOCKED_ENV.
    """
    if scope not in ("all", "emulator", "real-site", "dual-online"):
        raise StagedError(f"invalid probe scope: {scope}")
    generated_at = now_iso(now_ts)
    manifest_obj: dict[str, Any] | None = None
    if manifest_path is not None:
        manifest_obj, _ = _load_manifest(manifest_path)
        ports_cfg = (manifest_obj.get("staged_acceptance") or {}).get("ports") or {}
    else:
        ports_cfg = {"device_backend": 18663, "pc_backend": 15663, "gates_backend": 18543, "gates_frontend": 15543}
    specs = _device_specs(manifest_obj)
    min_battery = int((manifest_obj.get("staged_acceptance") or {}).get("min_battery_level", 25)) if isinstance(manifest_obj, dict) else 25
    biz_map: dict[str, Any] = {}
    if isinstance(business_evidence, (str, Path)):
        biz_path = Path(business_evidence)
        if not biz_path.is_file():
            raise StagedError(f"business feasibility evidence missing: {biz_path}")
        loaded_biz = load_json(biz_path)
        if not isinstance(loaded_biz, dict):
            raise StagedError("business feasibility evidence must be a JSON object")
        biz_map = loaded_biz
    elif isinstance(business_evidence, dict):
        biz_map = business_evidence
    binding = biz_map.get("build_binding")
    if (not _SHA_RE.fullmatch(candidate_commit) or biz_map.get("schema_version") != 3 or biz_map.get("kind") != "v2-business-feasibility-evidence"
            or biz_map.get("candidate_commit") != candidate_commit or not isinstance(binding, dict)):
        biz_map = {}
    else:
        try:
            path = Path(binding["path"])
            source = load_json(path)
            if (not isinstance(source, dict) or sha256_file(path) != binding.get("sha256")
                    or source.get("candidate_commit") != candidate_commit
                    or source.get("test_build") != {k: binding.get(k) for k in ("sim_debug_apk_sha256", "location_apk_sha256")}):
                biz_map = {}
        except (KeyError, OSError, ValueError, TypeError):
            biz_map = {}
    for name in ("android_emulator", "real_device"):
        cap = biz_map.get(name)
        if isinstance(cap, dict) and cap.get("build_binding") != binding:
            biz_map = {**biz_map, name: None}
    adb_path = _find_adb(adb, android_home)
    emulator_path = _find_emulator(android_home)
    devices = _adb_device_inventory(adb_path) if adb_path else []
    ports: dict[str, Any] = {}
    for name, value in ports_cfg.items():
        try:
            port = int(value)
        except (TypeError, ValueError):
            continue
        free, detail = _port_free(port)
        ports[f"{name}:{port}"] = {"port": port, "free": free, "detail": detail}
    ports_free = all(item["free"] for item in ports.values()) if ports else False
    if scope == "dual-online":
        dual_blockers: list[str] = []
        online = [device for device in devices if device.get("state") == "device"]
        real_online = [device for device in online if device.get("endpoint_type") == "real_device" and device.get("is_emulator") is not True]
        override_a = os.environ.get("SIM_DEVICE_SERIAL_A", "").strip()
        override_b = os.environ.get("SIM_DEVICE_SERIAL_B", "").strip()
        role_a = _match_real_role_devices(real_online, "A", specs["A"], override_a)
        role_b = _match_real_role_devices(real_online, "B", specs["B"], override_b)
        if len(role_a) != 1:
            dual_blockers.append(f"real device A ({specs['A']['label']}) online count={len(role_a)}; expected 1")
        if len(role_b) != 1:
            dual_blockers.append(f"real device B ({specs['B']['label']}) online count={len(role_b)}; expected 1")
        if role_a and role_b and role_a[0]["serial"] == role_b[0]["serial"]:
            dual_blockers.append("real device A/B serials must be distinct")
        if not ports_free:
            busy = [name for name, item in ports.items() if not item["free"]]
            dual_blockers.append("required ports busy: " + ", ".join(busy))
        readouts: list[dict[str, Any]] = []
        paired = []
        if len(role_a) == 1:
            paired.append(("A", role_a[0]))
        if len(role_b) == 1:
            paired.append(("B", role_b[0]))
        ro_serials: dict[str, str] = {}
        if adb_path:
            for role, device in paired:
                serial = device["serial"]
                p_code, p_out = _run_command([adb_path, "-s", serial, "shell", "dumpsys power | grep -E 'mWakefulness=' | head -1"], 15)
                k_code, k_out = _run_command([adb_path, "-s", serial, "shell", "dumpsys window policy | grep -E 'showing=' | head -1"], 15)
                pkg_code, pkg_out = _run_command([adb_path, "-s", serial, "shell", "pm path com.orienteering.app"], 15)
                bat_code, bat_out = _run_command([adb_path, "-s", serial, "shell", "dumpsys battery"], 15)
                rev_code, rev_out = _run_command([adb_path, "-s", serial, "reverse", "--list"], 15)
                ro_ser = str(device.get("ro_serialno") or "").strip()
                if ro_ser:
                    if ro_ser in ro_serials.values():
                        dual_blockers.append(f"device {role} ro.serialno duplicates another role")
                    ro_serials[role] = ro_ser
                formal_ok = pkg_code == 0 and "package:" in pkg_out
                if not formal_ok:
                    dual_blockers.append(f"role {role} formal package com.orienteering.app missing")
                if p_code != 0 or not p_out.strip():
                    dual_blockers.append(f"role {role} power state unreadable")
                if k_code != 0 or not k_out.strip():
                    dual_blockers.append(f"role {role} keyguard state unreadable")
                updates_stopped = "UPDATES STOPPED" in bat_out
                level: int | None = None
                for bline in bat_out.splitlines():
                    m = re.match(r"^\s*level:\s*(\d+)\s*$", bline)
                    if m:
                        level = int(m.group(1))
                        break
                if bat_code != 0 or updates_stopped:
                    dual_blockers.append(f"role {role} battery reading invalid or UPDATES STOPPED")
                elif level is None or level < min_battery:
                    dual_blockers.append(f"role {role} battery level {level!r}% < {min_battery}%")
                rev_lines = [ln.strip() for ln in rev_out.splitlines() if ln.strip()]
                if rev_code == 0 and rev_lines:
                    dual_blockers.append(f"role {role} has active adb reverse entries: {', '.join(rev_lines)}")
                readouts.append({
                    "role": role,
                    "serial": serial,
                    "ro_serialno": ro_ser,
                    "model": device.get("model", ""),
                    "endpoint_type": "real_device",
                    "is_emulator": False,
                    "formal_package_installed": formal_ok,
                    "power_readable": p_code == 0 and bool(p_out.strip()),
                    "keyguard_readable": k_code == 0 and bool(k_out.strip()),
                    "battery_level": level,
                    "battery_updates_stopped": updates_stopped,
                    "adb_reverse_count": len(rev_lines),
                })
        real_cap = {
            "status": "PASS" if not dual_blockers else "BLOCKED_ENV",
            "evidence_kind": "dual_online_quick_probe",
            "reason": "; ".join(dual_blockers),
            "blockers": dual_blockers,
            "static_checks": {
                "status": "PASS" if not dual_blockers else "BLOCKED_ENV",
                "blockers": dual_blockers,
                "ports_free": ports_free,
                "min_battery_level": min_battery,
            },
            "checks": {
                "online_roles": [role for role, _ in paired],
                "real_online": [{"role": role, "serial": d["serial"], "ro_serialno": d.get("ro_serialno", ""), "model": d.get("model", ""), "product": d.get("product", "")} for role, d in paired],
                "ports": ports,
                "device_readouts": readouts,
            },
        }
        web_cap = {
            "status": "BLOCKED_ENV",
            "evidence_kind": "static_only",
            "reason": "web_browser endpoint is forbidden in dual_online mode",
            "blockers": ["web_browser forbidden in dual_online mode"],
        }
        emu_cap = {
            "status": "BLOCKED_ENV",
            "evidence_kind": "static_only",
            "reason": "android_emulator endpoint is forbidden in dual_online mode",
            "blockers": ["android_emulator forbidden in dual_online mode"],
        }
        probe = {
            "schema_version": 3,
            "probe_mode": "dual_online",
            "build_binding": None,
            "kind": PROBE_KIND,
            "generated_at": generated_at,
            "scope": scope,
            "candidate_commit": candidate_commit,
            "status": "PASS" if not dual_blockers else "BLOCKED_ENV",
            "blockers": dual_blockers,
            "warnings": [
                "dual_online quick probe is read-only and does not claim LAN business reachability before backend starts",
            ],
            "capabilities": {"real_device": real_cap, "android_emulator": emu_cap, "web_browser": web_cap},
            "devices": devices,
            "ports": ports,
            "tools": {"adb": adb_path, "emulator": emulator_path},
            "formal_signoff": False,
            "note": "dual_online quick probe verifies two real USB devices are ready; it is frozen once the first device stage begins",
        }
        if output is not None:
            write_json(Path(output).resolve(), probe)
        return probe
    # Emulator capability: static readiness vs business feasibility
    emulator_static_blockers: list[str] = []
    avds: list[str] = []
    accel_detail = ""
    accel_ok = False
    if not emulator_path:
        emulator_static_blockers.append("emulator binary not found")
    if emulator_path:
        code, avd_out = _run_command([emulator_path, "-list-avds"], 20)
        avds = [line.strip() for line in avd_out.splitlines() if line.strip() and not line.startswith("INFO")]
        if code != 0 or not avds:
            emulator_static_blockers.append("no AVD available")
        acode, accel_detail = _run_command([emulator_path, "-accel-check"], 20)
        lowered = accel_detail.lower()
        accel_ok = (
            acode == 0
            and "usable" in lowered
            and "not usable" not in lowered
            and "not installed" not in lowered
        )
        if not accel_ok:
            emulator_static_blockers.append("emulator acceleration not usable: " + (accel_detail.splitlines()[-1] if accel_detail else "unknown"))
    emulator_biz = _evaluate_business_feasibility("android_emulator", biz_map.get("android_emulator"), candidate_commit)
    emulator_blockers = list(emulator_static_blockers) + list(emulator_biz["blockers"])
    emulator_cap = {
        "status": "PASS" if not emulator_blockers else "BLOCKED_ENV",
        "evidence_kind": "business_feasibility" if emulator_biz["status"] == "PASS" else "static_only",
        "reason": "; ".join(emulator_blockers),
        "blockers": emulator_blockers,
        "static_checks": {
            "status": "PASS" if not emulator_static_blockers else "BLOCKED_ENV",
            "blockers": emulator_static_blockers,
            "binary": emulator_path,
            "avds": avds,
            "accel_ok": accel_ok,
            "accel_detail": accel_detail,
        },
        "business_feasibility": emulator_biz,
        "checks": {
            "binary": emulator_path,
            "avds": avds,
            "accel_ok": accel_ok,
            "accel_detail": accel_detail,
            "note": "static checks alone never pass; traceable same-candidate business feasibility evidence is required",
        },
    }
    # Real-device staged site capability: static readiness vs business feasibility
    real_static_blockers: list[str] = []
    online = [device for device in devices if device.get("state") == "device"]
    real_online = [device for device in online if device.get("endpoint_type") == "real_device"]
    emulator_online = [device for device in online if device.get("endpoint_type") == "android_emulator"]
    override_a = os.environ.get("SIM_DEVICE_SERIAL_A", "").strip()
    override_b = os.environ.get("SIM_DEVICE_SERIAL_B", "").strip()
    role_a = _match_real_role_devices(real_online, "A", specs["A"], override_a)
    role_b = _match_real_role_devices(real_online, "B", specs["B"], override_b)
    if len(role_a) > 1:
        real_static_blockers.append(f"real device A ({specs['A']['label']}) online count={len(role_a)}")
    if len(role_b) > 1:
        real_static_blockers.append(f"real device B ({specs['B']['label']}) online count={len(role_b)}")
    if not role_a and not role_b:
        real_static_blockers.append("no real device online (role A or role B required; stages may connect one role at a time)")
    if role_a and role_b and role_a[0]["serial"] == role_b[0]["serial"]:
        real_static_blockers.append("real device A/B serials must be distinct")
    if not ports_free:
        busy = [name for name, item in ports.items() if not item["free"]]
        real_static_blockers.append("required ports busy: " + ", ".join(busy))
    device_readouts: list[dict[str, Any]] = []
    if adb_path:
        for device in online:
            serial = device["serial"]
            code, power = _run_command([adb_path, "-s", serial, "shell", "dumpsys power | grep -E 'mWakefulness=' | head -1"], 15)
            code2, keyguard = _run_command([adb_path, "-s", serial, "shell", "dumpsys window policy | grep -E 'showing=' | head -1"], 15)
            device_readouts.append({
                "serial": serial,
                "role_guess": "A" if device in role_a else ("B" if device in role_b else ""),
                "endpoint_type": device.get("endpoint_type", "unknown"),
                "model": device.get("model", ""),
                "power_readable": code == 0,
                "keyguard_readable": code2 == 0,
                "wakefulness": power.strip(),
                "keyguard": keyguard.strip(),
            })
    real_biz = _evaluate_business_feasibility("real_device", biz_map.get("real_device"), candidate_commit)
    real_blockers = list(real_static_blockers) + list(real_biz["blockers"])
    real_cap = {
        "status": "PASS" if not real_blockers else "BLOCKED_ENV",
        "evidence_kind": "business_feasibility" if real_biz["status"] == "PASS" else "static_only",
        "reason": "; ".join(real_blockers),
        "blockers": real_blockers,
        "static_checks": {
            "status": "PASS" if not real_static_blockers else "BLOCKED_ENV",
            "blockers": real_static_blockers,
            "staged_online_roles": [role for role, rows in (("A", role_a), ("B", role_b)) if rows],
            "staged_single_role_online": (bool(role_a) != bool(role_b)),
            "ports_free": ports_free,
        },
        "business_feasibility": real_biz,
        "checks": {
            "required_pair": {
                "A": f"{specs['A']['models'][0]}/{specs['A']['products'][0]}",
                "B": f"{specs['B']['models'][0]}/{specs['B']['products'][0]}",
            },
            "real_online": [{"serial": d["serial"], "model": d.get("model", ""), "product": d.get("product", "")} for d in real_online],
            "staged_online_roles": [role for role, rows in (("A", role_a), ("B", role_b)) if rows],
            "staged_single_role_online": (bool(role_a) != bool(role_b)),
            "staged_note": "online roles are validated one at a time; stage-time preflight still checks each device against persisted batch identity",
            "emulator_online": [d["serial"] for d in emulator_online],
            "ports": ports,
            "device_readouts": device_readouts,
        },
    }
    web_cap = {
        "status": "BLOCKED_ENV",
        "evidence_kind": "static_only",
        "reason": "web_browser endpoint requires per-item approval and was not probed",
        "blockers": ["web_browser not probed"],
    }
    capabilities = {"real_device": real_cap, "android_emulator": emulator_cap, "web_browser": web_cap}
    selected = {"emulator": ["android_emulator"], "real-site": ["real_device"], "all": ["android_emulator", "real_device"]}[scope]
    blockers = [f"{name}: {blocker}" for name in selected for blocker in capabilities[name].get("blockers", [])]
    status = "PASS" if not blockers else "BLOCKED_ENV"
    old_root = Path(evidence_root) if evidence_root else Path.home() / ".codex" / "tmp" / "orienteering-sim"
    old_entries = []
    if old_root.is_dir():
        try:
            old_entries = sorted(p.name for p in old_root.iterdir())[:50]
        except OSError:
            old_entries = []
    probe = {
        "schema_version": 3,
        "build_binding": binding,
        "kind": PROBE_KIND,
        "generated_at": generated_at,
        "scope": scope,
        "candidate_commit": candidate_commit,
        "status": status,
        "blockers": blockers,
        "static_checks": {
            "android_emulator": emulator_cap["static_checks"],
            "real_device": real_cap["static_checks"],
        },
        "business_feasibility": {
            "android_emulator": emulator_biz,
            "real_device": real_biz,
        },
        "warnings": [
            "probe is read-only: it does not boot emulators, toggle networks, install APKs, or modify devices",
            "static environment checks never pass formal feasibility; traceable same-candidate business probe evidence is required",
            "emulator capability does not prove vendor power/native-service/notification/system-location behavior",
        ],
        "capabilities": capabilities,
        "devices": devices,
        "ports": ports,
        "tools": {"adb": adb_path, "emulator": emulator_path},
        "preserved_evidence_root": {"path": str(old_root), "exists": old_root.is_dir(), "entries": old_entries, "modified": False},
        "formal_signoff": False,
        "note": "probe success is a feasibility precondition only; it is not an acceptance result",
    }
    if output is not None:
        target = Path(output).resolve()
        write_json(target, probe)
    return probe


# ---------------------------------------------------------------------------
# Quick DeviceFast independent diagnostic report (always release_eligible=false)
# ---------------------------------------------------------------------------
def aggregate_device_fast(
    batch_dir: str | Path,
    manifest_path: str | Path,
    *,
    now_ts: float | None = None,
    write: bool = True,
) -> tuple[dict[str, Any], int]:
    """Generate independent D01-D06 diagnostic report without weakening formal 46-item rules."""
    acceptance, _, _ = aggregate_batch(batch_dir, manifest_path, now_ts=now_ts, write=False)
    root = _batch_dir(batch_dir)
    items_subset: dict[str, Any] = {}
    statuses: list[str] = []
    for item_id in DEVICE_FAST_ITEMS:
        entry = acceptance["items"].get(item_id) or {"item": item_id, "layer": "device", "status": "MISSING", "issues": []}
        items_subset[item_id] = entry
        st = str(entry.get("status") or "MISSING")
        statuses.append("IN_PROGRESS" if st == "MISSING" else (st if st in VERDICT_EXIT else "INVALID_EVIDENCE"))
    # Include batch-level restore failure or probe/execution_profile integrity issues.
    batch_issues = [
        i for i in acceptance.get("issues", [])
        if i.get("level") == "RESTORE_FAILED"
        or i.get("code") in ("EXECUTION_PROFILE_MISSING", "EXECUTION_PROFILE_INVALID", "PROBE_MISSING", "PROBE_BLOCKED", "PROBE_TAMPERED", "MANIFEST_MISMATCH", "TOOL_VERSION_MISMATCH")
    ]
    for bi in batch_issues:
        lvl = str(bi.get("level") or "INVALID_EVIDENCE")
        statuses.append(lvl if lvl in VERDICT_EXIT else "INVALID_EVIDENCE")
    verdict = _max_status(statuses)
    exit_code = VERDICT_EXIT[verdict]
    passed = sum(1 for e in items_subset.values() if e.get("status") == "PASS")
    report = {
        "schema_version": 2,
        "contract_version": acceptance.get("contract_version", CONTRACT_VERSION),
        "kind": DEVICE_FAST_KIND,
        "generated_at": now_iso(now_ts),
        "batch_id": acceptance.get("batch_id"),
        "commit": acceptance.get("commit"),
        "execution_profile": acceptance.get("execution_profile"),
        "profile": "DeviceFast",
        "verdict": verdict,
        "exit_code": exit_code,
        "release_eligible": False,
        "release_eligibility_reasons": ["DeviceFast is an independent 6-item diagnostic report and is never release_eligible"],
        "counts": {"required": len(DEVICE_FAST_ITEMS), "passed": passed, "incomplete": sum(1 for e in items_subset.values() if e.get("status") in ("MISSING", "IN_PROGRESS"))},
        "items": items_subset,
        "issues": batch_issues,
        "restore": acceptance.get("restore"),
    }
    if write:
        reports_dir = root / "reports"
        reports_dir.mkdir(parents=True, exist_ok=True)
        write_json(reports_dir / "device-fast-diagnostic.json", report)
        lines = [
            "# V2 DeviceFast 六项独立诊断报告",
            "",
            f"- 生成时间：{report['generated_at']}",
            f"- 批次：`{report['batch_id']}`｜提交：`{report['commit']}`",
            f"- 结论：**{verdict}**（退出码 {exit_code}）｜`release_eligible=false`",
            f"- 进度：{passed}/{len(DEVICE_FAST_ITEMS)} PASS",
            "",
            "| 项 | 状态 | 采纳轮次 | 断言 |",
            "| --- | --- | --- | --- |",
        ]
        for item_id in DEVICE_FAST_ITEMS:
            entry = items_subset[item_id]
            lines.append(
                f"| {item_id} | {entry.get('status')} | {entry.get('adopted_attempt') or '—'} | "
                f"{_md_cell(', '.join(entry.get('assertions') or []) or '—')} |"
            )
        lines.append("")
        lines.append("> 说明：单份 DeviceFast 报告永久 `release_eligible=false`；正式签收仍以 46 项完整批次或按 2026-12-26 裁决核实后的补登记记录为准。")
        lines.append("")
        _write_text_atomic(reports_dir / "device-fast-diagnostic.md", "\n".join(lines))
    return report, exit_code


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def _read_json_arg(value: str | None, label: str) -> dict[str, Any]:
    if not value:
        return {}
    path = Path(value)
    if path.is_file():
        data = load_json(path)
    else:
        data = json.loads(value)
    if not isinstance(data, dict):
        raise StagedError(f"{label} must be a JSON object")
    return data


def _materialize_cli_files(files: Any) -> dict[str, bytes | str]:
    result: dict[str, bytes | str] = {}
    if not files:
        return result
    if not isinstance(files, dict):
        raise StagedError("files manifest must be an object mapping stage-relative path to source path")
    for rel, source in files.items():
        if isinstance(source, dict):
            source = source.get("source") or source.get("path")
        if not isinstance(source, str):
            raise StagedError(f"file source for {rel} must be a path")
        source_path = Path(source)
        if not source_path.is_file():
            raise StagedError(f"source file missing: {source_path}")
        result[rel] = source_path.read_bytes()
    return result


def _print(value: Any) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="V2 staged acceptance orchestration")
    sub = parser.add_subparsers(dest="command", required=True)

    create = sub.add_parser("create")
    create.add_argument("--batch-dir", required=True)
    create.add_argument("--manifest", required=True)
    create.add_argument("--commit", required=True)
    create.add_argument("--branch", default="")
    create.add_argument("--mode", default="Release")
    create.add_argument("--execution-mode", default="staged_single", choices=list(EXECUTION_MODES))
    create.add_argument("--probe", default="")
    create.add_argument("--campaign-id", default="")
    create.add_argument("--approvals", default="")
    create.add_argument("--clean", action="store_true", default=True)
    create.add_argument("--dirty-files", default="")

    fix = sub.add_parser("fix-build")
    fix.add_argument("--batch-dir", required=True)
    fix.add_argument("--manifest", default="")
    fix.add_argument("--build-json", required=True)

    probe = sub.add_parser("probe")
    probe.add_argument("--manifest", default="")
    probe.add_argument("--scope", default="all", choices=["all", "emulator", "real-site", "dual-online"])
    probe.add_argument("--output", default="")
    probe.add_argument("--android-home", default="")
    probe.add_argument("--adb", default="")
    probe.add_argument("--evidence-root", default="")
    probe.add_argument("--business-evidence", default="")
    probe.add_argument("--commit", default="")

    set_probe = sub.add_parser("set-probe")
    set_probe.add_argument("--batch-dir", required=True)
    set_probe.add_argument("--probe", required=True)

    begin = sub.add_parser("begin")
    begin.add_argument("--batch-dir", required=True)
    begin.add_argument("--manifest", required=True)
    begin.add_argument("--item", required=True)
    begin.add_argument("--stage-id", default="")

    add_part = sub.add_parser("add-part")
    add_part.add_argument("--batch-dir", required=True)
    add_part.add_argument("--manifest", required=True)
    add_part.add_argument("--stage-id", required=True)
    add_part.add_argument("--part-json", required=True)

    complete = sub.add_parser("complete")
    complete.add_argument("--batch-dir", required=True)
    complete.add_argument("--manifest", required=True)
    complete.add_argument("--stage-id", required=True)
    complete.add_argument("--meta", default="")

    pause = sub.add_parser("pause")
    pause.add_argument("--batch-dir", required=True)
    pause.add_argument("--reason", default="")
    pause.add_argument("--continuity", default="")

    resume = sub.add_parser("resume")
    resume.add_argument("--batch-dir", required=True)
    resume.add_argument("--manifest", required=True)
    resume.add_argument("--continuity", default="")

    lock_acq = sub.add_parser("lock-acquire")
    lock_acq.add_argument("--batch-dir", required=True)
    lock_acq.add_argument("--role", required=True)
    lock_acq.add_argument("--serial", required=True)
    lock_acq.add_argument("--endpoint-type", required=True)
    lock_acq.add_argument("--stage-id", required=True)
    lock_acq.add_argument("--lock-root", default="")
    lock_acq.add_argument("--chain-id", default="")
    lock_acq.add_argument("--lease-id", default="")
    lock_acq.add_argument("--pid", type=int, default=None)
    lock_acq.add_argument("--process-start-time", default="")
    lock_acq.add_argument("--restore-only", action="store_true")

    d04_plan = sub.add_parser("d04-resume-plan")
    d04_plan.add_argument("--batch-dir", required=True)
    d04_plan.add_argument("--manifest", required=True)
    d04_plan.add_argument("--lock-root", default="")

    close_att = sub.add_parser("close-attempt")
    close_att.add_argument("--batch-dir", required=True)
    close_att.add_argument("--stage-id", required=True)
    close_att.add_argument("--lifecycle-state", default="INTERRUPTED", choices=list(LIFECYCLE_STATES))
    close_att.add_argument("--verdict", default="RESTORE_FAILED", choices=list(VERDICT_EXIT.keys()))
    close_att.add_argument("--code", default="STAGE_INTERRUPTED")
    close_att.add_argument("--message", default="")

    restore_stg = sub.add_parser("restore-stage")
    restore_stg.add_argument("--batch-dir", required=True)
    restore_stg.add_argument("--manifest", required=True)
    restore_stg.add_argument("--stage-id", required=True)
    restore_stg.add_argument("--role", required=True, choices=["A", "B"])
    restore_stg.add_argument("--serial", required=True)
    restore_stg.add_argument("--baseline-dir", default="")
    restore_stg.add_argument("--lock-root", default="")
    restore_stg.add_argument("--lease-id", default="")
    restore_stg.add_argument("--pid", type=int, default=None)
    restore_stg.add_argument("--process-start-time", default="")
    restore_stg.add_argument("--expected-baseline-sha256", default="")
    restore_stg.add_argument("--prepare-only", action="store_true")
    restore_stg.add_argument("--restore-failed", action="store_true")
    restore_stg.add_argument("--detail", default="")

    dfast = sub.add_parser("device-fast-report")
    dfast.add_argument("--batch-dir", required=True)
    dfast.add_argument("--manifest", required=True)
    dfast.add_argument("--no-write", action="store_true")

    lock_rel = sub.add_parser("lock-release")
    lock_rel.add_argument("--batch-dir", required=True)
    lock_rel.add_argument("--serial", required=True)
    lock_rel.add_argument("--stage-id", required=True)
    lock_rel.add_argument("--lock-root", default="")

    restore_pending = sub.add_parser("restore-pending")
    restore_pending.add_argument("--lock-root", required=True)
    restore_pending.add_argument("--serial", required=True)
    restore_pending.add_argument("--batch-id", required=True)
    restore_pending.add_argument("--stage-id", required=True)
    restore_pending.add_argument("--detail", default="")
    restore_pending.add_argument("--pending-resume", action="store_true")
    restore_pending.add_argument("--chain-id", default="")

    restore_done = sub.add_parser("restore-complete")
    restore_done.add_argument("--lock-root", required=True)
    restore_done.add_argument("--serial", required=True)
    restore_done.add_argument("--batch-id", required=True)
    restore_done.add_argument("--stage-id", required=True)

    batch_restore_pending = sub.add_parser("batch-restore-pending")
    batch_restore_pending.add_argument("--batch-dir", required=True)
    batch_restore_pending.add_argument("--serial", required=True)
    batch_restore_pending.add_argument("--role", default="")
    batch_restore_pending.add_argument("--detail", default="")

    batch_restore_done = sub.add_parser("batch-restore-complete")
    batch_restore_done.add_argument("--batch-dir", required=True)
    batch_restore_done.add_argument("--serial", required=True)
    batch_restore_done.add_argument("--role", default="")

    reg_dev = sub.add_parser("register-device")
    reg_dev.add_argument("--batch-dir", required=True)
    reg_dev.add_argument("--role", required=True)
    reg_dev.add_argument("--serial", required=True)
    reg_dev.add_argument("--endpoint-type", required=True)
    reg_dev.add_argument("--model", default="")
    reg_dev.add_argument("--android-release", default="")
    reg_dev.add_argument("--sdk", default="")
    reg_dev.add_argument("--is-emulator", default="")

    finalize = sub.add_parser("finalize")
    finalize.add_argument("--batch-dir", required=True)

    aggregate = sub.add_parser("aggregate")
    aggregate.add_argument("--batch-dir", required=True)
    aggregate.add_argument("--manifest", required=True)
    aggregate.add_argument("--no-write", action="store_true")
    aggregate.add_argument("--summary-only", action="store_true")

    legacy = sub.add_parser("legacy")
    legacy.add_argument("--run-dir", required=True)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "create":
            approvals = _read_json_arg(args.approvals, "approvals") if args.approvals else {}
            dirty = [item for item in args.dirty_files.split(";") if item] if args.dirty_files else []
            batch = create_batch(
                args.batch_dir,
                args.manifest,
                args.commit,
                branch=args.branch,
                clean=bool(args.clean) and not dirty,
                dirty_files=dirty,
                mode=args.mode,
                execution_mode=args.execution_mode,
                campaign_id=args.campaign_id or None,
                probe=args.probe or None,
                approvals=approvals,
            )
            _print({"ok": True, "batch_id": batch["batch_id"], "batch_dir": str(_batch_dir(args.batch_dir)), "mode": batch["mode"], "execution_mode": batch["execution_profile"]["execution_mode"], "contract_version": batch["contract_version"], "commit": batch["candidate"]["commit"]})
            return 0
        if args.command == "fix-build":
            build = _read_json_arg(args.build_json, "build")
            build["source_sha256"] = sha256_file(args.build_json) if Path(args.build_json).is_file() else canonical_digest(build)
            batch = fix_build(args.batch_dir, build, manifest_path=args.manifest or None)
            _print({"ok": True, "build": batch["build"]})
            return 0
        if args.command == "probe":
            probe = run_probe(
                scope=args.scope,
                manifest_path=args.manifest or None,
                android_home=args.android_home,
                adb=args.adb,
                evidence_root=args.evidence_root or None,
                output=args.output or None,
                business_evidence=args.business_evidence or None,
                candidate_commit=args.commit,
            )
            summary = {
                "ok": probe["status"] == "PASS",
                "status": probe["status"],
                "scope": probe["scope"],
                "blockers": probe["blockers"],
                "capabilities": {name: {"status": cap.get("status"), "reason": cap.get("reason")} for name, cap in probe["capabilities"].items()},
            }
            if args.output:
                summary["output"] = str(Path(args.output).resolve())
            _print(summary)
            return VERDICT_EXIT["PASS" if probe["status"] == "PASS" else "BLOCKED_ENV"]
        if args.command == "set-probe":
            batch = set_probe(args.batch_dir, args.probe)
            _print({"ok": True, "probe": batch["probe"]})
            return 0
        if args.command == "begin":
            record = begin_stage(args.batch_dir, args.manifest, args.item, stage_id=args.stage_id or None)
            _print({"ok": True, "stage_id": record["stage_id"], "item": record["item"], "attempt": record["attempt"], "status": record["status"]})
            return 0
        if args.command == "add-part":
            part = _read_json_arg(args.part_json, "part")
            files = _materialize_cli_files(part.pop("files", None))
            record = add_stage_part(args.batch_dir, args.manifest, args.stage_id, part, files)
            _print({"ok": True, "part": record["id"], "stage_id": args.stage_id})
            return 0
        if args.command == "complete":
            meta = _read_json_arg(args.meta, "meta") if args.meta else {}
            stage = complete_stage(args.batch_dir, args.manifest, args.stage_id, meta)
            _print({"ok": stage["status"] == "PASS", "stage_id": stage["stage_id"], "item": stage["item"], "status": stage["status"], "issues": stage["issues"], "manifest_sha256": stage["manifest_sha256"]})
            return VERDICT_EXIT.get(stage["status"], 3)
        if args.command == "pause":
            continuity = _read_json_arg(args.continuity, "continuity") if args.continuity else None
            batch = pause_batch(args.batch_dir, args.reason, continuity=continuity)
            _print({"ok": True, "pause": batch["pause"]})
            return 0
        if args.command == "resume":
            continuity = _read_json_arg(args.continuity, "continuity") if args.continuity else None
            batch = resume_batch(args.batch_dir, args.manifest, continuity=continuity)
            _print({"ok": not (batch.get("pause") or {}).get("resume_invalidated"), "pause": batch["pause"]})
            return 0 if not (batch.get("pause") or {}).get("resume_invalidated") else VERDICT_EXIT["INVALID_EVIDENCE"]
        if args.command == "lock-acquire":
            lock = acquire_device_lock(
                args.batch_dir,
                args.role,
                args.serial,
                args.endpoint_type,
                args.stage_id,
                lock_root=args.lock_root or None,
                chain_id=args.chain_id,
                restore_only=bool(args.restore_only),
                lease_id=args.lease_id,
                pid=args.pid,
                process_start_time=args.process_start_time,
            )
            _print({"ok": True, "lock": lock})
            return 0
        if args.command == "d04-resume-plan":
            plan = d04_resume_decision(
                args.batch_dir,
                args.manifest,
                lock_root=args.lock_root or None,
            )
            _print(plan)
            return 0
        if args.command == "close-attempt":
            rec = close_stage_attempt(
                args.batch_dir,
                args.stage_id,
                lifecycle_state=args.lifecycle_state,
                verdict=args.verdict,
                code=args.code,
                message=args.message,
            )
            _print({"ok": True, "stage": rec})
            return 0
        if args.command == "restore-stage":
            result = restore_stage_transaction(
                args.batch_dir,
                args.manifest,
                args.stage_id,
                args.role,
                args.serial,
                args.baseline_dir or None,
                lock_root=args.lock_root or None,
                lease_id=args.lease_id,
                pid=args.pid,
                process_start_time=args.process_start_time,
                expected_baseline_sha256=args.expected_baseline_sha256,
                restore_ok=not bool(args.restore_failed),
                restore_detail=args.detail,
                prepare_only=bool(args.prepare_only),
            )
            _print(result)
            return 0 if result["ok"] else VERDICT_EXIT["RESTORE_FAILED"]
        if args.command == "device-fast-report":
            report, exit_code = aggregate_device_fast(args.batch_dir, args.manifest, write=not args.no_write)
            _print(report)
            return exit_code
        if args.command == "lock-release":
            lock = release_device_lock(args.batch_dir, args.serial, args.stage_id, lock_root=args.lock_root or None)
            _print({"ok": True, "lock": lock})
            return 0
        if args.command == "restore-pending":
            state = mark_device_restore_pending(
                args.lock_root,
                args.serial,
                args.batch_id,
                args.stage_id,
                args.detail,
                pending_resume=bool(args.pending_resume),
                chain_id=args.chain_id,
            )
            _print({"ok": True, "restore": state})
            return 0
        if args.command == "restore-complete":
            state = mark_device_restore_complete(args.lock_root, args.serial, args.batch_id, args.stage_id)
            _print({"ok": True, "restore": state})
            return 0
        if args.command == "batch-restore-pending":
            batch = mark_batch_restore_pending(args.batch_dir, args.serial, args.role, args.detail)
            _print({"ok": True, "restore": batch["restore"]})
            return 0
        if args.command == "batch-restore-complete":
            batch = mark_batch_restore_complete(args.batch_dir, args.serial, args.role)
            _print({"ok": True, "restore": batch["restore"]})
            return 0
        if args.command == "register-device":
            is_emu = None
            if args.is_emulator.lower() in ("true", "false"):
                is_emu = args.is_emulator.lower() == "true"
            identity = register_device(
                args.batch_dir,
                args.role,
                args.serial,
                args.endpoint_type,
                model=args.model,
                android_release=args.android_release,
                sdk=args.sdk,
                is_emulator=is_emu,
            )
            _print({"ok": True, "device": identity})
            return 0
        if args.command == "finalize":
            batch = finalize_batch(args.batch_dir)
            _print({"ok": True, "batch_id": batch["batch_id"], "finalized": True})
            return 0
        if args.command == "aggregate":
            acceptance, coverage, exit_code = aggregate_batch(args.batch_dir, args.manifest, write=not args.no_write)
            if args.summary_only or args.no_write:
                _print({
                    "batch_id": acceptance["batch_id"],
                    "verdict": acceptance["verdict"],
                    "batch_status": acceptance["batch_status"],
                    "exit_code": exit_code,
                    "release_eligible": acceptance["release_eligible"],
                    "release_eligibility_reasons": acceptance["release_eligibility_reasons"],
                    "counts": acceptance["counts"],
                    "issues": acceptance["issues"][:40],
                    "reports": [f"{_batch_dir(args.batch_dir)}/reports/batch-acceptance.json", f"{_batch_dir(args.batch_dir)}/reports/batch-acceptance.md"],
                })
            else:
                _print({
                    "batch_id": acceptance["batch_id"],
                    "verdict": acceptance["verdict"],
                    "batch_status": acceptance["batch_status"],
                    "exit_code": exit_code,
                    "release_eligible": acceptance["release_eligible"],
                    "release_eligibility_reasons": acceptance["release_eligibility_reasons"],
                    "reports": {
                        "json": str(_batch_dir(args.batch_dir) / "reports" / "batch-acceptance.json"),
                        "md": str(_batch_dir(args.batch_dir) / "reports" / "batch-acceptance.md"),
                        "coverage": str(_batch_dir(args.batch_dir) / "reports" / "batch-coverage.json"),
                        "evidence": str(_batch_dir(args.batch_dir) / "reports" / "batch-evidence.sha256"),
                    },
                    "integrity": acceptance["integrity"],
                })
            return exit_code
        if args.command == "legacy":
            result = legacy_readonly_status(args.run_dir)
            _print(result)
            return 0
    except PendingRestoreError as exc:
        _print({"ok": False, "error": "PENDING_RESTORE", "message": str(exc)})
        return 5
    except DeviceLockError as exc:
        _print({"ok": False, "error": "DEVICE_LOCKED", "message": str(exc)})
        return 5
    except StagedError as exc:
        _print({"ok": False, "error": "STAGED_ERROR", "message": str(exc)})
        return 4
    parser.error("unhandled command")
    return 2


if __name__ == "__main__":
    sys.exit(main())
