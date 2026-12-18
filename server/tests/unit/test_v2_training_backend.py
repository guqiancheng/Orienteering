"""Unit tests for V2-TRAINING-BACKEND (P5, Gates G13–G16, G20)."""

from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from itsdangerous.timed import TimestampSigner
from PIL import Image
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.admin_auth import issue_admin_token
from app.api.event_admin import issue_event_admin_token
from app.config import Settings
from app.db import Base, create_db_engine, create_session_factory, get_db, utc_now_ms
from app.domain.geo import gcj02_to_wgs84
from app.main import create_app
from app.models import Athlete, Checkpoint, Event, Run, RunTrack, TrainingRun
from app.services.admin_pin import hash_admin_pin
from app.services.athlete_auth import hash_pin as hash_athlete_pin
from app.services.athlete_auth import issue_athlete_token
from app.services.run_tokens import derive_run_token, token_digest
from app.services.training import TRAINING_WINDOW_MS, issue_training_upload_token

_CONTROLS_GCJ = [
    (1, "31", 116.3970, 39.9080),
    (2, "32", 116.3990, 39.9090),
]


def _make_app(tmp_path: Path, *, seed_fn=None) -> tuple[TestClient, Settings, Any]:
    db_path = tmp_path / "training_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-training-backend",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18537",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    app = create_app(settings=settings)

    def _override_get_db():
        with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = _override_get_db
    if seed_fn is not None:
        with session_factory() as db:
            seed_fn(db)
            db.commit()
    client = TestClient(app)
    return client, settings, session_factory


def _seed_event(
    db: Session,
    *,
    name: str = "秋季校园定向",
    status: str = "ENDED",
    rule_version: str = "RETAKE_V2",
    allow_post_event_training: bool = True,
    ended_at: int | None = 1_700_000_000_000,
    join_code: str | None = None,
) -> Event:
    event = Event(
        name=name,
        status=status,
        rule_version=rule_version,
        join_code=join_code,
        gps_radius_m=30,
        admin_pin_hash=hash_admin_pin("1234"),
        map_mode="ONLINE",
        total_distance_m=1200.0,
        state_version=5,
        max_runners=50,
        published_at=1_699_990_000_000 if status in ("PUBLISHED", "ENDED") else None,
        ended_at=ended_at if status == "ENDED" else None,
        allow_post_event_training=allow_post_event_training,
    )
    db.add(event)
    db.flush()
    db.add(
        Checkpoint(
            event_id=event.id,
            kind="START",
            seq=0,
            lng_gcj02=116.3960,
            lat_gcj02=39.9070,
        )
    )
    for seq, code, lng, lat in _CONTROLS_GCJ:
        db.add(
            Checkpoint(
                event_id=event.id,
                kind="CONTROL",
                seq=seq,
                code=code,
                lng_gcj02=lng,
                lat_gcj02=lat,
            )
        )
    db.add(
        Checkpoint(
            event_id=event.id,
            kind="FINISH",
            seq=3,
            lng_gcj02=116.4000,
            lat_gcj02=39.9100,
        )
    )
    db.flush()
    return event


def _seed_athlete(
    db: Session,
    *,
    member_code: str = "A001",
    name: str = "张三",
    group_name: str | None = "男子公开组",
    is_active: bool = True,
) -> Athlete:
    athlete = Athlete(
        member_code=member_code,
        name=name,
        group_name=group_name,
        pin_hash=hash_athlete_pin("654321"),
        is_active=is_active,
    )
    db.add(athlete)
    db.flush()
    return athlete


def _gzip_ndjson_b64(points: list[dict[str, Any]]) -> str:
    raw = "\n".join(json.dumps(p) for p in points).encode("utf-8")
    return base64.b64encode(gzip.compress(raw)).decode("ascii")


def _sample_points(start_elapsed_ms: int = 1000, count: int = 3) -> list[dict[str, Any]]:
    return [
        {
            "t": 1_700_000_000_000 + i * 1000,
            "elapsed_ms": start_elapsed_ms + i * 1000,
            "boot_id": "boot-1",
            "lng_wgs84": 116.3970 + i * 0.0002,
            "lat_wgs84": 39.9080 + i * 0.0002,
            "accuracy_m": 6.0,
        }
        for i in range(count)
    ]


