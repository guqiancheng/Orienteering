"""G27 50-runner mixed-mode concurrency stress (heavy).

Runs over real HTTP against an isolated live uvicorn server and covers the
mixed-mode workload that P7 aggregates for GATE-V2.2-AUTO:

* 50 athletes are enrolled in one event: 25 MEMBER runs (seeded accounts with
  issued tokens, passwords never hit the IP login limiter) and 25 LIGHTWEIGHT
  runs.
* Concurrent registration, start and finish-intent for all 50 runners.
* 150 concurrent attempt uploads mixed with 23 concurrent member track uploads.
* A force-end race against one remaining member track upload, followed by a
  post-end late track upload inside the 72 h grace window.
* 10 post-event training runs (prepare → finish → track) on the ENDED event
  with zero cross-contamination of the formal race leaderboard, history or
  ``state_version``.

Zero-corruption checks inspect the SQLite database directly (``integrity_check``,
row ownership, counts, point counts) and the public history/leaderboard APIs.
Metrics are printed and written to ``g27.json`` when
``PRE_DEVICE_GATES_METRICS_DIR`` is set.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import func, select, text

from app.db import create_session_factory, utc_now_ms
from app.domain.geo import gcj02_to_wgs84
from app.models import Athlete, Event, PunchAttempt, Run, RunTrack, TrainingRun
from app.services.athlete_auth import hash_pin, issue_athlete_token
from tests.heavy.helpers import (
    API,
    COURSE_CONTROLS,
    admin_login,
    bearer,
    create_event,
    event_admin_headers,
    finish_payload,
    install_synthetic_render,
    passing_fix,
    poll_result,
    start_run,
    upload_attempt,
)

pytestmark = pytest.mark.heavy

MEMBER_COUNT = 25
LIGHTWEIGHT_COUNT = 25
RUNNER_COUNT = MEMBER_COUNT + LIGHTWEIGHT_COUNT
CONTROLS = len(COURSE_CONTROLS)
TRACK_POINTS = 60
TRAINING_RUNS = 10
POST_END_TRACK_INDEX = MEMBER_COUNT - 1  # index 24: uploaded after ENDED (72h window)
RACE_TRACK_INDEX = MEMBER_COUNT - 2  # index 23: races the force-end request


def _seed_members(engine: Any, settings: Any, count: int) -> list[dict[str, Any]]:
    session_factory = create_session_factory(engine)
    now = utc_now_ms()
    with session_factory() as db:
        for index in range(count):
            db.add(
                Athlete(
                    member_code=f"G27-{index + 1:03}",
                    name=f"队员{index + 1:02}",
                    group_name="A组" if index % 2 == 0 else "B组",
                    pin_hash=hash_pin("2468"),
                    token_version=1,
                    is_active=True,
                    created_at=now,
                    updated_at=now,
                )
            )
        db.commit()
        rows = list(
            db.scalars(
                select(Athlete).where(Athlete.member_code.like("G27-%")).order_by(Athlete.member_code)
            )
        )
        members: list[dict[str, Any]] = []
        for row in rows:
            token, _expires = issue_athlete_token(settings, row)
            members.append(
                {
                    "athlete_id": row.id,
                    "member_code": row.member_code,
                    "name": row.name,
                    "group_name": row.group_name,
                    "token": token,
                }
            )
        return members


def _track_body(segment_key: str, seed: int, *, point_count: int = TRACK_POINTS) -> dict[str, Any]:
    points = [
        {
            "lng_wgs84": 116.3000 + index * 1e-5 + seed * 1e-6,
            "lat_wgs84": 39.9990 + index * 5e-6,
            "accuracy_m": 5.0,
            "elapsed_ms": 1_000 + index * 1_000,
            "captured_at_device": 1_700_000_000_000 + 1_000 + index * 1_000,
        }
        for index in range(point_count)
    ]
    raw = ("\n".join(json.dumps(point, separators=(",", ":")) for point in points) + "\n").encode(
        "utf-8"
    )
    return {
        "segment_key": segment_key,
        "start_boot_id": "boot-1",
        "start_elapsed_ms": 1_000,
        "points_gzip_base64": base64.b64encode(gzip.compress(raw)).decode("ascii"),
    }


def _training_finish_body(segment_key: str) -> dict[str, Any]:
    punches: list[dict[str, Any]] = []
    for seq, (lng_gcj02, lat_gcj02, _code) in enumerate(COURSE_CONTROLS, start=1):
        lng_wgs84, lat_wgs84 = gcj02_to_wgs84(lng_gcj02, lat_gcj02)
        punches.append(
            {
                "seq": seq,
                "attempt_seq": seq,
                "captured_at_device": 1_700_000_000_000 + seq * 60_000,
                "captured_boot_id": "boot-1",
                "captured_elapsed_ms": 1_000 + seq * 60_000,
                "lng_wgs84": lng_wgs84,
                "lat_wgs84": lat_wgs84,
                "accuracy_m": 8.0,
                "is_mock_location": False,
            }
        )
    body: dict[str, Any] = {
        "started_at_device": 1_700_000_000_000,
        "started_boot_id": "boot-1",
        "started_elapsed_ms": 1_000,
        "finished_at_device": 1_700_000_300_000,
        "finished_boot_id": "boot-1",
        "finished_elapsed_ms": 301_000,
        "expected_segment_keys": [segment_key],
        "punches": punches,
    }
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(
        "utf-8"
    )
    return {**body, "payload_sha256": hashlib.sha256(canonical).hexdigest()}


def _emit_metrics(payload: dict[str, Any]) -> None:
    out_dir = os.getenv("PRE_DEVICE_GATES_METRICS_DIR", "").strip()
    if not out_dir:
        return
    target = Path(out_dir)
    target.mkdir(parents=True, exist_ok=True)
    (target / "g27.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def test_g27_mixed_50_concurrency_track_grace_and_ten_trainings(
    http, live_server, monkeypatch, capsys
) -> None:
    started = time.perf_counter()
    install_synthetic_render(monkeypatch)
    admin = admin_login(http)
    event_id = create_event(http, admin, name="G27 五十人混排重型并发赛", max_runners=RUNNER_COUNT)
    assert http.post(f"{API}/admin/events/{event_id}/render", headers=admin).status_code == 200
    assert http.post(f"{API}/admin/events/{event_id}/publish", headers=admin).status_code == 200
    marshal = event_admin_headers(http, event_id)
    members = _seed_members(live_server.engine, live_server.settings, MEMBER_COUNT)
    assert len(members) == MEMBER_COUNT

    # --- Phase 1: 50 concurrent mixed registrations ---------------------------
    def register(index: int) -> dict[str, Any]:
        is_member = index < MEMBER_COUNT
        member = members[index] if is_member else None
        headers = bearer(member["token"]) if member is not None else {}
        response = http.post(
            f"{API}/events/{event_id}/runs",
            headers=headers,
            json={
                "player_name": member["name"] if member is not None else f"轻量选手{index + 1:02}",
                "bib": f"G27-{index + 1:03}",
                "device_id": f"g27-dev-{index + 1:02}",
                "join_request_id": f"g27-join-{index + 1:03}",
            },
        )
        assert response.status_code == 201, response.text
        body = response.json()
        mode = "MEMBER" if is_member else "LIGHTWEIGHT"
        return {
            "index": index,
            "mode": mode,
            "run_id": int(body["run_id"]),
            "token": str(body["run_token"]),
            "device_id": f"g27-dev-{index + 1:02}",
            "segment_key": f"g27-dev-{index + 1:02}:boot-1:0",
            "athlete_id": member["athlete_id"] if member is not None else None,
            "group_name": member["group_name"] if member is not None else None,
            "attempt_ids": [f"g27-{index}-{seq}" for seq in range(1, CONTROLS + 1)],
        }

    with ThreadPoolExecutor(max_workers=RUNNER_COUNT) as pool:
        runners = list(pool.map(register, range(RUNNER_COUNT)))
    assert len({runner["run_id"] for runner in runners}) == RUNNER_COUNT

    # --- Phase 2: 50 concurrent starts ---------------------------------------
    def start_one(runner: dict[str, Any]) -> None:
        response = start_run(http, runner["run_id"], runner["token"])
        assert response.status_code == 200, response.text

    with ThreadPoolExecutor(max_workers=RUNNER_COUNT) as pool:
        list(pool.map(start_one, runners))

    # --- Phase 3: 50 concurrent finish-intent receipts ------------------------
    def receipt(runner: dict[str, Any]) -> None:
        index = runner["index"]
        payload = finish_payload(
            runner["attempt_ids"],
            finish={
                "finished_at_device": 1_700_000_060_000 + index,
                "finished_elapsed_ms": 61_000 + index * 100,
            },
        )
        if runner["mode"] == "MEMBER":
            payload["expected_segment_keys"] = [runner["segment_key"]]
        response = http.post(
            f"{API}/runs/{runner['run_id']}/finish-intent",
            headers=bearer(runner["token"]),
            json=payload,
        )
        assert response.status_code == 200, response.text
        body = response.json()
        if runner["mode"] == "MEMBER":
            assert body["expected_track_segments"] == [runner["segment_key"]]
            assert body["track_status"] == "RECORDING"
        else:
            assert body["expected_track_segments"] is None
            assert body["track_status"] == "NONE"

    with ThreadPoolExecutor(max_workers=RUNNER_COUNT) as pool:
        list(pool.map(receipt, runners))

    # --- Phase 4: mixed upload storm (attempts + member tracks) --------------
    def upload_one_attempt(task: tuple[int, int]) -> None:
        index, seq = task
        runner = runners[index]
        lng, lat = passing_fix(seq)
        response = upload_attempt(
            http,
            runner["run_id"],
            runner["token"],
            runner["attempt_ids"][seq - 1],
            seq=seq,
            lng=lng,
            lat=lat,
            captured_elapsed_ms=1_000 + seq * 1_000,
        )
        assert response.status_code == 200, response.text

    def upload_member_track(index: int) -> dict[str, Any]:
        runner = runners[index]
        response = http.put(
            f"{API}/runs/{runner['run_id']}/track",
            headers=bearer(runner["token"]),
            json=_track_body(runner["segment_key"], index),
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["track_status"] == "UPLOADED", body
        assert body["missing_segment_keys"] == []
        return body

    attempt_tasks = [(index, seq) for index in range(RUNNER_COUNT) for seq in range(1, CONTROLS + 1)]
    storm_track_indices = list(range(MEMBER_COUNT - 2))  # 0..22 uploaded during the storm
    with ThreadPoolExecutor(max_workers=RUNNER_COUNT) as pool:
        attempt_futures = [pool.submit(upload_one_attempt, task) for task in attempt_tasks]
        track_futures = [pool.submit(upload_member_track, index) for index in storm_track_indices]
        for future in attempt_futures:
            future.result()
        storm_tracks = [future.result() for future in track_futures]
    assert len(storm_tracks) == len(storm_track_indices)
    assert len({body["segment_id"] for body in storm_tracks}) == len(storm_track_indices)

    # Wait for the background verifier to settle every run as VALID.
    def settle(runner: dict[str, Any]) -> None:
        result = poll_result(
            http,
            runner["run_id"],
            runner["token"],
            lambda body: body["result_ready_at"] is not None,
            timeout=120.0,
        )
        assert result["outcome"] == "VALID", (runner["index"], result)

    with ThreadPoolExecutor(max_workers=10) as pool:
        list(pool.map(settle, runners))

    # --- Phase 5: force-end race + post-end 72h grace upload -----------------
    preview = http.get(f"{API}/events/{event_id}/end-preview", headers=marshal)
    assert preview.status_code == 200, preview.text
    preview_body = preview.json()
    assert preview_body["can_force_end"] is True, preview_body
    state_version = int(preview_body["state_version"])
    end_payload = {
        "expected_state_version": state_version,
        "mode": "FORCE",
        "confirm_in_review_window_run_ids": [
            row["run_id"] for row in preview_body["in_review_window"]
        ],
    }

    race_runner = runners[RACE_TRACK_INDEX]
    race_result: dict[str, Any] = {}

    def end_event() -> None:
        response = http.post(
            f"{API}/events/{event_id}/end",
            headers=marshal,
            json=end_payload,
        )
        race_result["end_status"] = response.status_code
        race_result["end_body"] = response.text
        if response.status_code == 200:
            race_result["end_json"] = response.json()

    def race_track_upload() -> None:
        response = http.put(
            f"{API}/runs/{race_runner['run_id']}/track",
            headers=bearer(race_runner["token"]),
            json=_track_body(race_runner["segment_key"], RACE_TRACK_INDEX),
        )
        race_result["track_status"] = response.status_code
        race_result["track_body"] = response.text
        if response.status_code == 200:
            race_result["track_json"] = response.json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        end_future = pool.submit(end_event)
        track_future = pool.submit(race_track_upload)
        end_future.result()
        track_future.result()
    assert race_result["end_status"] == 200, race_result
    assert race_result["end_json"]["status"] == "ENDED", race_result
    ended_state_version = int(race_result["end_json"]["state_version"])
    assert race_result["track_status"] == 200, race_result
    assert race_result["track_json"]["track_status"] == "UPLOADED", race_result

    # The final member uploads after ENDED inside the 72 h grace window.
    late_runner = runners[POST_END_TRACK_INDEX]
    late = http.put(
        f"{API}/runs/{late_runner['run_id']}/track",
        headers=bearer(late_runner["token"]),
        json=_track_body(late_runner["segment_key"], POST_END_TRACK_INDEX),
    )
    assert late.status_code == 200, late.text
    assert late.json()["track_status"] == "UPLOADED", late.text
    assert late.json()["missing_segment_keys"] == []

    history_before = http.get(f"{API}/admin/events/{event_id}/history", headers=admin)
    assert history_before.status_code == 200, history_before.text
    history_before_body = history_before.json()
    leaderboard_before = http.get(f"{API}/events/{event_id}/leaderboard", headers=marshal)
    assert leaderboard_before.status_code == 200, leaderboard_before.text
    leaderboard_before_body = leaderboard_before.json()
    board_entries = leaderboard_before_body["entries"]
    assert leaderboard_before_body["locked"] is True
    assert len(board_entries) == RUNNER_COUNT
    assert [row["rank"] for row in board_entries] == list(range(1, RUNNER_COUNT + 1))
    assert sum(row["entry_mode"] == "MEMBER" for row in board_entries) == MEMBER_COUNT
    assert sum(row["entry_mode"] == "LIGHTWEIGHT" for row in board_entries) == LIGHTWEIGHT_COUNT
    for row in board_entries:
        if row["entry_mode"] == "MEMBER":
            assert row["group_name_snapshot"] in ("A组", "B组")
        else:
            assert row["group_name_snapshot"] is None

    # --- Phase 6: 10 concurrent post-event training runs ---------------------
    training_athlete = members[0]
    training_headers = bearer(training_athlete["token"])

    def run_training(index: int) -> None:
        segment_key = f"g27-train-{index:02}:boot-1:0"
        prepared = http.post(
            f"{API}/athlete/training-runs/prepare",
            headers=training_headers,
            json={"event_id": event_id, "client_training_id": f"g27-train-{index:02}"},
        )
        assert prepared.status_code == 200, prepared.text
        prep = prepared.json()
        upload_headers = bearer(prep["training_upload_token"])
        finished = http.post(
            f"{API}/athlete/training-runs/{prep['training_run_id']}/finish",
            headers=upload_headers,
            json=_training_finish_body(segment_key),
        )
        assert finished.status_code == 200, finished.text
        uploaded = http.put(
            f"{API}/athlete/training-runs/{prep['training_run_id']}/track",
            headers=upload_headers,
            json=_track_body(segment_key, 100 + index),
        )
        assert uploaded.status_code == 200, uploaded.text
        assert uploaded.json()["track_status"] == "UPLOADED", uploaded.text

    with ThreadPoolExecutor(max_workers=TRAINING_RUNS) as pool:
        list(pool.map(run_training, range(TRAINING_RUNS)))

    history_after = http.get(f"{API}/admin/events/{event_id}/history", headers=admin)
    assert history_after.status_code == 200, history_after.text
    history_after_body = history_after.json()
    assert history_after_body["leaderboard"] == history_before_body["leaderboard"]
    assert history_after_body["all_runs"] == history_before_body["all_runs"]
    leaderboard_after = http.get(f"{API}/events/{event_id}/leaderboard", headers=marshal)
    assert leaderboard_after.status_code == 200, leaderboard_after.text
    assert leaderboard_after.json() == leaderboard_before_body

    athlete_history = http.get(f"{API}/admin/athletes/{training_athlete['athlete_id']}/history", headers=admin)
    assert athlete_history.status_code == 200, athlete_history.text
    athlete_items = athlete_history.json()["items"]
    assert len(athlete_items) == 1 + TRAINING_RUNS
    assert sum(item.get("kind") == "RACE" for item in athlete_items) == 1
    assert sum(item.get("kind") == "TRAINING" for item in athlete_items) == TRAINING_RUNS

    # --- Phase 7: database zero-corruption checks -----------------------------
    session_factory = create_session_factory(live_server.engine)
    with session_factory() as db:
        assert db.scalar(text("PRAGMA integrity_check")) == "ok"
        event_row = db.get(Event, event_id)
        assert event_row is not None and event_row.status == "ENDED"
        assert event_row.state_version == ended_state_version
        runs = list(db.scalars(select(Run).where(Run.event_id == event_id)))
        assert len(runs) == RUNNER_COUNT
        assert sum(run.entry_mode == "MEMBER" for run in runs) == MEMBER_COUNT
        assert sum(run.entry_mode == "LIGHTWEIGHT" for run in runs) == LIGHTWEIGHT_COUNT
        assert all(run.outcome == "VALID" for run in runs)
        member_runs = [run for run in runs if run.entry_mode == "MEMBER"]
        light_runs = [run for run in runs if run.entry_mode == "LIGHTWEIGHT"]
        assert all(run.track_status == "UPLOADED" for run in member_runs)
        assert all(len(run.expected_track_segments or []) == 1 for run in member_runs)
        assert all(run.track_status == "NONE" and run.expected_track_segments is None for run in light_runs)
        assert all(run.athlete_id is not None and run.group_name_snapshot in ("A组", "B组") for run in member_runs)
        assert all(run.athlete_id is None and run.group_name_snapshot is None for run in light_runs)
        # Every member's segment key belongs to that same run's device prefix.
        expected_by_run = {r["run_id"]: r["segment_key"] for r in runners}
        race_tracks = list(
            db.scalars(
                select(RunTrack).where(
                    RunTrack.owner_type == "RACE", RunTrack.event_id == event_id
                )
            )
        )
        assert len(race_tracks) == MEMBER_COUNT
        assert len({track.segment_key for track in race_tracks}) == MEMBER_COUNT
        for track in race_tracks:
            assert track.run_id in expected_by_run
            assert track.segment_key == expected_by_run[track.run_id]
            assert track.training_run_id is None
            assert track.point_count == TRACK_POINTS
        assert (
            db.scalar(
                select(func.count(PunchAttempt.id)).where(
                    PunchAttempt.run_id.in_([run.id for run in runs])
                )
            )
            == RUNNER_COUNT * CONTROLS
        )
        trainings = list(db.scalars(select(TrainingRun).where(TrainingRun.event_id == event_id)))
        assert len(trainings) == TRAINING_RUNS
        assert len({training.client_training_id for training in trainings}) == TRAINING_RUNS
        training_tracks = list(
            db.scalars(select(RunTrack).where(RunTrack.owner_type == "TRAINING"))
        )
        assert len(training_tracks) == TRAINING_RUNS
        for track in training_tracks:
            assert track.training_run_id is not None
            assert track.run_id is None
            assert track.event_id is None
            assert track.point_count == TRACK_POINTS
        assert len({track.segment_key for track in training_tracks}) == TRAINING_RUNS

    elapsed_s = round(time.perf_counter() - started, 2)
    report = {
        "gate": "G27",
        "status": "passed",
        "runners": RUNNER_COUNT,
        "member_runs": MEMBER_COUNT,
        "lightweight_runs": LIGHTWEIGHT_COUNT,
        "attempt_uploads": RUNNER_COUNT * CONTROLS,
        "race_track_segments": MEMBER_COUNT,
        "post_end_late_track_upload": True,
        "force_end_race_with_track_upload": True,
        "training_runs": TRAINING_RUNS,
        "training_track_segments": TRAINING_RUNS,
        "state_version": ended_state_version,
        "elapsed_s": elapsed_s,
        "thresholds": {"runners_expected": RUNNER_COUNT, "corruptions_max": 0},
        "threshold_results": {"runners_expected": True, "corruptions_max": True},
    }
    _emit_metrics(report)
    with capsys.disabled():
        print("\n[G27] " + json.dumps(report, ensure_ascii=False))

    assert elapsed_s < 300, report
