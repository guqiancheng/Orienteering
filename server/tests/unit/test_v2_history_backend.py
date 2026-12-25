"""V2-HISTORY-BACKEND R1 coverage: G19 / G22 / G25 / G26 / G30.

- G19: ``verification.recover(min_age_seconds=...)`` cleans orphans while
  keeping punch photos, base images, artifacts and tracks.
- G30: shared ``MapLibraryAsset`` files survive both purge-media and recovery.
- G22: CSV export carries a UTF-8 BOM and neutralises formula cells.
- G25: history aggregates ``control_stats`` / ``leg_stats`` strictly from
  ``result_detail`` across LEGACY and RETAKE_V2 shapes.
- G26: the on-demand poster is a valid 1080px PNG with Chinese and mode-badge
  pixels, bounded pixels, and no files written under ``media/``.
"""

from __future__ import annotations

import csv
import hashlib
import io
import os
import time

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy.orm import Session

from app.api.admin_auth import issue_admin_token
from app.api.admin_events import _hash_admin_pin
from app.api.media import issue_event_admin_token
from app.db import utc_now_ms
from app.models import (
    Athlete,
    BaseImage,
    Checkpoint,
    Event,
    MapLibraryAsset,
    PunchAttempt,
    Run,
    RunTrack,
)
from app.services import poster as poster_module
from app.services.poster import PosterRow, render_event_poster
from app.services.storage import (
    LocalDiskStorage,
    attempt_photo_object_key,
    base_image_object_key,
)
from app.services.verification import BackgroundVerifier

API = "/api/v1"


@pytest.fixture
def app_client(test_settings, db_engine):
    from app.main import create_app

    with TestClient(create_app(test_settings)) as client:
        yield client


@pytest.fixture(autouse=True)
def pause_verifier(monkeypatch):
    monkeypatch.setattr("app.main.player.start_background_verifier", lambda settings: None)
    monkeypatch.setattr("app.main.player.run_startup_recovery", lambda: None)


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def web_headers(settings) -> dict[str, str]:
    return bearer(issue_admin_token(settings)[0])


def new_event(db: Session, *, status: str = "ENDED", name: str = "单元测试赛事") -> Event:
    event = Event(name=name, status=status, admin_pin_hash=_hash_admin_pin("0246"))
    db.add(event)
    db.flush()
    return event


def add_checkpoint(
    db: Session,
    event: Event,
    kind: str,
    seq: int,
    *,
    code: str | None = None,
    lng: float | None = None,
    lat: float | None = None,
) -> Checkpoint:
    checkpoint = Checkpoint(
        event_id=event.id,
        kind=kind,
        seq=seq,
        code=code,
        lng_gcj02=lng,
        lat_gcj02=lat,
    )
    db.add(checkpoint)
    return checkpoint


def new_run(db: Session, event: Event, bib: str, **options) -> Run:
    player_name = options.pop("player_name", f"Runner {bib}")
    run = Run(
        event_id=event.id,
        bib=bib,
        player_name=player_name,
        device_id=f"device-{event.id}-{bib}",
        join_request_id=f"join-{event.id}-{bib}",
        token_hash="token-hash",
        **options,
    )
    db.add(run)
    db.flush()
    return run


def new_attempt(db: Session, run: Run, client_attempt_id: str, seq: int, **options) -> PunchAttempt:
    attempt = PunchAttempt(
        run_id=run.id,
        client_attempt_id=client_attempt_id,
        seq=seq,
        attempt_seq=options.pop("attempt_seq", seq),
        captured_at_device=1,
        captured_boot_id="boot-1",
        captured_elapsed_ms=options.pop("captured_elapsed_ms", 1),
        photo_path=options.pop("photo_path", "media/test-attempt.jpg"),
        content_sha256="f" * 64,
        **options,
    )
    db.add(attempt)
    db.flush()
    return attempt


def put_base_image(db: Session, storage: LocalDiskStorage, event: Event) -> tuple[str, bytes]:
    payload = f"base-image-{event.id}".encode()
    sha = hashlib.sha256(payload).hexdigest()
    key = base_image_object_key(event.id, sha, "image/png")
    storage.put_bytes_atomic(key, payload)
    db.add(
        BaseImage(
            event_id=event.id,
            storage_key=key,
            original_filename="base.png",
            mime_type="image/png",
            render_mode="BASE_MAP",
            size_bytes=len(payload),
            content_sha256=sha,
            width_px=16,
            height_px=16,
            exif_orientation=1,
            created_at=utc_now_ms(),
        )
    )
    return key, payload


def put_map_library_asset(
    db: Session, storage: LocalDiskStorage, name: str
) -> tuple[str, bytes]:
    payload = f"library-{name}".encode()
    key = f"media/map-library/{hashlib.sha256(payload).hexdigest()[:32]}.png"
    storage.put_bytes_atomic(key, payload)
    db.add(
        MapLibraryAsset(
            name=name,
            storage_key=key,
            original_filename="library.png",
            mime_type="image/png",
            render_mode="BASE_MAP",
            size_bytes=len(payload),
            content_sha256=hashlib.sha256(payload).hexdigest(),
            width_px=16,
            height_px=16,
            exif_orientation=1,
            created_at=utc_now_ms(),
        )
    )
    return key, payload


