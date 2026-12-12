"""M5-1 API end-to-end: create → render → publish → join → receipts → resume upload →
on-demand OCR → appeal → arbitration → clock review → end → leaderboard → history.

Runs over real HTTP against an isolated live uvicorn server. When AMAP_WEB_SERVICE_KEY
is present the render fetches a real AMap basemap; otherwise the synthetic basemap seam
keeps the flow runnable offline (the executed path is printed for the report).
"""

from __future__ import annotations

import hashlib

import pytest

from app.db import create_session_factory
from app.models import Run
from tests.heavy.helpers import (
    API,
    ARTIFACT_NAMES,
    PDF_MAGIC,
    PNG_MAGIC,
    admin_login,
    bearer,
    code_card_png,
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


def test_full_race_lifecycle(http, live_server, heavy_engine, monkeypatch, capsys):
    # --- web admin login -----------------------------------------------------
    assert http.post(f"{API}/admin/login", json={"password": "wrong"}).status_code == 401
    admin = admin_login(http)

    # --- create event and save the course ------------------------------------
    event_id = create_event(http, admin, name="M5 重型端到端赛")

    # --- render the full artifact set ----------------------------------------
    basemap_source = "amap" if live_server.settings.amap_web_service_key else "synthetic"
    if basemap_source == "synthetic":
        install_synthetic_render(monkeypatch)
    render = http.post(f"{API}/admin/events/{event_id}/render", headers=admin)
    assert render.status_code == 200, render.text
    render_body = render.json()
    assert set(render_body["artifacts"]) == ARTIFACT_NAMES
    assert all(item["status"] == "READY" for item in render_body["artifacts"].values())
    assert render_body["artifact_revision"] == render_body["course_revision"]

    for name, descriptor in render_body["artifacts"].items():
        download = http.get(descriptor["download_url"], headers=admin)
        assert download.status_code == 200, download.text
        magic = PDF_MAGIC if name.endswith(".pdf") else PNG_MAGIC
        assert download.content.startswith(magic), name
        assert hashlib.sha256(download.content).hexdigest() == descriptor["sha256"]

    # --- publish and fetch the join QR ---------------------------------------
    publish = http.post(f"{API}/admin/events/{event_id}/publish", headers=admin)
    assert publish.status_code == 200, publish.text
    join_code = publish.json()["join_code"]
    assert len(join_code) == 6
    qr = http.get(publish.json()["join_qr_url"], headers=admin)
    assert qr.status_code == 200
    assert qr.content.startswith(PNG_MAGIC)

    by_code = http.get(f"{API}/events/by-code/{join_code.lower()}")
    assert by_code.status_code == 200
    assert by_code.json()["control_count"] == 3

    field = event_admin_headers(http, event_id)

    # --- runner A: GPS-valid, resume upload and duplicate replay -------------
    a_id, a_token = join_run(http, event_id, bib="101")
    assert start_run(http, a_id, a_token).status_code == 200
    receipt = finish_intent(http, a_id, a_token, ["a1", "a2", "a3"])
    assert receipt.status_code == 200
    assert receipt.json()["missing"] == ["a1", "a2", "a3"]

    lng1, lat1 = passing_fix(1)
    first = upload_attempt(http, a_id, a_token, "a1", seq=1, lng=lng1, lat=lat1)
    assert first.status_code == 200, first.text
    assert first.json()["content_sha256"] == hashlib.sha256(photo_bytes("a1")).hexdigest()
    lng3, lat3 = passing_fix(3)
    third = upload_attempt(
        http, a_id, a_token, "a3", seq=3, captured_elapsed_ms=30_000, lng=lng3, lat=lat3
    )
    assert third.status_code == 200
    assert third.json()["missing"] == ["a2"]

    duplicate = upload_attempt(http, a_id, a_token, "a1", seq=1, lng=lng1, lat=lat1)
    assert duplicate.status_code == 200
    assert duplicate.json()["deduplicated"] is True

    lng2, lat2 = passing_fix(2)
    last = upload_attempt(
        http, a_id, a_token, "a2", seq=2, captured_elapsed_ms=15_000, lng=lng2, lat=lat2
    )
    assert last.status_code == 200
    assert last.json()["upload_state"] == "VERIFYING"
    result_a = poll_result(http, a_id, a_token, lambda body: body["result_ready_at"] is not None)
    assert result_a["outcome"] == "VALID"
    assert result_a["duration_ms"] == 60_000
    assert result_a["uploaded_count"] == 3
    confirmed_a = http.post(f"{API}/runs/{a_id}/confirm", headers=bearer(a_token))
    assert confirmed_a.status_code == 200
    assert confirmed_a.json()["phase"] == "CLOSED"

    # --- runner B: GPS drift rescued by real on-demand OCR --------------------
    b_id, b_token = join_run(http, event_id, bib="102")
    assert start_run(http, b_id, b_token).status_code == 200
    assert finish_intent(http, b_id, b_token, ["b1", "b2", "b3"]).status_code == 200
    assert upload_attempt(http, b_id, b_token, "b1", seq=1, lng=lng1, lat=lat1).status_code == 200
    ocr_upload = upload_attempt(
        http, b_id, b_token, "b2", seq=2, captured_elapsed_ms=15_000,
        content=code_card_png("3K"),
    )
    assert ocr_upload.status_code == 200, ocr_upload.text
    assert upload_attempt(
        http, b_id, b_token, "b3", seq=3, captured_elapsed_ms=30_000, lng=lng3, lat=lat3
    ).status_code == 200
    result_b = poll_result(http, b_id, b_token, lambda body: body["result_ready_at"] is not None)
    assert result_b["outcome"] == "VALID"
    second_control = result_b["controls"][1]
    assert second_control["passed"] is True
    assert second_control["adopted_attempt"]["ocr_status"] == "DONE"
    assert second_control["status_text"] == "OCR 识别通过"
    assert http.post(f"{API}/runs/{b_id}/confirm", headers=bearer(b_token)).status_code == 200

    # --- runner C: invalid → appeal → arbitration → clock approval ------------
    # The cross-boot finish keeps clock_anomaly set, so an accepted appeal enters
    # pending clock review instead of closing immediately (domain/state.py).
    c_id, c_token = join_run(http, event_id, bib="103")
    assert start_run(http, c_id, c_token).status_code == 200
    assert finish_intent(
        http, c_id, c_token, ["c1", "c2", "c3"], finish={"finished_boot_id": "boot-2"}
    ).status_code == 200
    assert upload_attempt(http, c_id, c_token, "c1", seq=1, lng=lng1, lat=lat1).status_code == 200
    assert upload_attempt(
        http, c_id, c_token, "c2", seq=2, captured_elapsed_ms=15_000,
        content=code_card_png("T4"),
    ).status_code == 200
    assert upload_attempt(
        http, c_id, c_token, "c3", seq=3, captured_elapsed_ms=30_000, lng=lng3, lat=lat3
    ).status_code == 200
    result_c = poll_result(http, c_id, c_token, lambda body: body["result_ready_at"] is not None)
    assert result_c["outcome"] == "INVALID"

    appeal = http.post(
        f"{API}/runs/{c_id}/appeal", headers=bearer(c_token), json={"reason": "符号误识，请复核"}
    )
    assert appeal.status_code == 200
    appeals = http.get(f"{API}/events/{event_id}/appeals", headers=field)
    assert c_id in [item["run_id"] for item in appeals.json()["items"]]
    resolve = http.post(
        f"{API}/runs/{c_id}/appeal/resolve",
        headers=field,
        json={"decision": "ACCEPT", "note": "人工复核通过"},
    )
    assert resolve.status_code == 200
    assert resolve.json()["clock_review_state"] == "PENDING"

    blocked = http.post(f"{API}/runs/{c_id}/confirm", headers=bearer(c_token))
    assert blocked.status_code == 409
    assert blocked.json()["code"] == "CLOCK_REVIEW_PENDING"
    approval = http.post(
        f"{API}/runs/{c_id}/clock-review",
        headers=field,
        json={"decision": "APPROVED", "approved_duration_ms": 70_000},
    )
    assert approval.status_code == 200
    assert approval.json()["approved_duration_ms"] == 70_000
    assert approval.json()["phase"] == "CLOSED"
    assert approval.json()["appeal_state"] == "ACCEPTED"

    # --- runner D: cross-boot clock anomaly → final rejection -----------------
    d_id, d_token = join_run(http, event_id, bib="104")
    assert start_run(http, d_id, d_token).status_code == 200
    assert finish_intent(
        http, d_id, d_token, ["d1", "d2", "d3"], finish={"finished_boot_id": "boot-2"}
    ).status_code == 200
    for seq, attempt in enumerate(("d1", "d2", "d3"), start=1):
        lng, lat = passing_fix(seq)
        assert upload_attempt(
            http, d_id, d_token, attempt, seq=seq, captured_elapsed_ms=seq * 10_000,
            lng=lng, lat=lat,
        ).status_code == 200
    result_d = poll_result(http, d_id, d_token, lambda body: body["result_ready_at"] is not None)
    assert result_d["outcome"] == "VALID"
    assert result_d["clock_review_state"] == "PENDING"
    reviews = http.get(f"{API}/events/{event_id}/clock-reviews", headers=field)
    assert d_id in [item["run_id"] for item in reviews.json()["items"]]
    rejection = http.post(
        f"{API}/runs/{d_id}/clock-review",
        headers=field,
        json={
            "decision": "REJECTED",
            "clock_review_note": "跨开机周期无法核实",
            "reviewed_by": "marshal",
        },
    )
    assert rejection.status_code == 200
    assert (rejection.json()["outcome"], rejection.json()["phase"]) == ("INVALID", "CLOSED")

    # --- runner E: registered but never started -------------------------------
    e_id, _e_token = join_run(http, event_id, bib="105")

    # --- monitor, end preview, blocked normal end, force end ------------------
    monitor = http.get(f"{API}/events/{event_id}/monitor", headers=field)
    assert monitor.status_code == 200
    assert monitor.json()["counts"]["registered"] == 5

    preview = http.get(f"{API}/events/{event_id}/end-preview", headers=field).json()
    assert [item["run_id"] for item in preview["not_finished"]] == [e_id]
    assert preview["can_normal_end"] is False
    version = preview["state_version"]

    normal = http.post(
        f"{API}/events/{event_id}/end", headers=field, json={"expected_state_version": version}
    )
    assert normal.status_code == 409
    assert normal.json()["code"] == "NORMAL_END_BLOCKED"

    force = http.post(
        f"{API}/events/{event_id}/end",
        headers=field,
        json={
            "mode": "FORCE",
            "expected_state_version": version,
            "confirm_dnf_run_ids": [e_id],
        },
    )
    assert force.status_code == 200, force.text
    assert force.json()["status"] == "ENDED"
    assert force.json()["dnf_count"] == 1

    # --- leaderboard and web history ------------------------------------------
    board = http.get(f"{API}/events/{event_id}/leaderboard", headers=field).json()
    assert board["locked"] is True
    entries = {row["run_id"]: row for row in board["entries"]}
    assert set(entries) == {a_id, b_id, c_id}
    assert entries[a_id]["rank"] == entries[b_id]["rank"] == 1
    assert entries[a_id]["tied"] and entries[b_id]["tied"]
    assert entries[c_id]["rank"] == 3
    assert entries[c_id]["effective_duration_ms"] == 70_000

    history = http.get(f"{API}/admin/events/{event_id}/history", headers=admin)
    assert history.status_code == 200
    history_body = history.json()
    assert history_body["registered_count"] == 5
    assert history_body["finished_count"] == 4
    assert history_body["valid_count"] == 3

    # --- writes stop after the event ended ------------------------------------
    late_join = http.post(
        f"{API}/events/{event_id}/runs",
        json={
            "player_name": "Late",
            "bib": "106",
            "device_id": "device-late",
            "join_request_id": "join-late",
        },
    )
    assert late_join.status_code == 410
    assert late_join.json()["code"] == "EVENT_ENDED"
    late_upload = upload_attempt(http, a_id, a_token, "a1", seq=1, lng=lng1, lat=lat1)
    assert late_upload.status_code == 410

    session = create_session_factory(heavy_engine)()
    try:
        stored = session.get(Run, e_id)
        assert stored.outcome == "DNF"
    finally:
        session.close()

    with capsys.disabled():
        print(f"\n[e2e] basemap source: {basemap_source}; full lifecycle passed")