def _canonical_payload_sha(body_without_sha: dict[str, Any]) -> str:
    canonical = json.dumps(
        body_without_sha, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _valid_punches(boot_id: str = "boot-1") -> list[dict[str, Any]]:
    punches: list[dict[str, Any]] = []
    for idx, (seq, _code, gcj_lng, gcj_lat) in enumerate(_CONTROLS_GCJ, start=1):
        wgs_lng, wgs_lat = gcj02_to_wgs84(gcj_lng, gcj_lat)
        punches.append(
            {
                "seq": seq,
                "attempt_seq": idx,
                "captured_at_device": 1_700_000_000_000 + idx * 60_000,
                "captured_boot_id": boot_id,
                "captured_elapsed_ms": 1000 + idx * 60_000,
                "lng_wgs84": wgs_lng,
                "lat_wgs84": wgs_lat,
                "accuracy_m": 8.0,
                "is_mock_location": False,
            }
        )
    return punches


def _finish_body(
    *,
    started_boot_id: str = "boot-1",
    finished_boot_id: str = "boot-1",
    punches: list[dict[str, Any]] | None = None,
    expected_segment_keys: list[str] | None = None,
) -> dict[str, Any]:
    body = {
        "started_at_device": 1_700_000_000_000,
        "started_boot_id": started_boot_id,
        "started_elapsed_ms": 1000,
        "finished_at_device": 1_700_000_300_000,
        "finished_boot_id": finished_boot_id,
        "finished_elapsed_ms": 301_000,
        "expected_segment_keys": expected_segment_keys or [],
        "punches": _valid_punches(started_boot_id) if punches is None else punches,
    }
    return {**body, "payload_sha256": _canonical_payload_sha(body)}


def test_g13_g16_courses_prepare_fixed_window_and_mid_run_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    holder: dict[str, int] = {}

    def seed(db: Session) -> None:
        e_ok = _seed_event(db, name="可复用已结束赛", status="ENDED", allow_post_event_training=True)
        e_off = _seed_event(
            db, name="禁训已结束赛", status="ENDED", allow_post_event_training=False
        )
        e_pub = _seed_event(
            db, name="进行中正式赛", status="PUBLISHED", allow_post_event_training=True
        )
        e_other = _seed_event(
            db, name="另一可复用赛", status="ENDED", allow_post_event_training=True
        )
        athlete = _seed_athlete(db)
        inactive = _seed_athlete(db, member_code="A002", name="停用队员", is_active=False)
        holder.update(
            e_ok=e_ok.id,
            e_off=e_off.id,
            e_pub=e_pub.id,
            e_other=e_other.id,
            athlete=athlete.id,
            inactive=inactive.id,
        )

    client, settings, session_factory = _make_app(tmp_path, seed_fn=seed)
    with session_factory() as db:
        athlete = db.get(Athlete, holder["athlete"])
        assert athlete is not None
        athlete_token, _ = issue_athlete_token(settings, athlete)
        inactive = db.get(Athlete, holder["inactive"])
        assert inactive is not None
        inactive_token, _ = issue_athlete_token(settings, inactive)

    headers = {"Authorization": f"Bearer {athlete_token}"}

    # G16: courses list only ENDED + enabled, with zero map image URLs.
    res = client.get("/api/v1/athlete/training-courses", headers=headers)
    assert res.status_code == 200
    items = res.json()["items"]
    assert {item["event_id"] for item in items} == {holder["e_ok"], holder["e_other"]}
    for item in items:
        assert not any(
            k in item for k in ("map_url", "image_url", "base_image_url", "artifact_url")
        )

    # Disabled / PUBLISHED rejected with 409 TRAINING_DISABLED.
    for event_id in (holder["e_off"], holder["e_pub"]):
        bad = client.post(
            "/api/v1/athlete/training-runs/prepare",
            headers=headers,
            json={"event_id": event_id, "client_training_id": f"cid-bad-{event_id}"},
        )
        assert bad.status_code == 409
        assert bad.json()["code"] == "TRAINING_DISABLED"

    # Inactive athlete cannot start a new prepare (403 ATHLETE_INACTIVE).
    inactive_res = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers={"Authorization": f"Bearer {inactive_token}"},
        json={"event_id": holder["e_ok"], "client_training_id": "cid-inactive"},
    )
    assert inactive_res.status_code == 403
    assert inactive_res.json()["code"] == "ATHLETE_INACTIVE"

    # Freeze time for first prepare.
    t0 = utc_now_ms()
    monkeypatch.setattr("app.api.training.utc_now_ms", lambda: t0)
    monkeypatch.setattr("app.services.training.utc_now_ms", lambda: t0)

    p1 = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers=headers,
        json={"event_id": holder["e_ok"], "client_training_id": "cid-001"},
    )
    assert p1.status_code == 200
    d1 = p1.json()
    assert d1["replayed"] is False
    assert d1["prepared_at"] == t0
    assert d1["expires_at"] == t0 + TRAINING_WINDOW_MS
    training_run_id = d1["training_run_id"]
    upload_token = d1["training_upload_token"]

    # Replay 5h later: does NOT extend 72h window.
    t1 = t0 + 5 * 3_600_000
    monkeypatch.setattr("app.api.training.utc_now_ms", lambda: t1)
    monkeypatch.setattr("app.services.training.utc_now_ms", lambda: t1)
    p2 = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers=headers,
        json={"event_id": holder["e_ok"], "client_training_id": "cid-001"},
    )
    assert p2.status_code == 200
    d2 = p2.json()
    assert d2["replayed"] is True
    assert d2["training_run_id"] == training_run_id
    assert d2["prepared_at"] == t0
    assert d2["expires_at"] == t0 + TRAINING_WINDOW_MS

    # Same client_training_id with a different event -> 409 TRAINING_CONFLICT.
    conflict = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers=headers,
        json={"event_id": holder["e_other"], "client_training_id": "cid-001"},
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "TRAINING_CONFLICT"

    # Admin turns off reuse switch AND deactivates athlete AFTER prepare.
    with session_factory() as db:
        ev = db.get(Event, holder["e_ok"])
        ath = db.get(Athlete, holder["athlete"])
        assert ev is not None and ath is not None
        ev.allow_post_event_training = False
        ath.is_active = False
        db.commit()

    # Replay prepare still succeeds even when switch is off and account inactive!
    p3 = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers=headers,
        json={"event_id": holder["e_ok"], "client_training_id": "cid-001"},
    )
    assert p3.status_code == 200
    assert p3.json()["replayed"] is True
    assert p3.json()["expires_at"] == t0 + TRAINING_WINDOW_MS

    # Finish & track upload still succeed within the 72h window using upload_token.
    upload_headers = {"Authorization": f"Bearer {upload_token}"}
    fin = client.post(
        f"/api/v1/athlete/training-runs/{training_run_id}/finish",
        headers=upload_headers,
        json=_finish_body(expected_segment_keys=["dev1:b1:0"]),
    )
    assert fin.status_code == 200
    assert fin.json()["outcome"] == "VALID"

    trk = client.put(
        f"/api/v1/athlete/training-runs/{training_run_id}/track",
        headers=upload_headers,
        json={
            "segment_key": "dev1:b1:0",
            "start_boot_id": "boot-1",
            "start_elapsed_ms": 1000,
            "points_gzip_base64": _gzip_ndjson_b64(_sample_points()),
            "expected_segment_keys": ["dev1:b1:0"],
        },
    )
    assert trk.status_code == 200
    assert trk.json()["track_status"] == "UPLOADED"

    # Past 72h: replay, finish, and track all return 410 TRAINING_WINDOW_CLOSED.
    t_expired = t0 + TRAINING_WINDOW_MS + 1
    monkeypatch.setattr("app.api.training.utc_now_ms", lambda: t_expired)
    monkeypatch.setattr("app.services.training.utc_now_ms", lambda: t_expired)

    assert (
        client.post(
            "/api/v1/athlete/training-runs/prepare",
            headers=headers,
            json={"event_id": holder["e_ok"], "client_training_id": "cid-001"},
        ).json()["code"]
        == "TRAINING_WINDOW_CLOSED"
    )
    fin_exp = client.post(
        f"/api/v1/athlete/training-runs/{training_run_id}/finish",
        headers=upload_headers,
        json=_finish_body(),
    )
    assert fin_exp.status_code == 410
    assert fin_exp.json()["code"] == "TRAINING_WINDOW_CLOSED"
    trk_exp = client.put(
        f"/api/v1/athlete/training-runs/{training_run_id}/track",
        headers=upload_headers,
        json={
            "segment_key": "dev1:b1:1",
            "start_boot_id": "boot-1",
            "start_elapsed_ms": 5000,
            "points_gzip_base64": _gzip_ndjson_b64(_sample_points(5000)),
        },
    )
    assert trk_exp.status_code == 410
    assert trk_exp.json()["code"] == "TRAINING_WINDOW_CLOSED"