def _attempt_summary(seed: int, *, boot: str, elapsed: int) -> dict[str, object]:
    return {
        "attempt_id": seed,
        "client_attempt_id": f"a-{seed}",
        "seq": 1,
        "attempt_seq": seed,
        "captured_at_device": 1,
        "captured_boot_id": boot,
        "captured_elapsed_ms": elapsed,
        "distance_m": None,
        "gps_pass": True,
        "ocr_status": "SKIPPED_GPS_PASS",
        "ocr_code": None,
        "ocr_pass": False,
        "photo_url": f"/api/v1/runs/1/attempts/{seed}/photo",
    }


# ---------------------------------------------------------------------------
# G19 + G30: startup recovery with time injection and protected pictures
# ---------------------------------------------------------------------------


def test_recover_time_injection_cleans_orphans_and_protects_pictures(
    db_engine, db_session: Session, test_settings
) -> None:
    storage = LocalDiskStorage(test_settings.data_dir)
    event = new_event(db_session)
    run = new_run(db_session, event, "1")

    photo_key = attempt_photo_object_key(event.id, run.id, "att-1")
    storage.put_bytes_atomic(photo_key, b"punch-photo")
    photo_attempt = new_attempt(
        db_session, run, "att-1", 1, photo_path=photo_key, gps_pass=True, ocr_status="SKIPPED_GPS_PASS"
    )
    base_key, base_payload = put_base_image(db_session, storage, event)
    library_key, library_payload = put_map_library_asset(db_session, storage, "素材保护")

    artifact_key = f"artifacts/events/{event.id}/rev-1/render-1/map_player.png"
    storage.put_bytes_atomic(artifact_key, b"artifact-bytes")
    track = RunTrack(
        owner_type="RACE",
        run_id=run.id,
        event_id=event.id,
        segment_key="device-1:1:0",
        segment_seq=1,
        start_boot_id="boot-1",
        start_elapsed_ms=0,
        content_sha256="c" * 64,
        point_count=2,
        cleaned_point_count=2,
        total_distance_m=15.0,
        points_blob=b"compressed-points",
        uploaded_at=utc_now_ms(),
    )
    db_session.add(track)

    orphan_key = f"media/events/{event.id}/runs/{run.id}/attempts/orphan.png"
    storage.put_bytes_atomic(orphan_key, b"orphan")
    stale_temp = storage.write_temp_bytes(b"stale-temp", prefix="crash")
    old = time.time() - 3600
    os.utime(stale_temp.temp_path, (old, old))
    db_session.commit()

    verifier = BackgroundVerifier(test_settings)
    try:
        # Default 60s grace keeps the fresh orphan but still removes stale temps.
        verifier.recover()
        assert storage.exists(orphan_key)
        assert not stale_temp.temp_path.exists()

        # Injected zero threshold removes the fresh orphan immediately.
        verifier.recover(min_age_seconds=0)
        assert not storage.exists(orphan_key)
    finally:
        verifier._engine.dispose()

    assert storage.exists(photo_key)
    assert storage.exists(base_key)
    assert storage.read_bytes(base_key) == base_payload
    assert storage.exists(library_key)
    assert storage.read_bytes(library_key) == library_payload
    assert storage.exists(artifact_key)
    db_session.expire_all()
    assert db_session.get(PunchAttempt, photo_attempt.id) is not None
    assert db_session.get(RunTrack, track.id) is not None


# ---------------------------------------------------------------------------
# purge-media: ENDED only, exact scope, idempotent, G30 protection
# ---------------------------------------------------------------------------


