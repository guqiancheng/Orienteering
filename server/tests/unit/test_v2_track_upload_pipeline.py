"""V2-TRACK-UPLOAD-PIPELINE R1 coverage: G04, G11, G12, G16, G23."""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.admin_events import _hash_admin_pin
from app.api.media import issue_event_admin_token
from app.api.tracks import upload_run_track
from app.config import Settings, load_settings, reset_settings_cache
from app.db import create_session_factory, utc_now_ms
from app.main import create_app
from app.models import Athlete, Checkpoint, Event, Run, RunTrack
from app.schemas import TrackUploadRequest
from app.services.athlete_auth import hash_pin, issue_athlete_token
from app.services.tracks import (
    MAX_TRACK_COMPRESSED_BYTES,
    MAX_TRACK_DECOMPRESSED_BYTES,
    MAX_TRACK_POINTS,
    TrackPayloadTooLargeError,
    annotate_track_gaps,
    parse_track_segment,
)

API = "/api/v1"


@pytest.fixture
def app_client(test_settings, db_engine):
    with TestClient(create_app(test_settings)) as client:
        yield client


@pytest.fixture(autouse=True)
def pause_verifier(monkeypatch):
    monkeypatch.setattr("app.main.player.start_background_verifier", lambda settings: None)
    monkeypatch.setattr("app.main.player.run_startup_recovery", lambda: None)


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def new_athlete(db: Session, code: str = "M001", name: str = "队员张三") -> Athlete:
    now = utc_now_ms()
    athlete = Athlete(
        member_code=code,
        name=name,
        group_name="A组",
        pin_hash=hash_pin("2468"),
        token_version=1,
        is_active=True,
        created_at=now,
        updated_at=now,
    )
    db.add(athlete)
    db.commit()
    db.refresh(athlete)
    return athlete


def new_event(db: Session, *, name: str = "正式赛", status: str = "PUBLISHED") -> Event:
    event = Event(name=name, status=status, admin_pin_hash=_hash_admin_pin("0246"))
    db.add(event)
    db.flush()
    db.add(
        Checkpoint(
            event_id=event.id,
            kind="CONTROL",
            seq=1,
            code="A3",
            lng_gcj02=116.3,
            lat_gcj02=39.9,
        )
    )
    db.commit()
    db.refresh(event)
    return event


def join_run(
    app_client: TestClient,
    test_settings: Settings,
    event: Event,
    athlete: Athlete | None,
    *,
    device_id: str = "device-m",
    request_id: str = "join-req-member-1",
) -> tuple[int, str]:
    headers = bearer(issue_athlete_token(test_settings, athlete)[0]) if athlete else {}
    response = app_client.post(
        f"{API}/events/{event.id}/runs",
        headers=headers,
        json={
            "player_name": "选手",
            "device_id": device_id,
            "join_request_id": request_id,
        },
    )
    assert response.status_code == 201, response.text
    body = response.json()
    return body["run_id"], body["run_token"]


def start_payload(offset_ms: int = 0) -> dict[str, int | str]:
    return {
        "started_at_device": 1_700_000_000_000 + offset_ms,
        "started_boot_id": "boot-1",
        "started_elapsed_ms": offset_ms,
    }


def finish_payload(
    *,
    expected_segment_keys: list[str] | None = None,
    expected_attempt_ids: list[str] | None = None,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "type": "FINISHED",
        "started_at_device": 1_700_000_000_000,
        "started_boot_id": "boot-1",
        "started_elapsed_ms": 0,
        "finished_at_device": 1_700_000_060_000,
        "finished_boot_id": "boot-1",
        "finished_elapsed_ms": 60_000,
        "expected_attempt_ids": expected_attempt_ids or ["attempt-0001"],
    }
    if expected_segment_keys is not None:
        payload["expected_segment_keys"] = expected_segment_keys
    return payload


