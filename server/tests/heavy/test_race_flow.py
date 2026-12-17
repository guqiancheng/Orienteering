"""Full race regressions over loopback HTTP with an isolated database."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest
from PIL import Image

from app.api import admin_artifacts
from app.config import REPO_ROOT
from app.domain.geo import gcj02_to_wgs84
from app.services.qr import QR_BOX_SIZE
from tests.heavy.helpers import (
    ADMIN_PASSWORD,
    API,
    COURSE_CONTROLS,
    COURSE_FINISH,
    COURSE_START,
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


def run_race_browser(live_server, event, code, tmp_path, *, timeout=120, **scenario):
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
        timeout=timeout,
    )


def build_qr_y4m(qr_png: bytes, dest: Path) -> Path:
    """Build a looping Y4M video cycling sizes and quarter turns for virtual-camera QR decoding."""
    width, height = 640, 480
    with Image.open(io.BytesIO(qr_png)) as image:
        qr_image = image.convert("L")
    chroma = bytes([128]) * (width * height // 2)
    with dest.open("wb") as stream:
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
    return dest


def test_runner_cli_distinguishes_execution_from_valid_scores(http, live_server, monkeypatch):
    if os.getenv("RACE_BROWSER_CHANNEL"):
        assert live_server.settings.amap_web_service_key == ""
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


def _run_normal_browser_race(live_server, monkeypatch, tmp_path):
    monkeypatch.setattr(admin_artifacts, "_public_base_url", lambda *_: live_server.base_url)
    basemap_path = tmp_path / "basemap.png"
    Image.new("RGB", (800, 600), (242, 245, 240)).save(basemap_path, format="PNG")
    photo_path = tmp_path / "punch.jpg"
    Image.new("RGB", (160, 120), (32, 140, 88)).save(photo_path, format="JPEG", quality=85)

    survey_points = []
    raw_coords = [
        ("pt-start", 0, COURSE_START[0], COURSE_START[1], "起点"),
        ("pt-1", 1, COURSE_CONTROLS[0][0], COURSE_CONTROLS[0][1], "C1"),
        ("pt-2", 2, COURSE_CONTROLS[1][0], COURSE_CONTROLS[1][1], "C2"),
        ("pt-3", 3, COURSE_CONTROLS[2][0], COURSE_CONTROLS[2][1], "C3"),
        ("pt-finish", 4, COURSE_FINISH[0], COURSE_FINISH[1], "终点"),
    ]
    for point_id, seq, gcj_lng, gcj_lat, note in raw_coords:
        wgs_lng, wgs_lat = gcj02_to_wgs84(gcj_lng, gcj_lat)
        survey_points.append({
            "client_point_id": point_id,
            "seq": seq,
            "lng_wgs84": wgs_lng,
            "lat_wgs84": wgs_lat,
            "accuracy_m": 5.0,
            "captured_at_device": 1_700_000_000_000 + seq * 10_000,
            "note": note,
        })

    state: dict[str, object] = {
        "event_id": None,
        "join_code": None,
        "browser_player": None,
        "script_runs": [],
        "pool": None,
        "futures": [],
        "start_time": None,
        "saw_active_and_finished": False,
    }
    client = httpx.Client(base_url=live_server.base_url, timeout=60.0)
    admin = admin_login(client)

    def run_script_player(index: int, run_id: int, token: str):
        wave_start = float(state["start_time"]) + ((index + 1) // 4) * 3
        time.sleep(max(0.0, wave_start - time.monotonic()))
        assert start_run(client, run_id, token).status_code == 200
        duration = (7, 9, 11, 13)[index % 4]
        time.sleep(duration)
        attempts = [f"norm-{index}-{seq}" for seq in range(1, 4)]
        finished = finish_intent(
            client, run_id, token, attempts,
            finish={
                "finished_elapsed_ms": 1_000 + duration * 1_000,
                "finished_at_device": 1_700_000_000_000 + duration * 1_000,
            },
        )
        assert finished.status_code == 200, finished.text
        for seq, attempt in enumerate(attempts, 1):
            lng, lat = passing_fix(seq)
            uploaded = upload_attempt(
                client, run_id, token, attempt, seq=seq,
                lng=lng + 0.000025, lat=lat,
                captured_elapsed_ms=1_000 + duration * 250 * seq,
            )
            assert uploaded.status_code == 200, uploaded.text
        result = poll_result(client, run_id, token, lambda body: body["result_ready_at"] is not None)
        assert result["outcome"] == "VALID", result
        action = client.post(f"{API}/runs/{run_id}/confirm", headers=bearer(token))
        assert action.status_code == 200, action.text
        return run_id

    class CoordHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            return

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            if self.path == "/published":
                event_id = int(payload["event_id"])
                state["event_id"] = event_id
                state["join_code"] = payload["join_code"]
                qr = client.get(f"{API}/admin/events/{event_id}/artifacts/join_qr.png", headers=admin)
                assert qr.status_code == 200, qr.text
                qr_video = build_qr_y4m(qr.content, tmp_path / "normal-qr.y4m")
                reply = {"qr_video_path": str(qr_video)}
            elif self.path == "/player-joined":
                event_id = int(state["event_id"])
                state["browser_player"] = payload
                script_runs = []
                for idx in range(11):
                    joined = client.post(
                        f"{API}/events/{event_id}/runs",
                        json={
                            "player_name": f"候赛脚本选手{idx + 1:02d}",
                            "device_id": f"norm-device-{idx + 1:02d}",
                            "join_request_id": f"norm-join-{idx + 1:02d}",
                        },
                    )
                    assert joined.status_code == 201, joined.text
                    body = joined.json()
                    script_runs.append((idx, body["run_id"], body["run_token"]))
                state["script_runs"] = script_runs
                summary = client.get(f"{API}/admin/events/{event_id}/telemetry/summary", headers=admin)
                assert summary.status_code == 200, summary.text
                assert summary.json()["total_runners"] == 12, summary.json()
                reply = {"total_runners": 12}
            elif self.path == "/start-waves":
                state["start_time"] = time.monotonic()
                pool = ThreadPoolExecutor(max_workers=11)
                state["pool"] = pool
                state["futures"] = [
                    pool.submit(run_script_player, idx, run_id, token)
                    for idx, run_id, token in state["script_runs"]
                ]

                def watch_telemetry():
                    event_id = int(state["event_id"])
                    deadline = float(state["start_time"]) + 240
                    while not all(f.done() for f in state["futures"]):
                        if time.monotonic() > deadline:
                            return
                        try:
                            snap = client.get(
                                f"{API}/admin/events/{event_id}/telemetry/summary", headers=admin,
                            ).json()
                        except RuntimeError:
                            return
                        if snap["active_runners"] and snap["finished_runners"]:
                            state["saw_active_and_finished"] = True
                        time.sleep(0.4)

                watcher = threading.Thread(target=watch_telemetry, daemon=True)
                watcher.start()
                state["watcher"] = watcher
                reply = {"ok": True}
            elif self.path == "/player-done":
                for future in state["futures"]:
                    future.result(timeout=180)
                state["watcher"].join(timeout=10)
                assert state["saw_active_and_finished"], "未观察到在途和已冲线选手同时存在"
                event_id = int(state["event_id"])
                marshal = event_admin_headers(client, event_id)
                preview = client.get(f"{API}/events/{event_id}/end-preview", headers=marshal).json()
                assert preview["can_normal_end"], preview
                assert preview["incomplete_upload"] == [], preview
                reply = {"ok": True}
            else:
                self.send_response(404)
                self.end_headers()
                return

            body = json.dumps(reply).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), CoordHandler)
    coord_thread = threading.Thread(target=server.serve_forever, daemon=True)
    coord_thread.start()
    start = time.monotonic()
    try:
        run_race_browser(
            live_server, 0, "", tmp_path, timeout=180,
            RACE_NORMAL=json.dumps({
                "basemap_path": str(basemap_path),
                "photo_path": str(photo_path),
                "coord_url": f"http://127.0.0.1:{server.server_port}",
                "survey_points": survey_points,
            }),
        )
        event_id = int(state["event_id"])
        browser_player = state["browser_player"]
        marshal = event_admin_headers(client, event_id)
        board = client.get(f"{API}/events/{event_id}/leaderboard", headers=marshal).json()
        assert board["locked"]
        assert len(board["entries"]) == 12
        times = [row["effective_duration_ms"] for row in board["entries"]]
        assert times == sorted(times)
        matched = [row for row in board["entries"] if row["bib"] == browser_player["bib"]]
        assert len(matched) == 1
        assert matched[0]["player_name"] == browser_player["player_name"]
        history = client.get(f"{API}/admin/events/{event_id}/history", headers=admin).json()
        counts = (history["registered_count"], history["finished_count"], history["valid_count"])
        assert counts == (12, 12, 12)
        summary = client.get(f"{API}/admin/events/{event_id}/telemetry/summary", headers=admin).json()
        assert (summary["finished_runners"], summary["verified_runners"], summary["valid_runners"]) == (12, 12, 12)
        elapsed = time.monotonic() - start
        assert elapsed < 300
        print(f"\n[赛事] 正常赛（全链路贯通） {elapsed:.1f}s，报名/冲线/有效={counts}，已锁榜")
    finally:
        if state["pool"] is not None:
            state["pool"].shutdown(wait=False)
        server.shutdown()
        server.server_close()
        client.close()


@pytest.mark.parametrize("mixed", [False, True], ids=["normal", "mixed"])
def test_race_closes_with_expected_results(http, live_server, monkeypatch, tmp_path, mixed):
    if mixed and not os.getenv("RACE_BROWSER_CHANNEL"):
        pytest.skip("Run scripts/test_race_flow.ps1 to exercise mixed-race administration")
    if not mixed and os.getenv("RACE_BROWSER_CHANNEL"):
        _run_normal_browser_race(live_server, monkeypatch, tmp_path)
        return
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
        clock_review_runner = mixed and index == 7
        finished = finish_intent(
            http, run, token, attempts,
            finish={
                "finished_elapsed_ms": 1_000 + duration * 1_000,
                "finished_at_device": 1_700_000_000_000 + duration * 1_000,
                **({"finished_boot_id": "boot-2"} if clock_review_runner else {}),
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
        if clock_review_runner:
            assert result["clock_review_state"] == "PENDING", result
            return run, expected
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
        assert len(preview["pending_clock_reviews"]) == 1
        assert len(preview["in_review_window"]) == 1
        clock_review = preview["pending_clock_reviews"][0]
        assert preview["in_review_window"][0]["run_id"] == clock_review["run_id"]
        approved_duration_ms = 12_300
        dnf = [run for run, outcome in results.items() if outcome == "DNF"]
        assert [row["run_id"] for row in preview["not_finished"]] == dnf
        run_race_browser(
            live_server, event, code, tmp_path,
            RACE_MIXED=json.dumps({
                "appeal": preview["pending_appeals"][0],
                "dnf": preview["not_finished"][0],
                "clock_review": clock_review,
                "approved_duration_ms": approved_duration_ms,
            }),
        )
        monitor = http.get(f"{event_path}/monitor", headers=marshal).json()
        assert monitor["status"] == "ENDED"
        rows = {row["run_id"]: row for row in monitor["runners"]}
        appeal = rows[preview["pending_appeals"][0]["run_id"]]
        assert (appeal["appeal_state"], appeal["outcome"]) == ("REJECTED", "INVALID")
        clock_row = rows[clock_review["run_id"]]
        assert (
            clock_row["clock_review_state"],
            clock_row["appeal_state"],
            clock_row["outcome"],
        ) == ("APPROVED", "AUTO_LOCKED", "VALID")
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
    if mixed:
        clock_entry = next(row for row in board["entries"] if row["run_id"] == clock_review["run_id"])
        assert clock_entry["effective_duration_ms"] == approved_duration_ms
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
    # Some valid QR matrices defeat ZXing's finder at one orientation, even
    # at every distance. Turn the paper between clips as a runner would.
    # Quarter turns and integer module sizes keep the QR edges and quiet zone.
    camera_video = build_qr_y4m(qr.content, tmp_path / "race-qr.y4m")
    run_race_browser(live_server, event, code, tmp_path, RACE_QR_VIDEO=str(camera_video))
    marshal = event_admin_headers(http, event)
    monitor = http.get(f"{API}/events/{event}/monitor", headers=marshal).json()
    assert monitor["status"] == "ENDED"
    incomplete = [row for row in monitor["runners"] if row["outcome"] == "INCOMPLETE_UPLOAD"]
    assert len(incomplete) == 1
    assert incomplete[0]["player_name"] == "网页观测选手"
    dnf = [row for row in monitor["runners"] if row["outcome"] == "DNF"]
    assert len(dnf) == 2
    assert {row["player_name"] for row in dnf} == {"扫码测试选手", "陈旧预览新增选手"}
    history = http.get(f"{API}/admin/events/{event}/history", headers=admin).json()
    assert (history["registered_count"], history["finished_count"], history["valid_count"]) == (5, 3, 1)
    assert len(history["leaderboard"]) == 1
    board = http.get(f"{API}/events/{event}/leaderboard", headers=marshal).json()
    assert board["locked"]
    assert len(board["entries"]) == 1


@pytest.mark.skipif(
    not os.getenv("RACE_BROWSER_CHANNEL") or not os.getenv("RACE_FULL"),
    reason="Run scripts/test_race_flow.ps1 -Full to enable the abandon UI regression",
)
def test_browser_abandon_flow(http, live_server, monkeypatch, tmp_path):
    monkeypatch.setattr(admin_artifacts, "_public_base_url", lambda *_: live_server.base_url)
    admin = admin_login(http)
    event = create_event(http, admin, name="浏览器退赛回归赛")
    code = render_and_publish(http, admin, event, monkeypatch)
    run_race_browser(live_server, event, code, tmp_path, RACE_ABANDON="1")
    marshal = event_admin_headers(http, event)
    monitor = http.get(f"{API}/events/{event}/monitor", headers=marshal).json()
    abandoned = [row for row in monitor["runners"] if row["player_name"] == "退赛测试选手"]
    assert len(abandoned) == 1
    assert abandoned[0]["outcome"] == "ABANDONED"
    rejoined = [row for row in monitor["runners"] if row["player_name"] == "退赛重报选手"]
    assert len(rejoined) == 1
    assert rejoined[0]["phase"] == "REGISTERED"
    print("\n[退赛回归] 长按放弃比赛 → 已弃权 → 清理本地状态 → 再次报名通过")
