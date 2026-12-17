"""Full race regressions over loopback HTTP with an isolated database."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from PIL import Image

from app.api import admin_artifacts
from app.config import REPO_ROOT
from app.services.qr import QR_BOX_SIZE
from tests.heavy.helpers import (
    ADMIN_PASSWORD,
    API,
    EVENT_PIN,
    admin_login,
    bearer,
    code_card_png,
    create_event,
    event_admin_headers,
    finish_intent,
    join_run,
    passing_fix,
    poll_result,
    render_and_publish,
    start_run,
    upload_attempt,
)

pytestmark = pytest.mark.heavy


def run_race_browser(live_server, event, code, tmp_path, **scenario):
    subprocess.run(
        ["node", "tests/e2e/race-flow.browser.mjs"],
        cwd=REPO_ROOT / "client",
        env={
            **os.environ,
            "RACE_BACKEND": live_server.base_url,
            "RACE_EVENT": str(event),
            "RACE_CODE": code,
            "RACE_PIN": EVENT_PIN,
            "RACE_WEB_PASSWORD": ADMIN_PASSWORD,
            "RACE_BROWSER_TEMP": str(tmp_path),
            **scenario,
        },
        check=True,
        timeout=120,
    )


def test_runner_cli_distinguishes_execution_from_valid_scores(http, live_server, monkeypatch):
    admin = admin_login(http)
    event = create_event(http, admin, name="选手脚本统计测试")
    code = render_and_publish(http, admin, event, monkeypatch)
    cli = subprocess.run(
        [
            sys.executable, str(REPO_ROOT / "scripts" / "simulate_runners.py"),
            "--base-url", live_server.base_url, "--event-id", str(event), "--join-code", code,
            "--runners", "2", "--waves", "1", "--race-min", "1", "--race-max", "1",
            "--seed", "42",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=60,
        env={**os.environ, "PYTHONUTF8": "1"},
    )
    assert cli.returncode == 0, cli.stdout + cli.stderr
    assert "执行成功 2 人，执行失败 0 人；冲线 2 人，成绩有效 0 人" in cli.stdout
    print(next(line for line in cli.stdout.splitlines() if line.startswith("仿真结束")))


@pytest.mark.parametrize("mixed", [False, True], ids=["normal", "mixed"])
def test_race_closes_with_expected_results(http, live_server, monkeypatch, tmp_path, mixed):
    if mixed and not os.getenv("RACE_BROWSER_CHANNEL"):
        pytest.skip("Run scripts/test_race_flow.ps1 to exercise mixed-race administration")
    admin = admin_login(http)
    event = create_event(http, admin, name="整场仿真测试赛")
    code = render_and_publish(http, admin, event, monkeypatch)
    marshal = event_admin_headers(http, event)
    event_path = f"{API}/events/{event}"
    admin_path = f"{API}/admin/events/{event}"
    start = time.monotonic()

    def run_player(index):
        wave_start = start + index // 4 * 3
        time.sleep(max(0, wave_start - time.monotonic()))
        run, token = join_run(http, event, bib=f"{index + 1:03}")
        assert start_run(http, run, token).status_code == 200
        duration = (7, 9, 11, 13)[index % 4]
        time.sleep(duration)

        if mixed and index == 10:
            exit_response = http.post(
                f"{API}/runs/{run}/exit", headers=bearer(token), json={"intent": "ABANDON"},
            )
            assert exit_response.status_code == 200, exit_response.text
            assert exit_response.json()["outcome"] == "ABANDONED"
            return run, "ABANDONED"
        if mixed and index == 11:
            return run, "DNF"

        attempts = [f"attempt-{index}-{seq}" for seq in range(1, 4)]
        finished = finish_intent(
            http, run, token, attempts,
            finish={
                "finished_elapsed_ms": 1_000 + duration * 1_000,
                "finished_at_device": 1_700_000_000_000 + duration * 1_000,
            },
        )
        assert finished.status_code == 200, finished.text
        valid = not mixed or index < 8
        for seq, attempt in enumerate(attempts, 1):
            lng, lat = passing_fix(seq)
            wrong_control = not valid and seq == 2
            uploaded = upload_attempt(
                http, run, token, attempt, seq=seq,
                lng=lng + (0.001 if wrong_control else 0.000025),
                lat=lat,
                captured_elapsed_ms=1_000 + duration * 250 * seq,
                content=code_card_png("A7") if wrong_control else None,
            )
            assert uploaded.status_code == 200, uploaded.text

        result = poll_result(http, run, token, lambda body: body["result_ready_at"] is not None)
        expected = "VALID" if valid else "INVALID"
        assert result["outcome"] == expected, result
        if mixed and index == 8:
            action = http.post(
                f"{API}/runs/{run}/appeal", headers=bearer(token), json={"reason": "请复核点标"},
            )
        else:
            action = http.post(f"{API}/runs/{run}/confirm", headers=bearer(token))
        assert action.status_code == 200, action.text
        return run, expected

    saw_active_and_finished = False
    with ThreadPoolExecutor(max_workers=12) as pool:
        runners = [pool.submit(run_player, index) for index in range(12)]
        deadline = start + 240
        while not all(runner.done() for runner in runners):
            assert time.monotonic() < deadline, "赛中采样已达截止时间"
            summary = http.get(f"{admin_path}/telemetry/summary", headers=admin)
            assert summary.status_code == 200, summary.text
            snapshot = summary.json()
            if snapshot["active_runners"] and snapshot["finished_runners"]:
                saw_active_and_finished = True
            time.sleep(0.5)
        results = dict(runner.result() for runner in runners)
    assert saw_active_and_finished, "未观察到在途和已冲线选手同时存在"

    preview = http.get(f"{event_path}/end-preview", headers=marshal).json()
    if mixed:
        assert not preview["can_normal_end"]
        assert len(preview["pending_appeals"]) == 1
        dnf = [run for run, outcome in results.items() if outcome == "DNF"]
        assert [row["run_id"] for row in preview["not_finished"]] == dnf
        run_race_browser(
            live_server, event, code, tmp_path,
            RACE_MIXED=json.dumps({
                "appeal": preview["pending_appeals"][0],
                "dnf": preview["not_finished"][0],
            }),
        )
        monitor = http.get(f"{event_path}/monitor", headers=marshal).json()
        assert monitor["status"] == "ENDED"
        rows = {row["run_id"]: row for row in monitor["runners"]}
        appeal = rows[preview["pending_appeals"][0]["run_id"]]
        assert (appeal["appeal_state"], appeal["outcome"]) == ("REJECTED", "INVALID")
        abandoned = [run for run, outcome in results.items() if outcome == "ABANDONED"]
        assert [row["run_id"] for row in rows.values() if row["outcome"] == "ABANDONED"] == abandoned
        assert [row["run_id"] for row in rows.values() if row["outcome"] == "DNF"] == dnf
    else:
        assert preview["can_normal_end"], preview
        end = http.post(
            f"{event_path}/end", headers=marshal,
            json={"expected_state_version": preview["state_version"]},
        )
        assert end.status_code == 200, end.text
        assert end.json()["status"] == "ENDED"
        assert end.json()["dnf_count"] == 0
    board = http.get(f"{event_path}/leaderboard", headers=marshal).json()
    assert board["locked"]
    assert {row["run_id"] for row in board["entries"]} == {
        run for run, outcome in results.items() if outcome == "VALID"
    }
    times = [row["effective_duration_ms"] for row in board["entries"]]
    assert times == sorted(times)
    history = http.get(f"{admin_path}/history", headers=admin).json()
    counts = (history["registered_count"], history["finished_count"], history["valid_count"])
    assert counts == ((12, 10, 8) if mixed else (12, 12, 12))
    summary = http.get(f"{admin_path}/telemetry/summary", headers=admin).json()
    assert (summary["finished_runners"], summary["verified_runners"], summary["valid_runners"]) == (
        counts[1], counts[1], counts[2]
    )
    elapsed = time.monotonic() - start
    assert elapsed < 300
    print(f"\n[赛事] {'混合' if mixed else '正常'}赛 {elapsed:.1f}s，报名/冲线/有效={counts}，已锁榜")


@pytest.mark.skipif(
    not os.getenv("RACE_BROWSER_CHANNEL"),
    reason="Run scripts/test_race_flow.ps1 to enable the browser scenario",
)
def test_browser_race_and_qr(http, live_server, monkeypatch, tmp_path):
    # The uploaded QR should send both clients back to this very server.
    monkeypatch.setattr(admin_artifacts, "_public_base_url", lambda *_: live_server.base_url)
    admin = admin_login(http)
    event = create_event(http, admin, name="浏览器整场测试赛")
    code = render_and_publish(http, admin, event, monkeypatch)
    for bib, valid in (("101", True), ("102", False)):
        run, token = join_run(http, event, bib=bib)
        assert start_run(http, run, token).status_code == 200
        attempts = [f"{bib}-{seq}" for seq in range(1, 4)]
        assert finish_intent(http, run, token, attempts).status_code == 200
        for seq, attempt in enumerate(attempts, 1):
            lng, lat = passing_fix(seq)
            wrong_control = not valid and seq == 2
            uploaded = upload_attempt(
                http, run, token, attempt, seq=seq, lng=lng + (0.001 if wrong_control else 0),
                lat=lat, captured_elapsed_ms=1_000 + seq * 10_000,
                content=code_card_png("A7") if wrong_control else None,
            )
            assert uploaded.status_code == 200, uploaded.text
        result = poll_result(http, run, token, lambda body: body["result_ready_at"] is not None)
        assert result["outcome"] == ("VALID" if valid else "INVALID")
        assert http.post(f"{API}/runs/{run}/confirm", headers=bearer(token)).status_code == 200
    qr = http.get(f"{API}/admin/events/{event}/artifacts/join_qr.png", headers=admin)
    assert qr.status_code == 200, qr.text
    width, height = 640, 480
    with Image.open(io.BytesIO(qr.content)) as image:
        qr_image = image.convert("L")

    # Some valid QR matrices defeat ZXing's finder at one orientation, even
    # at every distance. Turn the paper between clips as a runner would.
    # Quarter turns and integer module sizes keep the QR edges and quiet zone.
    camera_video = tmp_path / "race-qr.y4m"
    chroma = bytes([128]) * (width * height // 2)
    with camera_video.open("wb") as stream:
        stream.write(b"YUV4MPEG2 W640 H480 F15:1 Ip A1:1 C420jpeg\n")
        for pixels_per_module, degrees in (
            (7, 0), (7, 90), (7, 180), (7, 270),
            (10, 0), (10, 90), (10, 180), (10, 270),
        ):
            size = qr_image.width // QR_BOX_SIZE * pixels_per_module
            symbol = qr_image.rotate(degrees).resize((size, size), Image.Resampling.NEAREST)
            frame = Image.new("L", (width, height), 255)
            frame.paste(symbol, ((width - size) // 2, (height - size) // 2))
            stream.write((b"FRAME\n" + frame.tobytes() + chroma) * 15)
    run_race_browser(live_server, event, code, tmp_path, RACE_QR_VIDEO=str(camera_video))