def test_purge_media_ended_only_scoped_idempotent_and_protects_library(
    app_client, db_session: Session, test_settings
) -> None:
    storage = LocalDiskStorage(test_settings.data_dir)
    ended = new_event(db_session, name="已结束赛事")
    other = new_event(db_session, name="另一场赛事")
    published = new_event(db_session, status="PUBLISHED", name="进行中赛事")

    run = new_run(db_session, ended, "1")
    first_key = attempt_photo_object_key(ended.id, run.id, "att-1")
    second_key = attempt_photo_object_key(ended.id, run.id, "att-2")
    storage.put_bytes_atomic(first_key, b"first-photo")
    storage.put_bytes_atomic(second_key, b"second-photo")
    first = new_attempt(
        db_session,
        run,
        "att-1",
        1,
        photo_path=first_key,
        lng_wgs84=120.1,
        lat_wgs84=30.1,
        lng_gcj02=120.2,
        lat_gcj02=30.2,
        accuracy_m=8.5,
        gps_fix_age_ms=120,
        gps_provider="gps",
    )
    second = new_attempt(db_session, run, "att-2", 2, photo_path=second_key)

    other_run = new_run(db_session, other, "1")
    other_key = attempt_photo_object_key(other.id, other_run.id, "other-1")
    storage.put_bytes_atomic(other_key, b"other-photo")
    other_attempt = new_attempt(
        db_session,
        other_run,
        "other-1",
        1,
        photo_path=other_key,
        lng_wgs84=100.0,
        lat_wgs84=20.0,
    )

    base_key, base_payload = put_base_image(db_session, storage, ended)
    library_key, library_payload = put_map_library_asset(db_session, storage, "地图素材")
    artifact_key = f"artifacts/events/{ended.id}/rev-1/render-1/map_player.png"
    storage.put_bytes_atomic(artifact_key, b"artifact")
    track = RunTrack(
        owner_type="RACE",
        run_id=run.id,
        event_id=ended.id,
        segment_key="device-1:1:0",
        segment_seq=1,
        start_boot_id="boot-1",
        start_elapsed_ms=0,
        content_sha256="d" * 64,
        point_count=1,
        cleaned_point_count=1,
        total_distance_m=1.0,
        points_blob=b"points",
        uploaded_at=utc_now_ms(),
    )
    db_session.add(track)
    db_session.commit()

    web = web_headers(test_settings)
    purge_url = f"{API}/admin/events/{ended.id}/purge-media"
    assert app_client.post(purge_url).status_code == 401
    event_admin_headers = bearer(issue_event_admin_token(test_settings, ended.id)[0])
    assert app_client.post(purge_url, headers=event_admin_headers).status_code == 403

    published_response = app_client.post(
        f"{API}/admin/events/{published.id}/purge-media", headers=web
    )
    assert published_response.status_code == 409
    assert published_response.json()["code"] == "EVENT_NOT_ENDED"
    assert app_client.post(f"{API}/admin/events/999999/purge-media", headers=web).status_code == 404

    response = app_client.post(purge_url, headers=web)
    assert response.status_code == 200
    body = response.json()
    assert (body["event_id"], body["purged_photo_count"], body["cleared_location_count"]) == (
        ended.id,
        2,
        1,
    )
    assert body["photo_purged_at"] > 0

    db_session.expire_all()
    event_row = db_session.get(Event, ended.id)
    assert event_row is not None and event_row.photo_purged_at == body["photo_purged_at"]
    stored_first = db_session.get(PunchAttempt, first.id)
    assert stored_first is not None
    assert stored_first.photo_path == ""
    assert (
        stored_first.lng_wgs84,
        stored_first.lat_wgs84,
        stored_first.lng_gcj02,
        stored_first.lat_gcj02,
    ) == (None, None, None, None)
    assert (stored_first.accuracy_m, stored_first.gps_fix_age_ms, stored_first.gps_provider) == (
        None,
        None,
        None,
    )
    stored_second = db_session.get(PunchAttempt, second.id)
    assert stored_second is not None and stored_second.photo_path == ""
    stored_other = db_session.get(PunchAttempt, other_attempt.id)
    assert stored_other is not None and stored_other.photo_path == other_key
    assert stored_other.lng_wgs84 == 100.0 and stored_other.lat_wgs84 == 20.0
    assert db_session.get(RunTrack, track.id) is not None

    assert not storage.exists(first_key)
    assert not storage.exists(second_key)
    assert storage.exists(other_key)
    assert storage.exists(base_key)
    assert storage.exists(library_key)
    assert storage.exists(artifact_key)

    # Repeat is idempotent and reports the first purge timestamp with zero counts.
    repeat = app_client.post(purge_url, headers=web)
    assert repeat.status_code == 200
    assert repeat.json() == {
        "event_id": ended.id,
        "photo_purged_at": body["photo_purged_at"],
        "purged_photo_count": 0,
        "cleared_location_count": 0,
    }

    history = app_client.get(f"{API}/admin/events/{ended.id}/history", headers=web).json()
    assert history["photo_purged_at"] == body["photo_purged_at"]

    # Startup recovery must tolerate emptied photo paths and keep protected files.
    verifier = BackgroundVerifier(test_settings)
    try:
        verifier.recover(min_age_seconds=0)
    finally:
        verifier._engine.dispose()
    assert storage.exists(base_key)
    assert storage.read_bytes(base_key) == base_payload
    assert storage.exists(library_key)
    assert storage.read_bytes(library_key) == library_payload
    assert storage.exists(other_key)
    assert storage.exists(artifact_key)


