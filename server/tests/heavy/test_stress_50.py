"""M5-1 50-runner simulation stress test.

Isolation: live uvicorn on an ephemeral loopback port, temporary DATA_DIR and
SQLite file per run; never touches GATE-3/GATE-4 services or acceptance data.

Run method (from the server directory, keys optional for this test):
    uv run pytest tests/heavy/test_stress_50.py -m heavy -s

The render step uses the synthetic basemap seam so the stress focuses on
concurrency, not on the AMap service. A JSON report with per-phase latency
percentiles is written to <DATA_DIR>/stress_report.json (and copied to
STRESS_REPORT_DIR when set) and printed to stdout.

Pass criteria: 50/50 VALID results, zero unexpected HTTP errors, p95 finish
receipt < 2 s, p95 upload < 3 s, total wall time < 300 s.
"""

from __future__ import annotations

import json
import os
import shutil
import statistics
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from tests.heavy.helpers import (
    API,
    admin_login,
    create_event,
    event_admin_headers,
    finish_intent,
    install_synthetic_render,
    join_run,
    passing_fix,
    photo_bytes,
    poll_result,
    start_run,
    upload_attempt,
)

pytestmark = pytest.mark.heavy

RUNNERS = 50
CONTROLS = 3


def _percentile(values: list[float], pct: float) -> float:
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, round(pct / 100 * len(ordered)) - 1))
    return ordered[index]


def _latency_summary(values: list[float]) -> dict[str, float]:
    return {
        "count": len(values),
        "p50_ms": round(_percentile(values, 50), 1),
        "p95_ms": round(_percentile(values, 95), 1),
        "max_ms": round(max(values), 1),
        "mean_ms": round(statistics.fmean(values), 1),
    }