def test_g14_finish_idempotency_scoring_clock_anomaly_and_poster(tmp_path: Path) -> None:
    holder: dict[str, int] = {}

    def seed(db: Session) -> None:
        ev = _seed_event(db, rule_version="RETAKE_V2")
        ath = _seed_athlete(db)
        holder.update(event=ev.id, athlete=ath.id)

    client, settings, session_factory = _make_app(tmp_path, seed_fn=seed)
    with session_factory() as db:
        athlete = db.get(Athlete, holder["athlete"])
        assert athlete is not None
        athlete_token, _ = issue_athlete_token(settings, athlete)
    ath_headers = {"Authorization": f"Bearer {athlete_token}"}

    # Run 1: valid finish + idempotent replay + conflict + multi-segment track.
    p1 = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers=ath_headers,
        json={"event_id": holder["event"], "client_training_id": "g14-run-1"},
    ).json()
    rid = p1["training_run_id"]
    up_headers = {"Authorization": f"Bearer {p1['training_upload_token']}"}

    body = _finish_body(expected_segment_keys=["dev1:b1:0", "dev1:b1:1"])
    r1 = client.post(f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, json=body)
    assert r1.status_code == 200
    assert r1.json()["deduplicated"] is False
    assert r1.json()["outcome"] == "VALID"
    assert r1.json()["duration_ms"] == 300_000
    assert r1.json()["clock_anomaly"] is False

    # Same payload hash -> 200 deduplicated.
    r2 = client.post(f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, json=body)
    assert r2.status_code == 200
    assert r2.json()["deduplicated"] is True

    # Different payload hash -> 409 TRAINING_CONFLICT.
    diff_body = _finish_body(punches=[])
    r3 = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, json=diff_body
    )
    assert r3.status_code == 409
    assert r3.json()["code"] == "TRAINING_CONFLICT"

    # Track upload: segment 0 -> PARTIAL, duplicate -> deduplicated, conflict -> 409, seg 1 -> UPLOADED.
    seg0 = _gzip_ndjson_b64(_sample_points(1000, 3))
    t0 = client.put(
        f"/api/v1/athlete/training-runs/{rid}/track",
        headers=up_headers,
        json={
            "segment_key": "dev1:b1:0",
            "start_boot_id": "boot-1",
            "start_elapsed_ms": 1000,
            "points_gzip_base64": seg0,
            "expected_segment_keys": ["dev1:b1:0", "dev1:b1:1"],
        },
    )
    assert t0.status_code == 200
    assert t0.json()["track_status"] == "PARTIAL"
    assert t0.json()["missing_segment_keys"] == ["dev1:b1:1"]

    t0_dup = client.put(
        f"/api/v1/athlete/training-runs/{rid}/track",
        headers=up_headers,
        json={
            "segment_key": "dev1:b1:0",
            "start_boot_id": "boot-1",
            "start_elapsed_ms": 1000,
            "points_gzip_base64": seg0,
        },
    )
    assert t0_dup.status_code == 200
    assert t0_dup.json()["deduplicated"] is True

    t0_conflict = client.put(
        f"/api/v1/athlete/training-runs/{rid}/track",
        headers=up_headers,
        json={
            "segment_key": "dev1:b1:0",
            "start_boot_id": "boot-1",
            "start_elapsed_ms": 1000,
            "points_gzip_base64": _gzip_ndjson_b64(_sample_points(2000, 4)),
        },
    )
    assert t0_conflict.status_code == 409
    assert t0_conflict.json()["code"] == "TRACK_CONFLICT"

    t1 = client.put(
        f"/api/v1/athlete/training-runs/{rid}/track",
        headers=up_headers,
        json={
            "segment_key": "dev1:b1:1",
            "start_boot_id": "boot-1",
            "start_elapsed_ms": 5000,
            "points_gzip_base64": _gzip_ndjson_b64(_sample_points(5000, 3)),
        },
    )
    assert t1.status_code == 200
    assert t1.json()["track_status"] == "UPLOADED"
    assert t1.json()["missing_segment_keys"] == []

    # Detail and poster PNG work and write nothing under media/.
    detail = client.get(f"/api/v1/athlete/training-runs/{rid}", headers=ath_headers)
    assert detail.status_code == 200
    assert detail.json()["track_status"] == "UPLOADED"

    poster = client.get(f"/api/v1/athlete/training-runs/{rid}/poster.png", headers=ath_headers)
    assert poster.status_code == 200
    assert poster.headers["content-type"] == "image/png"
    img = Image.open(io.BytesIO(poster.content))
    assert img.width == 1080
    assert not list((settings.data_dir / "media").rglob("*")) if (settings.data_dir / "media").exists() else True

    # Run 2: cross-boot duration_ms=None & clock_anomaly=True, plus mock/coarse GPS fail.
    p2 = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers=ath_headers,
        json={"event_id": holder["event"], "client_training_id": "g14-run-2"},
    ).json()
    rid2 = p2["training_run_id"]
    up2 = {"Authorization": f"Bearer {p2['training_upload_token']}"}
    bad_punches = _valid_punches("boot-1")
    bad_punches[0]["is_mock_location"] = True
    bad_punches[1]["accuracy_m"] = 60.0
    cross = client.post(
        f"/api/v1/athlete/training-runs/{rid2}/finish",
        headers=up2,
        json=_finish_body(
            started_boot_id="boot-1", finished_boot_id="boot-2", punches=bad_punches
        ),
    )
    assert cross.status_code == 200
    cj = cross.json()
    assert cj["clock_anomaly"] is True
    assert cj["duration_ms"] is None
    assert cj["outcome"] == "INVALID"
    assert cj["punch_detail"][0]["attempts"][0]["gps_pass"] is False
    assert cj["punch_detail"][1]["attempts"][0]["gps_pass"] is False