def test_purge_media_reports_delete_failure_and_retry_completes(
    app_client, db_session: Session, test_settings, monkeypatch
) -> None:
    storage = LocalDiskStorage(test_settings.data_dir)
    event = new_event(db_session, name="清理失败重试赛")
    run = new_run(db_session, event, "1")
    first_key = attempt_photo_object_key(event.id, run.id, "att-1")
    second_key = attempt_photo_object_key(event.id, run.id, "att-2")
    storage.put_bytes_atomic(first_key, b"first-photo")
    storage.put_bytes_atomic(second_key, b"second-photo")
    first = new_attempt(
        db_session,
        run,
        "att-1",
        1,
        photo_path=first_key,
        lng_wgs84=120.1,
        lat_wgs84=30.1,
    )
    second = new_attempt(db_session, run, "att-2", 2, photo_path=second_key)
    db_session.commit()

    web = web_headers(test_settings)
    purge_url = f"{API}/admin/events/{event.id}/purge-media"
    original_delete = LocalDiskStorage.delete
    failing = {"active": True}

    def flaky_delete(self, key):
        if failing["active"] and key == second_key:
            raise OSError("simulated lock on punch photo")
        return original_delete(self, key)

    monkeypatch.setattr(LocalDiskStorage, "delete", flaky_delete)
    failed = app_client.post(purge_url, headers=web)
    assert failed.status_code == 500
    body = failed.json()
    assert body["code"] == "MEDIA_PURGE_FAILED"
    assert body["details"]["failed_photo_count"] == 1
    assert body["details"]["failed_photo_keys"] == [second_key]

    # No DB state was committed: paths and coordinates stay until the retry confirms deletion.
    db_session.expire_all()
    event_row = db_session.get(Event, event.id)
    assert event_row is not None and event_row.photo_purged_at is None
    stored_first = db_session.get(PunchAttempt, first.id)
    stored_second = db_session.get(PunchAttempt, second.id)
    assert stored_first is not None and stored_first.photo_path == first_key
    assert stored_first.lng_wgs84 == 120.1 and stored_first.lat_wgs84 == 30.1
    assert stored_second is not None and stored_second.photo_path == second_key
    assert storage.exists(second_key)

    failing["active"] = False
    retried = app_client.post(purge_url, headers=web)
    assert retried.status_code == 200
    payload = retried.json()
    assert payload["purged_photo_count"] == 2
    assert payload["cleared_location_count"] == 1
    assert payload["photo_purged_at"] > 0
    db_session.expire_all()
    refreshed = db_session.get(Event, event.id)
    assert refreshed is not None and refreshed.photo_purged_at == payload["photo_purged_at"]
    stored_first = db_session.get(PunchAttempt, first.id)
    stored_second = db_session.get(PunchAttempt, second.id)
    assert stored_first is not None and stored_first.photo_path == ""
    assert stored_second is not None and stored_second.photo_path == ""
    assert stored_first.lng_wgs84 is None and stored_first.lat_wgs84 is None
    assert not storage.exists(first_key)
    assert not storage.exists(second_key)


def test_purge_media_recovers_after_interrupted_delete_before_commit(
    app_client, db_session: Session, test_settings
) -> None:
    storage = LocalDiskStorage(test_settings.data_dir)
    event = new_event(db_session, name="中断恢复赛")
    run = new_run(db_session, event, "1")
    key = attempt_photo_object_key(event.id, run.id, "att-1")
    storage.put_bytes_atomic(key, b"photo")
    attempt = new_attempt(
        db_session,
        run,
        "att-1",
        1,
        photo_path=key,
        lng_gcj02=120.2,
        lat_gcj02=30.2,
    )
    db_session.commit()

    # Simulate a crash after unlinking the file but before the DB commit.
    assert storage.delete(key) is True
    assert not storage.exists(key)

    web = web_headers(test_settings)
    response = app_client.post(f"{API}/admin/events/{event.id}/purge-media", headers=web)
    assert response.status_code == 200
    body = response.json()
    assert body["purged_photo_count"] == 1
    assert body["cleared_location_count"] == 1
    assert body["photo_purged_at"] > 0
    db_session.expire_all()
    stored = db_session.get(PunchAttempt, attempt.id)
    assert stored is not None and stored.photo_path == ""
    assert stored.lng_gcj02 is None and stored.lat_gcj02 is None
    event_row = db_session.get(Event, event.id)
    assert event_row is not None and event_row.photo_purged_at == body["photo_purged_at"]


# ---------------------------------------------------------------------------
# G25: history statistics purely from result_detail
# ---------------------------------------------------------------------------


