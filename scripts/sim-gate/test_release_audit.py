import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_audit  # noqa: E402

HERE = Path(__file__).resolve().parent
MANIFEST = json.loads((HERE / "manifest.json").read_text(encoding="utf8"))
COMMIT = "7cda733f3fa6dd8fe5131a7062a62c53ac15ad1f"
TOOLCHAIN = {"git": "git version 2.50.0", "python": "Python 3.12.0", "java": "openjdk 21"}

BADGING = """package: name='com.orienteering.app' versionCode='1' versionName='1.0'
uses-permission: name='android.permission.ACCESS_COARSE_LOCATION'
uses-permission: name='android.permission.ACCESS_FINE_LOCATION'
uses-permission: name='android.permission.ACCESS_NETWORK_STATE'
uses-permission: name='android.permission.CAMERA'
uses-permission: name='android.permission.FOREGROUND_SERVICE'
uses-permission: name='android.permission.FOREGROUND_SERVICE_LOCATION'
uses-permission: name='android.permission.INTERNET'
uses-permission: name='android.permission.POST_NOTIFICATIONS'
uses-permission: name='android.permission.SCHEDULE_EXACT_ALARM'
"""

BASE_PERMISSIONS = [
    "android.permission.ACCESS_COARSE_LOCATION",
    "android.permission.ACCESS_FINE_LOCATION",
    "android.permission.ACCESS_NETWORK_STATE",
    "android.permission.CAMERA",
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_LOCATION",
    "android.permission.INTERNET",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.SCHEDULE_EXACT_ALARM",
]


def make_xmltree(permissions=None, extra_component=False, debuggable=False, cleartext=False, network_attr=True):
    permissions = BASE_PERMISSIONS if permissions is None else permissions
    lines = [
        "N: android=http://schemas.android.com/apk/res/android",
        "  E: manifest (line=1)",
        '    A: package="com.orienteering.app" (Raw: "com.orienteering.app")',
        "    A: android:versionCode(0x0101021b)=(type 0x10)0x1",
        '    A: android:versionName(0x0101021c)="1.0" (Raw: "1.0")',
    ]
    for permission in permissions:
        lines += [
            f"    E: uses-permission (line=2)",
            f'      A: android:name(0x01010003)="{permission}" (Raw: "{permission}")',
        ]
    lines += [
        "    E: application (line=6)",
        f"      A: android:debuggable(0x0101000f)=(type 0x12){'0xffffffff' if debuggable else '0x0'}",
        f"      A: android:usesCleartextTraffic(0x010104ec)=(type 0x12){'0xffffffff' if cleartext else '0x0'}",
    ]
    if network_attr:
        lines.append("      A: android:networkSecurityConfig(0x01010527)=@0x7f0f0000")
    lines += [
        "      E: activity (line=10)",
        '        A: android:name(0x01010003)="com.orienteering.app.MainActivity" (Raw: "com.orienteering.app.MainActivity")',
        "        A: android:exported(0x01010010)=(type 0x12)0xffffffff",
        "        E: intent-filter (line=12)",
        '          E: action (line=13)',
        '            A: android:name(0x01010003)="android.intent.action.MAIN" (Raw: "android.intent.action.MAIN")',
    ]
    if extra_component:
        lines += [
            "      E: service (line=20)",
            '        A: android:name(0x01010003)="com.orienteering.app.debug.SimDebugService" (Raw: "com.orienteering.app.debug.SimDebugService")',
            "        A: android:exported(0x01010010)=(type 0x12)0xffffffff",
        ]
    return "\n".join(lines) + "\n"


NETWORK_OK = """N: android=http://schemas.android.com/apk/res/android
  E: network-security-config (line=1)
    E: base-config (line=2)
      A: android:cleartextTrafficPermitted(0x010104ec)=(type 0x12)0x0
"""

NETWORK_CLEARTEXT = """N: android=http://schemas.android.com/apk/res/android
  E: network-security-config (line=1)
    E: base-config (line=2)
      A: android:cleartextTrafficPermitted(0x010104ec)=(type 0x12)0xffffffff
"""