def test_fifty_runner_simulation(http, live_server, monkeypatch, capsys):
    install_synthetic_render(monkeypatch)
    admin = admin_login(http)
    event_id = create_event(http, admin, name="M5 五十人仿真压测", max_runners=RUNNERS)
    assert http.post(f"{API}/admin/events/{event_id}/render", headers=admin).status_code == 200
    assert http.post(f"{API}/admin/events/{event_id}/publish", headers=admin).status_code == 200
    field = event_admin_headers(http, event_id)

    errors: list[str] = []
    wall_start = time.perf_counter()

    # Phase 1: 50 concurrent registrations.
    def register(index: int):
        started = time.perf_counter()
        run_id, token = join_run(http, event_id, bib=f"{100 + index}")
        return index, run_id, token, (time.perf_counter() - started) * 1000

    with ThreadPoolExecutor(max_workers=RUNNERS) as pool:
        registrations = list(pool.map(register, range(RUNNERS)))
    join_latency = [row[3] for row in registrations]
    runners = {index: (run_id, token) for index, run_id, token, _ in registrations}

    # Phase 2: start reports.
    def start(index: int):
        run_id, token = runners[index]
        response = start_run(http, run_id, token)
        if response.status_code != 200:
            errors.append(f"start {index}: {response.status_code} {response.text}")

    with ThreadPoolExecutor(max_workers=RUNNERS) as pool:
        list(pool.map(start, range(RUNNERS)))

    # Phase 3: second-scale finish receipts freeze every manifest first.
    def receipt(index: int):
        run_id, token = runners[index]
        started = time.perf_counter()
        response = finish_intent(
            http, run_id, token, [f"p{index}-{seq}" for seq in range(1, CONTROLS + 1)],
            finish={
                "finished_at_device": 1_700_000_060_000 + index,
                "finished_elapsed_ms": 61_000 + index,
            },
        )
        elapsed = (time.perf_counter() - started) * 1000
        if response.status_code != 200:
            errors.append(f"receipt {index}: {response.status_code} {response.text}")
        return elapsed

    with ThreadPoolExecutor(max_workers=RUNNERS) as pool:
        receipt_latency = list(pool.map(receipt, range(RUNNERS)))

    # Phase 4: concurrent photo burst (3 uploads per runner) plus one idempotent
    # replay per runner to exercise deduplication under load.
    fixes = {seq: passing_fix(seq) for seq in range(1, CONTROLS + 1)}

    def upload(index: int, seq: int, *, replay: bool = False):
        run_id, token = runners[index]
        lng, lat = fixes[seq]
        started = time.perf_counter()
        response = upload_attempt(
            http, run_id, token, f"p{index}-{seq}", seq=seq,
            captured_elapsed_ms=seq * 10_000, lng=lng, lat=lat,
            content=photo_bytes(f"p{index}-{seq}"),
        )
        elapsed = (time.perf_counter() - started) * 1000
        if response.status_code != 200:
            errors.append(f"upload {index}/{seq}: {response.status_code} {response.text}")
        elif replay and not response.json()["deduplicated"]:
            errors.append(f"replay {index}/{seq} was not deduplicated")
        return elapsed

    upload_latency: list[float] = []
    with ThreadPoolExecutor(max_workers=RUNNERS) as pool:
        futures = [
            pool.submit(upload, index, seq)
            for index in range(RUNNERS)
            for seq in range(1, CONTROLS + 1)
        ]
        upload_latency.extend(future.result(timeout=120.0) for future in futures)
    with ThreadPoolExecutor(max_workers=RUNNERS) as pool:
        list(pool.map(lambda index: upload(index, 1, replay=True), range(RUNNERS)))

    # Phase 5: background verification drains; every runner scores VALID.
    outcomes: dict[int, str | None] = {}
    for index in range(RUNNERS):
        run_id, token = runners[index]
        body = poll_result(
            http, run_id, token, lambda result: result["result_ready_at"] is not None,
            timeout=180.0,
        )
        outcomes[index] = body["outcome"]
        if body["outcome"] != "VALID" or body["duration_ms"] != 60_000 + index:
            errors.append(f"runner {index}: outcome={body['outcome']} duration={body['duration_ms']}")

    # Phase 6: force end confirms the whole review window, leaderboard ranks 50.
    preview = http.get(f"{API}/events/{event_id}/end-preview", headers=field).json()
    window_ids = sorted(item["run_id"] for item in preview["in_review_window"])
    assert len(window_ids) == RUNNERS
    closed = http.post(
        f"{API}/events/{event_id}/end",
        headers=field,
        json={
            "mode": "FORCE",
            "expected_state_version": preview["state_version"],
            "confirm_in_review_window_run_ids": window_ids,
        },
    )
    assert closed.status_code == 200, closed.text
    assert closed.json()["auto_locked_count"] == RUNNERS

    board = http.get(f"{API}/events/{event_id}/leaderboard", headers=field).json()
    assert board["locked"] is True
    entries = board["entries"]
    assert len(entries) == RUNNERS
    assert [row["rank"] for row in entries] == list(range(1, RUNNERS + 1))
    assert all(not row["tied"] for row in entries)

    wall_seconds = time.perf_counter() - wall_start
    report = {
        "runners": RUNNERS,
        "controls_per_runner": CONTROLS,
        "uploads": RUNNERS * CONTROLS,
        "replays": RUNNERS,
        "valid_results": sum(outcome == "VALID" for outcome in outcomes.values()),
        "unexpected_errors": errors,
        "wall_seconds": round(wall_seconds, 2),
        "join": _latency_summary(join_latency),
        "finish_receipt": _latency_summary(receipt_latency),
        "upload": _latency_summary(upload_latency),
        "environment": {
            "base_url": live_server.base_url,
            "data_dir": str(live_server.settings.data_dir),
            "database_url": live_server.settings.database_url,
            "basemap": "synthetic",
        },
    }
    report_path = live_server.settings.data_dir / "stress_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    external_dir = os.getenv("STRESS_REPORT_DIR", "").strip()
    if external_dir:
        target = Path(external_dir)
        target.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(report_path, target / "stress_report.json")
    with capsys.disabled():
        print(f"\n[stress] report: {report_path}")
        print(json.dumps(report, ensure_ascii=False, indent=2))

    assert not errors, errors
    assert report["valid_results"] == RUNNERS
    assert report["finish_receipt"]["p95_ms"] < 2_000
    assert report["upload"]["p95_ms"] < 3_000
    assert wall_seconds < 300