def test_history_all_runs_control_stats_and_leg_stats(
    app_client, db_session: Session, test_settings
) -> None:
    event = new_event(db_session, name="历史统计赛")
    event.total_distance_m = 300.0
    add_checkpoint(db_session, event, "START", 0, lng=100.0, lat=30.0)
    add_checkpoint(db_session, event, "CONTROL", 1, code="31", lng=100.001, lat=30.0)
    add_checkpoint(db_session, event, "CONTROL", 2, code="32", lng=100.002, lat=30.0)
    add_checkpoint(db_session, event, "FINISH", 3, lng=100.003, lat=30.0)
    athlete = Athlete(
        member_code="M001",
        name="队员甲",
        group_name="A组",
        pin_hash="hash",
        token_version=1,
        is_active=True,
    )
    db_session.add(athlete)
    db_session.flush()

    # RETAKE_V2: control 1 first attempt failed, adopted retake passed later.
    member_run = new_run(
        db_session,
        event,
        "1",
        player_name="队员甲",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        appeal_state="AUTO_LOCKED",
        upload_state="READY",
        clock_review_state="NONE",
        clock_anomaly=False,
        duration_ms=38000,
        result_ready_at=999,
        started_boot_id="boot-1",
        started_elapsed_ms=2000,
        finished_boot_id="boot-1",
        finished_elapsed_ms=40000,
        expected_attempt_ids=["a-1", "a-2"],
        entry_mode="MEMBER",
        athlete_id=athlete.id,
        group_name_snapshot="A组",
        result_detail={
            "finish_type": "FINISHED",
            "expected_count": 2,
            "uploaded_count": 2,
            "controls": [
                {
                    "seq": 1,
                    "expected_code": "31",
                    "passed": True,
                    "failure_reason": None,
                    "first_attempt": _attempt_summary(1, boot="boot-1", elapsed=9000),
                    "adopted_attempt": _attempt_summary(2, boot="boot-1", elapsed=12000),
                },
                {
                    "seq": 2,
                    "expected_code": "32",
                    "passed": True,
                    "failure_reason": None,
                    "adopted_attempt": _attempt_summary(3, boot="boot-1", elapsed=27000),
                },
            ],
        },
    )
    new_attempt(db_session, member_run, "a-1", 1)
    new_attempt(db_session, member_run, "a-2", 2)

    # LEGACY: control 1 passed, control 2 missing.
    legacy_run = new_run(
        db_session,
        event,
        "2",
        phase="CLOSED",
        outcome="INVALID",
        finish_type="FINISHED",
        appeal_state="AUTO_LOCKED",
        upload_state="READY",
        clock_review_state="NONE",
        clock_anomaly=False,
        duration_ms=30000,
        result_ready_at=999,
        started_boot_id="boot-1",
        started_elapsed_ms=1000,
        finished_boot_id="boot-1",
        finished_elapsed_ms=31000,
        result_detail={
            "finish_type": "FINISHED",
            "expected_count": 2,
            "uploaded_count": 1,
            "controls": [
                {
                    "seq": 1,
                    "expected_code": "31",
                    "passed": True,
                    "failure_reason": None,
                    "adopted_attempt": _attempt_summary(4, boot="boot-1", elapsed=8000),
                },
                {
                    "seq": 2,
                    "expected_code": "32",
                    "passed": False,
                    "failure_reason": "MISSING",
                    "adopted_attempt": None,
                },
            ],
        },
    )
    new_attempt(db_session, legacy_run, "a-1", 1)

    # Clock anomaly: counted in control stats but skipped by leg stats.
    anomaly_run = new_run(
        db_session,
        event,
        "3",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        appeal_state="AUTO_LOCKED",
        upload_state="READY",
        clock_review_state="PENDING",
        clock_anomaly=True,
        duration_ms=None,
        result_ready_at=999,
        started_boot_id="boot-1",
        started_elapsed_ms=500,
        finished_boot_id="boot-2",
        finished_elapsed_ms=50000,
        result_detail={
            "finish_type": "FINISHED",
            "expected_count": 2,
            "uploaded_count": 2,
            "controls": [
                {
                    "seq": 1,
                    "expected_code": "31",
                    "passed": True,
                    "failure_reason": None,
                    "adopted_attempt": _attempt_summary(5, boot="boot-1", elapsed=10000),
                },
                {
                    "seq": 2,
                    "expected_code": "32",
                    "passed": True,
                    "failure_reason": None,
                    "adopted_attempt": _attempt_summary(6, boot="boot-1", elapsed=20000),
                },
            ],
        },
    )
    new_attempt(db_session, anomaly_run, "a-1", 1)
    new_attempt(db_session, anomaly_run, "a-2", 2)

    # Boot change inside leg 1: leg 1 skipped, legs 2 and 3 share boot-B.
    boot_run = new_run(
        db_session,
        event,
        "4",
        phase="CLOSED",
        outcome="INVALID",
        finish_type="FINISHED",
        appeal_state="AUTO_LOCKED",
        upload_state="READY",
        clock_review_state="NONE",
        clock_anomaly=False,
        duration_ms=11000,
        result_ready_at=999,
        started_boot_id="boot-A",
        started_elapsed_ms=1000,
        finished_boot_id="boot-B",
        finished_elapsed_ms=12000,
        result_detail={
            "finish_type": "FINISHED",
            "expected_count": 2,
            "uploaded_count": 2,
            "controls": [
                {
                    "seq": 1,
                    "expected_code": "31",
                    "passed": True,
                    "failure_reason": None,
                    "adopted_attempt": _attempt_summary(7, boot="boot-B", elapsed=5000),
                },
                {
                    "seq": 2,
                    "expected_code": "32",
                    "passed": True,
                    "failure_reason": None,
                    "adopted_attempt": _attempt_summary(8, boot="boot-B", elapsed=9000),
                },
            ],
        },
    )
    new_attempt(db_session, boot_run, "a-1", 1)
    new_attempt(db_session, boot_run, "a-2", 2)

    # Tied valid runner (no result_detail) shares rank 1 with the member run.
    tied_run = new_run(
        db_session,
        event,
        "8",
        phase="CLOSED",
        outcome="VALID",
        finish_type="FINISHED",
        appeal_state="AUTO_LOCKED",
        upload_state="READY",
        clock_review_state="NONE",
        duration_ms=38000,
        result_ready_at=999,
    )
    cancelled_run = new_run(
        db_session,
        event,
        "5",
        phase="CLOSED",
        registration_cancelled_at=1234,
    )
    dnf_run = new_run(db_session, event, "6", phase="CLOSED", outcome="DNF")
    incomplete_run = new_run(
        db_session,
        event,
        "7",
        phase="CLOSED",
        outcome="INCOMPLETE_UPLOAD",
        finish_type="FINISHED",
        upload_state="UPLOADING",
        expected_attempt_ids=["missing-attempt"],
    )
    db_session.commit()

    web = web_headers(test_settings)
    history_url = f"{API}/admin/events/{event.id}/history"
    assert app_client.get(history_url).status_code == 401
    event_admin_headers = bearer(issue_event_admin_token(test_settings, event.id)[0])
    assert app_client.get(history_url, headers=event_admin_headers).status_code == 403

    history = app_client.get(history_url, headers=web).json()
    assert history["photo_purged_at"] is None
    assert history["allow_post_event_training"] is True
    assert history["registered_count"] == 8
    assert history["control_count"] == 2

    all_runs = {item["run_id"]: item for item in history["all_runs"]}
    assert set(all_runs) == {
        member_run.id,
        legacy_run.id,
        anomaly_run.id,
        boot_run.id,
        tied_run.id,
        cancelled_run.id,
        dnf_run.id,
        incomplete_run.id,
    }
    member_item = all_runs[member_run.id]
    assert member_item["entry_mode"] == "MEMBER"
    assert member_item["athlete_id"] == athlete.id
    assert member_item["group_name_snapshot"] == "A组"
    assert member_item["rank"] == 1 and member_item["tied"] is True
    assert member_item["effective_duration_ms"] == 38000
    assert (member_item["uploaded_count"], member_item["expected_count"]) == (2, 2)
    assert member_item["missing"] == []
    assert all_runs[tied_run.id]["rank"] == 1 and all_runs[tied_run.id]["tied"] is True
    assert all_runs[anomaly_run.id]["rank"] is None
    assert all_runs[anomaly_run.id]["effective_duration_ms"] is None
    cancelled_item = all_runs[cancelled_run.id]
    assert cancelled_item["registration_cancelled_at"] == 1234
    assert cancelled_item["outcome"] is None and cancelled_item["rank"] is None
    dnf_item = all_runs[dnf_run.id]
    assert dnf_item["outcome"] == "DNF" and dnf_item["rank"] is None
    incomplete_item = all_runs[incomplete_run.id]
    assert incomplete_item["missing"] == ["missing-attempt"]
    assert (incomplete_item["uploaded_count"], incomplete_item["expected_count"]) == (0, 1)

    control_stats = history["control_stats"]
    assert [stat["seq"] for stat in control_stats] == [1, 2]
    assert control_stats[0] == {
        "seq": 1,
        "expected_code": "31",
        "total": 4,
        "passed": 4,
        "failed": 0,
        "missing": 0,
        "pass_rate": 1.0,
    }
    assert control_stats[1] == {
        "seq": 2,
        "expected_code": "32",
        "total": 4,
        "passed": 3,
        "failed": 1,
        "missing": 1,
        "pass_rate": 0.75,
    }

    legs = history["leg_stats"]
    assert [(leg["leg_index"], leg["from_seq"], leg["to_seq"]) for leg in legs] == [
        (1, 0, 1),
        (2, 1, 2),
        (3, 2, 3),
    ]
    assert (legs[0]["sample_count"], legs[0]["avg_duration_ms"]) == (2, 8500.0)
    assert (legs[0]["min_duration_ms"], legs[0]["max_duration_ms"]) == (7000, 10000)
    assert (legs[1]["sample_count"], legs[1]["avg_duration_ms"]) == (2, 9500.0)
    assert (legs[1]["min_duration_ms"], legs[1]["max_duration_ms"]) == (4000, 15000)
    assert (legs[2]["sample_count"], legs[2]["avg_duration_ms"]) == (2, 8000.0)
    assert (legs[2]["min_duration_ms"], legs[2]["max_duration_ms"]) == (3000, 13000)
    for leg in legs:
        assert leg["distance_m"] is not None and leg["distance_m"] > 0
        assert leg["avg_pace_sec_per_km"] == pytest.approx(
            leg["avg_duration_ms"] / leg["distance_m"]
        )


