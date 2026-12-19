#!/usr/bin/env python3
"""Release APK physical isolation and binding audit for SIM-GATE.

R01  static release invariants: applicationId, non-debuggable, HTTPS /
     no-cleartext / no-mixed-content policy, and absence of sim test classes,
     resources, plugins, extra permissions and unexpected exported components.
R02  compare permissions, exported components, plugins, dependencies (native
     libraries / plugin classes) and assets against the approved baseline.
     Signature files and zip timestamps are ignored; only explicit allowed
     differences are accepted.
R03  bind full commit, version, toolchain, actual APK SHA-256, signature
     verification and a canonical report digest. Without signing material the
     audit stays diagnostic only.

The module is standard-library only. Android SDK tools (aapt2 / apksigner) are
resolved from ANDROID_HOME and can be replaced by an injected runner in tests.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

ToolRunner = Callable[[list[str]], tuple[int, str, str]]

_SIGNATURE_ENTRY_PREFIX = "META-INF/"
_SIGNATURE_SUFFIXES = (".sf", ".rsa", ".dsa", ".ec", ".mf")


class AuditError(RuntimeError):
    """Invalid audit input (for example missing APK file)."""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf8")


def default_runner(command: list[str], timeout: int = 120) -> tuple[int, str, str]:
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, "", str(exc)
    stdout = completed.stdout.decode("utf8", errors="replace")
    stderr = completed.stderr.decode("utf8", errors="replace")
    return completed.returncode, stdout, stderr


def resolve_android_tool(name: str, explicit: str, android_home: str, runner: ToolRunner | None = None) -> str:
    del runner
    if explicit:
        return explicit
    env_key = name.upper()
    from_env = os.environ.get(env_key, "").strip()
    if from_env:
        return from_env
    homes = [home for home in [android_home, os.environ.get("ANDROID_HOME", ""), os.environ.get("ANDROID_SDK_ROOT", "")] if home]
    if not any(homes):
        local = os.environ.get("LOCALAPPDATA", "")
        if local:
            homes.append(str(Path(local) / "Android" / "Sdk"))
    for home in homes:
        build_tools = Path(home) / "build-tools"
        if not build_tools.is_dir():
            continue
        for version_dir in sorted(build_tools.iterdir(), key=lambda p: p.name, reverse=True):
            for candidate_name in (name + ".exe", name, name + ".bat"):
                candidate = version_dir / candidate_name
                if candidate.is_file():
                    return str(candidate)
    found = shutil.which(name)
    return found or ""


class TreeNode:
    __slots__ = ("tag", "attrs", "children")

    def __init__(self, tag: str) -> None:
        self.tag = tag
        self.attrs: dict[str, Any] = {}
        self.children: list["TreeNode"] = []


def _parse_attr_value(raw: str) -> Any:
    text = raw.strip()
    if text.startswith("(type "):
        # (type 0x12)0x0 or (type 0x10)0x7f...
        match = re.match(r"^\(type 0x[0-9a-fA-F]+\)(.*)$", text)
        if match:
            text = match.group(1).strip()
    if text.startswith('"'):
        match = re.match(r'^"((?:\\.|[^"\\])*)"', text)
        if match:
            return bytes(match.group(1), "utf8").decode("unicode_escape", errors="replace")
    if text in ("true", "false"):
        return text == "true"
    if text.startswith("@") or text.startswith("?"):
        return text
    if re.match(r"^-?0x[0-9a-fA-F]+$", text):
        value = int(text, 16)
        return value
    if re.match(r"^-?\d+$", text):
        return int(text)
    return text


def _parse_attr_line(body: str) -> tuple[str, Any] | None:
    match = re.match(r"^(.+?)\(0x[0-9a-fA-F]+\)=(.*)$", body)
    if match:
        # aapt2 emits either ``android:name(0x...)`` or the full namespace URI
        # ``http://schemas.android.com/apk/res/android:name(0x...)``.
        raw_name = match.group(1).strip()
        local_name = raw_name.rsplit("/", 1)[-1].rsplit(":", 1)[-1]
        if re.match(r"^[A-Za-z_][\w.-]*$", local_name):
            return local_name, _parse_attr_value(match.group(2))
    match = re.match(r"^([A-Za-z_][\w.:-]*)=(.*)$", body)
    if match:
        name = match.group(1).split(":")[-1]
        return name, _parse_attr_value(match.group(2))
    return None


def parse_xmltree(text: str) -> TreeNode:
    """Parse the textual output of ``aapt2 dump xmltree``."""
    root = TreeNode("__root__")
    stack: list[tuple[TreeNode, int]] = [(root, -1)]
    for line in text.splitlines():
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()
        if stripped.startswith("N:"):
            continue
        if stripped.startswith("E:"):
            tag = stripped[2:].strip().split(" ")[0]
            node = TreeNode(tag)
            while len(stack) > 1 and stack[-1][1] >= indent:
                stack.pop()
            stack[-1][0].children.append(node)
            stack.append((node, indent))
        elif stripped.startswith("A:") and len(stack) > 1:
            parsed = _parse_attr_line(stripped[2:].strip())
            if parsed:
                stack[-1][0].attrs[parsed[0]] = parsed[1]
    return root


def as_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value != 0
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("true", "0xffffffff", "-1", "1"):
            return True
        if lowered in ("false", "0x0", "0"):
            return False
    return default


def find_first(node: TreeNode, tag: str) -> TreeNode | None:
    if node.tag == tag:
        return node
    for child in node.children:
        found = find_first(child, tag)
        if found is not None:
            return found
    return None


def iter_nodes(node: TreeNode, tag: str) -> Iterable[TreeNode]:
    for child in node.children:
        if child.tag == tag:
            yield child
        yield from iter_nodes(child, tag)


def parse_badging(text: str) -> dict[str, Any]:
    info: dict[str, Any] = {
        "package": "",
        "version_code": "",
        "version_name": "",
        "debuggable": False,
        "permissions": [],
    }
    package_match = re.search(
        r"package:\s+name='([^']*)'\s+versionCode='([^']*)'\s+versionName='([^']*)'",
        text,
    )
    if package_match:
        info["package"] = package_match.group(1)
        info["version_code"] = package_match.group(2)
        info["version_name"] = package_match.group(3)
    if re.search(r"^application-debuggable\s*$", text, flags=re.MULTILINE):
        info["debuggable"] = True
    info["permissions"] = sorted(set(re.findall(r"^uses-permission:\s+name='([^']+)'", text, flags=re.MULTILINE)))
    return info


def resolve_component_name(package: str, name: str) -> str:
    if not name:
        return ""
    if name.startswith("."):
        return package + name
    if "." not in name:
        return package + "." + name
    return name


def extract_manifest_facts(xmltree_text: str, badging_text: str) -> dict[str, Any]:
    tree = parse_xmltree(xmltree_text)
    manifest = find_first(tree, "manifest")
    if manifest is None:
        raise AuditError("AndroidManifest root element not found in aapt2 xmltree output")
    badging = parse_badging(badging_text)
    package = str(manifest.attrs.get("package") or badging["package"] or "")
    version_code = manifest.attrs.get("versionCode", badging["version_code"])
    version_name = manifest.attrs.get("versionName", badging["version_name"])
    application = find_first(manifest, "application")
    app_attrs = application.attrs if application is not None else {}

    permissions: set[str] = set()
    for tag in ("uses-permission", "uses-permission-sdk-23"):
        for node in iter_nodes(manifest, tag):
            name = node.attrs.get("name")
            if isinstance(name, str) and name:
                permissions.add(name)
    for name in badging["permissions"]:
        permissions.add(name)

    min_sdk: int | None = None
    uses_sdk = find_first(manifest, "uses-sdk")
    if uses_sdk is not None and "minSdkVersion" in uses_sdk.attrs:
        try:
            min_sdk = int(str(uses_sdk.attrs["minSdkVersion"]), 0)
        except ValueError:
            min_sdk = None

    component_tags = ("activity", "activity-alias", "service", "receiver", "provider")
    exported_components: list[str] = []
    all_components: list[dict[str, Any]] = []
    if application is not None:
        for child in application.children:
            if child.tag not in component_tags:
                continue
            raw_name = str(child.attrs.get("name") or "")
            full_name = resolve_component_name(package, raw_name)
            has_filter = any(grand.tag == "intent-filter" for grand in child.children)
            if "exported" in child.attrs:
                exported = as_bool(child.attrs.get("exported"))
            elif child.tag == "provider":
                # Provider default is true with an intent filter or when minSdk <= 16.
                exported = has_filter or (min_sdk is not None and min_sdk <= 16)
            else:
                # activity/activity-alias/service/receiver default to true with an intent filter.
                exported = has_filter
            all_components.append({"tag": child.tag, "name": full_name, "exported": exported})
            if exported and full_name:
                exported_components.append(full_name)

    return {
        "package": package,
        "version_code": str(version_code) if version_code is not None else "",
        "version_name": str(version_name) if version_name is not None else "",
        "debuggable_xml": as_bool(app_attrs.get("debuggable"), default=False),
        "debuggable_badging": bool(badging["debuggable"]),
        "uses_cleartext_traffic": app_attrs.get("usesCleartextTraffic"),
        "has_uses_cleartext_traffic": "usesCleartextTraffic" in app_attrs,
        "network_security_config": app_attrs.get("networkSecurityConfig"),
        "permissions": sorted(permissions),
        "exported_components": sorted(set(exported_components)),
        "components": all_components,
    }


def parse_network_security_config(xmltree_text: str) -> dict[str, Any]:
    tree = parse_xmltree(xmltree_text)
    config_root = find_first(tree, "network-security-config")
    if config_root is None:
        return {"present": False, "base_configs": [], "violations": ["network-security-config root missing"]}
    base_configs: list[dict[str, Any]] = []
    violations: list[str] = []
    for node in list(iter_nodes(config_root, "base-config")) + list(iter_nodes(config_root, "domain-config")):
        if "cleartextTrafficPermitted" not in node.attrs:
            if node.tag == "base-config":
                violations.append("base-config missing explicit cleartextTrafficPermitted=false")
            continue
        permitted = as_bool(node.attrs.get("cleartextTrafficPermitted"), default=True)
        if node.tag == "base-config":
            base_configs.append({"cleartextTrafficPermitted": permitted})
        if permitted:
            violations.append(f"{node.tag} allows cleartext traffic")
    if not base_configs:
        violations.append("base-config missing")
    return {"present": True, "base_configs": base_configs, "violations": sorted(set(violations))}


def parse_plugins_json(raw: bytes) -> tuple[list[str], list[str]]:
    try:
        data = json.loads(raw.decode("utf8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AuditError(f"Invalid capacitor.plugins.json: {exc}") from exc
    items: list[Any]
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        if isinstance(data.get("plugins"), list):
            items = data["plugins"]
        else:
            items = [{"id": key, **(value if isinstance(value, dict) else {})} for key, value in data.items()]
    else:
        raise AuditError("capacitor.plugins.json must be an array or object")
    ids: list[str] = []
    classpaths: list[str] = []
    for item in items:
        if isinstance(item, str):
            ids.append(item)
        elif isinstance(item, dict):
            plugin_id = item.get("pkg") or item.get("id") or item.get("name")
            if isinstance(plugin_id, str) and plugin_id:
                ids.append(plugin_id)
            classpath = item.get("classpath") or item.get("class")
            if isinstance(classpath, str) and classpath:
                classpaths.append(classpath)
    return sorted(set(ids)), sorted(set(classpaths))


def parse_gradle_versions(path: str | Path) -> dict[str, str]:
    text = Path(path).read_text(encoding="utf8")
    code_match = re.search(r"\bversionCode\s+(\d+)", text)
    name_match = re.search(r'\bversionName\s+"([^"]+)"', text)
    return {
        "version_code": code_match.group(1) if code_match else "",
        "version_name": name_match.group(1) if name_match else "",
    }


def match_any(name: str, patterns: Iterable[str]) -> bool:
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns)


def is_signature_noise(name: str) -> bool:
    upper = name.upper()
    if not upper.startswith(_SIGNATURE_ENTRY_PREFIX):
        return False
    return upper.endswith(tuple(suffix.upper() for suffix in _SIGNATURE_SUFFIXES))


def resolve_resource_file(resources_out: str, resource_name: str = "xml/network_security_config") -> str:
    lines = resources_out.splitlines()
    for index, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("resource ") and stripped.split()[-1] == resource_name:
            for follow in lines[index + 1 : index + 6]:
                match = re.search(r"\(file\)\s+(\S+)", follow)
                if match:
                    return match.group(1)
    return ""


def inspect_apk_zip(apk_path: str | Path, baseline: dict[str, Any]) -> dict[str, Any]:
    entries: list[str] = []
    assets: dict[str, str] = {}
    native_libraries: list[str] = []
    forbidden_entries: list[str] = []
    forbidden_dex: list[dict[str, str]] = []
    dex_entries: list[str] = []
    plugins_raw: bytes | None = None
    capacitor_raw: bytes | None = None

    forbidden_apk_patterns = list(baseline.get("forbidden_apk_patterns", []))
    forbidden_asset_patterns = list(baseline.get("forbidden_asset_patterns", []))
    forbidden_dex_strings = list(baseline.get("forbidden_dex_strings", []))

    with zipfile.ZipFile(apk_path, "r") as archive:
        for info in archive.infolist():
            if info.is_dir():
                continue
            name = info.filename
            entries.append(name)
            if is_signature_noise(name):
                continue
            if match_any(name, forbidden_apk_patterns) or match_any(name, forbidden_asset_patterns):
                forbidden_entries.append(name)
            if name.startswith("assets/"):
                data = archive.read(info)
                assets[name] = sha256_bytes(data)
                if name == "assets/capacitor.plugins.json":
                    plugins_raw = data
                elif name == "assets/capacitor.config.json":
                    capacitor_raw = data
            elif re.match(r"^lib/.+\.(so|dll|dylib)$", name):
                native_libraries.append(name)
            elif re.match(r"^classes\d*\.dex$", name):
                dex_entries.append(name)
                data = archive.read(info)
                for needle in forbidden_dex_strings:
                    if needle.encode("utf8") in data:
                        forbidden_dex.append({"entry": name, "pattern": needle})
            elif name.startswith("res/raw/") or name == "resources.arsc":
                if name.startswith("res/raw/") and match_any(name, forbidden_asset_patterns):
                    forbidden_entries.append(name)

    plugins: list[str] = []
    plugin_classes: list[str] = []
    plugin_error = ""
    if plugins_raw is None:
        plugin_error = "assets/capacitor.plugins.json missing"
    else:
        try:
            plugins, plugin_classes = parse_plugins_json(plugins_raw)
        except AuditError as exc:
            plugin_error = str(exc)

    capacitor_config: dict[str, Any] = {}
    capacitor_error = ""
    if capacitor_raw is None:
        capacitor_error = "assets/capacitor.config.json missing"
    else:
        try:
            parsed = json.loads(capacitor_raw.decode("utf8"))
            if isinstance(parsed, dict):
                capacitor_config = parsed
            else:
                capacitor_error = "capacitor.config.json must be an object"
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            capacitor_error = f"invalid capacitor.config.json: {exc}"

    network_entries = sorted(name for name in entries if name.replace("\\", "/").endswith("network_security_config.xml"))
    return {
        "entries": sorted(entries),
        "network_config_entry": network_entries[0] if network_entries else "",
        "entry_count": len(entries),
        "assets": dict(sorted(assets.items())),
        "native_libraries": sorted(set(native_libraries)),
        "plugins": plugins,
        "plugin_classes": plugin_classes,
        "plugin_error": plugin_error,
        "capacitor_config": capacitor_config,
        "capacitor_error": capacitor_error,
        "dex_entries": sorted(dex_entries),
        "forbidden_entries": sorted(set(forbidden_entries)),
        "forbidden_dex": forbidden_dex,
        "signature_entries_ignored": sorted(name for name in entries if is_signature_noise(name)),
    }


def evaluate_capacitor_policy(config: dict[str, Any]) -> list[str]:
    issues: list[str] = []
    if not config:
        return ["capacitor.config.json unavailable"]
    server = config.get("server") if isinstance(config.get("server"), dict) else {}
    android_cfg = config.get("android") if isinstance(config.get("android"), dict) else {}
    if server.get("androidScheme") != "https":
        issues.append("capacitor server.androidScheme is not https")
    if server.get("cleartext") is True:
        issues.append("capacitor server.cleartext is true")
    if android_cfg.get("allowMixedContent") is True:
        issues.append("capacitor android.allowMixedContent is true")
    return issues


def _diff_sets(expected: Iterable[str], actual: Iterable[str], field: str) -> list[dict[str, Any]]:
    expected_set = set(expected)
    actual_set = set(actual)
    diffs: list[dict[str, Any]] = []
    for value in sorted(actual_set - expected_set):
        diffs.append({"field": field, "change": "added", "value": value, "key": f"{field}:{value}"})
    for value in sorted(expected_set - actual_set):
        diffs.append({"field": field, "change": "removed", "value": value, "key": f"{field}:{value}"})
    return diffs


def compare_baseline(
    baseline: dict[str, Any],
    inventory: dict[str, Any],
    facts: dict[str, Any],
    extra_baseline: dict[str, Any] | None = None,
) -> dict[str, Any]:
    effective = dict(baseline)
    full_assets: dict[str, str] | None = None
    if extra_baseline:
        for key in ("permissions", "exported_components", "plugins", "plugin_classes", "native_libraries",
                    "required_assets", "allowed_asset_patterns", "assets", "allowed_differences"):
            if key in extra_baseline:
                effective[key] = extra_baseline[key]
        if isinstance(extra_baseline.get("assets"), dict):
            full_assets = dict(extra_baseline["assets"])
        allowed = list(baseline.get("allowed_differences", [])) + list(extra_baseline.get("allowed_differences", []))
        effective["allowed_differences"] = allowed

    diffs: list[dict[str, Any]] = []
    if "permissions" in effective:
        diffs += _diff_sets(effective["permissions"], facts.get("permissions", []), "permissions")
    if "exported_components" in effective:
        diffs += _diff_sets(effective["exported_components"], facts.get("exported_components", []), "exported_components")
    if "plugins" in effective:
        diffs += _diff_sets(effective["plugins"], inventory.get("plugins", []), "plugins")
    if "plugin_classes" in effective:
        diffs += _diff_sets(effective["plugin_classes"], inventory.get("plugin_classes", []), "plugin_classes")
    if "native_libraries" in effective:
        diffs += _diff_sets(effective["native_libraries"], inventory.get("native_libraries", []), "native_libraries")

    assets = inventory.get("assets", {})
    asset_issues: list[str] = []
    for required in effective.get("required_assets", []):
        if required not in assets:
            asset_issues.append(f"required asset missing: {required}")
    allowed_patterns = list(effective.get("allowed_asset_patterns", []))
    for name in sorted(assets):
        if is_signature_noise(name):
            continue
        if allowed_patterns and not match_any(name, allowed_patterns):
            diffs.append({"field": "assets", "change": "unexpected", "value": name, "key": f"assets:{name}"})
    if full_assets is not None:
        for name in sorted(set(full_assets) - set(assets)):
            diffs.append({"field": "assets", "change": "removed", "value": name, "key": f"assets:{name}"})
        for name in sorted(set(assets) - set(full_assets)):
            diffs.append({"field": "assets", "change": "added", "value": name, "key": f"assets:{name}"})
        for name in sorted(set(full_assets) & set(assets)):
            if full_assets[name] != assets[name]:
                diffs.append({"field": "assets", "change": "changed", "value": name, "key": f"assets:{name}"})

    allowed_keys = set(effective.get("allowed_differences", []))
    blocked: list[dict[str, Any]] = []
    allowed_hit: list[dict[str, Any]] = []
    for diff in diffs:
        if diff["key"] in allowed_keys:
            allowed_hit.append(diff)
        else:
            blocked.append(diff)
    return {
        "assets_mode": "full" if full_assets is not None else "policy",
        "allowed_differences": sorted(allowed_keys),
        "applied_allowed_differences": allowed_hit,
        "differences": blocked,
        "asset_issues": sorted(asset_issues),
        "ok": not blocked and not asset_issues,
    }


def evaluate_signature(
    apk_path: str | Path,
    apksigner: str,
    runner: ToolRunner,
    signing_material_present: bool,
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "tool": apksigner or "",
        "available": bool(apksigner),
        "verified": False,
        "certificates_sha256": [],
        "reason": "",
        "exit_code": None,
        "output_digest": "",
        "diagnostic_only": True,
    }
    if not signing_material_present:
        result["reason"] = "SIGNING_MATERIAL_ABSENT"
        return result
    if not apksigner:
        result["reason"] = "APKSIGNER_UNAVAILABLE"
        return result
    code, stdout, stderr = runner([apksigner, "verify", "--verbose", "--print-certs", str(apk_path)])
    combined = (stdout or "") + "\n" + (stderr or "")
    result["exit_code"] = code
    result["output_digest"] = sha256_bytes(combined.encode("utf8"))
    certs = sorted(set(re.findall(r"certificate SHA-256 digest:\s*([0-9a-fA-F:]+)", combined)))
    result["certificates_sha256"] = [cert.replace(":", "").lower() for cert in certs]
    if code == 0 and re.search(r"^Verifies\s*$", combined, flags=re.MULTILINE):
        result["verified"] = True
        result["diagnostic_only"] = False
        result["reason"] = ""
    elif "DOES NOT VERIFY" in combined:
        result["reason"] = "SIGNATURE_VERIFY_FAILED"
        result["diagnostic_only"] = False
    else:
        result["reason"] = "UNSIGNED_OR_UNVERIFIED_DIAGNOSTIC_ONLY"
        result["diagnostic_only"] = True
    return result


def binding_digest(binding: dict[str, Any]) -> str:
    return sha256_bytes(canonical_json_bytes(binding))


def _issue(code: str, message: str) -> dict[str, str]:
    return {"code": code, "message": message}


def audit_release_apk(
    apk_path: str | Path,
    manifest: dict[str, Any],
    *,
    commit: str,
    branch: str = "",
    toolchain: dict[str, Any] | None = None,
    build_meta: dict[str, Any] | None = None,
    runner: ToolRunner | None = None,
    aapt2: str = "",
    apksigner: str = "",
    build_gradle: str | Path | None = None,
    baseline: dict[str, Any] | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    apk = Path(apk_path)
    if not apk.is_file():
        raise AuditError(f"APK not found: {apk}")
    run = runner or default_runner
    release_cfg = manifest.get("release", {})
    base_baseline = dict(release_cfg.get("baseline", {}))
    meta = dict(build_meta or {})
    toolchain_data = dict(toolchain or {})
    if isinstance(meta.get("toolchain"), dict):
        toolchain_data = {**meta["toolchain"], **toolchain_data}
    toolchain_data.setdefault("audit_python", platform.python_version())
    toolchain_data.setdefault("audit_platform", platform.platform())
    commit_full = str(commit or meta.get("commit") or "").strip().lower()
    meta_commit = str(meta.get("commit") or "").strip().lower()
    android_home = str(meta.get("android_home") or os.environ.get("ANDROID_HOME") or "")
    resolved_aapt2 = resolve_android_tool("aapt2", aapt2, android_home, run)
    resolved_apksigner = resolve_android_tool("apksigner", apksigner, android_home, run)

    report: dict[str, Any] = {
        "schema_version": 1,
        "kind": "release-apk-audit",
        "generated_at": now or now_iso(),
        "status": "FAIL",
        "diagnostic_only": False,
        "release_eligible": False,
        "commit": {"full": commit_full, "branch": branch or str(meta.get("branch") or "")},
        "apk": {"path": str(apk), "sha256": sha256_file(apk), "size_bytes": apk.stat().st_size},
        "toolchain": toolchain_data,
        "signature": {"verified": False, "reason": "", "certificates_sha256": []},
        "checks": [],
        "inventory": {},
        "baseline": {},
        "issues": [],
        "warnings": [],
    }

    if not resolved_aapt2:
        report["status"] = "BLOCKED_ENV"
        report["issues"].append(_issue("AAPT2_UNAVAILABLE", "aapt2 not found in PATH or ANDROID_HOME build-tools"))
        return report

    try:
        inventory = inspect_apk_zip(apk, base_baseline)
    except (OSError, zipfile.BadZipFile) as exc:
        raise AuditError(f"Unable to read APK zip: {exc}") from exc

    badging_code, badging_out, badging_err = run([resolved_aapt2, "dump", "badging", str(apk)])
    xmltree_code, xmltree_out, xmltree_err = run([resolved_aapt2, "dump", "xmltree", str(apk), "--file", "AndroidManifest.xml"])
    if badging_code != 0 or xmltree_code != 0:
        report["status"] = "BLOCKED_ENV"
        report["issues"].append(
            _issue(
                "AAPT2_DUMP_FAILED",
                f"aapt2 dump failed (badging={badging_code}, manifest={xmltree_code}): "
                f"{(badging_err + xmltree_err).strip()[:300]}",
            )
        )
        return report
    try:
        facts = extract_manifest_facts(xmltree_out, badging_out)
    except AuditError as exc:
        report["status"] = "BLOCKED_ENV"
        report["issues"].append(_issue("AAPT2_DUMP_FAILED", f"aapt2 manifest parse failed: {exc}"))
        return report

    network_target = inventory.get("network_config_entry") or ""
    if not network_target:
        resources_code, resources_out, _ = run([resolved_aapt2, "dump", "resources", str(apk)])
        if resources_code == 0:
            network_target = resolve_resource_file(resources_out)
    network_target = network_target or "res/xml/network_security_config.xml"
    network_code, network_out, network_err = run(
        [resolved_aapt2, "dump", "xmltree", str(apk), "--file", network_target]
    )
    if network_code == 0:
        network = parse_network_security_config(network_out)
    else:
        network = {
            "present": False,
            "base_configs": [],
            "violations": [f"network_security_config missing or unreadable: {network_err.strip()[:200]}"],
        }

    # ---------------- R01: static release isolation ----------------
    r01_issues: list[dict[str, str]] = []
    expected_app_id = str(release_cfg.get("application_id", "com.orienteering.app"))
    package = facts["package"]
    if package != expected_app_id:
        r01_issues.append(_issue("APPLICATION_ID_MISMATCH", f"applicationId {package!r} != {expected_app_id!r}"))
    forbidden_suffix = str(release_cfg.get("forbidden_application_suffix", ".sim"))
    if forbidden_suffix and package.endswith(forbidden_suffix):
        r01_issues.append(_issue("APPLICATION_ID_SUFFIX", f"applicationId must not end with {forbidden_suffix}"))
    if facts["debuggable_xml"] or facts["debuggable_badging"]:
        r01_issues.append(_issue("DEBUGGABLE_RELEASE", "release APK is debuggable"))
    if not facts["version_code"] or not facts["version_name"]:
        r01_issues.append(_issue("VERSION_MISSING", "versionCode/versionName missing from APK manifest"))
    if not facts["has_uses_cleartext_traffic"] or as_bool(facts["uses_cleartext_traffic"], default=True):
        r01_issues.append(_issue("CLEARTEXT_TRAFFIC", "android:usesCleartextTraffic is not false"))
    if not facts["network_security_config"]:
        r01_issues.append(_issue("NETWORK_SECURITY_CONFIG", "android:networkSecurityConfig missing"))
    for violation in network.get("violations", []):
        r01_issues.append(_issue("NETWORK_SECURITY_POLICY", violation))
    if inventory["capacitor_error"]:
        r01_issues.append(_issue("CAPACITOR_CONFIG", inventory["capacitor_error"]))
    else:
        for issue in evaluate_capacitor_policy(inventory["capacitor_config"]):
            r01_issues.append(_issue("CAPACITOR_POLICY", issue))
    for entry in inventory["forbidden_entries"]:
        r01_issues.append(_issue("TEST_ENTRY_FORBIDDEN", entry))
    for hit in inventory["forbidden_dex"]:
        r01_issues.append(_issue("TEST_CLASS_FORBIDDEN", f"{hit['entry']}: {hit['pattern']}"))
    allow_difference_keys = set(base_baseline.get("allowed_differences", []))
    if isinstance(baseline, dict):
        allow_difference_keys.update(baseline.get("allowed_differences", []))
    baseline_permissions = set(base_baseline.get("permissions", []))
    for permission in sorted(set(facts["permissions"]) - baseline_permissions):
        if f"permissions:{permission}" in allow_difference_keys:
            continue
        r01_issues.append(_issue("EXTRA_PERMISSION", permission))
    baseline_exported = set(base_baseline.get("exported_components", []))
    for component in sorted(set(facts["exported_components"]) - baseline_exported):
        if f"exported_components:{component}" in allow_difference_keys:
            continue
        r01_issues.append(_issue("UNEXPECTED_EXPORTED_COMPONENT", component))
    if inventory["plugin_error"]:
        r01_issues.append(_issue("PLUGINS_INVALID", inventory["plugin_error"]))
    r01_status = "PASS" if not r01_issues else "FAIL"

    # ---------------- R02: approved baseline comparison ----------------
    baseline_result = compare_baseline(base_baseline, inventory, facts, baseline)
    r02_issues: list[dict[str, str]] = []
    for diff in baseline_result["differences"]:
        r02_issues.append(
            _issue(
                "BASELINE_DIFF",
                f"{diff['field']} {diff['change']}: {diff['value']}",
            )
        )
    for missing in baseline_result["asset_issues"]:
        r02_issues.append(_issue("BASELINE_ASSET", missing))
    r02_status = "PASS" if not r02_issues else "FAIL"

    # ---------------- R03: binding and signature ----------------
    r03_issues: list[dict[str, str]] = []
    r03_diagnostics: list[dict[str, str]] = []
    if not re.match(r"^[0-9a-f]{40}$", commit_full):
        r03_issues.append(_issue("COMMIT_NOT_FULL_SHA", f"full 40-char commit required, got {commit_full!r}"))
    if meta_commit and commit_full and meta_commit != commit_full:
        r03_issues.append(_issue("COMMIT_MISMATCH", f"build meta commit {meta_commit} != {commit_full}"))
    if not isinstance(toolchain_data, dict) or not any(key != "audit_python" and key != "audit_platform" for key in toolchain_data):
        r03_issues.append(_issue("TOOLCHAIN_MISSING", "toolchain versions are required for release binding"))
    expected_version: dict[str, str] = {}
    if build_gradle:
        if Path(build_gradle).is_file():
            expected_version = parse_gradle_versions(build_gradle)
        else:
            r03_issues.append(_issue("BUILD_GRADLE_MISSING", str(build_gradle)))
    if meta.get("expected_version_code"):
        expected_version["version_code"] = str(meta["expected_version_code"])
    if meta.get("expected_version_name"):
        expected_version["version_name"] = str(meta["expected_version_name"])
    if expected_version.get("version_code") and expected_version["version_code"] != facts["version_code"]:
        r03_issues.append(
            _issue("VERSION_CODE_MISMATCH", f"APK {facts['version_code']} != expected {expected_version['version_code']}")
        )
    if expected_version.get("version_name") and expected_version["version_name"] != facts["version_name"]:
        r03_issues.append(
            _issue("VERSION_NAME_MISMATCH", f"APK {facts['version_name']} != expected {expected_version['version_name']}")
        )

    signing_material_present = meta.get("signing_material_present")
    if signing_material_present is None:
        signing_material_present = True
    signature = evaluate_signature(apk, resolved_apksigner, run, bool(signing_material_present))
    report["signature"] = signature
    binding: dict[str, Any] = {
        "commit_full": commit_full,
        "branch": branch or str(meta.get("branch") or ""),
        "version_code": facts["version_code"],
        "version_name": facts["version_name"],
        "apk_sha256": report["apk"]["sha256"],
        "toolchain": toolchain_data,
        "signature_verified": bool(signature["verified"]),
        "signature_certificates_sha256": list(signature["certificates_sha256"]),
    }
    digest = binding_digest(binding)
    report["binding"] = binding
    report["binding_digest"] = digest
    report["apk"]["application_id"] = package
    report["apk"]["version_code"] = facts["version_code"]
    report["apk"]["version_name"] = facts["version_name"]

    if r03_issues:
        r03_status = "FAIL"
    elif signature["verified"]:
        r03_status = "PASS"
    elif signature.get("diagnostic_only", True):
        r03_status = "DIAGNOSTIC"
        r03_diagnostics.append(
            _issue("SIGNATURE_DIAGNOSTIC_ONLY", str(signature.get("reason") or "unsigned or unverified"))
        )
    else:
        r03_status = "FAIL"
        r03_issues.append(_issue("SIGNATURE_VERIFY_FAILED", "APK signature verification failed"))

    checks = [
        {
            "id": "R01",
            "title": "静态隔离与 Release 策略",
            "status": r01_status,
            "passed": r01_status == "PASS",
            "issues": r01_issues,
        },
        {
            "id": "R02",
            "title": "批准基线差异核对",
            "status": r02_status,
            "passed": r02_status == "PASS",
            "details": baseline_result,
            "issues": r02_issues,
        },
        {
            "id": "R03",
            "title": "提交/版本/工具链/APK/签名绑定",
            "status": r03_status,
            "passed": r03_status == "PASS",
            "diagnostic_only": r03_status == "DIAGNOSTIC",
            "details": {
                "commit_full": commit_full,
                "version_code": facts["version_code"],
                "version_name": facts["version_name"],
                "apk_sha256": report["apk"]["sha256"],
                "signature_verified": bool(signature["verified"]),
                "binding_digest": digest,
                "expected_version": expected_version,
            },
            "issues": r03_issues,
            "diagnostics": r03_diagnostics,
        },
    ]
    report["checks"] = checks
    report["inventory"] = {
        "permissions": facts["permissions"],
        "exported_components": facts["exported_components"],
        "components": facts["components"],
        "plugins": inventory["plugins"],
        "plugin_classes": inventory["plugin_classes"],
        "native_libraries": inventory["native_libraries"],
        "assets": inventory["assets"],
        "asset_count": len(inventory["assets"]),
        "entry_count": inventory["entry_count"],
        "dex_entries": inventory["dex_entries"],
        "signature_entries_ignored": inventory["signature_entries_ignored"],
        "uses_cleartext_traffic": facts["uses_cleartext_traffic"],
        "network_security_config": facts["network_security_config"],
        "network_policy": network,
        "capacitor_config": inventory["capacitor_config"],
    }
    report["baseline"] = baseline_result
    report["issues"] = r01_issues + r02_issues + r03_issues
    report["warnings"] = r03_diagnostics
    if any(check["status"] == "FAIL" for check in checks):
        report["status"] = "FAIL"
    elif r03_status == "DIAGNOSTIC":
        report["status"] = "DIAGNOSTIC"
        report["diagnostic_only"] = True
    else:
        report["status"] = "PASS"
    report["release_eligible"] = report["status"] == "PASS" and bool(signature["verified"])
    return report


def _load_json(path: str | Path) -> dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf8"))
    if not isinstance(data, dict):
        raise AuditError(f"Expected JSON object: {path}")
    return data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Audit a release APK for SIM-GATE")
    parser.add_argument("--apk", required=True, help="Path to release APK")
    parser.add_argument("--manifest", required=True, help="Path to scripts/sim-gate/manifest.json")
    parser.add_argument("--out", required=True, help="Output release-audit.json path")
    parser.add_argument("--commit", required=True, help="Full candidate commit SHA")
    parser.add_argument("--branch", default="")
    parser.add_argument("--build-meta", default="", help="release/build-meta.json produced by run_v2_acceptance.ps1")
    parser.add_argument("--build-gradle", default="", help="client/android/app/build.gradle in the isolated clone")
    parser.add_argument("--baseline", default="", help="Optional full baseline JSON")
    parser.add_argument("--aapt2", default="")
    parser.add_argument("--apksigner", default="")
    parser.add_argument("--toolchain", default="", help="Optional toolchain JSON string")
    args = parser.parse_args(argv)

    try:
        manifest = _load_json(args.manifest)
        build_meta = _load_json(args.build_meta) if args.build_meta else {}
        baseline = _load_json(args.baseline) if args.baseline else None
        toolchain = json.loads(args.toolchain) if args.toolchain else {}
        report = audit_release_apk(
            args.apk,
            manifest,
            commit=args.commit,
            branch=args.branch,
            toolchain=toolchain,
            build_meta=build_meta,
            aapt2=args.aapt2,
            apksigner=args.apksigner,
            build_gradle=args.build_gradle or None,
            baseline=baseline,
        )
    except (OSError, ValueError, AuditError) as exc:
        print(f"release_audit: {exc}", file=sys.stderr)
        return 3
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    print(
        json.dumps(
            {
                "status": report["status"],
                "diagnostic_only": report["diagnostic_only"],
                "release_eligible": report["release_eligible"],
                "apk_sha256": report["apk"]["sha256"],
                "checks": {check["id"]: check["status"] for check in report["checks"]},
            },
            ensure_ascii=False,
        )
    )
    if report["status"] == "BLOCKED_ENV":
        return 2
    if report["status"] == "FAIL":
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
