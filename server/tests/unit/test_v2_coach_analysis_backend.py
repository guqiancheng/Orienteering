"""V2-COACH-ANALYSIS-BACKEND unit tests (G20, G24, G28, G29 + P6 contract)."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import math
import tracemalloc
import uuid
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import event as sa_event
from sqlalchemy.orm import Session

from app.api.admin_auth import issue_admin_token
from app.api.media import issue_event_admin_token
from app.config import Settings
from app.db import Base, create_db_engine, create_session_factory, get_db
from app.domain.geo import gcj02_to_wgs84
from app.main import create_app
from app.models import Athlete, BaseImage, Checkpoint, Event, Run, RunTrack, TrainingRun
from app.schemas import AnalysisScope, RegistrationMode
from app.services import analysis as analysis_service
from app.services.admin_pin import hash_admin_pin
from app.services.analysis import (
    HEATMAP_MAX_DIM,
    MAX_PREVIEW_OWNERS,
    PREVIEW_MAX_POINTS,
    build_event_analysis,
)
from app.services.athlete_auth import hash_pin as hash_athlete_pin
from app.services.athlete_auth import issue_athlete_token
from app.services.image_registration import (
    RegistrationControl,
    choose_origin,
    gcj02_to_metric,
    register_image_tracks,
)
from app.services.poster import (
    MAX_POSTER_PIXELS,
    POSTER_WIDTH,
    PosterHeatmap,
    PosterRow,
    render_event_poster,
)
from app.services.run_tokens import derive_run_token, token_digest
from app.services.training import issue_training_upload_token
from tests.heavy.sim_pc import evidence as poster_evidence

API = "/api/v1"
START_GCJ = (116.3960, 39.9070)
CONTROL_1_GCJ = (116.3970, 39.9070)
CONTROL_2_GCJ = (116.3980, 39.9070)
FINISH_GCJ = (116.3990, 39.9070)


def _make_app(tmp_path: Path, *, seed_fn=None) -> tuple[TestClient, Settings, Any, Any]:
    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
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
    return client, settings, session_factory, engine


def _seed_event(
    db: Session,
    *,
    name: str = "教练分析测试赛",
    map_mode: str = "ONLINE",
    status: str = "ENDED",
    with_base_image: bool = False,
    image_size: tuple[int, int] = (2000, 1000),
    markers: list[tuple[float, float] | None] | None = None,
    control_2_gcj: tuple[float, float] = CONTROL_2_GCJ,
) -> Event:
    event = Event(
        name=name,
        status=status,
        rule_version="RETAKE_V2",
        gps_radius_m=30,
        admin_pin_hash=hash_admin_pin("1234"),
        map_mode=map_mode,
        total_distance_m=400.0,
        state_version=3,
        max_runners=50,
        published_at=1_699_990_000_000,
        ended_at=1_700_000_000_000 if status == "ENDED" else None,
        allow_post_event_training=True,
    )
    db.add(event)
    db.flush()
    rows: list[Checkpoint] = [
        Checkpoint(event_id=event.id, kind="START", seq=0, lng_gcj02=START_GCJ[0], lat_gcj02=START_GCJ[1]),
        Checkpoint(
            event_id=event.id,
            kind="CONTROL",
            seq=1,
            code="31",
            lng_gcj02=CONTROL_1_GCJ[0],
            lat_gcj02=CONTROL_1_GCJ[1],
        ),
        Checkpoint(
            event_id=event.id,
            kind="CONTROL",
            seq=2,
            code="32",
            lng_gcj02=control_2_gcj[0],
            lat_gcj02=control_2_gcj[1],
        ),
        Checkpoint(event_id=event.id, kind="FINISH", seq=3, lng_gcj02=FINISH_GCJ[0], lat_gcj02=FINISH_GCJ[1]),
    ]
    if markers is not None:
        for row, marker in zip(rows, markers, strict=True):
            if marker is not None:
                row.image_x = marker[0]
                row.image_y = marker[1]
    db.add_all(rows)
    if map_mode == "IMAGE" and with_base_image:
        width, height = image_size
        db.add(
            BaseImage(
                event_id=event.id,
                storage_key=f"base/{event.id}/image.png",
                original_filename="map.png",
                mime_type="image/png",
                render_mode="BASE_MAP",
                size_bytes=1024,
                content_sha256="a" * 64,
                width_px=width,
                height_px=height,
                exif_orientation=1,
                created_at=1_699_900_000_000,
            )
        )
    db.flush()
    return event


def _seed_athlete(db: Session, *, member_code: str = "C001", name: str = "队员甲") -> Athlete:
    athlete = Athlete(
        member_code=member_code,
        name=name,
        group_name="男子公开组",
        pin_hash=hash_athlete_pin("654321"),
        is_active=True,
    )
    db.add(athlete)
    db.flush()
    return athlete


def _seed_race_run(
    db: Session,
    settings: Settings,
    event: Event,
    *,
    entry_mode: str = "MEMBER",
    athlete: Athlete | None = None,
    track_status: str = "UPLOADED",
    expected_track_segments: list[str] | None = None,
    started_elapsed_ms: int | None = 1000,
    finished_elapsed_ms: int | None = None,
    control_times: dict[int, int] | None = None,
    boot_id: str = "boot-1",
) -> tuple[Run, str]:
    result_detail = None
    if control_times is not None:
        result_detail = {
            "controls": [
                {
                    "seq": seq,
                    "passed": True,
                    "adopted_attempt": {
                        "captured_boot_id": boot_id,
                        "captured_elapsed_ms": elapsed_ms,
                    },
                }
                for seq, elapsed_ms in sorted(control_times.items())
            ]
        }
    run = Run(
        event_id=event.id,
        player_name="选手甲",
        bib=f"B-{uuid.uuid4().hex[:8]}",
        join_request_id=f"req-{uuid.uuid4().hex}",
        device_id="device-race",
        token_hash="pending",
        token_version=1,
        phase="CLOSED",
        outcome="VALID",
        upload_state="READY",
        finish_type="FINISHED",
        started_at_device=1_700_000_000_000,
        finished_at_device=1_700_000_200_000,
        started_boot_id=boot_id if started_elapsed_ms is not None else None,
        finished_boot_id=boot_id if finished_elapsed_ms is not None else None,
        started_elapsed_ms=started_elapsed_ms,
        finished_elapsed_ms=finished_elapsed_ms,
        clock_anomaly=False,
        entry_mode=entry_mode,
        athlete_id=athlete.id if athlete is not None else None,
        track_status=track_status,
        expected_track_segments=expected_track_segments,
        result_detail=result_detail,
    )
    db.add(run)
    db.flush()
    token = derive_run_token(settings, event.id, run.id, run.token_version)
    run.token_hash = token_digest(token)
    db.flush()
    return run, token


def _seed_training_run(
    db: Session,
    event: Event,
    athlete: Athlete,
    *,
    track_status: str = "UPLOADED",
    expected_track_segments: list[str] | None = None,
    started_elapsed_ms: int | None = 1000,
    finished_elapsed_ms: int | None = None,
    control_times: dict[int, int] | None = None,
    boot_id: str = "boot-1",
) -> TrainingRun:
    punch_detail = None
    if control_times is not None:
        punch_detail = [
            {
                "seq": seq,
                "passed": True,
                "adopted_attempt_seq": 1,
                "attempts": [
                    {
                        "attempt_seq": 1,
                        "captured_boot_id": boot_id,
                        "captured_elapsed_ms": elapsed_ms,
                    }
                ],
            }
            for seq, elapsed_ms in sorted(control_times.items())
        ]
    training = TrainingRun(
        event_id=event.id,
        athlete_id=athlete.id,
        client_training_id=f"cid-{uuid.uuid4().hex}",
        status="SUBMITTED",
        rule_version="RETAKE_V2",
        payload_sha256="b" * 64,
        started_at_device=1_700_000_000_000,
        started_boot_id=boot_id if started_elapsed_ms is not None else None,
        started_elapsed_ms=started_elapsed_ms,
        server_started_at=1_700_000_001_000,
        finished_at_device=1_700_000_200_000,
        finished_boot_id=boot_id if finished_elapsed_ms is not None else None,
        finished_elapsed_ms=finished_elapsed_ms,
        duration_ms=180_000,
        clock_anomaly=False,
        outcome="VALID",
        punch_detail=punch_detail,
        track_status=track_status,
        expected_track_segments=expected_track_segments,
        prepared_at=1_700_000_000_000,
        expires_at=1_700_300_000_000,
    )
    db.add(training)
    db.flush()
    return training


def _gcj_point(gcj: tuple[float, float], elapsed_ms: int, *, accuracy_m: float = 5.0) -> dict[str, Any]:
    lng_wgs84, lat_wgs84 = gcj02_to_wgs84(gcj[0], gcj[1])
    return {
        "lng_wgs84": lng_wgs84,
        "lat_wgs84": lat_wgs84,
        "accuracy_m": accuracy_m,
        "elapsed_ms": elapsed_ms,
        "captured_at_device": 1_700_000_000_000 + elapsed_ms,
    }


def _add_race_track(
    db: Session,
    run: Run,
    *,
    points: list[dict[str, Any]],
    segment_key: str = "dev1:boot-1:0",
    segment_seq: int = 1,
    start_boot_id: str = "boot-1",
    start_elapsed_ms: int = 1000,
    uploaded_at: int = 1_000,
) -> RunTrack:
    raw = "\n".join(json.dumps(point) for point in points).encode("utf-8")
    track = RunTrack(
        owner_type="RACE",
        run_id=run.id,
        event_id=run.event_id,
        training_run_id=None,
        segment_key=segment_key,
        segment_seq=segment_seq,
        start_boot_id=start_boot_id,
        start_elapsed_ms=start_elapsed_ms,
        content_sha256=hashlib.sha256(raw + segment_key.encode("utf-8")).hexdigest(),
        point_count=len(points),
        cleaned_point_count=len(points),
        total_distance_m=200.0,
        points_blob=gzip.compress(raw),
        uploaded_at=uploaded_at,
    )
    db.add(track)
    db.flush()
    return track


def _add_training_track(
    db: Session,
    training: TrainingRun,
    *,
    points: list[dict[str, Any]],
    segment_key: str = "dev1:boot-1:0",
    segment_seq: int = 1,
    start_boot_id: str = "boot-1",
    start_elapsed_ms: int = 1000,
    uploaded_at: int = 1_000,
) -> RunTrack:
    raw = "\n".join(json.dumps(point) for point in points).encode("utf-8")
    track = RunTrack(
        owner_type="TRAINING",
        run_id=None,
        event_id=None,
        training_run_id=training.id,
        segment_key=segment_key,
        segment_seq=segment_seq,
        start_boot_id=start_boot_id,
        start_elapsed_ms=start_elapsed_ms,
        content_sha256=hashlib.sha256(raw + segment_key.encode("utf-8")).hexdigest(),
        point_count=len(points),
        cleaned_point_count=len(points),
        total_distance_m=200.0,
        points_blob=gzip.compress(raw),
        uploaded_at=uploaded_at,
    )
    db.add(track)
    db.flush()
    return track


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _similarity_controls(
    gcj_coords: list[tuple[float, float]],
    *,
    width_px: int,
    height_px: int,
    scale: float = 0.5,
    theta: float = 0.3,
    tx: float = 300.0,
    ty: float = 200.0,
    north_up: bool = True,
) -> tuple[list[RegistrationControl], list[list[float]]]:
    crude = [
        RegistrationControl(image_x=0.5, image_y=0.5, lng_gcj02=lng, lat_gcj02=lat)
        for lng, lat in gcj_coords
    ]
    origin = choose_origin(crude)
    assert origin is not None
    a = scale * math.cos(theta)
    b = scale * math.sin(theta)
    controls: list[RegistrationControl] = []
    for lng, lat in gcj_coords:
        east, north = gcj02_to_metric(lng, lat, origin)
        if north_up:
            # North-up picture: pixel y grows southward (textbook map convention).
            px = a * east + b * north + tx
            py = b * east - a * north + ty
        else:
            # Mirrored/rotated orientation-preserving plane kept for compatibility.
            px = a * east - b * north + tx
            py = b * east + a * north + ty
        controls.append(
            RegistrationControl(
                image_x=px / width_px,
                image_y=py / height_px,
                lng_gcj02=lng,
                lat_gcj02=lat,
            )
        )
    matrix = [[a, b, tx], [b, -a, ty]] if north_up else [[a, -b, tx], [b, a, ty]]
    return controls, matrix


def _affine_controls(
    gcj_coords: list[tuple[float, float]],
    *,
    width_px: int,
    height_px: int,
    matrix: list[list[float]],
) -> list[RegistrationControl]:
    crude = [
        RegistrationControl(image_x=0.5, image_y=0.5, lng_gcj02=lng, lat_gcj02=lat)
        for lng, lat in gcj_coords
    ]
    origin = choose_origin(crude)
    assert origin is not None
    controls: list[RegistrationControl] = []
    for lng, lat in gcj_coords:
        east, north = gcj02_to_metric(lng, lat, origin)
        px = matrix[0][0] * east + matrix[0][1] * north + matrix[0][2]
        py = matrix[1][0] * east + matrix[1][1] * north + matrix[1][2]
        controls.append(
            RegistrationControl(
                image_x=px / width_px,
                image_y=py / height_px,
                lng_gcj02=lng,
                lat_gcj02=lat,
            )
        )
    return controls


def test_g24_image_registration_similarity_affine_and_degraded() -> None:
    width, height = 2000, 1000
    gcj_three = [(116.4000, 39.9000), (116.4010, 39.9012), (116.3998, 39.9018)]
    controls, expected_matrix = _similarity_controls(
        gcj_three, width_px=width, height_px=height
    )
    result = register_image_tracks(controls, width_px=width, height_px=height)
    assert result.mode == RegistrationMode.SIMILARITY
    assert result.point_count == 3
    assert result.rms_m is not None and result.rms_m < 1e-6
    assert len(result.matrix) == 2 and all(len(row) == 3 for row in result.matrix)
    for row_index in range(2):
        for column_index in range(3):
            assert result.matrix[row_index][column_index] == pytest.approx(
                expected_matrix[row_index][column_index], abs=1e-6
            )
    assert result.degraded_reason is None

    direct_controls, direct_matrix = _similarity_controls(
        gcj_three, width_px=width, height_px=height, north_up=False
    )
    direct = register_image_tracks(direct_controls, width_px=width, height_px=height)
    assert direct.mode == RegistrationMode.SIMILARITY
    assert direct.rms_m is not None and direct.rms_m < 1e-6
    for row_index in range(2):
        for column_index in range(3):
            assert direct.matrix[row_index][column_index] == pytest.approx(
                direct_matrix[row_index][column_index], abs=1e-6
            )

    gcj_four = [
        (116.3990, 39.9060),
        (116.4010, 39.9060),
        (116.3990, 39.9080),
        (116.4010, 39.9080),
    ]
    affine_matrix = [[0.4, 0.1, 250.0], [-0.15, 0.35, 180.0]]
    affine_controls = _affine_controls(
        gcj_four, width_px=width, height_px=height, matrix=affine_matrix
    )
    origin = choose_origin(affine_controls)
    assert origin is not None
    metric_points = [gcj02_to_metric(c.lng_gcj02, c.lat_gcj02, origin) for c in affine_controls]
    extent = (
        min(point[0] for point in metric_points) - 5.0,
        min(point[1] for point in metric_points) - 5.0,
        max(point[0] for point in metric_points) + 5.0,
        max(point[1] for point in metric_points) + 5.0,
    )
    affine = register_image_tracks(
        affine_controls,
        width_px=width,
        height_px=height,
        track_extent_m=extent,
    )
    assert affine.mode == RegistrationMode.AFFINE
    assert affine.point_count == 4
    assert affine.rms_m is not None and affine.rms_m < 1e-6
    assert affine.rank == 3
    assert affine.condition_number is not None and math.isfinite(affine.condition_number)
    assert affine.condition_number < 1e6
    assert affine.coverage_ratio is not None
    assert 0.85 <= affine.coverage_ratio <= 1.0
    for row_index in range(2):
        for column_index in range(3):
            assert affine.matrix[row_index][column_index] == pytest.approx(
                affine_matrix[row_index][column_index], abs=1e-6
            )

    # Coverage below 5% degrades without overlay matrix.
    huge_extent = (
        extent[0] - 5000.0,
        extent[1] - 5000.0,
        extent[2] + 5000.0,
        extent[3] + 5000.0,
    )
    low_coverage = register_image_tracks(
        affine_controls,
        width_px=width,
        height_px=height,
        track_extent_m=huge_extent,
    )
    assert low_coverage.mode == RegistrationMode.DEGRADED
    assert low_coverage.matrix == []
    assert low_coverage.degraded_reason == "LOW_COVERAGE"

    # Fewer than three controls degrades.
    two = register_image_tracks(controls[:2], width_px=width, height_px=height)
    assert two.mode == RegistrationMode.DEGRADED
    assert two.point_count == 2
    assert two.matrix == []
    assert two.degraded_reason == "INSUFFICIENT_CONTROL_POINTS"

    # Three collinear pixel markers degrade.
    collinear_controls = [
        RegistrationControl(0.1, 0.2, 116.4000, 39.9000),
        RegistrationControl(0.5, 0.4, 116.4010, 39.9010),
        RegistrationControl(0.9, 0.6, 116.4020, 39.9005),
    ]
    collinear = register_image_tracks(collinear_controls, width_px=width, height_px=height)
    assert collinear.mode == RegistrationMode.DEGRADED
    assert collinear.matrix == []
    assert collinear.degraded_reason == "COLLINEAR_CONTROL_POINTS"

    # Four collinear control coordinates are rank deficient.
    rank_controls = [
        RegistrationControl(0.2 + index * 0.2, 0.5, 116.3960 + index * 0.0005, 39.9070)
        for index in range(4)
    ]
    rank_deficient = register_image_tracks(rank_controls, width_px=width, height_px=height)
    assert rank_deficient.mode == RegistrationMode.DEGRADED
    assert rank_deficient.matrix == []
    assert rank_deficient.degraded_reason == "RANK_DEFICIENT"

    # Four nearly collinear controls exceed the condition-number threshold.
    near_collinear_controls = _affine_controls(
        [
            (116.3960 + index * 0.0005, 39.9070 + (1e-10 if index == 2 else 0.0))
            for index in range(4)
        ],
        width_px=width,
        height_px=height,
        matrix=[[2.0, 0.0, 1000.0], [0.0, 2.0, 500.0]],
    )
    ill_conditioned = register_image_tracks(
        near_collinear_controls, width_px=width, height_px=height
    )
    assert ill_conditioned.mode == RegistrationMode.DEGRADED
    assert ill_conditioned.matrix == []
    assert ill_conditioned.degraded_reason == "ILL_CONDITIONED"


def test_g24_north_up_non_square_similarity_and_rms_regression() -> None:
    width, height = 2000, 1000
    gcj_three = [(116.4000, 39.9000), (116.4010, 39.9012), (116.3998, 39.9018)]
    controls, expected_matrix = _similarity_controls(
        gcj_three, width_px=width, height_px=height
    )
    result = register_image_tracks(controls, width_px=width, height_px=height)
    assert result.mode == RegistrationMode.SIMILARITY
    assert result.point_count == 3
    assert result.rms_m is not None and result.rms_m < 1e-6
    for row_index in range(2):
        for column_index in range(3):
            assert result.matrix[row_index][column_index] == pytest.approx(
                expected_matrix[row_index][column_index], abs=1e-6
            )
    determinant = (
        result.matrix[0][0] * result.matrix[1][1]
        - result.matrix[0][1] * result.matrix[1][0]
    )
    assert determinant < 0.0

    # Regression for the original R1 failure: north-up pixel markers on a
    # square base image have y increasing southward and must fit the reflected
    # similarity instead of reporting a huge metric RMS.
    north_up = [
        RegistrationControl(image_x=0.2, image_y=0.8, lng_gcj02=120.0, lat_gcj02=30.0),
        RegistrationControl(image_x=0.8, image_y=0.8, lng_gcj02=120.001, lat_gcj02=30.0),
        RegistrationControl(image_x=0.2, image_y=0.2, lng_gcj02=120.0, lat_gcj02=30.001),
    ]
    fitted = register_image_tracks(north_up, width_px=1000, height_px=1000)
    assert fitted.mode == RegistrationMode.SIMILARITY
    assert fitted.rms_m is not None and fitted.rms_m < 5.0
    assert fitted.rms_m < 118.88
    assert fitted.matrix[0][0] == pytest.approx(5.75, abs=0.1)
    assert fitted.matrix[1][1] == pytest.approx(-5.75, abs=0.1)
    determinant = (
        fitted.matrix[0][0] * fitted.matrix[1][1]
        - fitted.matrix[0][1] * fitted.matrix[1][0]
    )
    assert determinant < 0.0


def test_g20_analysis_segments_and_arbitration_token_isolation(tmp_path: Path) -> None:
    holder: dict[str, Any] = {}

    def seed(db: Session) -> None:
        event_one = _seed_event(db, name="赛事一")
        event_two = _seed_event(db, name="赛事二")
        athlete = _seed_athlete(db)
        training = _seed_training_run(db, event_one, athlete, started_elapsed_ms=None)
        holder.update(
            event_one=event_one.id,
            event_two=event_two.id,
            athlete=athlete.id,
            training_run=training.id,
        )

    client, settings, session_factory, _engine = _make_app(tmp_path, seed_fn=seed)
    with session_factory() as db:
        event_one = db.get(Event, holder["event_one"])
        event_two = db.get(Event, holder["event_two"])
        athlete = db.get(Athlete, holder["athlete"])
        assert event_one is not None and event_two is not None and athlete is not None
        run, run_token = _seed_race_run(db, settings, event_one, athlete=athlete)
        race_track = _add_race_track(
            db,
            run,
            points=[
                _gcj_point(START_GCJ, 0),
                _gcj_point(CONTROL_1_GCJ, 30_000),
                _gcj_point(FINISH_GCJ, 60_000),
            ],
        )
        assert race_track.id is not None
        db.commit()
        run_id = run.id

    admin_token, _ = issue_admin_token(settings)
    event_one_token, _ = issue_event_admin_token(settings, holder["event_one"])
    event_two_token, _ = issue_event_admin_token(settings, holder["event_two"])
    athlete_token, _ = issue_athlete_token(settings, athlete)
    upload_token = issue_training_upload_token(
        settings,
        athlete_id=holder["athlete"],
        training_run_id=holder["training_run"],
        expires_at=1_900_000_000_000,
    )
    headers_by_name = {
        "admin": _bearer(admin_token),
        "event_one_admin": _bearer(event_one_token),
        "event_two_admin": _bearer(event_two_token),
        "athlete": _bearer(athlete_token),
        "training_upload": _bearer(upload_token),
        "run": _bearer(run_token),
    }

    analysis_url = f"{API}/admin/events/{holder['event_one']}/analysis"
    segments_url = f"{API}/admin/tracks/RACE/{run_id}/segments"
    reference_url = f"{API}/admin/runs/{run_id}/track-reference"

    assert client.get(analysis_url).status_code == 401
    assert client.get(segments_url).status_code == 401
    assert client.get(reference_url).status_code == 401

    # Web admin only for analysis and lazy segments.
    assert client.get(analysis_url, headers=headers_by_name["admin"]).status_code == 200
    assert client.get(segments_url, headers=headers_by_name["admin"]).status_code == 200
    for name in ("event_one_admin", "athlete", "training_upload", "run"):
        assert client.get(analysis_url, headers=headers_by_name[name]).status_code in (401, 403)
        assert client.get(segments_url, headers=headers_by_name[name]).status_code in (401, 403)

    # Arbitration reference: web admin + same-event event admin only.
    assert client.get(reference_url, headers=headers_by_name["admin"]).status_code == 200
    same_event = client.get(reference_url, headers=headers_by_name["event_one_admin"])
    assert same_event.status_code == 200
    assert same_event.json()["run_id"] == run_id
    assert same_event.json()["event_id"] == holder["event_one"]
    assert same_event.json()["athlete_id"] == holder["athlete"]
    assert same_event.json()["track_status"] == "UPLOADED"
    assert len(same_event.json()["segments"]) == 1
    assert len(same_event.json()["segments"][0]["points"]) == 3
    assert same_event.json()["registration"] is None
    cross_event = client.get(reference_url, headers=headers_by_name["event_two_admin"])
    assert cross_event.status_code == 403
    for name in ("athlete", "training_upload", "run"):
        assert client.get(reference_url, headers=headers_by_name[name]).status_code in (401, 403)

    # Unknown run and expired/invalid tokens stay in the shared error contract.
    missing = client.get(
        f"{API}/admin/runs/999999/track-reference",
        headers=headers_by_name["admin"],
    )
    assert missing.status_code == 404
    assert missing.json()["code"] == "RUN_NOT_FOUND"
    bad = client.get(analysis_url, headers=_bearer("not-a-token"))
    assert bad.status_code == 401


def test_p6_analysis_scope_detours_hotspots_previews_and_cache_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    holder: dict[str, Any] = {}
    settings_holder: dict[str, Settings] = {}

    def seed(db: Session) -> None:
        settings = settings_holder["settings"]
        event = _seed_event(db, name="聚合测试赛")
        athlete = _seed_athlete(db)
        race_run, _ = _seed_race_run(
            db,
            settings,
            event,
            athlete=athlete,
            started_elapsed_ms=1000,
            finished_elapsed_ms=181_000,
            control_times={1: 61_000, 2: 121_000},
        )
        race_points = [
            _gcj_point(START_GCJ, 0),
            _gcj_point(CONTROL_1_GCJ, 60_000),
            _gcj_point(CONTROL_2_GCJ, 120_000),
            _gcj_point(FINISH_GCJ, 180_000),
        ]
        _add_race_track(db, race_run, points=race_points, uploaded_at=1_000)

        training = _seed_training_run(
            db,
            event,
            athlete,
            started_elapsed_ms=1000,
            finished_elapsed_ms=181_000,
            control_times={1: 61_000, 2: 121_000},
        )
        _add_training_track(db, training, points=race_points, uploaded_at=2_500)

        # Stationary runs create a clustered stop hotspot.
        for index in range(2):
            stop_run, _ = _seed_race_run(
                db,
                settings,
                event,
                athlete=athlete,
                started_elapsed_ms=None,
            )
            stop_points = [_gcj_point(START_GCJ, second * 1000) for second in range(21)]
            stop_points.append(_gcj_point((116.39630, 39.90700), 21_000))
            stop_points.append(_gcj_point((116.39660, 39.90700), 22_000))
            _add_race_track(
                db,
                stop_run,
                points=stop_points,
                segment_key=f"dev{index}:boot-{index}:0",
                start_boot_id=f"boot-{index}",
                uploaded_at=3_000 + index,
            )
        holder.update(
            event=event.id,
            athlete=athlete.id,
            race_run=race_run.id,
            training_run=training.id,
        )

    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    settings_holder["settings"] = settings
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as db:
        seed(db)
        db.commit()

    with session_factory() as db:
        event = db.get(Event, holder["event"])
        assert event is not None
        race_only = build_event_analysis(db, event, scope=AnalysisScope.RACE)
        assert race_only.scope == AnalysisScope.RACE
        assert race_only.track_count == 3
        assert race_only.segment_count == 3
        assert race_only.point_count == 4 + 21 + 2 + 21 + 2
        assert race_only.max_uploaded_at == 3_001
        assert race_only.entry_modes == ["MEMBER"]
        assert [preview.owner_type for preview in race_only.previews] == ["RACE"] * 3
        assert race_only.previews[0].point_count == 4
        assert race_only.previews[0].decimation_step == 1
        assert race_only.heatmap is not None
        assert race_only.heatmap.cols <= HEATMAP_MAX_DIM
        assert race_only.heatmap.rows <= HEATMAP_MAX_DIM
        assert race_only.heatmap.cols * race_only.heatmap.rows <= HEATMAP_MAX_DIM * HEATMAP_MAX_DIM
        assert len(race_only.heatmap.values) == race_only.heatmap.cols * race_only.heatmap.rows
        assert race_only.heatmap.max_value > 0
        assert sum(race_only.heatmap.values) == pytest.approx(race_only.point_count)
        assert race_only.registration is None
        assert len(race_only.leg_detours) == 3
        for leg in race_only.leg_detours:
            assert leg.sample_count == 1
            assert leg.avg_track_distance_m is not None
            assert leg.avg_track_distance_m >= leg.direct_distance_m * 0.99
            assert leg.detour_ratio is not None
            assert 0.99 <= leg.detour_ratio <= 1.05
        assert len(race_only.stop_hotspots) == 1
        hotspot = race_only.stop_hotspots[0]
        assert hotspot.count == 2
        assert hotspot.avg_pause_ms == pytest.approx(20_000, abs=500)
        assert hotspot.lng_gcj02 == pytest.approx(START_GCJ[0], abs=2e-5)
        assert hotspot.lat_gcj02 == pytest.approx(START_GCJ[1], abs=2e-5)

        training_only = build_event_analysis(db, event, scope=AnalysisScope.TRAINING)
        assert training_only.track_count == 1
        assert training_only.entry_modes == ["MEMBER"]
        assert [preview.owner_type for preview in training_only.previews] == ["TRAINING"]
        assert training_only.previews[0].point_count == 4
        assert len(training_only.leg_detours) == 3
        assert training_only.leg_detours[0].sample_count == 1

        compare = build_event_analysis(db, event, scope=AnalysisScope.COMPARE)
        assert compare.track_count == 4
        assert compare.segment_count == 4
        assert [preview.owner_type for preview in compare.previews] == [
            "RACE",
            "RACE",
            "RACE",
            "TRAINING",
        ]
        assert compare.entry_modes == ["MEMBER"]

        # Cache key is stable until max(uploaded_at) changes.
        assert race_only.cache_key == build_event_analysis(
            db, event, scope=AnalysisScope.RACE
        ).cache_key
        race_run = db.get(Run, holder["race_run"])
        assert race_run is not None
        _add_race_track(
            db,
            race_run,
            points=[_gcj_point(START_GCJ, 181_000)],
            segment_key="dev9:boot-9:0",
            segment_seq=2,
            start_boot_id="boot-9",
            start_elapsed_ms=182_000,
            uploaded_at=9_999,
        )
        db.commit()
        refreshed = build_event_analysis(db, event, scope=AnalysisScope.RACE)
        assert refreshed.max_uploaded_at == 9_999
        assert refreshed.cache_key != race_only.cache_key

        # Inline previews are capped by owner count while counters stay exact.
        monkeypatch.setattr(analysis_service, "MAX_PREVIEW_OWNERS", 2)
        capped_previews = build_event_analysis(db, event, scope=AnalysisScope.COMPARE)
        assert capped_previews.track_count == 4
        assert capped_previews.point_count == compare.point_count + 1
        assert len(capped_previews.previews) == 2

    admin_token, _ = issue_admin_token(settings)
    client = TestClient(create_app(settings=settings))

    def _override_get_db():
        with session_factory() as db:
            yield db

    client.app.dependency_overrides[get_db] = _override_get_db  # type: ignore[union-attr]
    response = client.get(
        f"{API}/admin/events/{holder['event']}/analysis",
        headers=_bearer(admin_token),
        params={"scope": "COMPARE"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["event_id"] == holder["event"]
    assert body["scope"] == "COMPARE"
    assert body["track_count"] == 4
    assert body["max_uploaded_at"] == 9_999
    assert body["cache_key"].startswith(f"analysis:v1:{holder['event']}:COMPARE:")
    invalid_scope = client.get(
        f"{API}/admin/events/{holder['event']}/analysis",
        headers=_bearer(admin_token),
        params={"scope": "UNKNOWN"},
    )
    assert invalid_scope.status_code == 422


def test_p6_lazy_segments_order_breaks_and_training_lookup(tmp_path: Path) -> None:
    holder: dict[str, Any] = {}
    settings_holder: dict[str, Settings] = {}

    def seed(db: Session) -> None:
        event = _seed_event(db, name="分段懒加载赛")
        athlete = _seed_athlete(db)
        race_run, _ = _seed_race_run(
            db,
            settings_holder["settings"],
            event,
            athlete=athlete,
            expected_track_segments=["devA:b1:0", "devA:b2:1"],
        )
        _add_race_track(
            db,
            race_run,
            points=[_gcj_point(START_GCJ, 0), _gcj_point(START_GCJ, 1000)],
            segment_key="devA:b1:0",
            segment_seq=1,
            start_boot_id="boot-1",
            start_elapsed_ms=1000,
            uploaded_at=100,
        )
        _add_race_track(
            db,
            race_run,
            points=[_gcj_point(CONTROL_1_GCJ, 0)],
            segment_key="devA:b2:1",
            segment_seq=2,
            start_boot_id="boot-2",
            start_elapsed_ms=1000,
            uploaded_at=200,
        )
        training = _seed_training_run(
            db,
            event,
            athlete,
            expected_track_segments=["devA:b1:0"],
        )
        _add_training_track(
            db,
            training,
            points=[_gcj_point(CONTROL_2_GCJ, 0), _gcj_point(FINISH_GCJ, 500)],
            segment_key="devA:b1:0",
            segment_seq=1,
            start_boot_id="boot-1",
            start_elapsed_ms=2000,
            uploaded_at=300,
        )
        holder.update(
            event=event.id,
            athlete=athlete.id,
            race_run=race_run.id,
            training_run=training.id,
        )

    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    settings_holder["settings"] = settings
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as db:
        seed(db)
        db.commit()

    app = create_app(settings=settings)

    def _override_get_db():
        with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = _override_get_db
    client = TestClient(app)
    admin_token, _ = issue_admin_token(settings)
    headers = _bearer(admin_token)

    race = client.get(
        f"{API}/admin/tracks/RACE/{holder['race_run']}/segments", headers=headers
    )
    assert race.status_code == 200
    race_body = race.json()
    assert race_body["owner_type"] == "RACE"
    assert race_body["owner_id"] == holder["race_run"]
    assert race_body["event_id"] == holder["event"]
    assert race_body["track_status"] == "UPLOADED"
    assert race_body["expected_track_segments"] == ["devA:b1:0", "devA:b2:1"]
    assert race_body["max_uploaded_at"] == 200
    segments = race_body["segments"]
    assert [segment["segment_key"] for segment in segments] == ["devA:b1:0", "devA:b2:1"]
    assert segments[0]["break_before"] is False
    assert segments[0]["break_reason"] is None
    assert segments[1]["break_before"] is True
    assert segments[1]["break_reason"] == "BOOT_CHANGE"
    assert len(segments[0]["points"]) == 2
    assert segments[0]["points"][0]["elapsed_ms"] == 0

    training = client.get(
        f"{API}/admin/tracks/TRAINING/{holder['training_run']}/segments", headers=headers
    )
    assert training.status_code == 200
    training_body = training.json()
    assert training_body["owner_type"] == "TRAINING"
    assert training_body["event_id"] == holder["event"]
    assert training_body["max_uploaded_at"] == 300
    assert len(training_body["segments"]) == 1
    assert len(training_body["segments"][0]["points"]) == 2

    assert (
        client.get(f"{API}/admin/tracks/RACE/999999/segments", headers=headers).status_code
        == 404
    )
    assert (
        client.get(
            f"{API}/admin/tracks/TRAINING/999999/segments", headers=headers
        ).status_code
        == 404
    )
    assert (
        client.get(f"{API}/admin/tracks/UNKNOWN/1/segments", headers=headers).status_code
        == 422
    )


def test_p6_track_reference_image_registration_and_thresholds(tmp_path: Path) -> None:
    holder: dict[str, Any] = {}
    settings_holder: dict[str, Settings] = {}
    width, height = 2000, 1000

    def seed(db: Session) -> None:
        three = [
            (START_GCJ[0], START_GCJ[1]),
            (CONTROL_1_GCJ[0], CONTROL_1_GCJ[1]),
            (CONTROL_2_GCJ[0], 39.9090),
        ]
        controls, _expected = _similarity_controls(
            three, width_px=width, height_px=height, tx=600.0, ty=300.0
        )
        markers = [(control.image_x, control.image_y) for control in controls]
        image_event = _seed_event(
            db,
            name="图像配准赛",
            map_mode="IMAGE",
            with_base_image=True,
            image_size=(width, height),
            markers=[markers[0], markers[1], markers[2], None],
            control_2_gcj=three[2],
        )
        online_event = _seed_event(db, name="在线赛")
        athlete = _seed_athlete(db)
        image_run, _ = _seed_race_run(
            db,
            settings_holder["settings"],
            image_event,
            athlete=athlete,
            expected_track_segments=["dev1:boot-1:0"],
        )
        _add_race_track(
            db,
            image_run,
            points=[
                _gcj_point(START_GCJ, 0),
                _gcj_point(CONTROL_1_GCJ, 30_000),
                _gcj_point(FINISH_GCJ, 60_000),
            ],
        )
        online_run, _ = _seed_race_run(
            db, settings_holder["settings"], online_event, athlete=athlete
        )
        holder.update(
            image_event=image_event.id,
            online_event=online_event.id,
            athlete=athlete.id,
            image_run=image_run.id,
            online_run=online_run.id,
            controls=[
                [control.image_x, control.image_y, control.lng_gcj02, control.lat_gcj02]
                for control in controls
            ],
        )

    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    settings_holder["settings"] = settings
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as db:
        seed(db)
        db.commit()

    app = create_app(settings=settings)

    def _override_get_db():
        with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = _override_get_db
    client = TestClient(app)
    admin_token, _ = issue_admin_token(settings)
    headers = _bearer(admin_token)

    reference = client.get(
        f"{API}/admin/runs/{holder['image_run']}/track-reference", headers=headers
    )
    assert reference.status_code == 200
    body = reference.json()
    assert body["run_id"] == holder["image_run"]
    assert body["expected_track_segments"] == ["dev1:boot-1:0"]
    registration = body["registration"]
    assert registration["mode"] == "SIMILARITY"
    assert registration["point_count"] == 3
    assert registration["rms_m"] < 1e-6
    assert len(registration["matrix"]) == 2

    analysis = client.get(
        f"{API}/admin/events/{holder['image_event']}/analysis",
        headers=headers,
    )
    assert analysis.status_code == 200
    analysis_body = analysis.json()
    assert analysis_body["registration"]["mode"] == "SIMILARITY"
    assert analysis_body["registration"]["point_count"] == 3
    assert analysis_body["registration"]["rms_m"] < 1e-6

    online_reference = client.get(
        f"{API}/admin/runs/{holder['online_run']}/track-reference", headers=headers
    )
    assert online_reference.status_code == 200
    assert online_reference.json()["registration"] is None


def test_g28_analysis_90k_points_query_count_memory_and_grid_bounds(tmp_path: Path) -> None:
    holder: dict[str, Any] = {}
    settings_holder: dict[str, Settings] = {}
    point_count_per_owner = 30_000
    owner_count = 3
    tiny_point_count_per_owner = 1_000

    def _generate_points(owner_index: int, count: int) -> list[dict[str, Any]]:
        base_lng = 116.3900 + owner_index * 0.001
        base_lat = 39.9000
        return [
            {
                "lng_wgs84": base_lng + (index % 1000) * 1e-5,
                "lat_wgs84": base_lat + (index // 1000) * 1e-5,
                "accuracy_m": 5.0,
                "elapsed_ms": index * 1000,
                "captured_at_device": 1_700_000_000_000 + index * 1000,
            }
            for index in range(count)
        ]

    def seed(db: Session) -> None:
        event = _seed_event(db, name="九万点分析赛")
        tiny_event = _seed_event(db, name="小样本三选手赛")
        small_event = _seed_event(db, name="小样本赛")
        athlete = _seed_athlete(db)
        for index in range(owner_count):
            run, _ = _seed_race_run(
                db,
                settings_holder["settings"],
                event,
                athlete=athlete,
                started_elapsed_ms=None,
            )
            _add_race_track(
                db,
                run,
                points=_generate_points(index, point_count_per_owner),
                segment_key=f"dev{index}:boot-{index}:0",
                start_boot_id=f"boot-{index}",
                uploaded_at=1_000 + index,
            )
            tiny_run, _ = _seed_race_run(
                db,
                settings_holder["settings"],
                tiny_event,
                athlete=athlete,
                started_elapsed_ms=None,
            )
            _add_race_track(
                db,
                tiny_run,
                points=_generate_points(index, tiny_point_count_per_owner),
                segment_key=f"dev{index}:boot-{index}:0",
                start_boot_id=f"boot-{index}",
                uploaded_at=1_000 + index,
            )
        small_run, _ = _seed_race_run(
            db, settings_holder["settings"], small_event, athlete=athlete, started_elapsed_ms=None
        )
        _add_race_track(
            db,
            small_run,
            points=[_gcj_point(START_GCJ, 0), _gcj_point(CONTROL_1_GCJ, 1000)],
            uploaded_at=500,
        )
        holder.update(event=event.id, tiny_event=tiny_event.id, small_event=small_event.id)

    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    settings_holder["settings"] = settings
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as db:
        seed(db)
        db.commit()

    statement_count = {"count": 0}

    def _before_execute(*_args: Any, **_kwargs: Any) -> None:
        statement_count["count"] += 1

    sa_event.listen(engine, "before_cursor_execute", _before_execute)
    try:
        with session_factory() as db:
            small_event = db.get(Event, holder["small_event"])
            assert small_event is not None
            statement_count["count"] = 0
            small_result = build_event_analysis(db, small_event, scope=AnalysisScope.RACE)
            small_queries = statement_count["count"]
            assert small_result.point_count == 2

        tracemalloc.start()
        try:
            with session_factory() as db:
                tiny_event = db.get(Event, holder["tiny_event"])
                assert tiny_event is not None
                tracemalloc.reset_peak()
                tiny_result = build_event_analysis(db, tiny_event, scope=AnalysisScope.RACE)
                _tiny_current, tiny_peak = tracemalloc.get_traced_memory()
                assert tiny_result.point_count == owner_count * tiny_point_count_per_owner
            del tiny_result

            with session_factory() as db:
                event = db.get(Event, holder["event"])
                assert event is not None
                statement_count["count"] = 0
                tracemalloc.reset_peak()
                result = build_event_analysis(db, event, scope=AnalysisScope.RACE)
                large_queries = statement_count["count"]
                _current, peak_bytes = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
    finally:
        sa_event.remove(engine, "before_cursor_execute", _before_execute)

    assert large_queries == small_queries
    assert large_queries <= 6
    assert result.point_count == 90_000
    assert result.track_count == owner_count
    assert result.segment_count == owner_count
    # Deterministic bounded-memory assertion: 90k points stay under a fixed
    # small cap and barely exceed the 3k-point event (no growth with points).
    assert peak_bytes < 4 * 1024 * 1024
    assert peak_bytes - tiny_peak < 2 * 1024 * 1024
    assert len(result.previews) <= MAX_PREVIEW_OWNERS
    assert result.heatmap is not None
    assert 1 <= result.heatmap.cols <= HEATMAP_MAX_DIM
    assert 1 <= result.heatmap.rows <= HEATMAP_MAX_DIM
    assert len(result.heatmap.values) == result.heatmap.cols * result.heatmap.rows
    assert len(result.heatmap.values) <= HEATMAP_MAX_DIM * HEATMAP_MAX_DIM
    assert sum(result.heatmap.values) == pytest.approx(90_000)
    assert len(result.previews) == owner_count
    for preview in result.previews:
        assert preview.segment_count == 1
        assert preview.point_count == point_count_per_owner
        assert preview.decimation_step == math.ceil(point_count_per_owner / PREVIEW_MAX_POINTS)
        assert len(preview.points) <= PREVIEW_MAX_POINTS


@pytest.mark.parametrize("count", [0, 1, 2, 3, 20, 5000])
def test_event_poster_participant_boundaries(count: int) -> None:
    rows = [
        PosterRow(rank=i + 1, player_name=f"选手{i}", bib=f"{i}", time_ms=120_000 + i)
        for i in range(count)
    ]
    data = render_event_poster(event_name="赛事", status="ENDED", rows=rows,
                               registered_count=count, finished_count=count, valid_count=count)
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        assert image.format == "PNG"
        assert image.width == POSTER_WIDTH
        assert 500 < image.height <= MAX_POSTER_PIXELS // POSTER_WIDTH


@pytest.mark.parametrize("count", [3, 20])
def test_event_poster_heat_evidence_tracks_dynamic_layout(count: int) -> None:
    rows = [PosterRow(rank=i + 1, player_name=f"选手{i}", bib=f"{i}",
                      group_name=f"组{i % 3}", time_ms=120_000 + i * 1000)
            for i in range(count)]
    common = dict(event_name="赛事", status="ENDED", rows=rows,
                  registered_count=count, finished_count=count, valid_count=count,
                  outcome_counts={"VALID": count})
    heatmap = PosterHeatmap(cols=2, rows=2, values=[1.0, 0.0, 0.5, 0.0], max_value=1.0)
    with (Image.open(io.BytesIO(render_event_poster(**common))) as plain,
          Image.open(io.BytesIO(render_event_poster(**common, track_heatmap=heatmap))) as heat):
        plain.load()
        heat.load()
        band = poster_evidence._heat_band(heat)
        assert heat.height >= plain.height + poster_evidence.HEAT_DELTA
        assert plain.height > band[3]
        assert poster_evidence._heat_pixels(plain, band) == 0
        assert poster_evidence._heat_pixels(heat, band) > 0


def test_p6_poster_heat_thumbnail_is_compatible_and_bounded() -> None:
    rows = [
        PosterRow(rank=1, player_name="甲", bib="B001", entry_mode="MEMBER", time_ms=120_000),
        PosterRow(rank=2, player_name="乙", bib="B002", entry_mode="LIGHTWEIGHT", time_ms=130_000),
    ]
    common = {
        "event_name": "战报热力测试",
        "status": "ENDED",
        "ended_at": 1_700_000_000_000,
        "total_distance_m": 1200.0,
        "control_count": 5,
        "registered_count": 2,
        "finished_count": 2,
        "valid_count": 2,
        "rows": rows,
    }
    plain = render_event_poster(**common)
    plain_image = Image.open(io.BytesIO(plain))
    assert plain_image.format == "PNG"

    values = [0.0] * 12
    values[0] = 4.0
    values[5] = 1.0
    values[11] = 2.0
    with_heat = render_event_poster(
        **common,
        track_heatmap=PosterHeatmap(cols=4, rows=3, values=values, max_value=4.0),
    )
    heat_image = Image.open(io.BytesIO(with_heat))
    assert heat_image.format == "PNG"
    assert heat_image.width == POSTER_WIDTH
    assert heat_image.height > plain_image.height
    assert heat_image.width * heat_image.height <= MAX_POSTER_PIXELS
    accent_pixels = sum(
        1
        for pixel in heat_image.convert("RGB").getdata()
        if pixel == (166, 38, 170)
    )
    assert accent_pixels > 0

    # Invalid heat grids are ignored and keep the P1 output identical.
    same_as_plain = render_event_poster(
        **common,
        track_heatmap=PosterHeatmap(cols=4, rows=3, values=[0.0, 1.0], max_value=1.0),
    )
    assert Image.open(io.BytesIO(same_as_plain)).height == plain_image.height
    all_zero = render_event_poster(
        **common,
        track_heatmap=PosterHeatmap(cols=2, rows=2, values=[0.0, 0.0, 0.0, 0.0]),
    )
    assert Image.open(io.BytesIO(all_zero)).height == plain_image.height

    # Many leaderboard rows are still trimmed to keep the pixel cap.
    many_rows = [
        PosterRow(rank=index + 1, player_name=f"选手{index}", bib=f"B{index:03d}", time_ms=1000 + index)
        for index in range(5_000)
    ]
    capped = render_event_poster(
        **{**common, "rows": many_rows},
        track_heatmap=PosterHeatmap(cols=4, rows=3, values=values, max_value=4.0),
    )
    capped_image = Image.open(io.BytesIO(capped))
    assert capped_image.width * capped_image.height <= MAX_POSTER_PIXELS
    assert capped_image.height > plain_image.height


def test_p6_poster_api_wires_race_only_track_heatmap(tmp_path: Path) -> None:
    holder: dict[str, Any] = {}
    settings_holder: dict[str, Settings] = {}

    def seed(db: Session) -> None:
        settings = settings_holder["settings"]
        race_points = [
            _gcj_point(START_GCJ, 0),
            _gcj_point(CONTROL_1_GCJ, 30_000),
            _gcj_point(CONTROL_2_GCJ, 60_000),
            _gcj_point(FINISH_GCJ, 90_000),
        ]
        race_event = _seed_event(db, name="战报热力接口赛")
        training_only_event = _seed_event(db, name="仅训练轨迹赛")
        empty_event = _seed_event(db, name="空轨迹赛")
        athlete = _seed_athlete(db)
        race_run, _ = _seed_race_run(
            db, settings, race_event, athlete=athlete, started_elapsed_ms=None
        )
        _add_race_track(db, race_run, points=race_points)
        race_training = _seed_training_run(
            db, race_event, athlete, started_elapsed_ms=None
        )
        _add_training_track(db, race_training, points=race_points)
        training_only = _seed_training_run(
            db, training_only_event, athlete, started_elapsed_ms=None
        )
        _add_training_track(db, training_only, points=race_points)
        holder.update(
            race_event=race_event.id,
            training_event=training_only_event.id,
            empty_event=empty_event.id,
        )

    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    settings_holder["settings"] = settings
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as db:
        seed(db)
        db.commit()

    app = create_app(settings=settings)

    def _override_get_db():
        with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = _override_get_db
    client = TestClient(app)
    admin_token, _ = issue_admin_token(settings)
    headers = _bearer(admin_token)

    def _poster(event_id: int, body: dict[str, Any] | None = None):
        url = f"{API}/admin/events/{event_id}/poster"
        if body is None:
            return client.post(url, headers=headers)
        return client.post(url, headers=headers, json=body)

    plain = _poster(holder["race_event"])
    off = _poster(holder["race_event"], {"include_track_heatmap": False})
    heat = _poster(holder["race_event"], {"include_track_heatmap": True})
    for response in (plain, off, heat):
        assert response.status_code == 200
        assert response.headers["content-type"] == "image/png"
        assert response.content.startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(io.BytesIO(plain.content)) as image:
        plain_height = image.height
        assert image.width == POSTER_WIDTH
    with Image.open(io.BytesIO(off.content)) as image:
        assert image.height == plain_height
    with Image.open(io.BytesIO(heat.content)) as image:
        assert image.width == POSTER_WIDTH
        assert image.width * image.height <= MAX_POSTER_PIXELS
        assert image.height > plain_height
    assert heat.content != plain.content

    # Training-only and empty events never add the heat card (RACE tracks only).
    training_plain = _poster(holder["training_event"])
    training_heat = _poster(
        holder["training_event"], {"include_track_heatmap": True}
    )
    empty_plain = _poster(holder["empty_event"])
    empty_heat = _poster(holder["empty_event"], {"include_track_heatmap": True})
    assert training_heat.status_code == 200
    assert empty_heat.status_code == 200
    with (
        Image.open(io.BytesIO(training_plain.content)) as plain_image,
        Image.open(io.BytesIO(training_heat.content)) as heat_image,
    ):
        assert heat_image.height == plain_image.height
    with (
        Image.open(io.BytesIO(empty_plain.content)) as plain_image,
        Image.open(io.BytesIO(empty_heat.content)) as heat_image,
    ):
        assert heat_image.height == plain_image.height


def test_p6_analysis_uses_one_snapshot_across_concurrent_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    holder: dict[str, Any] = {}
    settings_holder: dict[str, Settings] = {}

    def seed(db: Session) -> None:
        settings = settings_holder["settings"]
        event = _seed_event(db, name="一致快照赛")
        athlete = _seed_athlete(db)
        run, _ = _seed_race_run(
            db, settings, event, athlete=athlete, started_elapsed_ms=None
        )
        _add_race_track(
            db,
            run,
            points=[
                _gcj_point((116.3960, 39.9070), 0),
                _gcj_point((116.3970, 39.9070), 1000),
            ],
            uploaded_at=1000,
        )
        holder.update(event=event.id, run=run.id)

    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    settings_holder["settings"] = settings
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as db:
        seed(db)
        db.commit()

    original_bbox = analysis_service._compute_heat_bbox

    def _bbox_then_upload(
        db: Session, event_id: int, scope: AnalysisScope
    ) -> tuple[float, float, float, float] | None:
        bbox = original_bbox(db, event_id, scope)
        with session_factory() as writer:
            race_run = writer.get(Run, holder["run"])
            assert race_run is not None
            _add_race_track(
                writer,
                race_run,
                points=[_gcj_point((116.4900, 39.9070), 0)],
                segment_key="dev9:boot-9:0",
                segment_seq=2,
                start_boot_id="boot-9",
                start_elapsed_ms=2000,
                uploaded_at=2000,
            )
            writer.commit()
        return bbox

    monkeypatch.setattr(analysis_service, "_compute_heat_bbox", _bbox_then_upload)
    with session_factory() as db:
        event = db.get(Event, holder["event"])
        assert event is not None
        stale = build_event_analysis(db, event, scope=AnalysisScope.RACE)
    assert stale.segment_count == 1
    assert stale.point_count == 2
    assert stale.max_uploaded_at == 1000
    assert stale.cache_key == f"analysis:v1:{holder['event']}:RACE:1000:1"
    assert stale.heatmap is not None
    assert stale.heatmap.bbox_gcj02 is not None
    assert stale.heatmap.bbox_gcj02[2] < 116.40
    assert sum(stale.heatmap.values) == pytest.approx(2)
    assert stale.previews[0].point_count == 2

    monkeypatch.setattr(analysis_service, "_compute_heat_bbox", original_bbox)
    with session_factory() as db:
        event = db.get(Event, holder["event"])
        assert event is not None
        fresh = build_event_analysis(db, event, scope=AnalysisScope.RACE)
    assert fresh.segment_count == 2
    assert fresh.point_count == 3
    assert fresh.max_uploaded_at == 2000
    assert fresh.cache_key == f"analysis:v1:{holder['event']}:RACE:2000:2"
    assert fresh.heatmap is not None
    assert fresh.heatmap.bbox_gcj02 is not None
    assert fresh.heatmap.bbox_gcj02[2] > 116.45
    assert sum(fresh.heatmap.values) == pytest.approx(3)


def test_g28_analysis_memory_is_bounded_across_owner_and_segment_counts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(analysis_service, "MAX_PREVIEW_OWNERS", 0)
    holder: dict[str, Any] = {}
    settings_holder: dict[str, Settings] = {}
    total_points = 1_200

    def seed(db: Session) -> None:
        settings = settings_holder["settings"]
        athlete = _seed_athlete(db)
        shapes = {
            "baseline": (2, 3, 200),
            "many_owners": (400, 1, 3),
            "many_segments": (2, 200, 3),
        }
        event_ids: dict[str, int] = {}
        for name, (owner_count, segments_per_owner, points_per_segment) in shapes.items():
            event = _seed_event(db, name=f"内存边界-{name}")
            event_ids[name] = event.id
            for owner_index in range(owner_count):
                run, _ = _seed_race_run(
                    db, settings, event, athlete=athlete, started_elapsed_ms=None
                )
                for segment_index in range(segments_per_owner):
                    points = [
                        _gcj_point(
                            (116.3960, 39.9070),
                            segment_index * 100_000 + point_index * 1_000,
                        )
                        for point_index in range(points_per_segment)
                    ]
                    _add_race_track(
                        db,
                        run,
                        points=points,
                        segment_key=f"dev{owner_index}:boot-{segment_index}:0",
                        segment_seq=segment_index + 1,
                        start_boot_id=f"boot-{segment_index}",
                        start_elapsed_ms=segment_index * 1_000,
                        uploaded_at=1_000 + owner_index * 1_000 + segment_index,
                    )
        holder["events"] = event_ids
        holder["shapes"] = shapes

    db_path = tmp_path / "coach_analysis_test.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-coach-analysis",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18540",
        data_dir=data_dir,
        database_url=f"sqlite:///{db_path.as_posix()}",
        cors_origins=("*",),
    )
    settings_holder["settings"] = settings
    engine = create_db_engine(settings.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as db:
        seed(db)
        db.commit()

    statement_count = {"count": 0}

    def _before_execute(*_args: Any, **_kwargs: Any) -> None:
        statement_count["count"] += 1

    sa_event.listen(engine, "before_cursor_execute", _before_execute)
    peaks: dict[str, int] = {}
    queries: dict[str, int] = {}
    tracemalloc.start()
    try:
        for name in ("baseline", "many_owners", "many_segments"):
            owner_count, segments_per_owner, _points = holder["shapes"][name]
            with session_factory() as db:
                event = db.get(Event, holder["events"][name])
                assert event is not None
                statement_count["count"] = 0
                tracemalloc.reset_peak()
                result = build_event_analysis(db, event, scope=AnalysisScope.RACE)
                _current, peak_bytes = tracemalloc.get_traced_memory()
            peaks[name] = peak_bytes
            queries[name] = statement_count["count"]
            assert result.track_count == owner_count
            assert result.segment_count == owner_count * segments_per_owner
            assert result.point_count == total_points
            assert result.previews == []
            assert result.heatmap is not None
            assert sum(result.heatmap.values) == pytest.approx(total_points)
            assert len(result.heatmap.values) <= HEATMAP_MAX_DIM * HEATMAP_MAX_DIM
            del result
    finally:
        tracemalloc.stop()
        sa_event.remove(engine, "before_cursor_execute", _before_execute)

    assert queries["baseline"] == queries["many_owners"] == queries["many_segments"]
    assert queries["baseline"] <= 6
    assert peaks["many_owners"] - peaks["baseline"] < 192 * 1024
    assert peaks["many_segments"] - peaks["baseline"] < 192 * 1024
    assert peaks["many_owners"] < 4 * 1024 * 1024
    assert peaks["many_segments"] < 4 * 1024 * 1024