def test_leg_stats_without_distance_keeps_zero_duration_samples(
    app_client, db_session: Session, test_settings
) -> None:
    event = new_event(db_session, name="无坐标历史赛")
    add_checkpoint(db_session, event, "CONTROL", 1, code="31")
    add_checkpoint(db_session, event, "CONTROL", 2, code="32")
    for bib, second_punch_ms in (("1", 7000), ("2", 3000)):
        new_run(
            db_session,
            event,
            bib,
            phase="CLOSED",
            outcome="VALID",
            finish_type="FINISHED",
            appeal_state="AUTO_LOCKED",
            upload_state="READY",
            clock_review_state="NONE",
            duration_ms=10000,
            started_boot_id="boot-1",
            started_elapsed_ms=0,
            finished_boot_id="boot-1",
            finished_elapsed_ms=10000,
            result_detail={
                "finish_type": "FINISHED",
                "expected_count": 2,
                "uploaded_count": 2,
                "controls": [
                    {
                        "seq": seq,
                        "expected_code": code,
                        "passed": True,
                        "failure_reason": None,
                        "adopted_attempt": _attempt_summary(seq, boot="boot-1", elapsed=elapsed),
                    }
                    for seq, code, elapsed in ((1, "31", 3000), (2, "32", second_punch_ms))
                ],
            },
        )
    db_session.commit()
    response = app_client.get(
        f"{API}/admin/events/{event.id}/history", headers=web_headers(test_settings)
    )
    assert response.status_code == 200
    history = response.json()
    legs = history["leg_stats"]
    assert [leg["avg_duration_ms"] for leg in legs] == [3000.0, 2000.0, 5000.0]
    middle_leg = next(leg for leg in legs if leg["leg_index"] == 2)
    assert middle_leg["sample_count"] == 2
    assert middle_leg["min_duration_ms"] == 0
    assert middle_leg["max_duration_ms"] == 4000
    assert all(leg["distance_m"] is None for leg in legs)
    assert all(leg["avg_pace_sec_per_km"] is None for leg in legs)