def test_g15_physical_isolation_across_10_training_runs(tmp_path: Path) -> None:
    holder: dict[str, int] = {}

    def seed(db: Session) -> None:
        ev = _seed_event(db, status="ENDED", allow_post_event_training=True)
        ath = _seed_athlete(db)
        holder.update(event=ev.id, athlete=ath.id)

    client, settings, session_factory = _make_app(tmp_path, seed_fn=seed)
    admin_token, _ = issue_admin_token(settings)
    with session_factory() as db:
        athlete = db.get(Athlete, holder["athlete"])
        assert athlete is not None
        athlete_token, _ = issue_athlete_token(settings, athlete)
        ev_before = db.get(Event, holder["event"])
        assert ev_before is not None
        state_version_before = ev_before.state_version
        runs_before = db.scalar(select(func.count(Run.id)).where(Run.event_id == holder["event"]))

    history_before = client.get(
        f"/api/v1/admin/events/{holder['event']}/history",
        headers={"Authorization": f"Bearer {admin_token}"},
    ).json()

    ath_headers = {"Authorization": f"Bearer {athlete_token}"}
    for i in range(10):
        prep = client.post(
            "/api/v1/athlete/training-runs/prepare",
            headers=ath_headers,
            json={"event_id": holder["event"], "client_training_id": f"iso-{i}"},
        ).json()
        up_headers = {"Authorization": f"Bearer {prep['training_upload_token']}"}
        fin = client.post(
            f"/api/v1/athlete/training-runs/{prep['training_run_id']}/finish",
            headers=up_headers,
            json=_finish_body(expected_segment_keys=[f"d:b:{i}"]),
        )
        assert fin.status_code == 200
        trk = client.put(
            f"/api/v1/athlete/training-runs/{prep['training_run_id']}/track",
            headers=up_headers,
            json={
                "segment_key": f"d:b:{i}",
                "start_boot_id": "boot-1",
                "start_elapsed_ms": 1000,
                "points_gzip_base64": _gzip_ndjson_b64(_sample_points()),
            },
        )
        assert trk.status_code == 200

    history_after = client.get(
        f"/api/v1/admin/events/{holder['event']}/history",
        headers={"Authorization": f"Bearer {admin_token}"},
    ).json()
    assert history_after["leaderboard"] == history_before["leaderboard"]
    assert history_after["all_runs"] == history_before["all_runs"]

    with session_factory() as db:
        ev_after = db.get(Event, holder["event"])
        assert ev_after is not None
        assert ev_after.state_version == state_version_before
        runs_after = db.scalar(select(func.count(Run.id)).where(Run.event_id == holder["event"]))
        assert runs_after == runs_before == 0
        training_count = db.scalar(select(func.count(TrainingRun.id)))
        assert training_count == 10
        tracks = list(db.scalars(select(RunTrack)).all())
        assert len(tracks) == 10
        for track in tracks:
            assert track.owner_type == "TRAINING"
            assert track.run_id is None
            assert track.event_id is None
            assert track.training_run_id is not None