PLUGINS = [
    {"id": "@capacitor/app", "classpath": "com.capacitorjs.plugins.app.AppPlugin"},
    {"id": "@capacitor/camera", "classpath": "com.capacitorjs.plugins.camera.CameraPlugin"},
    {"id": "@capacitor/filesystem", "classpath": "com.capacitorjs.plugins.filesystem.FilesystemPlugin"},
    {"id": "@capacitor/preferences", "classpath": "com.capacitorjs.plugins.preferences.PreferencesPlugin"},
]

CAP_CONFIG = {"server": {"androidScheme": "https", "cleartext": False}, "android": {"allowMixedContent": False}}


def make_apk(path, *, manifest_xml=None, network_xml=None, dex_bytes=None, assets=None, plugins=None,
             cap_config=None, extra_entries=None, meta_entries=True):
    assets = assets if assets is not None else {"assets/public/index.html": b"<html>ok</html>", "assets/public/assets/app.js": b"console.log(1)"}
    plugins = PLUGINS if plugins is None else plugins
    cap_config = CAP_CONFIG if cap_config is None else cap_config
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("AndroidManifest.xml", b"axml")
        archive.writestr("resources.arsc", b"arsc")
        archive.writestr("res/xml/network_security_config.xml", b"xml")
        archive.writestr("classes.dex", dex_bytes if dex_bytes is not None else b"dex\n035\x00com/orienteering/app/MainActivity")
        if meta_entries:
            archive.writestr("META-INF/MANIFEST.MF", b"Manifest-Version: 1.0\n")
            archive.writestr("META-INF/CERT.RSA", b"sig")
        for name, data in assets.items():
            archive.writestr(name, data)
        if plugins is not None:
            archive.writestr("assets/capacitor.plugins.json", json.dumps(plugins).encode("utf8"))
        if cap_config is not None:
            archive.writestr("assets/capacitor.config.json", json.dumps(cap_config).encode("utf8"))
        for name, data in (extra_entries or {}).items():
            archive.writestr(name, data)


class FakeRunner:
    def __init__(self, *, badging=BADGING, xmltree=None, network=NETWORK_OK, sig_code=0, sig_out="", sig_err=""):
        self.badging = badging
        self.xmltree = xmltree if xmltree is not None else make_xmltree()
        self.network = network
        self.sig_code = sig_code
        self.sig_out = sig_out if sig_out else "Verifies\nVerified using v2 scheme\nSigner #1 certificate SHA-256 digest: abcd1234\n"
        self.sig_err = sig_err
        self.calls = []

    def __call__(self, command):
        self.calls.append(command)
        exe = Path(command[0]).name.lower()
        if exe.startswith("aapt2"):
            if "badging" in command:
                return 0, self.badging, ""
            if "xmltree" in command:
                target = command[command.index("--file") + 1]
                if target == "AndroidManifest.xml":
                    return 0, self.xmltree, ""
                if target == "res/xml/network_security_config.xml":
                    return 0, self.network, ""
        if exe.startswith("apksigner"):
            return self.sig_code, self.sig_out, self.sig_err
        return 127, "", "unknown tool"


class ReleaseAuditTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.apk = self.root / "app-release.apk"
        self.gradle = self.root / "build.gradle"
        self.gradle.write_text('versionCode 1\nversionName "1.0"\n', encoding="utf8")
        self.meta = {
            "commit": COMMIT,
            "branch": "feat/sim-gate",
            "signing_material_present": True,
            "toolchain": TOOLCHAIN,
            "android_home": str(self.root),
        }

    def tearDown(self):
        self.tmp.cleanup()

    def audit(self, runner=None, **kwargs):
        options = {
            "commit": COMMIT,
            "branch": "feat/sim-gate",
            "toolchain": TOOLCHAIN,
            "build_meta": self.meta,
            "runner": runner or FakeRunner(),
            "aapt2": "aapt2",
            "apksigner": "apksigner",
            "build_gradle": self.gradle,
            "now": "2026-12-19T10:00:00+00:00",
        }
        options.update(kwargs)
        return release_audit.audit_release_apk(self.apk, MANIFEST, **options)

    def checks(self, report):
        return {check["id"]: check for check in report["checks"]}

    def test_happy_path_pass_and_binding(self):
        make_apk(self.apk)
        report = self.audit()
        self.assertEqual(report["status"], "PASS")
        self.assertTrue(report["release_eligible"])
        self.assertFalse(report["diagnostic_only"])
        checks = self.checks(report)
        self.assertEqual([checks[key]["status"] for key in ("R01", "R02", "R03")], ["PASS", "PASS", "PASS"])
        self.assertEqual(report["apk"]["application_id"], "com.orienteering.app")
        self.assertEqual(report["apk"]["version_code"], "1")
        self.assertTrue(report["signature"]["verified"])
        self.assertEqual(len(report["binding_digest"]), 64)
        self.assertEqual(report["binding_digest"], release_audit.binding_digest(report["binding"]))
        self.assertIn("META-INF/CERT.RSA", report["inventory"]["signature_entries_ignored"])

    def test_forbidden_test_class_in_dex_fails_r01(self):
        make_apk(self.apk, dex_bytes=b"dex\ncom/orienteering/app/sim/SimInputBridge")
        report = self.audit()
        self.assertEqual(report["status"], "FAIL")
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "FAIL")
        self.assertIn("TEST_CLASS_FORBIDDEN", {issue["code"] for issue in checks["R01"]["issues"]})

    def test_forbidden_asset_fails_r01_and_r02(self):
        make_apk(self.apk, extra_entries={"assets/sim/media-input.js": b"window.__sim = 1"})
        report = self.audit()
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "FAIL")
        self.assertEqual(checks["R02"]["status"], "FAIL")
        self.assertIn("TEST_ENTRY_FORBIDDEN", {issue["code"] for issue in checks["R01"]["issues"]})

    def test_debuggable_and_cleartext_fail_r01(self):
        make_apk(self.apk)
        report = self.audit(
            runner=FakeRunner(
                xmltree=make_xmltree(debuggable=True, cleartext=True),
                network=NETWORK_CLEARTEXT,
            )
        )
        self.assertEqual(self.checks(report)["R01"]["status"], "FAIL")
        codes = {issue["code"] for issue in self.checks(report)["R01"]["issues"]}
        self.assertIn("DEBUGGABLE_RELEASE", codes)
        self.assertIn("CLEARTEXT_TRAFFIC", codes)
        self.assertIn("NETWORK_SECURITY_POLICY", codes)

    def test_capacitor_http_and_mixed_content_fail_r01(self):
        make_apk(self.apk, cap_config={"server": {"androidScheme": "http", "cleartext": True}, "android": {"allowMixedContent": True}})
        report = self.audit()
        issues = self.checks(report)["R01"]["issues"]
        messages = " ".join(issue["message"] for issue in issues)
        self.assertIn("androidScheme", messages)
        self.assertIn("allowMixedContent", messages)

    def test_extra_permission_and_exported_component_fail(self):
        make_apk(self.apk)
        permissions = BASE_PERMISSIONS + ["android.permission.VIBRATE"]
        runner = FakeRunner(xmltree=make_xmltree(permissions=permissions, extra_component=True))
        report = self.audit(runner=runner)
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "FAIL")
        self.assertEqual(checks["R02"]["status"], "FAIL")
        codes = {issue["code"] for issue in checks["R01"]["issues"]}
        self.assertIn("EXTRA_PERMISSION", codes)
        self.assertIn("UNEXPECTED_EXPORTED_COMPONENT", codes)

    def test_allowed_difference_permits_explicit_extra_permission(self):
        make_apk(self.apk)
        permissions = BASE_PERMISSIONS + ["android.permission.VIBRATE"]
        runner = FakeRunner(xmltree=make_xmltree(permissions=permissions))
        baseline = {"allowed_differences": ["permissions:android.permission.VIBRATE"]}
        report = self.audit(runner=runner, baseline=baseline)
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "PASS")
        self.assertEqual(checks["R02"]["status"], "PASS")
        self.assertEqual(len(report["baseline"]["applied_allowed_differences"]), 1)

    def test_plugin_and_native_library_baseline_diff(self):
        plugins = PLUGINS[:-1]
        make_apk(self.apk, plugins=plugins, extra_entries={"lib/arm64-v8a/libinjected.so": b"so"})
        report = self.audit()
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "PASS")
        self.assertEqual(checks["R02"]["status"], "FAIL")
        fields = {diff["field"] for diff in report["baseline"]["differences"]}
        self.assertIn("plugins", fields)
        self.assertIn("native_libraries", fields)

    def test_full_asset_baseline_detects_changed_asset_and_ignores_signature_noise(self):
        make_apk(self.apk)
        baseline = {
            "assets": {
                "assets/capacitor.config.json": "0" * 64,
                "assets/capacitor.plugins.json": "0" * 64,
                "assets/public/index.html": "0" * 64,
                "assets/public/assets/app.js": "0" * 64,
            }
        }
        report = self.audit(baseline=baseline)
        self.assertEqual(self.checks(report)["R02"]["status"], "FAIL")
        changed = [diff["value"] for diff in report["baseline"]["differences"] if diff["field"] == "assets"]
        self.assertIn("assets/public/index.html", changed)
        # Removing signature files or changing their bytes does not affect the diff set.
        def make_no_meta():
            make_apk(self.apk, meta_entries=False)
        make_no_meta()
        report2 = self.audit(baseline=baseline)
        diffs2 = [diff for diff in report2["baseline"]["differences"] if diff["field"] == "assets"]
        self.assertEqual(changed, [diff["value"] for diff in diffs2])

    def test_unsigned_apk_is_diagnostic_only(self):
        make_apk(self.apk)
        meta = dict(self.meta, signing_material_present=False)
        report = self.audit(build_meta=meta)
        self.assertEqual(report["status"], "DIAGNOSTIC")
        self.assertTrue(report["diagnostic_only"])
        self.assertFalse(report["release_eligible"])
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "PASS")
        self.assertEqual(checks["R02"]["status"], "PASS")
        self.assertEqual(checks["R03"]["status"], "DIAGNOSTIC")

    def test_signature_verify_failure_is_fail(self):
        make_apk(self.apk)
        runner = FakeRunner(sig_code=1, sig_out="DOES NOT VERIFY\n")
        report = self.audit(runner=runner)
        self.assertEqual(report["status"], "FAIL")
        self.assertEqual(self.checks(report)["R03"]["status"], "FAIL")
        self.assertIn("SIGNATURE_VERIFY_FAILED", {issue["code"] for issue in self.checks(report)["R03"]["issues"]})

    def test_version_and_commit_binding_mismatch_fails_r03(self):
        make_apk(self.apk)
        self.gradle.write_text('versionCode 2\nversionName "2.0"\n', encoding="utf8")
        report = self.audit()
        codes = {issue["code"] for issue in self.checks(report)["R03"]["issues"]}
        self.assertEqual(self.checks(report)["R03"]["status"], "FAIL")
        self.assertIn("VERSION_CODE_MISMATCH", codes)
        self.assertIn("VERSION_NAME_MISMATCH", codes)
        report2 = self.audit(commit="not-a-sha")
        self.assertEqual(self.checks(report2)["R03"]["status"], "FAIL")

    def test_binding_digest_is_deterministic_and_sensitive(self):
        make_apk(self.apk)
        report1 = self.audit()
        report2 = self.audit()
        self.assertEqual(report1["binding_digest"], report2["binding_digest"])
        report3 = self.audit(toolchain={**TOOLCHAIN, "java": "openjdk 22"})
        self.assertNotEqual(report1["binding_digest"], report3["binding_digest"])

    def test_bad_badging_fails_zip_manifest_shape(self):
        make_apk(self.apk)
        runner = FakeRunner(xmltree="", badging="")
        report = self.audit(runner=runner)
        self.assertEqual(report["status"], "BLOCKED_ENV")
        self.assertEqual(report["issues"][0]["code"], "AAPT2_DUMP_FAILED")


if __name__ == "__main__":
    unittest.main()
