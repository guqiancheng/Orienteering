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
        "verified_runners": 0, "valid_runners": 0,
        "fastest_pace_sec_per_km": None, "leader_bib": None,
        "recent_10m_finishes": 0, "pending_appeals_count": 0,
        "pending_appeals": [], "pending_clock_reviews_count": 0,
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
    appeal = runner("B", phase="SUBMITTED", finish_type="FINISHED", finish_received_at=NOW - 600_000,
           outcome="VALID", upload_state="READY", result_ready_at=NOW - 600_000, appeal_state="APPEALED",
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
        "verified_runners": 1, "valid_runners": 1,
        "fastest_pace_sec_per_km": 300, "leader_bib": "B",
        "recent_10m_finishes": 1, "pending_appeals_count": 1,
        "pending_appeals": [{"run_id": appeal.id, "bib": "B", "player_name": "Runner B"}],
        "pending_clock_reviews_count": 0,
    }

    first = client.get(f"{base}/feed", params={"limit": 1}, headers=headers).json()
    second = client.get(f"{base}/feed", params={"limit": 1, "cursor": first["next_cursor"]}, headers=headers).json()
    assert second["next_cursor"] is None
    entries = first["entries"] + second["entries"]
    assert [entry["bib"] for entry in entries] == ["B", "C"]
    assert all(entry["kind"] == "finish" and entry["occurred_at"] is not None for entry in entries)
    assert entries[0]["elapsed_ms"] == 600_000


def test_pending_appeals_survive_busy_feed_until_resolved(client, db_session, test_settings, monkeypatch):
    monkeypatch.setattr("app.api.admin_telemetry.utc_now_ms", lambda: NOW)
    event = Event(name="Busy", admin_pin_hash="unused")
    other = Event(name="Other", admin_pin_hash="unused")
    db_session.add_all([event, other])
    db_session.flush()
    runs = []
    for index in range(12):
        run = Run(event_id=event.id, bib=str(index), player_name=str(index), token_hash="unused",
                  join_request_id=str(index), device_id=str(index), phase="CLOSED",
                  finish_type="FINISHED", finish_received_at=NOW if index > 1 else NOW - 900_000,
                  appeal_state="APPEALED" if index < 2 else "NONE",
                  clock_review_state="PENDING" if index == 2 else "NONE")
        db_session.add(run)
        runs.append(run)
    db_session.flush()
    db_session.add(Run(event_id=other.id, bib="other", player_name="other", token_hash="unused",
                       join_request_id="other", device_id="other", appeal_state="APPEALED"))
    db_session.commit()
    headers = {"Authorization": f"Bearer {issue_admin_token(test_settings)[0]}"}
    base = f"/api/v1/admin/events/{event.id}/telemetry"
    feed = client.get(f"{base}/feed", params={"limit": 8}, headers=headers).json()
    assert [entry["bib"] for entry in feed["entries"]] == [str(i) for i in range(11, 3, -1)]
    summary = client.get(f"{base}/summary", headers=headers).json()
    assert [entry["bib"] for entry in summary["pending_appeals"]] == ["0", "1"]
    assert summary["pending_appeals_count"] == 2
    assert summary["pending_clock_reviews_count"] == 1
    assert summary["recent_10m_finishes"] == 10
    runs[0].appeal_state = "CONFIRMED"
    db_session.commit()
    summary = client.get(f"{base}/summary", headers=headers).json()
    assert [entry["bib"] for entry in summary["pending_appeals"]] == ["1"]
    assert summary["pending_appeals_count"] == 1