def test_g20_five_token_class_isolation(tmp_path: Path) -> None:
    holder: dict[str, int] = {}

    def seed(db: Session) -> None:
        ev = _seed_event(db, status="ENDED", allow_post_event_training=True)
        a1 = _seed_athlete(db, member_code="A101", name="甲")
        a2 = _seed_athlete(db, member_code="A102", name="乙")
        run = Run(
            event_id=ev.id,
            player_name="甲",
            bib="001",
            join_request_id="jr-1",
            device_id="dev-1",
            token_hash="placeholder",
            entry_mode="MEMBER",
            athlete_id=a1.id,
            track_status="NONE",
        )
        db.add(run)
        db.flush()
        holder.update(event=ev.id, a1=a1.id, a2=a2.id, run=run.id)

    client, settings, session_factory = _make_app(tmp_path, seed_fn=seed)
    run_token = derive_run_token(settings, holder["event"], holder["run"], 1)
    with session_factory() as db:
        run = db.get(Run, holder["run"])
        a1 = db.get(Athlete, holder["a1"])
        a2 = db.get(Athlete, holder["a2"])
        assert run is not None and a1 is not None and a2 is not None
        run.token_hash = token_digest(run_token)
        db.commit()
        athlete_token, _ = issue_athlete_token(settings, a1)
        other_athlete_token, _ = issue_athlete_token(settings, a2)

    admin_token, _ = issue_admin_token(settings)
    event_admin_token, _ = issue_event_admin_token(settings, holder["event"])

    p1 = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers={"Authorization": f"Bearer {athlete_token}"},
        json={"event_id": holder["event"], "client_training_id": "g20-1"},
    ).json()
    p2 = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers={"Authorization": f"Bearer {other_athlete_token}"},
        json={"event_id": holder["event"], "client_training_id": "g20-2"},
    ).json()
    training_token = p1["training_upload_token"]
    tid1, tid2 = p1["training_run_id"], p2["training_run_id"]

    # TrainingUpload token cannot call Admin / EventAdmin / Athlete / Run endpoints.
    tu_headers = {"Authorization": f"Bearer {training_token}"}
    assert client.get("/api/v1/admin/events", headers=tu_headers).status_code == 401
    assert (
        client.get(f"/api/v1/events/{holder['event']}/monitor", headers=tu_headers).status_code
        == 401
    )
    assert client.get("/api/v1/athlete/me", headers=tu_headers).status_code == 401
    assert client.get("/api/v1/athlete/training-courses", headers=tu_headers).status_code == 401
    assert client.get(f"/api/v1/athlete/training-runs/{tid1}", headers=tu_headers).status_code == 401
    assert (
        client.put(
            f"/api/v1/runs/{holder['run']}/track",
            headers=tu_headers,
            json={
                "segment_key": "x:1:0",
                "start_boot_id": "b",
                "start_elapsed_ms": 0,
                "points_gzip_base64": _gzip_ndjson_b64(_sample_points()),
            },
        ).status_code
        == 401
    )

    # TrainingUpload token bound to tid1 cannot submit/upload to tid2.
    assert (
        client.post(
            f"/api/v1/athlete/training-runs/{tid2}/finish",
            headers=tu_headers,
            json=_finish_body(),
        ).status_code
        == 401
    )

    # Other four token classes cannot call training finish or track endpoints.
    for foreign in (admin_token, event_admin_token, athlete_token, run_token):
        fh = {"Authorization": f"Bearer {foreign}"}
        assert (
            client.post(
                f"/api/v1/athlete/training-runs/{tid1}/finish",
                headers=fh,
                json=_finish_body(),
            ).status_code
            == 401
        )
        assert (
            client.put(
                f"/api/v1/athlete/training-runs/{tid1}/track",
                headers=fh,
                json={
                    "segment_key": "f:1:0",
                    "start_boot_id": "b",
                    "start_elapsed_ms": 0,
                    "points_gzip_base64": _gzip_ndjson_b64(_sample_points()),
                },
            ).status_code
            == 401
        )

    # Athlete 2 cannot view Athlete 1's training detail or poster.
    a2_headers = {"Authorization": f"Bearer {other_athlete_token}"}
    assert client.get(f"/api/v1/athlete/training-runs/{tid1}", headers=a2_headers).status_code == 403
    assert (
        client.get(f"/api/v1/athlete/training-runs/{tid1}/poster.png", headers=a2_headers).status_code
        == 403
    )


