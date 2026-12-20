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
uses-permission: name='com.orienteering.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'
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
    "com.orienteering.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
]

ANDROID_NS = "http://schemas.android.com/apk/res/android"
PROFILE_INSTALLER_ACTIONS = [
    "androidx.profileinstaller.action.INSTALL_PROFILE",
    "androidx.profileinstaller.action.SKIP_FILE",
    "androidx.profileinstaller.action.SAVE_PROFILE",
    "androidx.profileinstaller.action.BENCHMARK",
]


def make_xmltree(permissions=None, extra_component=False, debuggable=False, cleartext=False, network_attr=True,
                 min_sdk=22, implicit_exported_service=False, implicit_provider=False, legacy_prefix=False,
                 profile_installer=True):
    """Build an aapt2 xmltree fixture.

    Defaults mirror real ``aapt2 dump xmltree`` output on build-tools 34/36, where
    namespaced attributes are printed with the full namespace URI. ``legacy_prefix``
    keeps the shorter ``android:name`` form for compatibility coverage. The default
    manifest includes ``androidx.profileinstaller.ProfileInstallReceiver`` as it is
    merged into real APKs via ``androidx.profileinstaller:profileinstaller``.
    """
    permissions = BASE_PERMISSIONS if permissions is None else permissions
    prefix = "android" if legacy_prefix else ANDROID_NS

    def attr(name, res_id, value):
        return f"A: {prefix}:{name}(0x{res_id})={value}"

    def flag(value):
        if legacy_prefix:
            return "(type 0x12)" + ("0xffffffff" if value else "0x0")
        return "true" if value else "false"

    def string(value):
        return f'"{value}" (Raw: "{value}")'

    lines = [
        f"N: android={ANDROID_NS}",
        "  E: manifest (line=2)",
        f"    {attr('versionCode', '0101021b', '1')}",
        f"    {attr('versionName', '0101021c', string('1.0'))}",
        '    A: package="com.orienteering.app" (Raw: "com.orienteering.app")',
        "    E: uses-sdk (line=7)",
        f"      {attr('minSdkVersion', '0101020c', str(min_sdk))}",
    ]
    for permission in permissions:
        lines += [
            "    E: uses-permission (line=12)",
            f"      {attr('name', '01010003', string(permission))}",
        ]
    lines += [
        "    E: application (line=40)",
        f"      {attr('debuggable', '0101000f', flag(debuggable))}",
        f"      {attr('usesCleartextTraffic', '010104ec', flag(cleartext))}",
    ]
    if network_attr:
        lines.append(f"      {attr('networkSecurityConfig', '01010527', '@0x7f120002')}")
    lines += [
        "      E: activity (line=42)",
        f"        {attr('name', '01010003', string('com.orienteering.app.MainActivity'))}",
        f"        {attr('exported', '01010010', flag(True))}",
        "        E: intent-filter (line=45)",
        "          E: action (line=46)",
        f"            {attr('name', '01010003', string('android.intent.action.MAIN'))}",
    ]
    if profile_installer:
        lines += [
            "      E: receiver (line=48)",
            f"        {attr('name', '01010003', string('androidx.profileinstaller.ProfileInstallReceiver'))}",
            f"        {attr('exported', '01010010', flag(True))}",
            f"        {attr('permission', '01010006', string('android.permission.DUMP'))}",
        ]
        for index, action in enumerate(PROFILE_INSTALLER_ACTIONS):
            lines += [
                f"        E: intent-filter (line={49 + index * 2})",
                f"          E: action (line={50 + index * 2})",
                f"            {attr('name', '01010003', string(action))}",
            ]
    if extra_component:
        lines += [
            "      E: service (line=50)",
            f"        {attr('name', '01010003', string('com.orienteering.app.debug.SimDebugService'))}",
            f"        {attr('exported', '01010010', flag(True))}",
        ]
    if implicit_exported_service:
        lines += [
            "      E: service (line=55)",
            f"        {attr('name', '01010003', string('com.orienteering.app.ImplicitService'))}",
            "        E: intent-filter (line=56)",
            "          E: action (line=57)",
            f"            {attr('name', '01010003', string('com.orienteering.app.ACTION_SYNC'))}",
        ]
    if implicit_provider:
        lines += [
            "      E: provider (line=60)",
            f"        {attr('name', '01010003', string('com.orienteering.app.ImplicitProvider'))}",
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
    {"pkg": "@capacitor/app", "classpath": "com.capacitorjs.plugins.app.AppPlugin"},
    {"pkg": "@capacitor/camera", "classpath": "com.capacitorjs.plugins.camera.CameraPlugin"},
    {"pkg": "@capacitor/filesystem", "classpath": "com.capacitorjs.plugins.filesystem.FilesystemPlugin"},
    {"pkg": "@capacitor/preferences", "classpath": "com.capacitorjs.plugins.preferences.PreferencesPlugin"},
]