def points_payload(points: list[dict[str, object]]) -> tuple[str, bytes]:
    lines = "\n".join(json.dumps(point, separators=(",", ":")) for point in points) + "\n"
    raw = lines.encode("utf-8")
    compressed = gzip.compress(raw)
    return base64.b64encode(compressed).decode("ascii"), raw


def sample_points(
    *,
    start_ms: int = 0,
    lng: float = 116.3,
    lat: float = 39.9,
    count: int = 3,
) -> list[dict[str, object]]:
    return [
        {
            "lng_wgs84": lng + index * 0.0001,
            "lat_wgs84": lat,
            "accuracy_m": 5.0,
            "elapsed_ms": start_ms + index * 1000,
            "captured_at_device": 1_700_000_000_000 + start_ms + index * 1000,
        }
        for index in range(count)
    ]


def upload_body(
    segment_key: str,
    points: list[dict[str, object]],
    *,
    boot_id: str = "boot-1",
    start_elapsed_ms: int = 0,
    expected_segment_keys: list[str] | None = None,
) -> dict[str, object]:
    encoded, _raw = points_payload(points)
    body: dict[str, object] = {
        "segment_key": segment_key,
        "start_boot_id": boot_id,
        "start_elapsed_ms": start_elapsed_ms,
        "points_gzip_base64": encoded,
    }
    if expected_segment_keys is not None:
        body["expected_segment_keys"] = expected_segment_keys
    return body


def member_run(
    app_client: TestClient,
    db_session: Session,
    test_settings: Settings,
    *,
    request_id: str = "join-req-member-1",
) -> tuple[Event, int, str]:
    event = new_event(db_session)
    athlete = new_athlete(db_session)
    run_id, token = join_run(
        app_client, test_settings, event, athlete, request_id=request_id
    )
    return event, run_id, token


def test_g11_member_track_upload_sealing_idempotency_and_status(
    app_client: TestClient,
    db_session: Session,
    test_settings: Settings,
) -> None:
    event, run_id, token = member_run(app_client, db_session, test_settings)
    run_headers = bearer(token)

    assert (
        app_client.post(
            f"{API}/runs/{run_id}/start", headers=run_headers, json=start_payload()
        ).status_code
        == 200
    )

    keys = ["dev-1:boot-1:0", "dev-1:boot-1:1"]
    finish = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=run_headers,
        json=finish_payload(expected_segment_keys=keys),
    )
    assert finish.status_code == 200, finish.text
    assert finish.json()["expected_track_segments"] == keys
    assert finish.json()["track_status"] == "RECORDING"

    replay = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=run_headers,
        json=finish_payload(expected_segment_keys=keys),
    )
    assert replay.status_code == 200
    conflict = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=run_headers,
        json=finish_payload(expected_segment_keys=["dev-1:boot-1:other"]),
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "FINISH_INTENT_CONFLICT"

    # Consecutive identical sample is cleaned before distance accumulation.
    points_one = sample_points(start_ms=0)[:2]
    points_one.append(dict(points_one[-1]))
    _encoded, raw_one = points_payload(points_one)
    first = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=run_headers,
        json=upload_body(keys[0], points_one, expected_segment_keys=keys),
    )
    assert first.status_code == 200, first.text
    first_body = first.json()
    assert first_body["owner_type"] == "RACE"
    assert first_body["owner_id"] == run_id
    assert first_body["segment_seq"] == 1
    assert first_body["point_count"] == 3
    assert first_body["cleaned_point_count"] == 2
    assert first_body["total_distance_m"] > 0
    assert first_body["content_sha256"] == hashlib.sha256(raw_one).hexdigest()
    assert first_body["track_status"] == "PARTIAL"
    assert first_body["missing_segment_keys"] == [keys[1]]
    assert first_body["deduplicated"] is False

    # Idempotent replay with identical content returns the same row without a new seq.
    dedupe = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=run_headers,
        json=upload_body(keys[0], points_one, expected_segment_keys=keys),
    )
    assert dedupe.status_code == 200
    assert dedupe.json()["deduplicated"] is True
    assert dedupe.json()["segment_id"] == first_body["segment_id"]
    assert dedupe.json()["segment_seq"] == 1

    # Same key with different content is a contract conflict.
    changed_points = sample_points(start_ms=0)
    conflict_key = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=run_headers,
        json=upload_body(keys[0], changed_points),
    )
    assert conflict_key.status_code == 409
    assert conflict_key.json()["code"] == "TRACK_CONFLICT"

    # Conflicting expected list on upload is rejected before any write.
    wrong_manifest = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=run_headers,
        json=upload_body(
            keys[1], sample_points(start_ms=1000), expected_segment_keys=["dev-1:boot-1:other"]
        ),
    )
    assert wrong_manifest.status_code == 409
    assert wrong_manifest.json()["code"] == "TRACK_CONFLICT"

    second = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=run_headers,
        json=upload_body(keys[1], sample_points(start_ms=1000), expected_segment_keys=keys),
    )
    assert second.status_code == 200, second.text
    assert second.json()["segment_seq"] == 2
    assert second.json()["track_status"] == "UPLOADED"
    assert second.json()["expected_track_segments"] == keys
    assert second.json()["missing_segment_keys"] == []

    db_session.expire_all()
    run = db_session.scalar(select(Run).where(Run.id == run_id))
    assert run is not None
    assert run.expected_track_segments == keys
    assert run.track_status == "UPLOADED"
    tracks = list(
        db_session.scalars(
            select(RunTrack)
            .where(RunTrack.owner_type == "RACE", RunTrack.run_id == run_id)
            .order_by(RunTrack.segment_seq)
        ).all()
    )
    assert [row.segment_seq for row in tracks] == [1, 2]
    assert [row.segment_key for row in tracks] == keys
    assert [row.id for row in tracks] == [first_body["segment_id"], second.json()["segment_id"]]
    # Stored compressed blob round-trips to the original NDJSON bytes.
    assert gzip.decompress(tracks[0].points_blob) == raw_one


