"""Serve immutable builds and fresh databases per story. No business route stubs."""
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import time
from contextlib import ExitStack
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[4]
SERVER = ROOT / "server"
STORIES = tuple(f"S{i:02d}" for i in range(1, 7))

_SENSITIVE_KEYS = {"pin", "password", "token", "secret", "takeover_code"}
_SENSITIVE_SUFFIXES = ("_pin", "_token", "_secret", "_password", "_key")


def _is_sensitive(key):
    lowered = key.lower()
    return (
        lowered in _SENSITIVE_KEYS
        or lowered.endswith(_SENSITIVE_SUFFIXES)
        or "secret" in lowered
        or "password" in lowered
    )


def _scrub(value):
    """Drop PIN, takeover code, token, secret and password keys before reporting."""
    if isinstance(value, dict):
        return {key: _scrub(item) for key, item in value.items() if not _is_sensitive(key)}
    if isinstance(value, list):
        return [_scrub(item) for item in value]
    return value


def wait_port_available(port, timeout=15.0):
    deadline = time.monotonic() + timeout
    while True:
        with socket.socket() as check:
            # Match uvicorn/Vite reuse semantics so TIME_WAIT from the previous story
            # does not block the shared simulation port between sequential stories.
            check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                check.bind(("127.0.0.1", port))
                return
            except OSError:
                if time.monotonic() >= deadline:
                    raise
        time.sleep(0.2)


def serve(port, data, env, stack):
    wait_port_available(port)
    data.mkdir()
    url = f"http://127.0.0.1:{port}"
    config = dict(env, DATA_DIR=str(data), PUBLIC_BASE_URL=url,
                  APP_SECRET_KEY=secrets.token_hex(32), CORS_ORIGINS="*",
                  ADMIN_PASSWORD=env["E2E_ADMIN_PASSWORD"],
                  DATABASE_URL="sqlite:///" + (data / "app.db").as_posix())
    log = stack.enter_context((data.parent / f"{port}.log").open("w", encoding="utf8"))
    opts = dict(env=config, cwd=SERVER, stdout=log, stderr=subprocess.STDOUT)
    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], check=True, **opts)
    proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "app.main:app",
                             "--port", str(port), "--no-access-log"], **opts)
    stack.callback(proc.wait, timeout=10)
    stack.callback(proc.terminate)
    deadline = time.monotonic() + 30
    while proc.poll() is None and time.monotonic() < deadline:
        try:
            with urlopen(url + "/health", timeout=1) as resp:
                if resp.status == 200:
                    return
        except OSError:
            time.sleep(.2)
    raise RuntimeError("server unavailable")


def main(root, ids):
    if len(set(ids)) != len(ids) or not set(ids) <= set(STORIES):
        raise ValueError("Invalid selection")
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    summary = dict(run_id=root.name, commit=commit, mode="PC", release_eligible=False, stories=[])
    root.mkdir(exist_ok=True, parents=True)
    code = 0
    for story in ids:
        folder = root / story
        folder.mkdir()
        start = time.monotonic()
        env = dict(os.environ, SIM_DIR=str(folder), SIM_PYTHON=sys.executable,
                   PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", E2E_ADMIN_PASSWORD=secrets.token_hex(16))
        if story == "S04":
            # The review window is a real server setting; shrink it so a normal end
            # is reachable without waiting two minutes during the simulation.
            env["REVIEW_WINDOW_SECONDS"] = "1"
        result = dict(scenario=story, status="INVALID_EVIDENCE", passed=0, failed=0, skipped=0)
        try:
            with ExitStack() as stack:
                serve(18661, folder / "data", env, stack)
                if story == "S02":
                    serve(18662, folder / "other", env, stack)
                args = [shutil.which("node"), "node_modules/@playwright/test/cli.js", "test",
                        "-c", "tests/e2e/sim-pc/playwright.config.ts", story.lower() + "-"]
                run = subprocess.run(args, cwd=ROOT / "client", env=env, timeout=210)
            stats = json.loads((folder / "tests.json").read_text(encoding="utf8"))["stats"]
            result.update(passed=stats["expected"], failed=stats["unexpected"], skipped=stats["skipped"])
            if run.returncode or stats["unexpected"] or stats["flaky"]:
                result["status"] = "NEEDS_FIX"
                code = code or 1
            elif stats["expected"] == 1 and not stats["skipped"]:
                evidence = _scrub(json.loads((folder / "checks.json").read_text(encoding="utf8")))
                if not evidence["assertion_ids"] or evidence["scenario"] != story:
                    raise ValueError("missing assertions")
                result.update(evidence, status="PASS")
            else:
                code = 3
        except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
            result["error"] = str(exc)
            code = 3
        result["duration_s"] = round(time.monotonic() - start, 2)
        result["evidence"] = str(folder)
        summary["stories"].append(result)
        summary["exit_code"] = code
        (root / "pc.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf8")
        print(story, result["status"], folder, flush=True)
    return code


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]).resolve(), sys.argv[2].split(",")))