def test_r2_finish_verifies_canonical_payload_sha256(tmp_path: Path) -> None:
    holder: dict[str, int] = {}

    def seed(db: Session) -> None:
        ev = _seed_event(db, status="ENDED", allow_post_event_training=True)
        ath = _seed_athlete(db)
        holder.update(event=ev.id, athlete=ath.id)

    client, settings, session_factory = _make_app(tmp_path, seed_fn=seed)
    with session_factory() as db:
        athlete = db.get(Athlete, holder["athlete"])
        assert athlete is not None
        athlete_token, _ = issue_athlete_token(settings, athlete)

    prep = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers={"Authorization": f"Bearer {athlete_token}"},
        json={"event_id": holder["event"], "client_training_id": "r2-sha-1"},
    ).json()
    rid = prep["training_run_id"]
    up_headers = {"Authorization": f"Bearer {prep['training_upload_token']}"}

    # Tampered content that keeps the original digest is rejected on first submit.
    tampered = _finish_body()
    tampered["finished_at_device"] += 60_000
    bad = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, json=tampered
    )
    assert bad.status_code == 422
    assert bad.json()["code"] == "VALIDATION_ERROR"
    with session_factory() as db:
        run = db.get(TrainingRun, rid)
        assert run is not None
        assert run.status == "IN_PROGRESS"
        assert run.payload_sha256 is None

    # The correctly hashed payload still submits.
    body = _finish_body()
    ok = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, json=body
    )
    assert ok.status_code == 200
    assert ok.json()["deduplicated"] is False

    # Modified punches reusing the stored digest are rejected instead of deduplicated.
    tampered_replay = _finish_body(punches=[])
    tampered_replay["payload_sha256"] = body["payload_sha256"]
    replay_bad = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish",
        headers=up_headers,
        json=tampered_replay,
    )
    assert replay_bad.status_code == 422
    assert replay_bad.json()["code"] == "VALIDATION_ERROR"

    # Correct replay stays idempotent; changed content with a valid new digest conflicts.
    replay_ok = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, json=body
    )
    assert replay_ok.status_code == 200
    assert replay_ok.json()["deduplicated"] is True
    changed = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish",
        headers=up_headers,
        json=_finish_body(punches=[]),
    )
    assert changed.status_code == 409
    assert changed.json()["code"] == "TRAINING_CONFLICT"