def test_g12_grace_window_and_frozen_results(
    app_client: TestClient, db_session: Session, test_settings: Settings
) -> None:
    assert test_settings.track_upload_grace_hours == 72
    event, run_id, token = member_run(app_client, db_session, test_settings)
    run_headers = bearer(token)
    app_client.post(f"{API}/runs/{run_id}/start", headers=run_headers, json=start_payload())
    finish = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=run_headers,
        json=finish_payload(expected_segment_keys=["dev:boot:1"]),
    )
    assert finish.status_code == 200

    # Freeze a final result before ending the event; track uploads must never touch it.
    db_session.expire_all()
    run = db_session.scalar(select(Run).where(Run.id == run_id))
    event_row = db_session.scalar(select(Event).where(Event.id == event.id))
    assert run is not None and event_row is not None
    run.phase = "SUBMITTED"
    run.upload_state = "READY"
    run.outcome = "VALID"
    run.duration_ms = 42_000
    run.result_ready_at = utc_now_ms()
    now = utc_now_ms()
    event_row.status = "ENDED"
    event_row.ended_at = now - 71 * 3_600_000
    db_session.commit()
    db_session.refresh(event_row)
    frozen = (
        run.phase,
        run.upload_state,
        run.outcome,
        run.duration_ms,
        run.result_ready_at,
        run.finish_received_at,
        event_row.state_version,
    )

    inside = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=run_headers,
        json=upload_body("dev:boot:1", sample_points(), expected_segment_keys=["dev:boot:1"]),
    )
    assert inside.status_code == 200, inside.text
    assert inside.json()["track_status"] == "UPLOADED"

    db_session.expire_all()
    run = db_session.scalar(select(Run).where(Run.id == run_id))
    event_row = db_session.scalar(select(Event).where(Event.id == event.id))
    assert run is not None and event_row is not None
    after_inside = (
        run.phase,
        run.upload_state,
        run.outcome,
        run.duration_ms,
        run.result_ready_at,
        run.finish_received_at,
        event_row.state_version,
    )
    assert after_inside == frozen

    # Beyond the 72h grace window: closed, no new segment, result still frozen.
    event_row.ended_at = utc_now_ms() - 73 * 3_600_000
    db_session.commit()
    outside = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=run_headers,
        json=upload_body("dev:boot:2", sample_points(start_ms=5000)),
    )
    assert outside.status_code == 410
    assert outside.json()["code"] == "TRACK_WINDOW_CLOSED"

    db_session.expire_all()
    run = db_session.scalar(select(Run).where(Run.id == run_id))
    event_row = db_session.scalar(select(Event).where(Event.id == event.id))
    assert run is not None and event_row is not None
    assert (
        run.phase,
        run.upload_state,
        run.outcome,
        run.duration_ms,
        run.result_ready_at,
        run.finish_received_at,
        event_row.state_version,
    ) == frozen
    count = db_session.scalar(
        select(func.count(RunTrack.id)).where(RunTrack.run_id == run_id)
    )
    assert count == 1

    # Config override via TRACK_UPLOAD_GRACE_HOURS is honoured, default stays 72.
    monkeypatch_env = pytest.MonkeyPatch()
    try:
        monkeypatch_env.setenv("DATA_DIR", str(test_settings.data_dir))
        monkeypatch_env.setenv("DATABASE_URL", test_settings.database_url)
        monkeypatch_env.setenv("APP_SECRET_KEY", test_settings.app_secret_key)
        monkeypatch_env.delenv("TRACK_UPLOAD_GRACE_HOURS", raising=False)
        reset_settings_cache()
        assert load_settings(load_dotenv_file=False).track_upload_grace_hours == 72
        monkeypatch_env.setenv("TRACK_UPLOAD_GRACE_HOURS", "48")
        reset_settings_cache()
        assert load_settings(load_dotenv_file=False).track_upload_grace_hours == 48
    finally:
        monkeypatch_env.undo()
        reset_settings_cache()