# ---------------------------------------------------------------------------
# G22: CSV export BOM + formula-injection neutralising
# ---------------------------------------------------------------------------


def test_history_csv_bom_and_formula_neutralising(
    app_client, db_session: Session, test_settings
) -> None:
    event = new_event(db_session, name="CSV 导出赛")
    names = [
        "=SUM(A1:A2)",
        " +cmd",
        "-2+3",
        "@evil",
        "\t=cmd",
        "\rcmd",
        'say "hi", 中文',
        "正常姓名",
    ]
    for index, name in enumerate(names, start=1):
        new_run(
            db_session,
            event,
            f"{index:03d}",
            player_name=name,
            phase="CLOSED",
            outcome="ABANDONED",
            finish_type="ABANDONED",
            upload_state="READY",
        )
    published = new_event(db_session, status="PUBLISHED", name="未结束赛事")
    db_session.commit()

    web = web_headers(test_settings)
    export_url = f"{API}/admin/events/{event.id}/history/export.csv"
    assert app_client.get(export_url).status_code == 401
    event_admin_headers = bearer(issue_event_admin_token(test_settings, event.id)[0])
    assert app_client.get(export_url, headers=event_admin_headers).status_code == 403
    assert app_client.get(
        f"{API}/admin/events/{published.id}/history/export.csv", headers=web
    ).status_code == 409

    response = app_client.get(export_url, headers=web)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/csv")
    assert "attachment" in response.headers.get("content-disposition", "")
    assert response.content.startswith(b"\xef\xbb\xbf")

    rows = list(
        csv.reader(io.StringIO(response.content.decode("utf-8-sig"), newline=""))
    )
    header = rows[0]
    name_index = header.index("player_name")
    assert len(rows) == len(names) + 1
    assert all(len(row) == len(header) for row in rows)
    cells = [row[name_index] for row in rows[1:]]
    assert cells == [
        "'=SUM(A1:A2)",
        "' +cmd",
        "'-2+3",
        "'@evil",
        "'\t=cmd",
        "'\rcmd",
        'say "hi", 中文',
        "正常姓名",
    ]


# ---------------------------------------------------------------------------
# G26: poster PNG rendering, badge pixels and no media writes
# ---------------------------------------------------------------------------