def test_r3_finish_accepts_javascript_canonical_digest_and_replay(tmp_path: Path) -> None:
    holder: dict[str, int] = {}

    def seed(db: Session) -> None:
        ev = _seed_event(db, status="ENDED", allow_post_event_training=True)
        ath = _seed_athlete(db)
        holder.update(event=ev.id, athlete=ath.id)

    client, settings, session_factory = _make_app(tmp_path, seed_fn=seed)
    with session_factory() as db:
        athlete = db.get(Athlete, holder["athlete"])
        assert athlete is not None
        athlete_token, _ = issue_athlete_token(settings, athlete)

    prep = client.post(
        "/api/v1/athlete/training-runs/prepare",
        headers={"Authorization": f"Bearer {athlete_token}"},
        json={"event_id": holder["event"], "client_training_id": "r3-js-digest"},
    ).json()
    rid = prep["training_run_id"]
    up_headers = {
        "Authorization": f"Bearer {prep['training_upload_token']}",
        "Content-Type": "application/json",
    }

    # JavaScript JSON.stringify(8.0) emits 8; this fixture was generated with
    # Node's JSON.stringify (keys sorted) + SHA-256 and must stay accepted.
    punches = _valid_punches()
    for punch in punches:
        punch["accuracy_m"] = 8
    body = _finish_body(punches=punches)
    assert body["payload_sha256"] == (
        "44b2749a2e0961c8bba4a2a24ec73d9c7f92b4d7b6841b55a73ace0b0aa543e6"
    )
    raw = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(
        "utf-8"
    )
    first = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, content=raw
    )
    assert first.status_code == 200
    assert first.json()["deduplicated"] is False
    assert first.json()["outcome"] == "VALID"

    replay = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, content=raw
    )
    assert replay.status_code == 200
    assert replay.json()["deduplicated"] is True

    tampered_raw = raw.replace(b'"accuracy_m":8', b'"accuracy_m":9', 1)
    tampered = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, content=tampered_raw
    )
    assert tampered.status_code == 422
    assert tampered.json()["code"] == "VALIDATION_ERROR"

    changed_raw = raw.replace(b'"accuracy_m":8', b'"accuracy_m":9').replace(
        body["payload_sha256"].encode("ascii"),
        _canonical_payload_sha(
            {**{k: v for k, v in body.items() if k != "payload_sha256"},
             "punches": [{**punch, "accuracy_m": 9} for punch in punches]}
        ).encode("ascii"),
    )
    changed = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish", headers=up_headers, content=changed_raw
    )
    assert changed.status_code == 409
    assert changed.json()["code"] == "TRAINING_CONFLICT"