def test_g04_lightweight_track_rejected_and_finish_ignores_manifest(
    app_client: TestClient, db_session: Session, test_settings: Settings
) -> None:
    event = new_event(db_session)
    run_id, token = join_run(
        app_client, test_settings, event, None, device_id="dev-l", request_id="join-light-1"
    )
    headers = bearer(token)

    rejected = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=headers,
        json=upload_body("dev-l:boot:0", sample_points()),
    )
    assert rejected.status_code == 409
    assert rejected.json()["code"] == "TRACK_NOT_ALLOWED"

    finish = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=headers,
        json=finish_payload(
            expected_segment_keys=["dev-l:boot:0"], expected_attempt_ids=["attempt-light-1"]
        ),
    )
    assert finish.status_code == 200, finish.text
    assert finish.json()["track_status"] == "NONE"
    assert finish.json()["expected_track_segments"] is None

    db_session.expire_all()
    run = db_session.scalar(select(Run).where(Run.id == run_id))
    assert run is not None
    assert run.track_status == "NONE"
    assert run.expected_track_segments is None
    assert db_session.scalar(select(func.count(RunTrack.id)).where(RunTrack.run_id == run_id)) == 0


def test_g16_track_upload_writes_no_media_or_photo_files(
    app_client: TestClient, db_session: Session, test_settings: Settings
) -> None:
    _event, run_id, token = member_run(app_client, db_session, test_settings)
    headers = bearer(token)
    data_dir = test_settings.data_dir
    before = {
        path.relative_to(data_dir).as_posix()
        for path in data_dir.rglob("*")
        if path.is_file() and not path.name.startswith("app.db")
    }
    response = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=headers,
        json=upload_body("dev:boot:0", sample_points()),
    )
    assert response.status_code == 200, response.text
    after = {
        path.relative_to(data_dir).as_posix()
        for path in data_dir.rglob("*")
        if path.is_file() and not path.name.startswith("app.db")
    }
    assert after == before


