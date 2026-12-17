from app.api.admin_auth import issue_admin_token
from app.models import Event, PunchAttempt, Run

NOW = 1_800_000_000_000


def test_telemetry_empty_and_request_boundaries(client, db_session, test_settings):
    event = Event(name="Empty", admin_pin_hash="unused")
    db_session.add(event)
    db_session.commit()
    base = f"/api/v1/admin/events/{event.id}/telemetry"
    headers = {"Authorization": f"Bearer {issue_admin_token(test_settings)[0]}"}

    for endpoint in ("feed", "summary"):
        assert client.get(f"{base}/{endpoint}").status_code == 401
    assert client.get(f"{base}/feed", headers=headers).json() == {"entries": [], "next_cursor": None}
    assert client.get(f"{base}/summary", headers=headers).json() == {
        "active_runners": 0, "total_runners": 0, "finished_runners": 0, "finish_rate": 0,
        "fastest_pace_sec_per_km": None, "leader_bib": None,
        "recent_10m_delta": {"punches": 0, "finishes": 0}, "pending_appeals_count": 0,
    }
    for cursor in ("bad", "2.10.1.1", f"{event.id}.{2**63}.1.1"):
        response = client.get(f"{base}/feed", params={"cursor": cursor}, headers=headers)
        assert response.status_code == 400
        assert response.json()["code"] == "INVALID_TELEMETRY_CURSOR"
    for limit in (0, 101):
        assert client.get(f"{base}/feed", params={"limit": limit}, headers=headers).status_code == 422
    missing = client.get("/api/v1/admin/events/999/telemetry/summary", headers=headers)
    assert missing.status_code == 404
    assert missing.json()["code"] == "EVENT_NOT_FOUND"


def test_telemetry_merges_ties_and_aggregates_correctly(client, db_session, test_settings, monkeypatch):
    monkeypatch.setattr("app.api.admin_telemetry.utc_now_ms", lambda: NOW)
    event = Event(name="Telemetry", admin_pin_hash="unused", total_distance_m=2000)
    other = Event(name="Other", admin_pin_hash="unused")
    db_session.add_all([event, other])
    db_session.flush()

    def runner(bib, **fields):
        run = Run(event_id=event.id, bib=bib, player_name=f"Runner {bib}", token_hash="unused",
                  join_request_id=bib, device_id=bib, **fields)
        db_session.add(run)
        return run

    runner("A", phase="RUNNING")
    runner("B", phase="SUBMITTED", finish_type="FINISHED", finish_received_at=NOW - 600_000,
           outcome="VALID", result_ready_at=NOW - 600_000, appeal_state="APPEALED",
           clock_review_state="APPROVED", approved_duration_ms=600_000, duration_ms=900_000)
    runner("C", phase="CLOSED", finish_type="FINISHED", finish_received_at=NOW - 600_001,
           outcome="VALID", duration_ms=100, clock_review_state="REJECTED")
    runner("D", phase="CLOSED", registration_cancelled_at=NOW)
    uploaded = runner("E", phase="CLOSED", finish_type="ABANDONED", finish_received_at=NOW,
                      started_boot_id="boot", started_elapsed_ms=1000,
                      server_started_at=NOW - 601_000)
    runner("F", phase="RUNNING").event_id = other.id
    db_session.flush()
    for seq, elapsed in enumerate((2000, 1999, 601001, 602001), start=1):
        db_session.add(PunchAttempt(
            run_id=uploaded.id, seq=seq, attempt_seq=seq, client_attempt_id=str(seq),
            captured_at_device=1, captured_boot_id="boot", captured_elapsed_ms=elapsed,
            photo_path="unused", content_sha256="unused",
        ))
    db_session.commit()
    base = f"/api/v1/admin/events/{event.id}/telemetry"
    headers = {"Authorization": f"Bearer {issue_admin_token(test_settings)[0]}"}
    summary = client.get(f"{base}/summary", headers=headers).json()
    assert summary == {
        "active_runners": 1, "total_runners": 4, "finished_runners": 2, "finish_rate": 0.5,
        "fastest_pace_sec_per_km": 300, "leader_bib": "B",
        "recent_10m_delta": {"punches": 2, "finishes": 1}, "pending_appeals_count": 1,
    }

    params = {"limit": 1}
    entries = []
    for _ in range(7):
        page = client.get(f"{base}/feed", params=params, headers=headers).json()
        entries.extend(page["entries"])
        params["cursor"] = page["next_cursor"]
    assert params["cursor"] is None
    assert len({entry["id"] for entry in entries}) == 7
    assert [entry["kind"] for entry in entries] == [
        "punch", "appeal", "finish", "punch", "finish", "punch", "punch",
    ]
    assert entries[1]["status"] == "pending_review"
    assert entries[1]["occurred_at"] is None
    assert entries[3]["checkpoint_seq"] == 1
    assert entries[3]["elapsed_ms"] == 1000


def test_unconfirmed_punch_times_sort_last_and_stay_out_of_recent_counts(
    client, db_session, test_settings, monkeypatch,
):
    monkeypatch.setattr("app.api.admin_telemetry.utc_now_ms", lambda: NOW)
    event = Event(name="Punch timing", admin_pin_hash="unused")
    db_session.add(event)
    db_session.flush()
    cases = [
        # Online start, offline start backfilled on finish, reboot, after receipt, before start.
        ("online", NOW - 180_000, "boot", 121_000),
        ("offline", NOW - 30_000, "boot", 1_201_000),
        ("reboot", NOW - 180_000, "new-boot", 121_000),
        ("after", NOW - 180_000, "boot", 151_001),
        ("before", NOW - 180_000, "boot", 999),
    ]
    for bib, server_start, boot, captured_elapsed in cases:
        run = Run(
            event_id=event.id, bib=bib, player_name=bib, token_hash="unused",
            join_request_id=bib, device_id=bib, phase="CLOSED", finish_type="ABANDONED",
            started_boot_id="boot", started_elapsed_ms=1000,
            server_started_at=server_start, finish_received_at=NOW - 30_000,
        )
        db_session.add(run)
        db_session.flush()
        db_session.add(PunchAttempt(
            run_id=run.id, seq=1, attempt_seq=1, client_attempt_id="p1",
            captured_at_device=NOW - 60_000, captured_boot_id=boot,
            captured_elapsed_ms=captured_elapsed, photo_path="unused", content_sha256="unused",
        ))
    db_session.commit()

    base = f"/api/v1/admin/events/{event.id}/telemetry"
    headers = {"Authorization": f"Bearer {issue_admin_token(test_settings)[0]}"}
    page = client.get(f"{base}/feed", params={"limit": 2}, headers=headers).json()
    entries = page["entries"]
    assert page["next_cursor"].split(".")[1] == "0"
    for _ in range(2):
        page = client.get(
            f"{base}/feed", params={"limit": 2, "cursor": page["next_cursor"]}, headers=headers,
        ).json()
        entries.extend(page["entries"])
    assert page["next_cursor"] is None
    assert [(entry["bib"], entry["occurred_at"], entry["elapsed_ms"]) for entry in entries] == [
        ("online", NOW - 60_000, 120_000),
        ("before", None, None),
        ("after", None, 150_001),
        ("reboot", None, None),
        ("offline", None, 1_200_000),
    ]
    summary = client.get(f"{base}/summary", headers=headers).json()
    assert summary["recent_10m_delta"] == {"punches": 1, "finishes": 0}