def test_r2_long_offline_submission_returns_410_window_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    holder: dict[str, int] = {}

    def seed(db: Session) -> None:
        ev = _seed_event(db, status="ENDED", allow_post_event_training=True)
        ath = _seed_athlete(db)
        holder.update(event=ev.id, athlete=ath.id)

    client, settings, session_factory = _make_app(tmp_path, seed_fn=seed)
    with session_factory() as db:
        athlete = db.get(Athlete, holder["athlete"])
        assert athlete is not None
        athlete_token, _ = issue_athlete_token(settings, athlete)

    t0 = utc_now_ms()
    with monkeypatch.context() as mp:
        mp.setattr("app.api.training.utc_now_ms", lambda: t0)
        mp.setattr("app.services.training.utc_now_ms", lambda: t0)
        prep = client.post(
            "/api/v1/athlete/training-runs/prepare",
            headers={"Authorization": f"Bearer {athlete_token}"},
            json={"event_id": holder["event"], "client_training_id": "r2-offline"},
        ).json()
    rid = prep["training_run_id"]

    # Re-sign the same claims with a timestamp far older than 73h wall-clock hours,
    # simulating a device that reconnects long after the fixed 72h window closed.
    old_signing_epoch = int(time.time()) - 10 * 86_400
    with monkeypatch.context() as mp:
        mp.setattr(
            TimestampSigner, "get_timestamp", lambda self: old_signing_epoch
        )
        aged_token = issue_training_upload_token(
            settings,
            athlete_id=holder["athlete"],
            training_run_id=rid,
            expires_at=prep["expires_at"],
        )
    up_headers = {"Authorization": f"Bearer {aged_token}"}

    t_expired = t0 + TRAINING_WINDOW_MS + 10 * 86_400_000
    monkeypatch.setattr("app.api.training.utc_now_ms", lambda: t_expired)
    monkeypatch.setattr("app.services.training.utc_now_ms", lambda: t_expired)

    fin = client.post(
        f"/api/v1/athlete/training-runs/{rid}/finish",
        headers=up_headers,
        json=_finish_body(),
    )
    assert fin.status_code == 410
    assert fin.json()["code"] == "TRAINING_WINDOW_CLOSED"

    trk = client.put(
        f"/api/v1/athlete/training-runs/{rid}/track",
        headers=up_headers,
        json={
            "segment_key": "dev1:b1:0",
            "start_boot_id": "boot-1",
            "start_elapsed_ms": 1000,
            "points_gzip_base64": _gzip_ndjson_b64(_sample_points()),
        },
    )
    assert trk.status_code == 410
    assert trk.json()["code"] == "TRAINING_WINDOW_CLOSED"