def test_g23_limits_validation_and_concurrent_short_writes(
    app_client: TestClient,
    db_session: Session,
    test_settings: Settings,
    db_engine,
) -> None:
    event, run_id, token = member_run(app_client, db_session, test_settings)
    headers = bearer(token)
    track_url = f"{API}/runs/{run_id}/track"

    # Bad token first.
    unauthorized = app_client.put(
        track_url,
        headers=bearer("not-a-token"),
        json=upload_body("dev:boot:0", sample_points()),
    )
    assert unauthorized.status_code == 401
    assert unauthorized.json()["code"] == "INVALID_TOKEN"

    # Compressed payload above 2 MiB.
    oversized_compressed = base64.b64encode(b"\x00" * (MAX_TRACK_COMPRESSED_BYTES + 1)).decode()
    too_big = app_client.put(
        track_url,
        headers=headers,
        json={"segment_key": "big:1", "start_boot_id": "b", "start_elapsed_ms": 0,
              "points_gzip_base64": oversized_compressed},
    )
    assert too_big.status_code == 413
    assert too_big.json()["code"] == "TRACK_TOO_LARGE"

    # Decompressed payload above 10 MiB (gzip bomb guard).
    bomb_raw = b" " * (MAX_TRACK_DECOMPRESSED_BYTES + 1)
    bomb = base64.b64encode(gzip.compress(bomb_raw)).decode()
    too_big_decompressed = app_client.put(
        track_url,
        headers=headers,
        json={"segment_key": "bomb:1", "start_boot_id": "b", "start_elapsed_ms": 0,
              "points_gzip_base64": bomb},
    )
    assert too_big_decompressed.status_code == 413
    assert too_big_decompressed.json()["code"] == "TRACK_TOO_LARGE"

    # More than 30,000 points.
    many_points = [
        {"lng_wgs84": 116.3, "lat_wgs84": 39.9, "elapsed_ms": index}
        for index in range(MAX_TRACK_POINTS + 1)
    ]
    too_many = app_client.put(
        track_url,
        headers=headers,
        json=upload_body("many:1", many_points),
    )
    assert too_many.status_code == 413
    assert too_many.json()["code"] == "TRACK_TOO_LARGE"

    # NaN / out-of-range coordinates and malformed payloads are 422.
    for bad_points in (
        [{"lng_wgs84": float("nan"), "lat_wgs84": 39.9, "elapsed_ms": 0}],
        [{"lng_wgs84": 116.3, "lat_wgs84": 91.0, "elapsed_ms": 0}],
    ):
        lines = "\n".join(json.dumps(point) for point in bad_points).encode("utf-8")
        encoded = base64.b64encode(gzip.compress(lines)).decode()
        bad = app_client.put(
            track_url,
            headers=headers,
            json={"segment_key": "bad:1", "start_boot_id": "b", "start_elapsed_ms": 0,
                  "points_gzip_base64": encoded},
        )
        assert bad.status_code == 422
        assert bad.json()["code"] == "VALIDATION_ERROR"

    malformed = app_client.put(
        track_url,
        headers=headers,
        json={"segment_key": "bad:2", "start_boot_id": "b", "start_elapsed_ms": 0,
              "points_gzip_base64": "not-base64!!"},
    )
    assert malformed.status_code == 422

    with pytest.raises(TrackPayloadTooLargeError):
        parse_track_segment(oversized_compressed)

    started = app_client.post(f"{API}/runs/{run_id}/start", headers=headers, json=start_payload())
    assert started.status_code == 200

    # Concurrent short writes serialize and allocate distinct, gapless segment_seq values.
    app = create_app(test_settings)
    factory = create_session_factory(db_engine)
    fake_request = SimpleNamespace(
        headers={"authorization": f"Bearer {token}"},
        app=app,
    )
    segment_keys = [f"dev:boot:{index}" for index in range(4)]

    def _upload(key: str) -> tuple[int, str]:
        points = sample_points(start_ms=index_of(key) * 10_000)
        encoded, _raw = points_payload(points)
        payload = TrackUploadRequest(
            segment_key=key,
            start_boot_id="boot-1",
            start_elapsed_ms=index_of(key) * 10_000,
            points_gzip_base64=encoded,
            expected_segment_keys=segment_keys,
        )
        session = factory()
        try:
            response = upload_run_track(run_id, payload, fake_request, db=session)
            return response.segment_seq, response.segment_key
        finally:
            session.close()

    def index_of(key: str) -> int:
        return int(key.rsplit(":", 1)[1])

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(_upload, segment_keys))
    assert sorted(seq for seq, _key in results) == [1, 2, 3, 4]
    assert {key for _seq, key in results} == set(segment_keys)

    db_session.expire_all()
    run = db_session.scalar(select(Run).where(Run.id == run_id))
    assert run is not None
    # Runtime uploads before finish-intent must not claim PARTIAL/UPLOADED.
    assert run.track_status == "RECORDING"
    assert run.expected_track_segments == segment_keys

    finish = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=headers,
        json=finish_payload(expected_segment_keys=segment_keys),
    )
    assert finish.status_code == 200, finish.text
    assert finish.json()["track_status"] == "UPLOADED"

    db_session.expire_all()
    run = db_session.scalar(select(Run).where(Run.id == run_id))
    assert run is not None
    assert run.track_status == "UPLOADED"
    assert run.expected_track_segments == segment_keys
    rows = list(db_session.scalars(select(RunTrack).where(RunTrack.run_id == run_id)).all())
    assert sorted(row.segment_seq for row in rows) == [1, 2, 3, 4]