CAP_CONFIG = {"server": {"androidScheme": "https", "cleartext": False}, "android": {"allowMixedContent": False}}


def make_apk(path, *, manifest_xml=None, network_xml=None, dex_bytes=None, assets=None, plugins=None,
             cap_config=None, extra_entries=None, meta_entries=True,
             network_entry="res/xml/network_security_config.xml"):
    assets = assets if assets is not None else {
        "assets/public/index.html": b"<html>ok</html>",
        "assets/public/assets/app.js": b"console.log(1)",
        "assets/native-bridge.js": b"// capacitor native bridge",
    }
    plugins = PLUGINS if plugins is None else plugins
    cap_config = CAP_CONFIG if cap_config is None else cap_config
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("AndroidManifest.xml", b"axml")
        archive.writestr("resources.arsc", b"arsc")
        archive.writestr(network_entry, b"xml")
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
    def __init__(self, *, badging=BADGING, xmltree=None, network=NETWORK_OK, sig_code=0, sig_out="", sig_err="",
                 resources="", network_target="res/xml/network_security_config.xml"):
        self.badging = badging
        self.xmltree = xmltree if xmltree is not None else make_xmltree()
        self.network = network
        self.resources = resources
        self.network_target = network_target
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
            if "resources" in command:
                return 0, self.resources, ""
            if "xmltree" in command:
                target = command[command.index("--file") + 1]
                if target == "AndroidManifest.xml":
                    return 0, self.xmltree, ""
                if target == self.network_target:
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
        self.assertEqual(
            report["inventory"]["exported_components"],
            ["androidx.profileinstaller.ProfileInstallReceiver", "com.orienteering.app.MainActivity"],
        )
        self.assertIn("com.orienteering.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION", report["inventory"]["permissions"])
        self.assertEqual(
            report["inventory"]["plugins"],
            ["@capacitor/app", "@capacitor/camera", "@capacitor/filesystem", "@capacitor/preferences"],
        )
        self.assertTrue(report["signature"]["verified"])
        self.assertEqual(len(report["binding_digest"]), 64)
        self.assertEqual(report["binding_digest"], release_audit.binding_digest(report["binding"]))
        self.assertIn("META-INF/CERT.RSA", report["inventory"]["signature_entries_ignored"])

    def test_resource_shortened_network_config_resolved_via_resources_dump(self):
        make_apk(self.apk, network_entry="res/8G.xml")
        resources = (
            "Package name=com.orienteering.app id=7f\n"
            "    resource 0x7f120002 xml/network_security_config\n"
            "      () (file) res/8G.xml type=XML\n"
        )
        runner = FakeRunner(resources=resources, network_target="res/8G.xml")
        report = self.audit(runner=runner)
        self.assertEqual(report["status"], "PASS")
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "PASS")
        self.assertTrue(any("xmltree" in cmd and "res/8G.xml" in cmd for cmd in runner.calls))

    def test_dexopt_baseline_profile_assets_allowed_by_baseline(self):
        make_apk(
            self.apk,
            assets={
                "assets/public/index.html": b"<html>ok</html>",
                "assets/native-bridge.js": b"// capacitor native bridge",
                "assets/dexopt/baseline.prof": b"prof",
                "assets/dexopt/baseline.profm": b"profm",
            },
        )
        report = self.audit()
        self.assertEqual(report["status"], "PASS")
        checks = self.checks(report)
        self.assertEqual(checks["R02"]["status"], "PASS")
        self.assertIn("assets/dexopt/baseline.prof", report["inventory"]["assets"])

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

    def test_extra_plugin_detected_with_pkg_format(self):
        make_apk(
            self.apk,
            plugins=PLUGINS + [{"pkg": "@capacitor/push-notifications", "classpath": "com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin"}],
        )
        report = self.audit()
        checks = self.checks(report)
        self.assertEqual(checks["R02"]["status"], "FAIL")
        diffs = [diff for diff in report["baseline"]["differences"] if diff["field"] == "plugins"]
        self.assertEqual([(diff["change"], diff["value"]) for diff in diffs], [("added", "@capacitor/push-notifications")])

    def test_legacy_android_prefix_attributes_still_parse(self):
        make_apk(self.apk)
        report = self.audit(runner=FakeRunner(xmltree=make_xmltree(legacy_prefix=True)))
        self.assertEqual(report["status"], "PASS")
        self.assertEqual(
            report["inventory"]["exported_components"],
            ["androidx.profileinstaller.ProfileInstallReceiver", "com.orienteering.app.MainActivity"],
        )

    def test_profile_installer_receiver_is_accepted_by_baseline(self):
        make_apk(self.apk)
        report = self.audit()
        self.assertEqual(report["status"], "PASS")
        components = [
            component for component in report["inventory"]["components"]
            if component["name"] == "androidx.profileinstaller.ProfileInstallReceiver"
        ]
        self.assertEqual(len(components), 1)
        self.assertEqual(components[0]["tag"], "receiver")
        self.assertTrue(components[0]["exported"])
        self.assertEqual(self.checks(report)["R01"]["issues"], [])
        self.assertEqual(self.checks(report)["R02"]["issues"], [])

    def test_profile_installer_receiver_outside_custom_baseline_fails_r02(self):
        make_apk(self.apk)
        baseline = {"exported_components": ["com.orienteering.app.MainActivity"]}
        report = self.audit(baseline=baseline)
        self.assertEqual(self.checks(report)["R02"]["status"], "FAIL")
        diffs = [
            (diff["field"], diff["change"], diff["value"])
            for diff in report["baseline"]["differences"]
        ]
        self.assertIn(("exported_components", "added", "androidx.profileinstaller.ProfileInstallReceiver"), diffs)

    def test_implicit_exported_service_fails_r01(self):
        make_apk(self.apk)
        report = self.audit(runner=FakeRunner(xmltree=make_xmltree(implicit_exported_service=True)))
        checks = self.checks(report)
        self.assertEqual(checks["R01"]["status"], "FAIL")
        self.assertIn(
            "com.orienteering.app.ImplicitService",
            [issue["message"] for issue in checks["R01"]["issues"] if issue["code"] == "UNEXPECTED_EXPORTED_COMPONENT"],
        )
        self.assertEqual(checks["R02"]["status"], "FAIL")

    def test_implicit_provider_default_depends_on_min_sdk(self):
        make_apk(self.apk)
        report_modern = self.audit(runner=FakeRunner(xmltree=make_xmltree(min_sdk=22, implicit_provider=True)))
        self.assertEqual(report_modern["status"], "PASS")
        report_legacy = self.audit(runner=FakeRunner(xmltree=make_xmltree(min_sdk=16, implicit_provider=True)))
        codes = {issue["code"] for issue in self.checks(report_legacy)["R01"]["issues"]}
        self.assertIn("UNEXPECTED_EXPORTED_COMPONENT", codes)

    def test_full_asset_baseline_detects_changed_asset_and_ignores_signature_noise(self):
        make_apk(self.apk)
        baseline = {
            "assets": {
                "assets/capacitor.config.json": "0" * 64,
                "assets/capacitor.plugins.json": "0" * 64,
                "assets/native-bridge.js": "0" * 64,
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