def test_poster_png_rendering_and_no_media_writes(
    app_client, db_session: Session, test_settings
) -> None:
    event = new_event(db_session, name="2026 校园定向越野联赛")
    event.total_distance_m = 2500.0
    add_checkpoint(db_session, event, "CONTROL", 1, code="31", lng=120.1, lat=30.2)
    athlete = Athlete(
        member_code="M001",
        name="张三",
        group_name="A组",
        pin_hash="hash",
        token_version=1,
        is_active=True,
    )
    db_session.add(athlete)
    db_session.flush()

    for index in range(50):
        is_member = index % 2 == 0
        new_run(
            db_session,
            event,
            f"{index + 1:03d}",
            player_name="张三" if index == 0 else f"选手{index + 1}",
            phase="CLOSED",
            outcome="VALID",
            finish_type="FINISHED",
            appeal_state="AUTO_LOCKED",
            upload_state="READY",
            clock_review_state="NONE",
            duration_ms=300_000 + index * 1000,
            result_ready_at=999,
            entry_mode="MEMBER" if is_member else "LIGHTWEIGHT",
            athlete_id=athlete.id if is_member else None,
            group_name_snapshot="A组" if is_member else None,
        )
    new_run(db_session, event, "999", player_name="未完赛", phase="CLOSED", outcome="DNF")
    db_session.commit()

    media_dir = test_settings.data_dir / "media"

    def media_snapshot() -> set[str]:
        if not media_dir.exists():
            return set()
        return {
            path.relative_to(media_dir).as_posix()
            for path in media_dir.rglob("*")
            if path.is_file()
        }

    before = media_snapshot()
    web = web_headers(test_settings)
    poster_url = f"{API}/admin/events/{event.id}/poster"
    assert app_client.post(poster_url).status_code == 401
    event_admin_headers = bearer(issue_event_admin_token(test_settings, event.id)[0])
    assert app_client.post(poster_url, headers=event_admin_headers).status_code == 403
    assert app_client.post(f"{API}/admin/events/999999/poster", headers=web).status_code == 404

    response = app_client.post(poster_url, headers=web)
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    payload = response.content
    assert payload.startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(io.BytesIO(payload)) as image:
        assert image.format == "PNG"
        assert image.width == poster_module.POSTER_WIDTH == 1080
        assert image.width * image.height <= poster_module.MAX_POSTER_PIXELS
        rgb = image.convert("RGB")
        color_rows = rgb.getcolors(maxcolors=rgb.width * rgb.height) or []
    counts = {color: count for count, color in color_rows}
    assert counts.get(poster_module.TEXT, 0) > 2000
    assert counts.get(poster_module.MODE_BADGE_COLORS["MEMBER"], 0) > 500
    assert counts.get(poster_module.MODE_BADGE_COLORS["LIGHTWEIGHT"], 0) > 500

    flagged = app_client.post(poster_url, headers=web, json={"include_track_heatmap": True})
    assert flagged.status_code == 200
    assert flagged.content.startswith(b"\x89PNG\r\n\x1a\n")

    assert media_snapshot() == before


def test_poster_empty_event_and_pixel_cap() -> None:
    empty_png = render_event_poster(event_name="空榜单", status="ENDED")
    with Image.open(io.BytesIO(empty_png)) as image:
        assert image.width == poster_module.POSTER_WIDTH
        assert image.width * image.height <= poster_module.MAX_POSTER_PIXELS

    rows = [
        PosterRow(
            rank=index + 1,
            player_name=f"选手{index + 1}",
            bib=f"{index + 1:03d}",
            entry_mode="MEMBER" if index % 2 == 0 else "LIGHTWEIGHT",
            time_ms=300_000 + index,
        )
        for index in range(150)
    ]
    big_png = render_event_poster(event_name="大名单", status="ENDED", rows=rows)
    with Image.open(io.BytesIO(big_png)) as image:
        assert image.width == poster_module.POSTER_WIDTH
        assert image.width * image.height <= poster_module.MAX_POSTER_PIXELS


# ---------------------------------------------------------------------------
# training-setting: PUBLISHED / ENDED only, no state_version bump
# ---------------------------------------------------------------------------


def test_training_setting_patch_gating(
    app_client, db_session: Session, test_settings
) -> None:
    web = web_headers(test_settings)
    draft = new_event(db_session, status="DRAFT", name="草稿赛")
    published = new_event(db_session, status="PUBLISHED", name="已发布赛")
    ended = new_event(db_session, status="ENDED", name="已结束赛")
    db_session.commit()

    published_url = f"{API}/admin/events/{published.id}/training-setting"
    assert app_client.patch(
        published_url, json={"allow_post_event_training": False}
    ).status_code == 401
    event_admin_headers = bearer(issue_event_admin_token(test_settings, published.id)[0])
    assert app_client.patch(
        published_url, headers=event_admin_headers, json={"allow_post_event_training": False}
    ).status_code == 401

    draft_response = app_client.patch(
        f"{API}/admin/events/{draft.id}/training-setting",
        headers=web,
        json={"allow_post_event_training": False},
    )
    assert draft_response.status_code == 409

    response = app_client.patch(
        published_url, headers=web, json={"allow_post_event_training": False}
    )
    assert response.status_code == 200
    assert response.json() == {
        "event_id": published.id,
        "status": "PUBLISHED",
        "allow_post_event_training": False,
    }
    db_session.expire_all()
    stored = db_session.get(Event, published.id)
    assert stored is not None
    assert stored.allow_post_event_training is False
    assert stored.state_version == 0

    repeat = app_client.patch(
        published_url, headers=web, json={"allow_post_event_training": False}
    )
    assert repeat.status_code == 200
    assert repeat.json()["allow_post_event_training"] is False

    ended_url = f"{API}/admin/events/{ended.id}/training-setting"
    ended_response = app_client.patch(
        ended_url, headers=web, json={"allow_post_event_training": False}
    )
    assert ended_response.status_code == 200
    assert ended_response.json()["status"] == "ENDED"
    assert ended_response.json()["allow_post_event_training"] is False
    history = app_client.get(
        f"{API}/admin/events/{ended.id}/history", headers=web
    ).json()
    assert history["allow_post_event_training"] is False
    assert app_client.patch(ended_url, headers=web, json={}).status_code == 422