def test_runtime_upload_protection_takeover_manifest_and_gap_annotation(
    app_client: TestClient,
    db_session: Session,
    test_settings: Settings,
) -> None:
    event, run_id, old_token = member_run(app_client, db_session, test_settings)
    old_headers = bearer(old_token)
    assert app_client.post(
        f"{API}/runs/{run_id}/start", headers=old_headers, json=start_payload()
    ).status_code == 200

    old_key = "old-device:boot-a:0"
    runtime = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=old_headers,
        json=upload_body(old_key, sample_points(), boot_id="boot-a", expected_segment_keys=[old_key]),
    )
    assert runtime.status_code == 200, runtime.text
    assert runtime.json()["segment_seq"] == 1
    # Before finish-intent the run stays RECORDING even with a manifest present.
    assert runtime.json()["track_status"] == "RECORDING"

    event_headers = bearer(issue_event_admin_token(test_settings, event.id)[0])
    issued = app_client.post(
        f"{API}/events/{event.id}/runs/{run_id}/takeover-code",
        headers=event_headers,
        json={"request_id": "takeover-track-1"},
    )
    assert issued.status_code == 200, issued.text
    redeemed = app_client.post(
        f"{API}/takeover/redeem",
        json={"code": issued.json()["code"], "device_id": "new-device"},
    )
    assert redeemed.status_code == 200, redeemed.text
    new_token = redeemed.json()["run_token"]
    new_headers = bearer(new_token)

    blocked = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=old_headers,
        json=upload_body("old-device:boot-a:1", sample_points(start_ms=2000), boot_id="boot-a"),
    )
    assert blocked.status_code == 401

    new_key = "new-device:boot-b:0"
    finish = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=new_headers,
        json=finish_payload(expected_segment_keys=[new_key]),
    )
    assert finish.status_code == 200, finish.text
    body = finish.json()
    # Uploaded runtime segment is backfilled into the sealed manifest.
    assert body["expected_track_segments"] == [old_key, new_key]
    assert body["track_status"] == "PARTIAL"

    # Replay with the device's own sealed list stays compatible with the backfill.
    replay = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=new_headers,
        json=finish_payload(expected_segment_keys=[new_key]),
    )
    assert replay.status_code == 200, replay.text
    assert replay.json()["expected_track_segments"] == [old_key, new_key]

    uploaded = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=new_headers,
        json=upload_body(
            new_key,
            sample_points(start_ms=4000),
            boot_id="boot-b",
            start_elapsed_ms=4000,
            expected_segment_keys=[old_key, new_key],
        ),
    )
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json()["segment_seq"] == 2
    assert uploaded.json()["track_status"] == "UPLOADED"
    assert uploaded.json()["missing_segment_keys"] == []
    assert uploaded.json()["expected_track_segments"] == [old_key, new_key]

    db_session.expire_all()
    rows = list(
        db_session.scalars(
            select(RunTrack)
            .where(RunTrack.owner_type == "RACE", RunTrack.run_id == run_id)
            .order_by(RunTrack.segment_seq)
        ).all()
    )
    annotations = annotate_track_gaps(rows)
    assert [item.segment.segment_key for item in annotations] == [old_key, new_key]
    assert [item.break_before for item in annotations] == [False, True]
    assert [item.break_reason for item in annotations] == [None, "DEVICE_CHANGE"]


def test_finish_intent_manifest_backfill_and_empty_placeholder(
    app_client: TestClient,
    db_session: Session,
    test_settings: Settings,
) -> None:
    event, run_id, token = member_run(
        app_client, db_session, test_settings, request_id="join-req-backfill"
    )
    headers = bearer(token)
    assert app_client.post(
        f"{API}/runs/{run_id}/start", headers=headers, json=start_payload()
    ).status_code == 200

    # Seal-pending placeholder: finish-intent arrives with an empty list.
    placeholder = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=headers,
        json=finish_payload(expected_segment_keys=[]),
    )
    assert placeholder.status_code == 200, placeholder.text
    assert placeholder.json()["expected_track_segments"] == []
    assert placeholder.json()["track_status"] == "RECORDING"

    # A later finish-intent replay may backfill the manifest.
    keys = ["dev-1:boot-1:0"]
    backfilled = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=headers,
        json=finish_payload(expected_segment_keys=keys),
    )
    assert backfilled.status_code == 200, backfilled.text
    assert backfilled.json()["expected_track_segments"] == keys

    uploaded = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=headers,
        json=upload_body(keys[0], sample_points(), expected_segment_keys=keys),
    )
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json()["track_status"] == "UPLOADED"
    assert uploaded.json()["missing_segment_keys"] == []

    # Once every sealed key is delivered, a later finish-intent may expand the
    # manifest ("补写") without dropping already uploaded segments.
    expanded = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=headers,
        json=finish_payload(expected_segment_keys=["dev-1:boot-1:0", "dev-1:boot-1:other"]),
    )
    assert expanded.status_code == 200, expanded.text
    assert expanded.json()["expected_track_segments"] == [
        "dev-1:boot-1:0",
        "dev-1:boot-1:other",
    ]

def test_finish_intent_empty_list_keeps_runtime_uploaded_segments(
    app_client: TestClient,
    db_session: Session,
    test_settings: Settings,
) -> None:
    _event, run_id, token = member_run(
        app_client, db_session, test_settings, request_id="join-req-backfill-2"
    )
    headers = bearer(token)
    assert app_client.post(
        f"{API}/runs/{run_id}/start", headers=headers, json=start_payload()
    ).status_code == 200
    runtime_key = "dev-r:boot-1:0"
    runtime = app_client.put(
        f"{API}/runs/{run_id}/track",
        headers=headers,
        json=upload_body(runtime_key, sample_points()),
    )
    assert runtime.status_code == 200, runtime.text
    assert runtime.json()["track_status"] == "RECORDING"
    sealed = app_client.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=headers,
        json=finish_payload(expected_segment_keys=[]),
    )
    assert sealed.status_code == 200, sealed.text
    assert sealed.json()["expected_track_segments"] == [runtime_key]
    assert sealed.json()["track_status"] == "UPLOADED"
