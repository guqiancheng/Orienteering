"""Contract & scaffold verification for M1-1:
- All frozen /api/v1 paths registered once with typed OpenAPI schemas and no duplicates
- Placeholder 501 and validation 422 unified ErrorResponse format
- SQLite PRAGMAs, Alembic upgrade/downgrade cycle, and table constraints
- Bundled font loadability via Pillow
- Stable object keys, atomic temp commit, and orphan/unreferenced file cleanup
"""

from __future__ import annotations

import copy
import errno
import hashlib
import os
import sys
import threading
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient
from PIL import ImageFont
from pydantic import ValidationError
from sqlalchemy import Engine, event, inspect, select, text
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from app.config import BUNDLED_FONT_BOLD_PATH, Settings
from app.db import create_db_engine
from app.domain.geo import total_route_distance_m
from app.main import create_app
from app.models import (
    BaseImage,
    Checkpoint,
    Event,
    PunchAttempt,
    Run,
    SurveyCollection,
    SurveyPoint,
    TakeoverCode,
)
from app.schemas import (
    ATTEMPT_ID_PATTERN,
    CreateAthleteRequest,
    DistanceStyle,
    ImageMarker,
    SurveyCollectionUploadRequest,
    SurveyCollectionUploadResponse,
    TrackPoint,
    TrackUploadRequest,
    TrainingFinishRequest,
    TrainingPunchInput,
    UpdateAthleteRequest,
    V2ErrorCode,
)
from app.services.storage import (
    InvalidObjectKeyError,
    LocalDiskStorage,
    artifact_object_key,
    attempt_photo_object_key,
    join_qr_object_key,
    validate_object_key,
)
from tests.conftest import run_alembic_downgrade, run_alembic_upgrade

TELEMETRY_OPERATIONS = {
    ("GET", "/api/v1/admin/events/{event_id}/telemetry/feed"),
    ("GET", "/api/v1/admin/events/{event_id}/telemetry/summary"),
}

EXPECTED_V1_OPERATIONS: set[tuple[str, str]] = TELEMETRY_OPERATIONS | {
    # v2.0 P0: stable server instance id for member-mode cache isolation.
    ("GET", "/api/v1/health"),
    # 5.1 Web Admin
    ("POST", "/api/v1/admin/login"),
    ("GET", "/api/v1/admin/events"),
    ("POST", "/api/v1/admin/events"),
    ("GET", "/api/v1/admin/events/{id}"),
    ("PATCH", "/api/v1/admin/events/{id}"),
    ("DELETE", "/api/v1/admin/events/{id}"),
    ("POST", "/api/v1/admin/events/{id}/restore"),
    ("POST", "/api/v1/admin/events/{id}/clone"),
    ("GET", "/api/v1/admin/events/{id}/checkpoint-friction"),
    ("PUT", "/api/v1/admin/events/{id}/course"),
    ("POST", "/api/v1/admin/events/{id}/render"),
    ("POST", "/api/v1/admin/events/{id}/publish"),
    ("POST", "/api/v1/admin/events/{id}/unpublish"),
    ("GET", "/api/v1/admin/events/{id}/artifacts/{name}"),
    ("GET", "/api/v1/admin/events/{id}/route-preview-map"),
    ("GET", "/api/v1/admin/events/{id}/history"),
    # V2-HISTORY-BACKEND Web Admin: history export, poster, media purge and training switch.
    ("GET", "/api/v1/admin/events/{id}/history/export.csv"),
    ("POST", "/api/v1/admin/events/{id}/poster"),
    ("POST", "/api/v1/admin/events/{id}/purge-media"),
    ("PATCH", "/api/v1/admin/events/{id}/training-setting"),
    # V2-ATHLETE-BACKEND Web Admin: member accounts, CSV import, history and track purge.
    ("GET", "/api/v1/admin/athletes"),
    ("POST", "/api/v1/admin/athletes"),
    ("POST", "/api/v1/admin/athletes/import"),
    ("PATCH", "/api/v1/admin/athletes/{id}"),
    ("DELETE", "/api/v1/admin/athletes/{id}/tracks"),
    ("GET", "/api/v1/admin/athletes/{id}/history"),
    # V2-ATHLETE-RECORD-DETAIL-BE: single-record review detail and poster preview.
    ("GET", "/api/v1/admin/athletes/{athlete_id}/records/{kind}/{record_id}"),
    ("GET", "/api/v1/admin/athletes/{athlete_id}/records/RACE/{record_id}/poster.png"),
    # WEB-UPGRADE-W3: season leaderboard with badges and tactical style profiles.
    ("GET", "/api/v1/admin/athletes/leaderboard"),
    # V2-ATHLETE-BACKEND App: member login, profile, history and personal poster.
    ("POST", "/api/v1/athlete/login"),
    ("GET", "/api/v1/athlete/me"),
    ("GET", "/api/v1/athlete/runs"),
    ("GET", "/api/v1/athlete/runs/{run_id}"),
    ("GET", "/api/v1/athlete/runs/{run_id}/poster.png"),
    # V2-TRAINING-BACKEND App: post-event reuse training (P5).
    ("GET", "/api/v1/athlete/training-courses"),
    ("POST", "/api/v1/athlete/training-runs/prepare"),
    ("GET", "/api/v1/athlete/training-runs/{id}"),
    ("GET", "/api/v1/athlete/training-runs/{id}/poster.png"),
    ("POST", "/api/v1/athlete/training-runs/{id}/finish"),
    ("PUT", "/api/v1/athlete/training-runs/{id}/track"),
    # V2-COACH-ANALYSIS-BACKEND: P6 analysis, lazy segments and track reference.
    ("GET", "/api/v1/admin/events/{id}/analysis"),
    ("GET", "/api/v1/admin/tracks/{owner_type}/{owner_id}/segments"),
    ("GET", "/api/v1/admin/runs/{id}/track-reference"),
    # IMG-2 Web Admin: IMAGE-mode materials, centres, style and survey loading.
    ("POST", "/api/v1/admin/events/{id}/base-image"),
    ("PUT", "/api/v1/admin/events/{id}/course/image-markers"),
    ("PUT", "/api/v1/admin/events/{id}/distance-style"),
    ("POST", "/api/v1/admin/events/{id}/course/load-survey"),
    # V1.7 Web Admin: online map library and IMAGE-mode point binding.
    ("POST", "/api/v1/admin/map-library"),
    ("GET", "/api/v1/admin/map-library"),
    ("GET", "/api/v1/admin/map-library/{asset_id}/image"),
    ("DELETE", "/api/v1/admin/map-library/{asset_id}"),
    ("POST", "/api/v1/admin/events/{id}/base-image/import"),
    ("PUT", "/api/v1/admin/events/{id}/course/image-points"),
    ("PUT", "/api/v1/admin/events/{id}/checkpoints/{checkpoint_id}/binding"),
    # 5.2 App Player
    ("GET", "/api/v1/events/by-code/{join_code}"),
    ("POST", "/api/v1/events/{id}/runs"),
    ("POST", "/api/v1/runs/{id}/start"),
    ("POST", "/api/v1/runs/{id}/finish-intent"),
    # V2-TRACK-UPLOAD-PIPELINE: member track segment upload (P4).
    ("PUT", "/api/v1/runs/{id}/track"),
    ("PUT", "/api/v1/runs/{id}/attempts/{client_attempt_id}"),
    ("GET", "/api/v1/runs/{id}/result"),
    ("POST", "/api/v1/runs/{id}/confirm"),
    ("POST", "/api/v1/runs/{id}/appeal"),
    ("POST", "/api/v1/runs/{id}/exit"),
    ("GET", "/api/v1/runs/{id}/attempts/{attempt_id}/photo"),
    ("POST", "/api/v1/takeover/redeem"),
    # 5.3 App Event Admin
    ("POST", "/api/v1/events/{id}/admin-session"),
    ("GET", "/api/v1/events/{id}/monitor"),
    ("GET", "/api/v1/events/{id}/appeals"),
    ("GET", "/api/v1/runs/{id}/review"),
    ("POST", "/api/v1/runs/{id}/appeal/resolve"),
    ("POST", "/api/v1/runs/{id}/attempts/{attempt_id}/run-ocr"),
    ("GET", "/api/v1/events/{id}/clock-reviews"),
    ("POST", "/api/v1/runs/{id}/clock-review"),
    ("POST", "/api/v1/events/{id}/runs/{run_id}/takeover-code"),
    ("GET", "/api/v1/events/{id}/end-preview"),
    ("POST", "/api/v1/events/{id}/end"),
    ("GET", "/api/v1/events/{id}/leaderboard"),
    # IMG-2: IMAGE-mode picture access and offline survey collections.
    ("GET", "/api/v1/events/{id}/base-image"),
    ("POST", "/api/v1/events/{id}/survey-collections"),
    ("GET", "/api/v1/events/{id}/survey-collections"),
    ("GET", "/api/v1/events/{id}/survey-collections/{collection_id}"),
}

#: V1.4 adds the explicit player exit endpoint.
V1_4_EXIT_OPERATIONS: set[tuple[str, str]] = {
    ("POST", "/api/v1/runs/{id}/exit"),
}


#: M2-1 replaced these M1-1 placeholder handlers, so they must no longer document 501.
M2_1_IMPLEMENTED_OPERATIONS: set[tuple[str, str]] = {
    ("POST", "/api/v1/admin/login"),
    ("GET", "/api/v1/admin/events"),
    ("POST", "/api/v1/admin/events"),
    ("GET", "/api/v1/admin/events/{id}"),
    ("PATCH", "/api/v1/admin/events/{id}"),
    ("DELETE", "/api/v1/admin/events/{id}"),
    ("PUT", "/api/v1/admin/events/{id}/course"),
    # API-SYNC-1: M2-2 endpoints; kept in this set so M3-1A's union covers them.
    ("POST", "/api/v1/admin/events/{id}/render"),
    ("POST", "/api/v1/admin/events/{id}/publish"),
    ("POST", "/api/v1/admin/events/{id}/unpublish"),
    ("GET", "/api/v1/admin/events/{id}/artifacts/{name}"),
    ("GET", "/api/v1/admin/events/{id}/route-preview-map"),
}


#: M3-1A replaces the player and media placeholders it now owns.
M3_1A_IMPLEMENTED_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/events/by-code/{join_code}"),
    ("POST", "/api/v1/events/{id}/runs"),
    ("POST", "/api/v1/runs/{id}/start"),
    ("POST", "/api/v1/runs/{id}/finish-intent"),
    ("PUT", "/api/v1/runs/{id}/attempts/{client_attempt_id}"),
    ("GET", "/api/v1/runs/{id}/result"),
    ("POST", "/api/v1/runs/{id}/confirm"),
    ("POST", "/api/v1/runs/{id}/appeal"),
    ("GET", "/api/v1/runs/{id}/attempts/{attempt_id}/photo"),
}

#: API-SYNC-2: M4-1 replaces the event-admin and takeover placeholders.
M4_1_IMPLEMENTED_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/admin/events/{id}/history"),
    ("POST", "/api/v1/takeover/redeem"),
    ("POST", "/api/v1/events/{id}/admin-session"),
    ("GET", "/api/v1/events/{id}/monitor"),
    ("GET", "/api/v1/events/{id}/appeals"),
    ("GET", "/api/v1/runs/{id}/review"),
    ("POST", "/api/v1/runs/{id}/appeal/resolve"),
    ("POST", "/api/v1/runs/{id}/attempts/{attempt_id}/run-ocr"),
    ("GET", "/api/v1/events/{id}/clock-reviews"),
    ("POST", "/api/v1/runs/{id}/clock-review"),
    ("POST", "/api/v1/events/{id}/runs/{run_id}/takeover-code"),
    ("GET", "/api/v1/events/{id}/end-preview"),
    ("POST", "/api/v1/events/{id}/end"),
    ("GET", "/api/v1/events/{id}/leaderboard"),
}

#: IMG-2 mounts its own IMAGE-mode and survey routes without 501 placeholders.
IMG_2_IMPLEMENTED_OPERATIONS: set[tuple[str, str]] = {
    ("POST", "/api/v1/admin/events/{id}/base-image"),
    ("PUT", "/api/v1/admin/events/{id}/course/image-markers"),
    ("PUT", "/api/v1/admin/events/{id}/distance-style"),
    ("POST", "/api/v1/admin/events/{id}/course/load-survey"),
    ("GET", "/api/v1/events/{id}/base-image"),
    ("POST", "/api/v1/events/{id}/survey-collections"),
    ("GET", "/api/v1/events/{id}/survey-collections"),
    ("GET", "/api/v1/events/{id}/survey-collections/{collection_id}"),
}

#: V1.7 mounts the online map library and IMAGE-mode binding routes implemented.
V1_7_MAP_LIB_OPERATIONS: set[tuple[str, str]] = {
    ("POST", "/api/v1/admin/map-library"),
    ("GET", "/api/v1/admin/map-library"),
    ("GET", "/api/v1/admin/map-library/{asset_id}/image"),
    ("DELETE", "/api/v1/admin/map-library/{asset_id}"),
    ("POST", "/api/v1/admin/events/{id}/base-image/import"),
    ("PUT", "/api/v1/admin/events/{id}/course/image-points"),
    ("PUT", "/api/v1/admin/events/{id}/checkpoints/{checkpoint_id}/binding"),
}

#: API-SYNC-3: V2-HISTORY-BACKEND mounts four new history/media/poster/training routes.
V2_HISTORY_BACKEND_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/admin/events/{id}/history/export.csv"),
    ("POST", "/api/v1/admin/events/{id}/poster"),
    ("POST", "/api/v1/admin/events/{id}/purge-media"),
    ("PATCH", "/api/v1/admin/events/{id}/training-setting"),
}

#: V2-ATHLETE-BACKEND mounts the eleven P2 member-admin and athlete routes.
V2_ATHLETE_BACKEND_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/admin/athletes"),
    ("POST", "/api/v1/admin/athletes"),
    ("POST", "/api/v1/admin/athletes/import"),
    ("PATCH", "/api/v1/admin/athletes/{id}"),
    ("DELETE", "/api/v1/admin/athletes/{id}/tracks"),
    ("GET", "/api/v1/admin/athletes/{id}/history"),
    ("POST", "/api/v1/athlete/login"),
    ("GET", "/api/v1/athlete/me"),
    ("GET", "/api/v1/athlete/runs"),
    ("GET", "/api/v1/athlete/runs/{run_id}"),
    ("GET", "/api/v1/athlete/runs/{run_id}/poster.png"),
}

#: V2-ATHLETE-RECORD-DETAIL-BE mounts the single-record review detail and poster.
V2_ATHLETE_RECORD_DETAIL_BE_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/admin/athletes/{athlete_id}/records/{kind}/{record_id}"),
    ("GET", "/api/v1/admin/athletes/{athlete_id}/records/RACE/{record_id}/poster.png"),
}

#: V2-TRACK-UPLOAD-PIPELINE mounts the P4 member track segment upload route.
V2_TRACK_UPLOAD_OPERATIONS: set[tuple[str, str]] = {
    ("PUT", "/api/v1/runs/{id}/track"),
}

#: V2-TRAINING-BACKEND mounts the six P5 post-event training routes.
V2_TRAINING_BACKEND_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/athlete/training-courses"),
    ("POST", "/api/v1/athlete/training-runs/prepare"),
    ("GET", "/api/v1/athlete/training-runs/{id}"),
    ("GET", "/api/v1/athlete/training-runs/{id}/poster.png"),
    ("POST", "/api/v1/athlete/training-runs/{id}/finish"),
    ("PUT", "/api/v1/athlete/training-runs/{id}/track"),
}

#: V2-COACH-ANALYSIS-BACKEND mounts the three P6 coach-analysis routes.
V2_COACH_ANALYSIS_BACKEND_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/admin/events/{id}/analysis"),
    ("GET", "/api/v1/admin/tracks/{owner_type}/{owner_id}/segments"),
    ("GET", "/api/v1/admin/runs/{id}/track-reference"),
}

#: WEB-UPGRADE-W1-BASE mounts the restore, clone and checkpoint-friction routes.
WEB_UPGRADE_W1_OPERATIONS: set[tuple[str, str]] = {
    ("POST", "/api/v1/admin/events/{id}/restore"),
    ("POST", "/api/v1/admin/events/{id}/clone"),
    ("GET", "/api/v1/admin/events/{id}/checkpoint-friction"),
}

#: WEB-UPGRADE-W3 mounts the season leaderboard route.
WEB_UPGRADE_W3_OPERATIONS: set[tuple[str, str]] = {
    ("GET", "/api/v1/admin/athletes/leaderboard"),
}

IMPLEMENTED_OPERATIONS = (
    M2_1_IMPLEMENTED_OPERATIONS
    | M3_1A_IMPLEMENTED_OPERATIONS
    | M4_1_IMPLEMENTED_OPERATIONS
    | IMG_2_IMPLEMENTED_OPERATIONS
    | V1_4_EXIT_OPERATIONS
    | V1_7_MAP_LIB_OPERATIONS
    | V2_HISTORY_BACKEND_OPERATIONS
    | V2_ATHLETE_BACKEND_OPERATIONS
    | V2_ATHLETE_RECORD_DETAIL_BE_OPERATIONS
    | V2_TRACK_UPLOAD_OPERATIONS
    | V2_TRAINING_BACKEND_OPERATIONS
    | V2_COACH_ANALYSIS_BACKEND_OPERATIONS
    | WEB_UPGRADE_W1_OPERATIONS
    | WEB_UPGRADE_W3_OPERATIONS
    | TELEMETRY_OPERATIONS
    | {("GET", "/api/v1/health")}
)


def _iter_api_v1_routes(app) -> list[tuple[str, str]]:
    found: list[tuple[str, str]] = []
    for route in app.routes:
        candidates = (
            list(route.effective_route_contexts())
            if hasattr(route, "effective_route_contexts")
            else [route]
        )
        for item in candidates:
            path = getattr(item, "path", None)
            methods = getattr(item, "methods", None)
            if isinstance(path, str) and path.startswith("/api/v1/") and methods:
                for method in methods:
                    if method in {"HEAD", "OPTIONS"}:
                        continue
                    found.append((method, path))
    return found


def test_all_v1_routes_registered_once_with_typed_openapi(test_settings: Settings) -> None:
    app = create_app(test_settings)

    route_counts: Counter[tuple[str, str]] = Counter(_iter_api_v1_routes(app))

    duplicates = {k: v for k, v in route_counts.items() if v > 1}
    assert not duplicates, f"Duplicate /api/v1 route registrations found: {duplicates}"
    assert set(route_counts.keys()) == EXPECTED_V1_OPERATIONS

    spec = app.openapi()
    assert "ErrorResponse" in spec["components"]["schemas"]
    finish_intent_schema = spec["components"]["schemas"]["FinishIntentRequest"]
    assert "expected_attempt_ids" in finish_intent_schema.get("required", [])
    assert (
        finish_intent_schema["properties"]["expected_attempt_ids"]["items"]["pattern"]
        == ATTEMPT_ID_PATTERN
    )
    upload_params = spec["paths"]["/api/v1/runs/{id}/attempts/{client_attempt_id}"]["put"][
        "parameters"
    ]
    attempt_id_param = next(p for p in upload_params if p["name"] == "client_attempt_id")
    assert attempt_id_param["schema"]["pattern"] == ATTEMPT_ID_PATTERN

    # V2-TRACK-UPLOAD-PIPELINE: typed request/response and documented error envelope.
    track_op = spec["paths"]["/api/v1/runs/{id}/track"]["put"]
    assert track_op["operationId"] == "uploadRunTrack"
    track_request = track_op["requestBody"]["content"]["application/json"]["schema"]
    assert track_request["$ref"].endswith("/TrackUploadRequest")
    assert track_op["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/TrackUploadResponse",
    }
    assert {"401", "404", "409", "410", "413", "422"} <= set(track_op["responses"])

    # Registration replays the frozen 201: no undeclared 200 on the same operation.
    join_op = spec["paths"]["/api/v1/events/{id}/runs"]["post"]
    assert "201" in join_op["responses"]
    assert "200" not in join_op["responses"]
    for endpoint, response_type in (("feed", "TelemetryFeed"), ("summary", "TelemetrySummary")):
        operation = spec["paths"][f"/api/v1/admin/events/{{event_id}}/telemetry/{endpoint}"]["get"]
        assert operation["responses"]["200"]["content"]["application/json"]["schema"] == {
            "$ref": f"#/components/schemas/{response_type}",
        }
        assert {"401", "404", "422"} <= operation["responses"].keys()
    summary_schema = spec["components"]["schemas"]["TelemetrySummary"]
    assert {"pending_appeals", "recent_10m_finishes", "pending_clock_reviews_count"} <= set(summary_schema["required"])
    for count in ("verified_runners", "valid_runners"):
        assert count not in summary_schema["required"]
        assert {"type": "integer"} in summary_schema["properties"][count]["anyOf"]
    assert "recent_10m_delta" not in summary_schema["properties"]
    entry_schema = spec["components"]["schemas"]["TelemetryEntry"]
    assert "group" not in entry_schema["properties"]
    assert entry_schema["properties"]["occurred_at"]["type"] == "integer"
    feed_operation = spec["paths"]["/api/v1/admin/events/{event_id}/telemetry/feed"]["get"]
    assert "400" in feed_operation["responses"]
    monitor_schema = spec["components"]["schemas"]["EventMonitorResponse"]
    assert monitor_schema["properties"]["telemetry"] == {
        "$ref": "#/components/schemas/TelemetrySummary",
    }
    assert {"event_id", "status", "state_version", "counts", "telemetry"} <= set(
        monitor_schema["required"]
    )
    assert "runners" in monitor_schema["properties"]
    monitor_operation = spec["paths"]["/api/v1/events/{id}/monitor"]["get"]
    assert monitor_operation["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/EventMonitorResponse",
    }
    assert {"401", "403"} <= monitor_operation["responses"].keys()
    athlete_login_op = spec["paths"]["/api/v1/athlete/login"]["post"]
    assert "429" in athlete_login_op["responses"]
    athlete_poster_op = spec["paths"]["/api/v1/athlete/runs/{run_id}/poster.png"]["get"]
    assert "image/png" in athlete_poster_op["responses"]["200"]["content"]
    record_detail_op = spec["paths"][
        "/api/v1/admin/athletes/{athlete_id}/records/{kind}/{record_id}"
    ]["get"]
    assert record_detail_op["operationId"] == "getAdminAthleteRecordDetail"
    assert record_detail_op["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/AdminAthleteRecordDetailResponse",
    }
    assert {"401", "403", "404", "422"} <= set(record_detail_op["responses"])
    kind_param = next(
        parameter for parameter in record_detail_op["parameters"] if parameter["name"] == "kind"
    )
    assert kind_param["schema"]["$ref"].endswith("/TrackOwnerType")
    record_poster_op = spec["paths"][
        "/api/v1/admin/athletes/{athlete_id}/records/RACE/{record_id}/poster.png"
    ]["get"]
    assert record_poster_op["operationId"] == "generateAdminAthleteRecordPoster"
    assert "image/png" in record_poster_op["responses"]["200"]["content"]
    assert {"401", "403", "404", "409", "422"} <= set(record_poster_op["responses"])

    # V2-COACH-ANALYSIS-BACKEND: typed P6 coach analysis, lazy segments and track reference.
    analysis_op = spec["paths"]["/api/v1/admin/events/{id}/analysis"]["get"]
    assert analysis_op["operationId"] == "getAdminEventAnalysis"
    assert analysis_op["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/EventAnalysisResponse",
    }
    assert {"401", "403", "404", "422"} <= set(analysis_op["responses"])
    analysis_scope_param = next(
        parameter for parameter in analysis_op["parameters"] if parameter["name"] == "scope"
    )
    assert analysis_scope_param["schema"]["$ref"].endswith("/AnalysisScope")
    analysis_params = {parameter["name"]: parameter for parameter in analysis_op["parameters"]}
    assert {"scope", "start_at", "end_at"} <= set(analysis_params)
    assert analysis_params["start_at"]["in"] == "query"
    assert analysis_params["end_at"]["in"] == "query"
    segments_op = spec["paths"]["/api/v1/admin/tracks/{owner_type}/{owner_id}/segments"]["get"]
    assert segments_op["operationId"] == "listAdminTrackSegments"
    assert segments_op["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/TrackSegmentsResponse",
    }
    assert {"401", "403", "404", "422"} <= set(segments_op["responses"])
    owner_type_param = next(
        parameter for parameter in segments_op["parameters"] if parameter["name"] == "owner_type"
    )
    assert owner_type_param["schema"]["$ref"].endswith("/TrackOwnerType")
    reference_op = spec["paths"]["/api/v1/admin/runs/{id}/track-reference"]["get"]
    assert reference_op["operationId"] == "getAdminRunTrackReference"
    assert reference_op["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/TrackReferenceResponse",
    }
    assert {"401", "403", "404", "422"} <= set(reference_op["responses"])

    # WEB-UPGRADE-W3: history per-run splits, analysis time filters, leaderboard contract.
    history_op = spec["paths"]["/api/v1/admin/events/{id}/history"]["get"]
    assert history_op["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/EventHistoryResponse",
    }
    history_schema = spec["components"]["schemas"]["EventHistoryResponse"]
    assert history_schema["properties"]["per_run_splits"]["items"] == {
        "$ref": "#/components/schemas/RunSplitRow",
    }
    split_row_schema = spec["components"]["schemas"]["RunSplitRow"]
    assert {"run_id", "bib", "player_name"} <= set(split_row_schema["required"])
    assert "legs" in split_row_schema["properties"]
    assert split_row_schema["properties"]["legs"]["items"] == {
        "$ref": "#/components/schemas/RunSplitLeg",
    }
    assert {"leg_index", "from_seq", "to_seq", "duration_ms"} <= set(
        spec["components"]["schemas"]["RunSplitLeg"]["required"]
    )
    leaderboard_op = spec["paths"]["/api/v1/admin/athletes/leaderboard"]["get"]
    assert leaderboard_op["operationId"] == "getAdminAthletesLeaderboard"
    assert leaderboard_op["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/AthleteLeaderboardResponse",
    }
    assert {"401", "403", "422"} <= set(leaderboard_op["responses"])
    leaderboard_params = {parameter["name"]: parameter for parameter in leaderboard_op["parameters"]}
    assert {"start_at", "end_at", "group_name"} <= set(leaderboard_params)
    leaderboard_entry = spec["components"]["schemas"]["AthleteLeaderboardEntry"]
    assert {
        "rank",
        "athlete_id",
        "member_code",
        "name",
        "score",
        "valid_race_count",
        "training_count",
        "total_distance_m",
        "avg_pace_sec_per_km",
        "top3_count",
        "zero_mistake_streak",
        "fastest_leg_count",
        "badges",
        "style_code",
        "style_label",
    } <= set(leaderboard_entry["properties"])
    assert {"rank", "athlete_id", "member_code", "name"} <= set(
        leaderboard_entry["required"]
    )
    assert {"code", "label", "description"} <= set(
        spec["components"]["schemas"]["AthleteBadge"]["required"]
    )
    assert leaderboard_entry["properties"]["badges"]["items"] == {
        "$ref": "#/components/schemas/AthleteBadge",
    }

    operation_ids: list[str] = []

    for method, path in EXPECTED_V1_OPERATIONS:
        assert path in spec["paths"], f"Missing OpenAPI path {path}"
        op = spec["paths"][path][method.lower()]
        assert "operationId" in op
        operation_ids.append(op["operationId"])

        responses = op["responses"]
        assert any(code in responses for code in ("200", "201", "202")), (
            f"{method} {path} missing typed 2xx response in OpenAPI"
        )
        if (method, path) in IMPLEMENTED_OPERATIONS:
            assert "501" not in responses, (
                f"{method} {path} still documents the M1-1 501 placeholder after implementation"
            )
        else:
            assert "501" in responses, f"{method} {path} missing 501 ErrorResponse documentation"

    assert len(operation_ids) == len(set(operation_ids)), "Duplicate operationId in OpenAPI"

    schema_dts = Path(__file__).resolve().parents[3] / "client" / "src" / "shared" / "api" / "schema.d.ts"
    assert schema_dts.is_file(), f"Generated OpenAPI TS schema not found: {schema_dts}"
    schema_text = schema_dts.read_text(encoding="utf-8")
    assert "auto-generated by openapi-typescript" in schema_text
    for _, path in EXPECTED_V1_OPERATIONS:
        assert f'"{path}"' in schema_text, f"Path {path} missing from generated schema.d.ts"


def test_image_map_contract_decoupled_from_amap_basemap(test_settings: Settings) -> None:
    """IMG-1: image metadata must never leak into the AMap ``BasemapMeta`` shape."""
    app = create_app(test_settings)
    spec = app.openapi()
    schemas = spec["components"]["schemas"]

    assert schemas["MapMode"]["enum"] == ["ONLINE", "IMAGE"]
    assert schemas["BaseImageMime"]["enum"] == ["image/jpeg", "image/png"]
    assert schemas["RenderMode"]["enum"] == ["BASE_MAP", "FINISHED_MAP"]
    assert schemas["DistanceBackdrop"]["enum"] == ["LIGHT", "DARK"]

    image_meta = schemas["ImageMapMeta"]["properties"]
    assert {"width_px", "height_px", "mime_type", "image_url", "size_bytes", "sha256"} <= set(
        image_meta
    )
    assert image_meta["render_mode"]["$ref"].endswith("/RenderMode")
    # Pictures stored before v1.3 default to the system-drawn base map.
    assert image_meta["render_mode"]["default"] == "BASE_MAP"
    for amap_only in (
        "zoom",
        "scale",
        "wm_zoom",
        "meters_per_px",
        "bbox_gcj02",
        "dpi",
        "scale_denominator",
        "center_lng_gcj02",
    ):
        assert amap_only not in image_meta, f"ImageMapMeta must stay decoupled from {amap_only}"

    marker = schemas["ImageMarker"]["properties"]
    assert {"x", "y", "label_dx_mm", "label_dy_mm"} <= set(marker)
    assert schemas["ImageMarker"]["required"] == ["x", "y"]

    distance = schemas["DistanceStyle"]["properties"]
    assert {
        "font_size_pt",
        "color",
        "stroke_color",
        "stroke_width_px",
        "backdrop",
        "show_leg_table",
    } <= set(distance)

    detail = schemas["EventDetailResponse"]["properties"]
    assert detail["basemap_meta"]["anyOf"][0]["$ref"].endswith("/BasemapMeta")
    assert detail["image_meta"]["anyOf"][0]["$ref"].endswith("/ImageMapMeta")
    assert detail["distance_style"]["anyOf"][0]["$ref"].endswith("/DistanceStyle")
    assert (
        schemas["CheckpointResponse"]["properties"]["image_marker"]["anyOf"][0]["$ref"].endswith(
            "/ImageMarker"
        )
    )

    schema_dts = Path(__file__).resolve().parents[3] / "client" / "src" / "shared" / "api" / "schema.d.ts"
    schema_text = schema_dts.read_text(encoding="utf-8")
    for generated in ("ImageMapMeta", "ImageMarker", "DistanceStyle", "BaseImageMime", "RenderMode"):
        assert f"{generated}:" in schema_text, f"{generated} missing from generated schema.d.ts"
    assert 'image_meta?: components["schemas"]["ImageMapMeta"] | null;' in schema_text
    assert 'image_marker?: components["schemas"]["ImageMarker"] | null;' in schema_text
    assert 'render_mode: components["schemas"]["RenderMode"];' in schema_text

    # Marker bounds and label style are the editor contract; reject off-image taps.
    assert ImageMarker(x=0.0, y=1.0).label_dx_mm == 0.0
    with pytest.raises(ValidationError):
        ImageMarker(x=1.05, y=0.5)
    assert DistanceStyle().backdrop.value == "LIGHT"
    with pytest.raises(ValidationError):
        DistanceStyle(color="black")
    with pytest.raises(ValidationError):
        DistanceStyle(font_size_pt=60)


def test_survey_collection_upload_contract_idempotency_fields() -> None:
    """The 409/idempotency contract needs batch_id, digest and a replay flag."""
    response_fields = set(SurveyCollectionUploadResponse.model_fields)
    assert {"collection_id", "batch_id", "content_sha256", "point_count", "deduplicated"} <= (
        response_fields
    )
    assert SurveyCollectionUploadResponse.model_fields["deduplicated"].default is False

    payload = {
        "batch_id": "batch-0001",
        "name": "南门一圈",
        "points": [
            {
                "client_point_id": "pt-0001",
                "seq": 0,
                "lng_wgs84": 116.31,
                "lat_wgs84": 40.0,
                "accuracy_m": 4.5,
            },
            {
                "client_point_id": "pt-0002",
                "seq": 1,
                "lng_wgs84": 116.311,
                "lat_wgs84": 40.001,
                "note": "树根旁",
            },
        ],
    }
    parsed = SurveyCollectionUploadRequest.model_validate(payload)
    assert [point.client_point_id for point in parsed.points] == ["pt-0001", "pt-0002"]
    assert parsed.points[1].note == "树根旁"

    duplicate_id = copy.deepcopy(payload)
    duplicate_id["points"][1]["client_point_id"] = "pt-0001"
    with pytest.raises(ValidationError):
        SurveyCollectionUploadRequest.model_validate(duplicate_id)

    duplicate_seq = copy.deepcopy(payload)
    duplicate_seq["points"][1]["seq"] = 0
    with pytest.raises(ValidationError):
        SurveyCollectionUploadRequest.model_validate(duplicate_seq)

    # batch_id is the App-generated idempotency key: same charset as attempt IDs.
    bad_batch = copy.deepcopy(payload)
    bad_batch["batch_id"] = "Not A Batch"
    with pytest.raises(ValidationError):
        SurveyCollectionUploadRequest.model_validate(bad_batch)

    empty = copy.deepcopy(payload)
    empty["points"] = []
    with pytest.raises(ValidationError):
        SurveyCollectionUploadRequest.model_validate(empty)

    out_of_china = copy.deepcopy(payload)
    out_of_china["points"][0]["lat_wgs84"] = 95.0
    with pytest.raises(ValidationError):
        SurveyCollectionUploadRequest.model_validate(out_of_china)


def test_survey_collection_components_published_in_openapi(test_settings: Settings) -> None:
    """IMG-1 R2: survey DTOs reach OpenAPI/schema.d.ts before IMG-2 mounts routes."""
    app = create_app(test_settings)
    schemas = app.openapi()["components"]["schemas"]

    expected = {
        "SurveyPointInput",
        "SurveyCollectionUploadRequest",
        "SurveyCollectionUploadResponse",
        "SurveyCollectionSummary",
        "SurveyCollectionListResponse",
        "SurveyPointResponse",
        "SurveyCollectionDetailResponse",
    }
    assert expected <= set(schemas)

    upload = schemas["SurveyCollectionUploadRequest"]
    assert {"batch_id", "points"} <= set(upload["required"])
    assert upload["properties"]["points"]["items"]["$ref"].endswith("/SurveyPointInput")

    receipt = schemas["SurveyCollectionUploadResponse"]
    assert {"batch_id", "content_sha256", "point_count", "deduplicated"} <= set(
        receipt["properties"]
    )
    assert receipt["properties"]["deduplicated"]["default"] is False

    listing = schemas["SurveyCollectionListResponse"]["properties"]
    assert listing["items"]["items"]["$ref"].endswith("/SurveyCollectionSummary")

    detail = schemas["SurveyCollectionDetailResponse"]["properties"]
    assert {"batch_id", "content_sha256", "point_count"} <= set(detail)
    assert detail["points"]["items"]["$ref"].endswith("/SurveyPointResponse")

    schema_dts = Path(__file__).resolve().parents[3] / "client" / "src" / "shared" / "api" / "schema.d.ts"
    schema_text = schema_dts.read_text(encoding="utf-8")
    for component in expected:
        assert f"{component}:" in schema_text, f"{component} missing from generated schema.d.ts"


def test_image_map_and_survey_constraints(db_session: Session) -> None:
    event = Event(
        name="Image Meet",
        admin_pin_hash="scrypt$dummy",
        map_mode="IMAGE",
        created_at=1_700_000_000_000,
    )
    db_session.add(event)
    db_session.flush()
    event_id = event.id

    db_session.add(
        BaseImage(
            event_id=event_id,
            storage_key=f"events/{event_id}/base/original.png",
            original_filename="campus.png",
            mime_type="image/png",
            size_bytes=4096,
            content_sha256="a" * 64,
            width_px=2400,
            height_px=1600,
        )
    )
    db_session.commit()

    stored_image = db_session.execute(
        select(BaseImage).where(BaseImage.event_id == event_id)
    ).scalar_one()
    assert stored_image.render_mode == "BASE_MAP"

    # The persisted render mode only accepts the two v1.3 workflows.
    stored_image.render_mode = "OTHER"
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()
    stored_image = db_session.execute(
        select(BaseImage).where(BaseImage.event_id == event_id)
    ).scalar_one()
    assert stored_image.render_mode == "BASE_MAP"
    stored_image.render_mode = "FINISHED_MAP"
    db_session.commit()

    # One active picture per event; replacing it means updating that row.
    db_session.add(
        BaseImage(
            event_id=event_id,
            storage_key=f"events/{event_id}/base/second.png",
            original_filename="second.png",
            mime_type="image/png",
            size_bytes=2048,
            content_sha256="b" * 64,
            width_px=1200,
            height_px=800,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    # A half marker (only one axis) must not reach the database.
    half_marker = Checkpoint(
        event_id=event_id,
        kind="CONTROL",
        seq=1,
        lng_gcj02=116.31,
        lat_gcj02=40.01,
        code="A7",
        image_x=0.5,
    )
    db_session.add(half_marker)
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    control = Checkpoint(
        event_id=event_id,
        kind="CONTROL",
        seq=1,
        lng_gcj02=116.31,
        lat_gcj02=40.01,
        code="A7",
        image_x=0.5,
        image_y=0.25,
        label_dx_mm=3.5,
        label_dy_mm=-1.5,
        survey_point_id="pt-0001",
    )
    db_session.add(control)
    db_session.commit()

    # Normalised centres outside 0..1 are rejected by the check constraint.
    control.image_x = 1.5
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    db_session.add(
        SurveyCollection(
            event_id=event_id,
            batch_id="batch-0001",
            name="南门一圈",
            content_sha256="c" * 64,
            point_count=1,
            created_at=1_700_000_100_000,
            points=[
                SurveyPoint(
                    client_point_id="pt-0001",
                    seq=0,
                    lng_wgs84=116.31,
                    lat_wgs84=40.0,
                    accuracy_m=4.5,
                    note="树根旁",
                )
            ],
        )
    )
    db_session.commit()
    collection = db_session.execute(
        select(SurveyCollection).where(SurveyCollection.event_id == event_id)
    ).scalar_one()
    assert [point.client_point_id for point in collection.points] == ["pt-0001"]

    # Same batch_id is the idempotency key: a second row must not be created.
    db_session.add(
        SurveyCollection(
            event_id=event_id,
            batch_id="batch-0001",
            content_sha256="d" * 64,
            point_count=0,
            created_at=1_700_000_200_000,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    # Duplicate stable point IDs / seq inside one collection are rejected.
    collection = db_session.execute(
        select(SurveyCollection).where(SurveyCollection.event_id == event_id)
    ).scalar_one()
    db_session.add(
        SurveyPoint(
            collection_id=collection.id,
            client_point_id="pt-0001",
            seq=1,
            lng_wgs84=116.32,
            lat_wgs84=40.02,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    collection = db_session.execute(
        select(SurveyCollection).where(SurveyCollection.event_id == event_id)
    ).scalar_one()
    db_session.add(
        SurveyPoint(
            collection_id=collection.id,
            client_point_id="pt-0002",
            seq=0,
            lng_wgs84=116.32,
            lat_wgs84=40.02,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    # Deleting the event cascades through the picture and the survey rows.
    stored_event = db_session.get(Event, event_id)
    assert stored_event is not None
    db_session.delete(stored_event)
    db_session.commit()
    assert (
        db_session.execute(select(BaseImage).where(BaseImage.event_id == event_id))
        .scalars()
        .all()
        == []
    )
    assert (
        db_session.execute(
            select(SurveyCollection).where(SurveyCollection.event_id == event_id)
        )
        .scalars()
        .all()
        == []
    )
    assert db_session.execute(select(SurveyPoint)).scalars().all() == []


def test_admin_login_validation_422_health_and_join_landing(client: TestClient) -> None:
    health = client.get("/health")
    assert health.status_code == 200
    health_body = health.json()
    assert health_body["status"] == "ok"
    instance_id = health_body["server_instance_id"]
    assert str(uuid.UUID(instance_id)) == instance_id

    health_v1 = client.get("/api/v1/health")
    assert health_v1.status_code == 200
    assert health_v1.json() == health_body

    join_html = client.get("/join", params={"code": "a73k4c"})
    assert join_html.status_code == 200
    assert "text/html" in join_html.headers["content-type"]
    assert "A73K4C" in join_html.text

    # Admin login is implemented by M2-1: bad password 401, good password issues a bearer token.
    bad_login = client.post("/api/v1/admin/login", json={"password": "wrong-password"})
    assert bad_login.status_code == 401
    assert bad_login.json()["code"] == "INVALID_CREDENTIALS"

    good_login = client.post("/api/v1/admin/login", json={"password": "test-admin-password"})
    assert good_login.status_code == 200
    token = good_login.json()["token"]
    assert token
    assert good_login.json()["expires_at"] > 0

    # Event management requires that bearer token; missing credentials return 401.
    unauthorized = client.get("/api/v1/admin/events")
    assert unauthorized.status_code == 401
    assert unauthorized.json()["code"] == "UNAUTHORIZED"

    # Invalid payload returns unified 422 ErrorResponse envelope.
    res_422 = client.post("/api/v1/admin/events", json={"name": "", "gps_radius_m": 2})
    assert res_422.status_code == 422
    body_422 = res_422.json()
    assert body_422["code"] == "VALIDATION_ERROR"
    assert isinstance(body_422["details"].get("errors"), list)


def _admin_headers(client: TestClient) -> dict[str, str]:
    login = client.post("/api/v1/admin/login", json={"password": "test-admin-password"})
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['token']}"}


def test_admin_event_crud_and_course_revision(client: TestClient, db_session: Session) -> None:
    headers = _admin_headers(client)

    created = client.post(
        "/api/v1/admin/events",
        headers=headers,
        json={"name": "Spring Sprint", "gps_radius_m": 20, "admin_pin": "2468", "max_runners": 30},
    )
    assert created.status_code == 201
    event = created.json()
    assert event["status"] == "DRAFT"
    assert event["course_revision"] == 1
    assert event["gps_radius_m"] == 20
    assert event["max_runners"] == 30
    assert event["checkpoints"] == []
    event_id = event["id"]

    stored = db_session.get(Event, event_id)
    assert stored is not None
    assert stored.admin_pin_hash.startswith("scrypt$")
    assert "2468" not in stored.admin_pin_hash

    listing = client.get("/api/v1/admin/events", headers=headers, params={"status": "DRAFT"})
    assert listing.status_code == 200
    items = {item["id"]: item for item in listing.json()["items"]}
    assert event_id in items
    assert items[event_id]["registered_count"] == 0
    assert items[event_id]["control_count"] == 0

    start = {"lng": 116.31, "lat": 40.0}
    controls = [
        {"lng": 116.311, "lat": 40.0, "code": "A7"},
        {"lng": 116.312, "lat": 40.001, "code": "3K"},
    ]
    finish = {"lng": 116.313, "lat": 40.001}
    course = client.put(
        f"/api/v1/admin/events/{event_id}/course",
        headers=headers,
        json={"start": start, "controls": controls, "finish": finish},
    )
    assert course.status_code == 200
    course_body = course.json()
    route = [(start["lng"], start["lat"])]
    route += [(control["lng"], control["lat"]) for control in controls]
    route.append((finish["lng"], finish["lat"]))
    assert course_body["total_distance_m"] == pytest.approx(round(total_route_distance_m(route), 2))
    assert course_body["course_revision"] == 2
    assert course_body["control_count"] == 2
    assert [cp["kind"] for cp in course_body["checkpoints"]] == ["START", "CONTROL", "CONTROL", "FINISH"]
    assert [cp["seq"] for cp in course_body["checkpoints"]] == [0, 1, 2, 3]

    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers)
    assert detail.status_code == 200
    assert detail.json()["course_revision"] == 2
    assert len(detail.json()["checkpoints"]) == 4

    # The event title is printed on the maps, so renaming a draft increments course_revision.
    renamed = client.patch(
        f"/api/v1/admin/events/{event_id}",
        headers=headers,
        json={"name": "Spring Sprint Final"},
    )
    assert renamed.status_code == 200
    assert renamed.json()["course_revision"] == 3

    # Patching the same title must not invalidate the rendered revision.
    idempotent = client.patch(
        f"/api/v1/admin/events/{event_id}",
        headers=headers,
        json={"name": "Spring Sprint Final"},
    )
    assert idempotent.status_code == 200
    assert idempotent.json()["course_revision"] == 3

    # Illegal control codes are rejected before the stored course is replaced.
    bad_code = client.put(
        f"/api/v1/admin/events/{event_id}/course",
        headers=headers,
        json={"controls": [{"lng": 116.31, "lat": 40.0, "code": "0O"}]},
    )
    assert bad_code.status_code == 422
    assert bad_code.json()["code"] == "INVALID_CONTROL_CODE"
    unchanged = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert unchanged["course_revision"] == 3
    assert len(unchanged["checkpoints"]) == 4

    deleted = client.delete(f"/api/v1/admin/events/{event_id}", headers=headers)
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": True, "event_id": event_id}
    assert client.get(f"/api/v1/admin/events/{event_id}", headers=headers).status_code == 404


def test_admin_event_mutations_rejected_after_publish(client: TestClient, db_session: Session) -> None:
    headers = _admin_headers(client)
    created = client.post(
        "/api/v1/admin/events",
        headers=headers,
        json={"name": "Locked Meet", "admin_pin": "2468"},
    )
    event_id = created.json()["id"]
    course = client.put(
        f"/api/v1/admin/events/{event_id}/course",
        headers=headers,
        json={"controls": [{"lng": 116.31, "lat": 40.0, "code": "A7"}]},
    )
    revision = course.json()["course_revision"]

    event = db_session.get(Event, event_id)
    assert event is not None
    event.status = "PUBLISHED"
    db_session.commit()

    patched = client.patch(
        f"/api/v1/admin/events/{event_id}", headers=headers, json={"name": "Hijacked"}
    )
    assert patched.status_code == 409
    assert patched.json()["code"] == "EVENT_NOT_DRAFT"

    replaced = client.put(
        f"/api/v1/admin/events/{event_id}/course",
        headers=headers,
        json={"controls": [{"lng": 116.5, "lat": 40.5, "code": "3K"}]},
    )
    assert replaced.status_code == 409

    removed = client.delete(f"/api/v1/admin/events/{event_id}", headers=headers)
    assert removed.status_code == 409

    db_session.expire_all()
    stored = db_session.get(Event, event_id)
    assert stored is not None
    assert stored.name == "Locked Meet"
    assert stored.status == "PUBLISHED"
    assert stored.course_revision == revision
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert [cp["code"] for cp in detail["checkpoints"]] == ["A7"]


def test_admin_event_list_counts_finish_receipts_not_result_state(
    client: TestClient, db_session: Session
) -> None:
    headers = _admin_headers(client)
    created = client.post(
        "/api/v1/admin/events", headers=headers, json={"name": "Count Meet", "admin_pin": "2468"}
    )
    event_id = created.json()["id"]
    db_session.add_all(
        [
            Run(
                event_id=event_id,
                player_name="Finisher",
                bib="101",
                join_request_id="join-00000001",
                device_id="dev-1",
                token_hash="th-1",
                phase="FINISHING",
                finish_type="FINISHED",
                upload_state="UPLOADING",
            ),
            Run(
                event_id=event_id,
                player_name="Abandoner",
                bib="102",
                join_request_id="join-00000002",
                device_id="dev-2",
                token_hash="th-2",
                phase="SUBMITTED",
                finish_type="ABANDONED",
                upload_state="READY",
                outcome="ABANDONED",
                result_ready_at=1_700_000_000_000,
            ),
        ]
    )
    db_session.commit()

    listing = client.get("/api/v1/admin/events", headers=headers, params={"status": "DRAFT"}).json()
    item = next(entry for entry in listing["items"] if entry["id"] == event_id)
    assert item["registered_count"] == 2
    assert item["finished_count"] == 1
    assert item["valid_count"] == 0


def test_admin_event_detail_restores_artifacts_metadata(
    client: TestClient, db_session: Session
) -> None:
    headers = _admin_headers(client)
    created = client.post(
        "/api/v1/admin/events", headers=headers, json={"name": "Artifact Meet", "admin_pin": "2468"}
    )
    event_id = created.json()["id"]
    download_url = f"/api/v1/admin/events/{event_id}/artifacts/map_player.png"

    event = db_session.get(Event, event_id)
    assert event is not None
    event.artifact_revision = 2
    event.artifacts_meta = {
        "map_player.png": {
            "name": "map_player.png",
            "download_url": download_url,
            "status": "READY",
            "revision": 2,
        },
        # Render task may persist only path/status/version keys; they must still surface.
        "cards.pdf": {"status": "READY", "version": 2, "path": "artifacts/events/1/cards.pdf"},
    }
    db_session.commit()

    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["artifact_revision"] == 2
    assert detail["artifacts"]["map_player.png"]["revision"] == 2
    assert detail["artifacts"]["map_player.png"]["download_url"] == download_url
    cards = detail["artifacts"]["cards.pdf"]
    assert cards["revision"] == 2
    assert cards["download_url"] == f"/api/v1/admin/events/{event_id}/artifacts/cards.pdf"


def test_finish_intent_dto_contract_validation(client: TestClient) -> None:
    base_payload = {
        "started_at_device": 1_700_000_000_000,
        "started_boot_id": "boot-1",
        "started_elapsed_ms": 1_000,
        "finished_at_device": 1_700_000_060_000,
        "finished_boot_id": "boot-1",
        "finished_elapsed_ms": 61_000,
    }

    # Missing expected_attempt_ids must be rejected even for ABANDONED.
    missing_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED"},
    )
    assert missing_res.status_code == 422
    assert missing_res.json()["code"] == "VALIDATION_ERROR"

    # Explicit null must be rejected.
    null_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED", "expected_attempt_ids": None},
    )
    assert null_res.status_code == 422
    assert null_res.json()["code"] == "VALIDATION_ERROR"

    # Duplicate IDs and blank IDs must be rejected at DTO boundary.
    dup_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "FINISHED", "expected_attempt_ids": ["att-1", "att-1"]},
    )
    assert dup_res.status_code == 422
    assert dup_res.json()["code"] == "VALIDATION_ERROR"

    blank_res = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED", "expected_attempt_ids": ["   "]},
    )
    assert blank_res.status_code == 422
    assert blank_res.json()["code"] == "VALIDATION_ERROR"

    # FINISHED with empty list must be rejected at DTO boundary.
    finished_empty = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "FINISHED", "expected_attempt_ids": []},
    )
    assert finished_empty.status_code == 422
    assert finished_empty.json()["code"] == "VALIDATION_ERROR"

    # ABANDONED with explicit empty list is valid and reaches the M3-1A handler
    # (run 1 does not exist in this empty database, so it answers 404).
    abandoned_empty = client.post(
        "/api/v1/runs/1/finish-intent",
        json={**base_payload, "type": "ABANDONED", "expected_attempt_ids": []},
    )
    assert abandoned_empty.status_code == 404
    assert abandoned_empty.json()["code"] == "RUN_NOT_FOUND"

    # Upload path parameter must enforce the same AttemptId rules.
    multipart_data = {
        "seq": "1",
        "attempt_seq": "1",
        "captured_at_device": "1700000005000",
        "captured_boot_id": "boot-1",
        "captured_elapsed_ms": "5000",
    }
    multipart_files = {"photo": ("p.jpg", b"img", "image/jpeg")}
    invalid_ids = (
        "att-A", "att-a ", " a", "a\n", "a" * 129, "a/b", ".", "..", ".a", "_a", "-a", "a\\b", "att?x=1",
    )
    for bad_id in invalid_ids:
        bad_finish = client.post(
            "/api/v1/runs/1/finish-intent",
            json={**base_payload, "type": "FINISHED", "expected_attempt_ids": [bad_id]},
        )
        assert bad_finish.status_code == 422, repr(bad_id)
        assert bad_finish.json()["code"] == "VALIDATION_ERROR"
        with pytest.raises(InvalidObjectKeyError, match="client_attempt_id"):
            attempt_photo_object_key(1, 1, bad_id)

        # An embedded slash is rejected by URL routing before path validation.
        if "/" not in bad_id:
            path_id = quote(bad_id, safe="").replace(".", "%2E")
            bad_upload = client.put(
                f"/api/v1/runs/1/attempts/{path_id}",
                data=multipart_data,
                files=multipart_files,
            )
            assert bad_upload.status_code == 422, repr(bad_id)
            assert bad_upload.json()["code"] == "VALIDATION_ERROR"

    # Valid UUID and token-style attempt IDs pass DTO validation; the M3-1A
    # handlers then answer 404 for the missing run instead of the old 501.
    for valid_id in ("550e8400-e29b-41d4-a716-446655440000", "a", "9" + "._-" * 42 + "z"):
        ok_finish = client.post(
            "/api/v1/runs/1/finish-intent",
            json={**base_payload, "type": "FINISHED", "expected_attempt_ids": [valid_id]},
        )
        assert ok_finish.status_code == 404
        assert ok_finish.json()["code"] == "RUN_NOT_FOUND"

        ok_upload = client.put(
            f"/api/v1/runs/1/attempts/{valid_id}",
            data=multipart_data,
            files=multipart_files,
        )
        assert ok_upload.status_code == 404
        assert ok_upload.json()["code"] == "RUN_NOT_FOUND"

        assert attempt_photo_object_key(1, 1, valid_id).endswith(f"/{valid_id}.jpg")


def test_takeover_code_validates_pending_run_event_in_both_assignment_orders(db_session: Session) -> None:
    event_a = Event(name="Meet A", admin_pin_hash="a")
    event_b = Event(name="Meet B", admin_pin_hash="b")
    db_session.add_all([event_a, event_b])
    db_session.flush()

    run = Run(
        event=event_a, player_name="Alice", bib="101", join_request_id="join", device_id="dev", token_hash="th",
    )
    code_fields = {"request_id": "takeover", "code_hash": "ch", "expires_at": 1000}
    assert run.event_id is None
    with pytest.raises(ValueError, match="TakeoverCode"):
        TakeoverCode(event_id=event_b.id, run=run, **code_fields)
    with pytest.raises(ValueError, match="TakeoverCode"):
        TakeoverCode(event=event_b, run=run, **code_fields)

    code = TakeoverCode(event_id=event_b.id, **code_fields)
    with pytest.raises(ValueError, match="TakeoverCode"):
        code.run = run
    code = TakeoverCode(run=run, **code_fields)
    with pytest.raises(ValueError, match="TakeoverCode"):
        code.event_id = event_b.id
    code.event_id = event_a.id

    # Changing either side of the Run's event after wiring the code is also checked at flush.
    run.event = event_b
    db_session.add_all([run, code])
    with pytest.raises(ValueError, match="TakeoverCode"):
        db_session.flush()
    run.event = event_a
    # Reparenting can expunge pending delete-orphans, so enroll both again.
    db_session.add_all([run, code])
    run.event_id = event_b.id
    with pytest.raises(ValueError, match="TakeoverCode"):
        db_session.flush()
    run.event_id = event_a.id
    db_session.commit()
    db_session.expire_all()
    assert code.event_id == code.run.event_id == event_a.id

    # Two pending objects can share a new Event before either side has an ID.
    new_event = Event(name="New meet", admin_pin_hash="new")
    new_run = Run(
        event=new_event, player_name="Bob", bib="102", join_request_id="new", device_id="dev", token_hash="th",
    )
    with pytest.raises(ValueError, match="TakeoverCode"):
        TakeoverCode(event_id=event_a.id, run=new_run, **code_fields)
    new_code = TakeoverCode(event=new_event, run=new_run, request_id="new", code_hash="new", expires_at=1000)
    db_session.add(new_code)
    db_session.commit()
    assert new_code.event_id == new_run.event_id == new_event.id


def test_sqlite_pragmas_alembic_roundtrip_and_constraints(
    test_settings: Settings,
    db_engine: Engine,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with db_engine.connect() as conn:
        journal_mode = conn.execute(text("PRAGMA journal_mode")).scalar_one()
        busy_timeout = conn.execute(text("PRAGMA busy_timeout")).scalar_one()
        foreign_keys = conn.execute(text("PRAGMA foreign_keys")).scalar_one()

    assert str(journal_mode).lower() == "wal"
    assert int(busy_timeout) == 5000
    assert int(foreign_keys) == 1

    inspector = inspect(db_engine)
    assert {
        "events",
        "checkpoints",
        "runs",
        "punch_attempts",
        "takeover_codes",
        "base_images",
        "survey_collections",
        "survey_points",
    } <= set(inspector.get_table_names())

    # Verify core unique constraints & FK cascade behavior via ORM models.
    ev = Event(name="Test Meet", admin_pin_hash="scrypt$dummy", created_at=1_700_000_000_000)
    db_session.add(ev)
    db_session.flush()

    db_session.add(
        Checkpoint(event_id=ev.id, kind="START", seq=0, lng_gcj02=116.3, lat_gcj02=40.0, code=None)
    )
    db_session.add(
        Checkpoint(event_id=ev.id, kind="CONTROL", seq=1, lng_gcj02=116.31, lat_gcj02=40.01, code="A7")
    )
    db_session.add(
        Checkpoint(event_id=ev.id, kind="FINISH", seq=2, lng_gcj02=116.32, lat_gcj02=40.02, code=None)
    )
    run = Run(
        event_id=ev.id,
        player_name="Alice",
        bib="101",
        join_request_id="req-00000001",
        device_id="dev-1",
        token_hash="hash-1",
    )
    db_session.add(run)
    db_session.flush()

    attempt = PunchAttempt(
        run_id=run.id,
        client_attempt_id="att-1",
        seq=1,
        attempt_seq=1,
        captured_at_device=1_700_000_005_000,
        captured_boot_id="boot-1",
        captured_elapsed_ms=5000,
        photo_path=attempt_photo_object_key(ev.id, run.id, "att-1"),
        content_sha256="a" * 64,
    )
    takeover = TakeoverCode(
        event_id=ev.id,
        run_id=run.id,
        request_id="tk-req-1",
        code_hash="code-hash-1",
        expires_at=1_700_000_600_000,
        created_at=1_700_000_010_000,
    )
    db_session.add_all([attempt, takeover])
    db_session.commit()

    # Duplicate attempt_seq for the same run must fail UNIQUE(run_id, attempt_seq).
    db_session.add(
        PunchAttempt(
            run_id=run.id,
            client_attempt_id="att-2",
            seq=1,
            attempt_seq=1,
            captured_at_device=1_700_000_006_000,
            captured_boot_id="boot-1",
            captured_elapsed_ms=6000,
            photo_path=attempt_photo_object_key(ev.id, run.id, "att-2"),
            content_sha256="b" * 64,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    # Cross-event TakeoverCode via ORM relationships or mixed event_id/run must fail fast.
    ev2 = Event(name="Other Meet", admin_pin_hash="scrypt$dummy2", created_at=1_700_000_001_000)
    db_session.add(ev2)
    db_session.flush()
    with pytest.raises(ValueError, match="TakeoverCode"):
        TakeoverCode(
            event=ev2,
            run=run,
            request_id="tk-req-rel-1",
            code_hash="code-hash-rel-1",
            expires_at=1_700_000_600_000,
        )
    with pytest.raises(ValueError, match="TakeoverCode"):
        TakeoverCode(
            run=run,
            event=ev2,
            request_id="tk-req-rel-2",
            code_hash="code-hash-rel-2",
            expires_at=1_700_000_600_000,
        )
    with pytest.raises(ValueError, match="TakeoverCode"):
        TakeoverCode(
            event_id=ev2.id,
            run=run,
            request_id="tk-req-rel-3",
            code_hash="code-hash-rel-3",
            expires_at=1_700_000_600_000,
        )
    same_event_code = TakeoverCode(
        event=ev,
        run=run,
        request_id="tk-req-rel-ok",
        code_hash="code-hash-rel-ok",
        expires_at=1_700_000_600_000,
    )
    with pytest.raises(ValueError, match="TakeoverCode"):
        same_event_code.event = ev2
    db_session.add(same_event_code)
    db_session.flush()
    assert same_event_code.event_id == ev.id
    db_session.delete(same_event_code)
    db_session.flush()

    # Cross-event TakeoverCode via raw FK columns must fail composite DB FK.
    db_session.add(
        TakeoverCode(
            event_id=ev2.id,
            run_id=run.id,
            request_id="tk-req-cross-event",
            code_hash="code-hash-cross-event",
            expires_at=1_700_000_600_000,
            created_at=1_700_000_020_000,
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()

    # Deleting parent event cascades cleanly across runs and takeover_codes.
    ev_to_delete = db_session.get(Event, ev.id)
    assert ev_to_delete is not None
    db_session.delete(ev_to_delete)
    db_session.commit()
    assert db_session.get(Run, run.id) is None
    assert db_session.get(TakeoverCode, takeover.id) is None

    # Verify Alembic downgrade/upgrade roundtrip on a fresh DB file.
    fresh_url = f"sqlite:///{(test_settings.data_dir / 'alembic_roundtrip.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", fresh_url)
    run_alembic_upgrade(fresh_url, "head")
    run_alembic_downgrade(fresh_url, "0001_initial_schema")
    run_alembic_upgrade(fresh_url, "head")
    run_alembic_downgrade(fresh_url, "base")
    run_alembic_upgrade(fresh_url, "head")


def test_alembic_0002_inplace_upgrade_and_dirty_data_guard(
    test_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Clean R1 (0001) DB upgrades in-place to 0002, preserves valid rows, and enforces composite FK.
    clean_url = f"sqlite:///{(test_settings.data_dir / 'upgrade_r1_clean.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", clean_url)
    run_alembic_upgrade(clean_url, "0001_initial_schema")

    eng = create_db_engine(clean_url)
    try:
        with eng.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO events (id, name, admin_pin_hash, created_at) "
                    "VALUES (1, 'Meet A', 'h1', 1000), (2, 'Meet B', 'h2', 1000)"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO runs (id, event_id, player_name, bib, join_request_id, device_id, token_hash) "
                    "VALUES (10, 1, 'Alice', '101', 'req-11111111', 'dev-1', 'th-1')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO punch_attempts "
                    "(id, run_id, client_attempt_id, seq, attempt_seq, captured_at_device, captured_boot_id, "
                    "captured_elapsed_ms, photo_path, content_sha256) "
                    "VALUES (100, 10, 'att-1', 1, 1, 1001, 'b1', 10, 'media/events/1/runs/10/attempts/att-1.jpg', :sha)"
                ),
                {"sha": "a" * 64},
            )
            conn.execute(
                text(
                    "INSERT INTO takeover_codes "
                    "(id, event_id, run_id, request_id, code_hash, expires_at, created_at) "
                    "VALUES (200, 1, 10, 'tk-valid', 'ch-valid', 2000, 1000)"
                )
            )
    finally:
        eng.dispose()

    run_alembic_upgrade(clean_url, "head")

    eng_after = create_db_engine(clean_url)
    try:
        with eng_after.connect() as conn:
            assert conn.execute(text("SELECT COUNT(*) FROM takeover_codes WHERE id = 200")).scalar_one() == 1
            assert conn.execute(text("SELECT COUNT(*) FROM punch_attempts WHERE id = 100")).scalar_one() == 1
            with pytest.raises(IntegrityError):
                conn.execute(
                    text(
                        "INSERT INTO takeover_codes "
                        "(event_id, run_id, request_id, code_hash, expires_at, created_at) "
                        "VALUES (2, 10, 'tk-bad', 'ch-bad', 2000, 1000)"
                    )
                )
                conn.commit()
    finally:
        eng_after.dispose()

    # 2. Dirty R1 (0001) DB with cross-event takeover_code blocks 0002 upgrade without silent deletion.
    dirty_url = f"sqlite:///{(test_settings.data_dir / 'upgrade_r1_dirty.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", dirty_url)
    run_alembic_upgrade(dirty_url, "0001_initial_schema")

    eng_dirty = create_db_engine(dirty_url)
    try:
        with eng_dirty.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO events (id, name, admin_pin_hash, created_at) "
                    "VALUES (1, 'Meet A', 'h1', 1000), (2, 'Meet B', 'h2', 1000)"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO runs (id, event_id, player_name, bib, join_request_id, device_id, token_hash) "
                    "VALUES (10, 1, 'Alice', '101', 'req-11111111', 'dev-1', 'th-1')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO takeover_codes "
                    "(id, event_id, run_id, request_id, code_hash, expires_at, created_at) "
                    "VALUES (300, 2, 10, 'tk-dirty', 'ch-dirty', 2000, 1000)"
                )
            )
    finally:
        eng_dirty.dispose()

    with pytest.raises(RuntimeError, match="inconsistent rows"):
        run_alembic_upgrade(dirty_url, "head")

    eng_check = create_db_engine(dirty_url)
    try:
        with eng_check.connect() as conn:
            assert conn.execute(text("SELECT version_num FROM alembic_version")).scalar_one() == "0001_initial_schema"
            assert conn.execute(text("SELECT COUNT(*) FROM takeover_codes WHERE id = 300")).scalar_one() == 1
    finally:
        eng_check.dispose()


def test_alembic_0004_render_mode_backfill_and_roundtrip(
    test_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    database_url = (
        f"sqlite:///{(test_settings.data_dir / 'upgrade_0004_render_mode.db').as_posix()}"
    )
    monkeypatch.setenv("DATABASE_URL", database_url)
    run_alembic_upgrade(database_url, "0003_image_map_survey")

    engine = create_db_engine(database_url)
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO events (id, name, admin_pin_hash, map_mode, created_at) "
                    "VALUES (1, 'Image Meet', 'h1', 'IMAGE', 1000)"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO base_images "
                    "(id, event_id, storage_key, original_filename, mime_type, size_bytes, "
                    "content_sha256, width_px, height_px, exif_orientation, created_at) "
                    "VALUES (10, 1, 'events/1/base/original.png', 'campus.png', 'image/png', "
                    "4096, :sha, 2400, 1600, 1, 1000)"
                ),
                {"sha": "a" * 64},
            )
    finally:
        engine.dispose()

    # Existing pictures are preserved and backfilled to the legacy base map.
    run_alembic_upgrade(database_url, "head")
    engine = create_db_engine(database_url)
    try:
        with engine.connect() as conn:
            assert (
                conn.execute(
                    text("SELECT render_mode FROM base_images WHERE id = 10")
                ).scalar_one()
                == "BASE_MAP"
            )
            assert conn.execute(text("PRAGMA foreign_key_check")).all() == []
        with pytest.raises(IntegrityError):
            with engine.begin() as conn:
                conn.execute(
                    text("UPDATE base_images SET render_mode = 'OTHER' WHERE id = 10")
                )
    finally:
        engine.dispose()

    # Downgrade drops only the new column; the picture row survives.
    run_alembic_downgrade(database_url, "0003_image_map_survey")
    engine = create_db_engine(database_url)
    try:
        with engine.connect() as conn:
            columns = {
                row[1]
                for row in conn.execute(text("PRAGMA table_info(base_images)")).all()
            }
            assert "render_mode" not in columns
            assert (
                conn.execute(
                    text("SELECT COUNT(*) FROM base_images WHERE id = 10")
                ).scalar_one()
                == 1
            )
            assert conn.execute(text("PRAGMA foreign_key_check")).all() == []
    finally:
        engine.dispose()

    run_alembic_upgrade(database_url, "head")
    engine = create_db_engine(database_url)
    try:
        with engine.connect() as conn:
            assert (
                conn.execute(
                    text("SELECT render_mode FROM base_images WHERE id = 10")
                ).scalar_one()
                == "BASE_MAP"
            )
    finally:
        engine.dispose()


def test_bundled_font_exists_and_loads_with_pillow() -> None:
    assert BUNDLED_FONT_BOLD_PATH.is_file(), f"Missing bundled font: {BUNDLED_FONT_BOLD_PATH}"
    font = ImageFont.truetype(str(BUNDLED_FONT_BOLD_PATH), size=72)
    bbox = font.getbbox("A7")
    assert bbox[2] > bbox[0] and bbox[3] > bbox[1]


@pytest.mark.parametrize("failure_at", [None, "foreign_key_check", "version update"])
def test_alembic_0002_writer_lock_and_transaction_rollback(
    test_settings: Settings, monkeypatch: pytest.MonkeyPatch, failure_at: str | None,
) -> None:
    database_url = f"sqlite:///{(test_settings.data_dir / 'atomic_upgrade.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", database_url)
    run_alembic_upgrade(database_url, "0001_initial_schema")
    # 0003 is a later, unrelated revision: keep this atomicity probe pinned to the
    # 0002 step it exercises instead of asserting against the moving head.
    target_revision = "0002_takeover_same_event_fk"
    dirty_insert = (
        "INSERT INTO takeover_codes (id, event_id, run_id, request_id, code_hash, expires_at, created_at) "
        "VALUES (30, 2, 10, 'dirty', 'dirty', 2000, 1000)"
    )

    engine = create_db_engine(database_url)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql(
                "INSERT INTO events (id, name, admin_pin_hash, created_at) "
                "VALUES (1, 'Meet A', 'a', 1000), (2, 'Meet B', 'b', 1000)"
            )
            conn.exec_driver_sql(
                "INSERT INTO runs (id, event_id, player_name, bib, join_request_id, device_id, token_hash) "
                "VALUES (10, 1, 'Alice', '101', 'join', 'dev', 'th')"
            )
            conn.exec_driver_sql(
                "INSERT INTO takeover_codes (id, event_id, run_id, request_id, code_hash, expires_at, created_at) "
                "VALUES (20, 1, 10, 'valid', 'valid', 2000, 1000)"
            )

        def snapshot(conn):
            statements = (
                "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name",
                "SELECT * FROM alembic_version",
                "SELECT * FROM events ORDER BY id",
                "SELECT * FROM runs ORDER BY id",
                "SELECT * FROM takeover_codes ORDER BY id",
            )
            return [conn.exec_driver_sql(statement).all() for statement in statements]

        with engine.connect() as conn:
            before = snapshot(conn)

        def try_dirty_write() -> None:
            with engine.begin() as writer:
                writer.exec_driver_sql("PRAGMA busy_timeout = 0")
                writer.exec_driver_sql(dirty_insert)

        writer_blocked = False
        with ThreadPoolExecutor(max_workers=1) as pool:

            def before_execute(conn, _cursor, statement, _params, _context, _many):
                nonlocal writer_blocked
                if "FROM takeover_codes tc" in statement:
                    with pytest.raises(OperationalError, match="database is locked"):
                        pool.submit(try_dirty_write).result(timeout=5)
                    writer_blocked = True
                if failure_at == "foreign_key_check" and statement == "PRAGMA foreign_key_check":
                    conn.exec_driver_sql(dirty_insert)

            def after_execute(conn, _cursor, statement, _params, _context, _many):
                if failure_at == "version update" and statement.startswith("UPDATE alembic_version"):
                    revision = conn.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one()
                    assert revision == "0002_takeover_same_event_fk"
                    raise RuntimeError("injected failure after version update")

            event.listen(Engine, "before_cursor_execute", before_execute)
            event.listen(Engine, "after_cursor_execute", after_execute)
            try:
                if failure_at is None:
                    run_alembic_upgrade(database_url, target_revision)
                else:
                    with pytest.raises(RuntimeError, match=failure_at):
                        run_alembic_upgrade(database_url, target_revision)
            finally:
                event.remove(Engine, "before_cursor_execute", before_execute)
                event.remove(Engine, "after_cursor_execute", after_execute)

        assert writer_blocked
        if failure_at is not None:
            with engine.connect() as conn:
                assert snapshot(conn) == before
            run_alembic_upgrade(database_url, target_revision)

        with engine.connect() as conn:
            revision = conn.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one()
            assert revision == target_revision
            assert conn.exec_driver_sql("SELECT id FROM takeover_codes").scalars().all() == [20]
            assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []
        with pytest.raises(IntegrityError, match="FOREIGN KEY constraint failed"):
            try_dirty_write()
    finally:
        engine.dispose()


def test_storage_object_keys_atomic_commit_and_orphan_cleanup(storage: LocalDiskStorage) -> None:
    art_key = artifact_object_key(12, 3, "run-abc", "map_player.png")
    assert art_key == "artifacts/events/12/rev-3/run-abc/map_player.png"
    assert join_qr_object_key(12, "a73k4c") == "artifacts/events/12/publish/A73K4C/join_qr.png"
    photo_key = attempt_photo_object_key(12, 5, "att-001", "JPEG")
    assert photo_key == "media/events/12/runs/5/attempts/att-001.jpeg"

    device_name_key = attempt_photo_object_key(12, 5, "con.backup")
    assert device_name_key == "media/events/12/runs/5/attempts/_con.backup.jpg"
    storage.commit_temp(storage.write_temp_bytes(b"photo"), device_name_key, overwrite=False)
    assert storage.read_bytes(device_name_key) == b"photo"
    storage.delete(device_name_key)

    for bad_key in (
        "",
        "/media/a.jpg",
        "media/../secret.txt",
        "media\\a.jpg",
        "other/a.jpg",
        "media/",
    ):
        with pytest.raises(InvalidObjectKeyError):
            validate_object_key(bad_key)

    payload = b"\xff\xd8\xff\xe0orienteering-photo-bytes"
    expected_sha = hashlib.sha256(payload).hexdigest()

    staged = storage.write_temp_bytes(payload, prefix="attempt")
    assert staged.temp_path.is_file()
    assert staged.size_bytes == len(payload)
    assert staged.sha256 == expected_sha

    committed = storage.commit_temp(staged, photo_key, overwrite=False)
    assert committed == photo_key
    assert not staged.temp_path.exists()
    assert storage.read_bytes(photo_key) == payload

    # overwrite=False refuses clobbering existing object and cleans up staged file.
    staged2 = storage.write_temp_bytes(b"different-content", prefix="attempt")
    with pytest.raises(FileExistsError):
        storage.commit_temp(staged2, photo_key, overwrite=False)
    assert not staged2.temp_path.exists()
    assert storage.read_bytes(photo_key) == payload

    # Orphan temp cleanup respects age cutoff and removes stale leftovers.
    orphan_tmp = storage.write_temp_bytes(b"orphan", prefix="crash")
    old_mtime = time.time() - 3600
    os.utime(orphan_tmp.temp_path, (old_mtime, old_mtime))
    fresh_tmp = storage.write_temp_bytes(b"fresh", prefix="inflight")

    removed_old = storage.cleanup_orphan_temps(max_age_seconds=60.0)
    assert orphan_tmp.temp_path.name in removed_old
    assert fresh_tmp.temp_path.exists()
    removed_all = storage.cleanup_orphan_temps(max_age_seconds=0.0)
    assert fresh_tmp.temp_path.name in removed_all

    # Unreferenced object cleanup deletes stale artifacts/media while preserving referenced keys.
    stale_art_key = artifact_object_key(12, 2, "old-render", "cards.pdf")
    storage.put_bytes_atomic(stale_art_key, b"%PDF-1.4 stale")
    storage.put_bytes_atomic(art_key, b"png-current")

    removed_unref = storage.cleanup_unreferenced(referenced_keys={photo_key, art_key})
    assert removed_unref == [stale_art_key]
    assert storage.exists(photo_key)
    assert storage.exists(art_key)
    assert not storage.exists(stale_art_key)


def test_storage_concurrent_overwrite_false_is_atomic(storage: LocalDiskStorage) -> None:
    key = attempt_photo_object_key(99, 7, "att-race")
    workers = 8
    barrier = threading.Barrier(workers, timeout=5.0)
    payloads = [f"concurrent-photo-payload-{idx}".encode("utf-8") for idx in range(workers)]

    def worker(idx: int) -> tuple[str, int]:
        staged = storage.write_temp_bytes(payloads[idx], prefix=f"race-{idx}")
        barrier.wait()
        try:
            storage.commit_temp(staged, key, overwrite=False)
            return ("ok", idx)
        except FileExistsError:
            return ("exists", idx)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(worker, range(workers)))

    winners = [idx for status, idx in results if status == "ok"]
    losers = [idx for status, idx in results if status == "exists"]
    assert len(winners) == 1
    assert len(losers) == workers - 1
    assert storage.read_bytes(key) == payloads[winners[0]]
    assert list(storage.tmp_dir.iterdir()) == []


@pytest.mark.skipif(sys.platform != "win32", reason="Windows os.rename fallback applies only on win32")
def test_storage_concurrent_windows_rename_fallback_is_atomic(
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail_link(_src: os.PathLike[str] | str, _dst: os.PathLike[str] | str) -> None:
        raise OSError(errno.EOPNOTSUPP, "hardlink unsupported")

    monkeypatch.setattr(os, "link", fail_link)

    key = attempt_photo_object_key(99, 8, "att-win-fallback")
    workers = 8
    barrier = threading.Barrier(workers, timeout=5.0)
    payloads = [f"win-fallback-payload-{idx}".encode("utf-8") for idx in range(workers)]

    def worker(idx: int) -> tuple[str, int]:
        staged = storage.write_temp_bytes(payloads[idx], prefix=f"win-{idx}")
        barrier.wait()
        try:
            storage.commit_temp(staged, key, overwrite=False)
            return ("ok", idx)
        except FileExistsError:
            return ("exists", idx)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(worker, range(workers)))

    winners = [idx for status, idx in results if status == "ok"]
    losers = [idx for status, idx in results if status == "exists"]
    assert len(winners) == 1
    assert len(losers) == workers - 1
    assert storage.read_bytes(key) == payloads[winners[0]]
    assert list(storage.tmp_dir.iterdir()) == []


def test_event_rules_are_read_only_additive_contract(client):
    schemas = client.get("/openapi.json").json()["components"]["schemas"]
    assert schemas["RuleVersion"]["enum"] == ["LEGACY", "RETAKE_V2"]
    for name in ("EventByCodeResponse", "JoinRunResponse", "StartRunResponse", "RunResultResponse", "RunReviewResponse", "RedeemTakeoverResponse", "EventDetailResponse"):
        assert schemas[name]["properties"]["rule_version"]["$ref"].endswith("/RuleVersion")
        assert "rule_version" not in schemas[name].get("required", [])
    for name in ("CreateEventRequest", "PatchEventRequest", "JoinRunRequest", "StartRunRequest", "FinishIntentRequest"):
        if name in schemas:
            assert "rule_version" not in schemas[name]["properties"]
    assert "first_attempt" in schemas["ControlResultItem"]["properties"]
    headers = _admin_headers(client)
    created = client.post("/api/v1/admin/events", headers=headers, json={"name": "New rules", "admin_pin": "2468"})
    assert created.status_code == 201
    assert created.json()["rule_version"] == "RETAKE_V2"
    assert client.get(f"/api/v1/admin/events/{created.json()['id']}", headers=headers).json()["rule_version"] == "RETAKE_V2"


def test_alembic_0005_keeps_legacy_events_and_results(test_settings, monkeypatch):
    url = f"sqlite:///{(test_settings.data_dir / 'rules_0005.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    run_alembic_upgrade(url, "0004_image_render_mode")
    engine = create_db_engine(url)
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO events (id,name,admin_pin_hash,created_at) VALUES (1,'Old','dummy',1)"))
        conn.execute(text("INSERT INTO runs (id,event_id,player_name,bib,device_id,join_request_id,token_hash,result_detail,outcome) VALUES (1,1,'Runner','1','d','j','t',:detail,'INVALID')"), {"detail": '{"historical":true}'})
    engine.dispose()
    run_alembic_upgrade(url)
    engine = create_db_engine(url)
    with engine.connect() as conn:
        assert conn.execute(text("SELECT rule_version FROM events WHERE id=1")).scalar_one() == "LEGACY"
        assert conn.execute(text("SELECT result_detail,outcome FROM runs WHERE id=1")).one() == ('{"historical":true}', 'INVALID')
        assert conn.execute(text("PRAGMA foreign_key_check")).all() == []
    with pytest.raises(IntegrityError), engine.begin() as conn:
        conn.execute(text("UPDATE events SET rule_version='UNKNOWN' WHERE id=1"))
    engine.dispose()
    run_alembic_downgrade(url, "0004_image_render_mode")
    run_alembic_upgrade(url)
    engine = create_db_engine(url)
    with engine.connect() as conn:
        assert conn.execute(text("SELECT rule_version FROM events WHERE id=1")).scalar_one() == "LEGACY"
        assert conn.execute(text("SELECT count(*) FROM runs")).scalar_one() == 1
    engine.dispose()


def test_v1_4_exit_auto_bib_and_leaderboard_contract(test_settings: Settings) -> None:
    app = create_app(test_settings)
    spec = app.openapi()
    schemas = spec["components"]["schemas"]

    join_request = schemas["JoinRunRequest"]
    assert "bib" not in join_request["properties"]
    assert "bib" not in join_request.get("required", [])
    assert set(join_request.get("required", [])) == {"player_name", "device_id", "join_request_id"}

    join_response = schemas["JoinRunResponse"]
    assert join_response["properties"]["bib"]["type"] == "string"
    assert "bib" in join_response["required"]

    exit_operation = spec["paths"]["/api/v1/runs/{id}/exit"]["post"]
    assert exit_operation["operationId"] == "exitRun"
    exit_schema = exit_operation["requestBody"]["content"]["application/json"]["schema"]["$ref"]
    assert exit_schema.endswith("/ExitRunRequest")
    assert "200" in exit_operation["responses"] and "410" in exit_operation["responses"]
    assert exit_operation["responses"]["200"]["content"]["application/json"]["schema"][
        "$ref"
    ].endswith("/RunActionResponse")
    assert schemas["ExitRunRequest"]["properties"]["intent"]["$ref"].endswith("/ExitIntent")
    assert schemas["ExitIntent"]["enum"] == ["CANCEL_REGISTRATION", "ABANDON"]

    redeem = schemas["RedeemTakeoverResponse"]
    assert "player_name" in redeem["required"] and "bib" in redeem["required"]

    leaderboard = schemas["LeaderboardEntry"]["properties"]
    for field in ("started_at_device", "server_started_at"):
        assert field in leaderboard
        assert "anyOf" in leaderboard[field] or leaderboard[field].get("type") == "integer"
    assert "started_at_device" not in schemas["LeaderboardEntry"].get("required", [])


def test_alembic_0006_adds_cancellation_column_and_keeps_old_results(
    test_settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    url = f"sqlite:///{(test_settings.data_dir / 'cancel_0006.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    run_alembic_upgrade(url, "0005_event_rule_version")
    engine = create_db_engine(url)
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO events (id,name,admin_pin_hash,created_at,status) "
                "VALUES (1,'Old','dummy',1,'ENDED')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO runs (id,event_id,player_name,bib,device_id,join_request_id,"
                "token_hash,phase,outcome,upload_state,finish_type,duration_ms,"
                "started_at_device,result_ready_at,result_detail) VALUES "
                "(1,1,'Runner','1','d','j','t','CLOSED','VALID','READY','FINISHED',"
                "12345,NULL,1,:detail)"
            ),
            {"detail": '{"historical":true}'},
        )
    engine.dispose()
    run_alembic_upgrade(url)
    engine = create_db_engine(url)
    with engine.connect() as conn:
        columns = {row[1]: row for row in conn.execute(text("PRAGMA table_info(runs)"))}
        assert "registration_cancelled_at" in columns
        assert columns["registration_cancelled_at"][3] == 0  # nullable column
        row = conn.execute(
            text(
                "SELECT registration_cancelled_at,phase,outcome,finish_type,upload_state,"
                "duration_ms,started_at_device,result_detail FROM runs WHERE id=1"
            )
        ).one()
        assert tuple(row) == (
            None, "CLOSED", "VALID", "FINISHED", "READY", 12345, None, '{"historical":true}',
        )
        assert conn.execute(text("PRAGMA foreign_key_check")).all() == []
    with pytest.raises(IntegrityError), engine.begin() as conn:
        conn.execute(text("UPDATE runs SET outcome='UNKNOWN' WHERE id=1"))
    engine.dispose()

    run_alembic_downgrade(url, "0005_event_rule_version")
    engine = create_db_engine(url)
    with engine.connect() as conn:
        assert "registration_cancelled_at" not in {
            row[1] for row in conn.execute(text("PRAGMA table_info(runs)"))
        }
        assert conn.execute(text("SELECT outcome FROM runs WHERE id=1")).scalar_one() == "VALID"
    engine.dispose()
    run_alembic_upgrade(url)
    engine = create_db_engine(url)
    with engine.connect() as conn:
        row = conn.execute(
            text("SELECT registration_cancelled_at,outcome,result_detail FROM runs WHERE id=1")
        ).one()
        assert tuple(row) == (None, "VALID", '{"historical":true}')
    engine.dispose()


def test_v1_7_map_library_and_point_binding_contract(test_settings: Settings) -> None:
    app = create_app(test_settings)
    spec = app.openapi()
    schemas = spec["components"]["schemas"]

    create_schema = schemas["CreateEventRequest"]
    assert create_schema["properties"]["map_mode"]["$ref"].endswith("/MapMode")
    assert create_schema["properties"]["map_mode"]["default"] == "ONLINE"
    assert "map_mode" not in create_schema.get("required", [])

    detail = schemas["EventDetailResponse"]["properties"]
    assert detail["map_mode"]["$ref"].endswith("/MapMode")

    library = schemas["MapLibraryAssetResponse"]
    assert {
        "name",
        "render_mode",
        "mime_type",
        "width_px",
        "height_px",
        "size_bytes",
        "sha256",
        "image_url",
        "created_at",
    } <= set(library["properties"])
    assert library["properties"]["render_mode"]["$ref"].endswith("/RenderMode")
    assert library["properties"]["mime_type"]["$ref"].endswith("/BaseImageMime")
    listing = schemas["MapLibraryAssetListResponse"]["properties"]
    assert listing["items"]["items"]["$ref"].endswith("/MapLibraryAssetResponse")

    save_op = spec["paths"]["/api/v1/admin/map-library"]["post"]
    assert save_op["operationId"] == "saveMapLibraryAsset"
    assert "multipart/form-data" in save_op["requestBody"]["content"]
    assert "201" in save_op["responses"]
    list_op = spec["paths"]["/api/v1/admin/map-library"]["get"]
    assert list_op["operationId"] == "listMapLibraryAssets"
    assert any(param["name"] == "render_mode" for param in list_op["parameters"])
    image_op = spec["paths"]["/api/v1/admin/map-library/{asset_id}/image"]["get"]
    assert image_op["operationId"] == "downloadMapLibraryAssetImage"
    delete_op = spec["paths"]["/api/v1/admin/map-library/{asset_id}"]["delete"]
    assert delete_op["operationId"] == "deleteMapLibraryAsset"

    import_op = spec["paths"]["/api/v1/admin/events/{id}/base-image/import"]["post"]
    assert import_op["operationId"] == "importEventBaseImage"
    assert import_op["requestBody"]["content"]["application/json"]["schema"]["$ref"].endswith(
        "/ImportBaseImageFromLibraryRequest"
    )
    assert import_op["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith(
        "/ImageMapMeta"
    )

    save_points = spec["paths"]["/api/v1/admin/events/{id}/course/image-points"]["put"]
    assert save_points["operationId"] == "saveEventImageCoursePoints"
    assert save_points["requestBody"]["content"]["application/json"]["schema"]["$ref"].endswith(
        "/SaveImageCoursePointsRequest"
    )
    binding_op = spec["paths"]["/api/v1/admin/events/{id}/checkpoints/{checkpoint_id}/binding"][
        "put"
    ]
    assert binding_op["operationId"] == "updateEventCheckpointBinding"
    assert binding_op["requestBody"]["content"]["application/json"]["schema"]["$ref"].endswith(
        "/CheckpointBindingRequest"
    )

    point_input = schemas["ImageCoursePointInput"]["properties"]
    assert {"kind", "x", "y", "code", "survey_point_id"} <= set(point_input)
    assert point_input["kind"]["$ref"].endswith("/CheckpointKind")
    assert point_input["survey_point_id"]["anyOf"][0]["type"] == "integer"
    binding = schemas["CheckpointBindingRequest"]["properties"]["survey_point_id"]
    assert any(option.get("type") == "null" for option in binding["anyOf"])
    course = schemas["ImageCourseResponse"]["properties"]
    assert {"course_revision", "total_distance_m", "bound_count", "unbound_count", "checkpoints"} <= set(
        course
    )
    assert course["checkpoints"]["items"]["$ref"].endswith("/CheckpointResponse")

    checkpoint = schemas["CheckpointResponse"]["properties"]
    assert "bound_survey_point_id" in checkpoint
    for field in ("lng_gcj02", "lat_gcj02"):
        assert any(option.get("type") == "null" for option in checkpoint[field]["anyOf"])

    schema_dts = Path(__file__).resolve().parents[3] / "client" / "src" / "shared" / "api" / "schema.d.ts"
    schema_text = schema_dts.read_text(encoding="utf-8")
    for path in (
        "/api/v1/admin/map-library",
        "/api/v1/admin/map-library/{asset_id}/image",
        "/api/v1/admin/map-library/{asset_id}",
        "/api/v1/admin/events/{id}/base-image/import",
        "/api/v1/admin/events/{id}/course/image-points",
        "/api/v1/admin/events/{id}/checkpoints/{checkpoint_id}/binding",
    ):
        assert f'"{path}"' in schema_text, f"{path} missing from generated schema.d.ts"
    for component in (
        "MapLibraryAssetResponse",
        "MapLibraryAssetListResponse",
        "ImportBaseImageFromLibraryRequest",
        "SaveImageCoursePointsRequest",
        "ImageCourseResponse",
        "CheckpointBindingRequest",
    ):
        assert f"{component}:" in schema_text, f"{component} missing from generated schema.d.ts"
    assert 'map_mode: components["schemas"]["MapMode"];' in schema_text
    assert 'bound_survey_point_id?: number | null;' in schema_text
    assert "lng_gcj02?: number | null;" in schema_text
    assert "survey_point_id?: number | null;" in schema_text


V2_SHARED_COMPONENTS = (
    # P1 history / media / poster / training switch
    "HistoryRunItem",
    "ControlStatItem",
    "LegStatItem",
    "PurgeMediaResponse",
    "UpdateTrainingSettingRequest",
    "TrainingSettingResponse",
    "EventPosterRequest",
    # P2 member accounts and personal history
    "AthleteLoginRequest",
    "AthleteLoginResponse",
    "AthleteResponse",
    "AthleteAdminResponse",
    "AthleteListResponse",
    "CreateAthleteRequest",
    "UpdateAthleteRequest",
    "AthleteImportRow",
    "AthleteImportRowStatus",
    "AthleteImportResponse",
    "DeleteAthleteTracksResponse",
    "AthleteRunSummary",
    "AthleteRunListResponse",
    "AthleteRunDetailResponse",
    "AthleteHistoryResponse",
    # V2-ATHLETE-RECORD-DETAIL-BE single-record review
    "AdminAthleteRecordAthlete",
    "AdminAthleteRecordCheckpoint",
    "AdminAthleteRecordEvent",
    "AdminAthleteRecordControl",
    "AdminAthleteRecordComparison",
    "AdminAthleteRecordReview",
    "AdminAthleteRecordDetailResponse",
    # P4/P5 training and track segments
    "TrainingCourseItem",
    "TrainingCourseListResponse",
    "PrepareTrainingRunRequest",
    "PrepareTrainingRunResponse",
    "TrainingPunchInput",
    "TrainingFinishRequest",
    "TrainingPunchAttemptResult",
    "TrainingPunchResultItem",
    "TrainingRunResponse",
    "TrainingFinishResponse",
    "TrackPoint",
    "TrackUploadRequest",
    "TrackUploadResponse",
    "TrackSegmentSummary",
    "TrackSegmentDetail",
    "TrackSegmentsResponse",
    # P6 coach analysis and track reference
    "RegistrationMode",
    "AnalysisScope",
    "HeatmapGrid",
    "ImageRegistrationResult",
    "LegDetourStat",
    "StopHotspot",
    "TrackPreview",
    "EventAnalysisResponse",
    "TrackReferenceResponse",
    # shared v2 enums
    "EntryMode",
    "TrackStatus",
    "TrackOwnerType",
    "TrainingRunStatus",
    "TrainingOutcome",
)


def _schema_refers_to(schema: dict, component: str) -> bool:
    if schema.get("$ref", "").endswith(f"/{component}"):
        return True
    if isinstance(schema.get("items"), dict) and _schema_refers_to(schema["items"], component):
        return True
    return any(
        _schema_refers_to(option, component)
        for option in schema.get("anyOf", [])
        if isinstance(option, dict)
    )


def test_v2_shared_dto_contract_frozen_in_openapi(test_settings: Settings) -> None:
    """P0 freezes the v2.3 shared DTOs before P1–P6 mount their routes."""
    app = create_app(test_settings)
    spec = app.openapi()
    schemas = spec["components"]["schemas"]

    # System identity: both the legacy /health and the v2 /api/v1/health expose
    # the persistent server_instance_id clients use for local cache isolation.
    assert "server_instance_id" in schemas["HealthResponse"]["required"]
    for health_path in ("/health", "/api/v1/health"):
        operation = spec["paths"][health_path]["get"]
        assert operation["responses"]["200"]["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/HealthResponse",
        }
    assert spec["paths"]["/api/v1/health"]["get"]["operationId"] == "healthCheckV1"

    # Each expected DTO (and nested enum) is published even without its route.
    missing = [name for name in V2_SHARED_COMPONENTS if name not in schemas]
    assert missing == [], f"v2 shared components missing from OpenAPI: {missing}"

    # Enum values frozen by the design proposal §4–§6.
    assert schemas["EntryMode"]["enum"] == ["LIGHTWEIGHT", "MEMBER"]
    assert schemas["TrackStatus"]["enum"] == ["NONE", "RECORDING", "PARTIAL", "UPLOADED", "FAILED"]
    assert schemas["TrackOwnerType"]["enum"] == ["RACE", "TRAINING"]
    assert schemas["TrainingRunStatus"]["enum"] == ["IN_PROGRESS", "SUBMITTED", "ABANDONED"]
    assert schemas["TrainingOutcome"]["enum"] == ["VALID", "INVALID", "ABANDONED"]
    assert schemas["AthleteImportRowStatus"]["enum"] == ["CREATED", "UPDATED", "SKIPPED", "ERROR"]
    assert schemas["RegistrationMode"]["enum"] == ["SIMILARITY", "AFFINE", "DEGRADED"]
    assert schemas["AnalysisScope"]["enum"] == ["RACE", "TRAINING", "COMPARE"]
    assert {code.value for code in V2ErrorCode} == {
        "INVALID_CREDENTIALS",
        "ATHLETE_LOCKED",
        "ATHLETE_INACTIVE",
        "JOIN_CONFLICT",
        "TRACK_NOT_ALLOWED",
        "TRACK_WINDOW_CLOSED",
        "TRACK_TOO_LARGE",
        "TRACK_CONFLICT",
        "TRAINING_CONFLICT",
        "TRAINING_DISABLED",
        "TRAINING_WINDOW_CLOSED",
    }

    # --- P1: history enhancement, media purge, poster, training switch -----
    history = schemas["EventHistoryResponse"]
    assert {
        "photo_purged_at",
        "allow_post_event_training",
        "all_runs",
        "control_stats",
        "leg_stats",
    } <= set(history["properties"])
    assert history["properties"]["allow_post_event_training"]["type"] == "boolean"
    assert history["properties"]["all_runs"]["items"]["$ref"].endswith("/HistoryRunItem")
    assert history["properties"]["control_stats"]["items"]["$ref"].endswith("/ControlStatItem")
    assert history["properties"]["leg_stats"]["items"]["$ref"].endswith("/LegStatItem")
    # Additive only: existing history payloads keep validating with defaults.
    for name in (
        "allow_post_event_training",
        "all_runs",
        "control_stats",
        "leg_stats",
        "photo_purged_at",
    ):
        assert name not in history.get("required", [])
    # No JSON-schema default: openapi-typescript would otherwise force the new
    # field to be present in every existing client mock object.
    assert "default" not in history["properties"]["allow_post_event_training"]

    leaderboard = schemas["LeaderboardEntry"]
    assert leaderboard["properties"]["entry_mode"] == {"$ref": "#/components/schemas/EntryMode"}
    assert "group_name_snapshot" in leaderboard["properties"]
    assert "entry_mode" not in leaderboard.get("required", [])

    history_item = schemas["HistoryRunItem"]["properties"]
    assert {
        "run_id",
        "bib",
        "player_name",
        "entry_mode",
        "group_name_snapshot",
        "phase",
        "outcome",
        "finish_type",
        "appeal_state",
        "upload_state",
        "clock_review_state",
        "registration_cancelled_at",
        "uploaded_count",
        "expected_count",
        "rank",
        "tied",
        "track_status",
    } <= set(history_item)
    assert {"seq", "expected_code", "total", "passed", "failed", "missing", "pass_rate"} <= set(
        schemas["ControlStatItem"]["properties"]
    )
    assert {
        "leg_index",
        "from_seq",
        "to_seq",
        "sample_count",
        "avg_duration_ms",
        "min_duration_ms",
        "max_duration_ms",
        "avg_pace_sec_per_km",
        "distance_m",
    } <= set(schemas["LegStatItem"]["properties"])
    assert {"event_id", "photo_purged_at", "purged_photo_count", "cleared_location_count"} <= set(
        schemas["PurgeMediaResponse"]["properties"]
    )
    assert schemas["UpdateTrainingSettingRequest"]["required"] == ["allow_post_event_training"]
    assert {"event_id", "status", "allow_post_event_training"} <= set(
        schemas["TrainingSettingResponse"]["properties"]
    )
    assert schemas["EventPosterRequest"].get("required") is None
    assert schemas["EventPosterRequest"]["properties"]["include_track_heatmap"]["type"] == "boolean"

    # --- P2: athlete accounts, login, CSV import and personal history ------
    create_athlete = schemas["CreateAthleteRequest"]
    assert {"member_code", "name", "pin"} <= set(create_athlete["required"])
    assert create_athlete["properties"]["member_code"]["pattern"] == "^[A-Z0-9_-]+$"

    normalised = CreateAthleteRequest(
        member_code="  ab-01  ", name="张三", group_name="A组", pin="2468"
    )
    assert normalised.member_code == "AB-01"
    for invalid_code in ("ab 01", "ab.01", "张三", ""):
        with pytest.raises(ValidationError):
            CreateAthleteRequest(member_code=invalid_code, name="x", pin="2468")

    assert schemas["UpdateAthleteRequest"].get("required") is None
    patch = UpdateAthleteRequest(group_name=None)
    assert patch.model_fields_set == {"group_name"}
    assert "pin_hash" not in schemas["AthleteResponse"]["properties"]
    assert "token_version" in schemas["AthleteAdminResponse"]["properties"]
    assert schemas["AthleteListResponse"]["properties"]["items"]["items"]["$ref"].endswith(
        "/AthleteAdminResponse"
    )
    assert {"token", "expires_at", "server_instance_id", "athlete"} <= set(
        schemas["AthleteLoginResponse"]["required"]
    )
    assert schemas["AthleteLoginResponse"]["properties"]["athlete"]["$ref"].endswith(
        "/AthleteResponse"
    )
    assert schemas["AthleteImportResponse"]["properties"]["rows"]["items"]["$ref"].endswith(
        "/AthleteImportRow"
    )
    assert schemas["AthleteImportRow"]["properties"]["status"]["$ref"].endswith(
        "/AthleteImportRowStatus"
    )
    assert {"athlete_id", "deleted", "deleted_segments"} <= set(
        schemas["DeleteAthleteTracksResponse"]["properties"]
    )

    run_summary = schemas["AthleteRunSummary"]["properties"]
    assert {
        "kind",
        "id",
        "event_id",
        "event_name",
        "event_status",
        "rule_version",
        "entry_mode",
        "group_name_snapshot",
        "outcome",
        "phase",
        "finish_type",
        "training_status",
        "duration_ms",
        "effective_duration_ms",
        "track_status",
        "provisional",
        "expired",
        "bib",
        "rank",
        "prepared_at",
        "expires_at",
    } <= set(run_summary)
    assert schemas["AthleteRunListResponse"]["properties"]["items"]["items"]["$ref"].endswith(
        "/AthleteRunSummary"
    )
    detail_props = schemas["AthleteRunDetailResponse"]["properties"]
    assert {
        "run_id",
        "controls",
        "event_name",
        "event_status",
        "event_ended_at",
        "entry_mode",
        "group_name_snapshot",
        "athlete_id",
        "track_status",
    } <= set(detail_props)
    assert {"athlete_id", "member_code", "name", "group_name", "is_active", "items"} <= set(
        schemas["AthleteHistoryResponse"]["properties"]
    )

    record_detail = schemas["AdminAthleteRecordDetailResponse"]
    assert {"athlete", "summary", "event", "controls", "comparison", "review"} <= set(
        record_detail["properties"]
    )
    assert record_detail["properties"]["summary"]["$ref"].endswith("/AthleteRunSummary")
    assert {
        "id",
        "member_code",
        "name",
        "group_name",
        "is_active",
    } <= set(schemas["AdminAthleteRecordAthlete"]["properties"])
    assert {
        "kind",
        "seq",
        "code",
        "lng_gcj02",
        "lat_gcj02",
        "image_x",
        "image_y",
    } <= set(schemas["AdminAthleteRecordCheckpoint"]["properties"])
    assert {
        "id",
        "name",
        "status",
        "map_mode",
        "rule_version",
        "total_distance_m",
        "gps_radius_m",
        "checkpoints",
    } <= set(schemas["AdminAthleteRecordEvent"]["properties"])
    assert {
        "seq",
        "code",
        "passed",
        "status",
        "failure_reason",
        "verify_method",
        "captured_at_device",
        "captured_elapsed_ms",
        "leg_duration_ms",
        "distance_m",
        "gps_pass",
        "ocr_pass",
    } <= set(schemas["AdminAthleteRecordControl"]["properties"])
    assert {
        "valid_finisher_count",
        "champion_duration_ms",
        "average_duration_ms",
        "group_average_duration_ms",
        "rank",
        "latest_valid_race_duration_ms",
        "delta_ms",
    } <= set(schemas["AdminAthleteRecordComparison"]["properties"])
    assert {
        "clock_anomaly",
        "clock_review_state",
        "clock_review_note",
        "appeal_state",
        "appeal_reason",
        "resolve_note",
        "poster_available",
    } <= set(schemas["AdminAthleteRecordReview"]["properties"])

    # --- P4/P5: training courses, prepare/finish, segment uploads ----------
    course = schemas["TrainingCourseItem"]["properties"]
    assert {
        "event_id",
        "name",
        "status",
        "rule_version",
        "control_count",
        "total_distance_m",
        "ended_at",
        "allow_post_event_training",
    } <= set(course)
    # Paper-map training never returns a map image URL.
    assert not any("image" in key for key in course)

    assert {"event_id", "client_training_id"} <= set(schemas["PrepareTrainingRunRequest"]["required"])
    prepare = schemas["PrepareTrainingRunResponse"]
    assert {
        "training_run_id",
        "event_id",
        "event_name",
        "athlete_id",
        "status",
        "rule_version",
        "control_count",
        "total_distance_m",
        "group_name_snapshot",
        "prepared_at",
        "expires_at",
        "training_upload_token",
        "replayed",
    } <= set(prepare["properties"])
    assert {"training_run_id", "prepared_at", "expires_at", "training_upload_token"} <= set(
        prepare["required"]
    )

    finish_request = schemas["TrainingFinishRequest"]
    assert {
        "payload_sha256",
        "started_at_device",
        "started_boot_id",
        "started_elapsed_ms",
        "finished_at_device",
        "finished_boot_id",
        "finished_elapsed_ms",
    } <= set(finish_request["required"])
    assert {"expected_segment_keys", "punches"} <= set(finish_request["properties"])
    assert finish_request["properties"]["punches"]["items"]["$ref"].endswith("/TrainingPunchInput")
    assert finish_request["properties"]["payload_sha256"]["pattern"] == "^[0-9a-fA-F]{64}$"
    finish_payload = {
        "payload_sha256": "a" * 64,
        "started_at_device": 0,
        "started_boot_id": "boot-1",
        "started_elapsed_ms": 0,
        "finished_at_device": 60_000,
        "finished_boot_id": "boot-1",
        "finished_elapsed_ms": 60_000,
    }
    parsed_finish = TrainingFinishRequest(**finish_payload)
    assert parsed_finish.expected_segment_keys == [] and parsed_finish.punches == []
    with pytest.raises(ValidationError):
        TrainingFinishRequest(**{**finish_payload, "payload_sha256": "not-a-sha256"})

    punch = TrainingPunchInput(
        seq=1,
        attempt_seq=1,
        captured_at_device=1_700_000_000_000,
        captured_boot_id="boot-1",
        captured_elapsed_ms=5_000,
        lng_wgs84=116.31,
        lat_wgs84=40.0,
        accuracy_m=4.5,
    )
    assert punch.is_mock_location is False
    with pytest.raises(ValidationError):
        TrainingPunchInput(
            seq=1,
            attempt_seq=1,
            captured_at_device=0,
            captured_boot_id="boot-1",
            captured_elapsed_ms=0,
            lng_wgs84=116.31,
        )
    with pytest.raises(ValidationError):
        TrainingPunchInput(
            seq=1,
            attempt_seq=1,
            captured_at_device=0,
            captured_boot_id="boot-1",
            captured_elapsed_ms=0,
            lng_wgs84=float("nan"),
            lat_wgs84=40.0,
        )

    training_run = schemas["TrainingRunResponse"]["properties"]
    assert {
        "training_run_id",
        "event_id",
        "event_name",
        "control_count",
        "athlete_id",
        "client_training_id",
        "status",
        "rule_version",
        "group_name_snapshot",
        "payload_sha256",
        "started_at_device",
        "started_boot_id",
        "started_elapsed_ms",
        "finished_at_device",
        "finished_boot_id",
        "finished_elapsed_ms",
        "duration_ms",
        "clock_anomaly",
        "outcome",
        "punch_detail",
        "track_status",
        "expected_track_segments",
        "prepared_at",
        "expires_at",
        "finished_received_at",
    } <= set(training_run)
    assert training_run["track_status"]["$ref"].endswith("/TrackStatus")
    assert training_run["punch_detail"]["anyOf"][0]["items"]["$ref"].endswith(
        "/TrainingPunchResultItem"
    )
    assert schemas["TrainingFinishResponse"]["properties"]["deduplicated"]["default"] is False
    assert "training_run_id" in schemas["TrainingFinishResponse"]["properties"]

    track_request = schemas["TrackUploadRequest"]
    assert {"segment_key", "start_boot_id", "start_elapsed_ms", "points_gzip_base64"} <= set(
        track_request["required"]
    )
    assert {"client_segment_seq", "expected_segment_keys"} <= set(track_request["properties"])
    # segment_seq is assigned server-side, never trusted from the client.
    assert "segment_seq" not in track_request["properties"]
    track_response = schemas["TrackUploadResponse"]["properties"]
    assert {
        "owner_type",
        "owner_id",
        "event_id",
        "segment_id",
        "segment_key",
        "segment_seq",
        "content_sha256",
        "point_count",
        "cleaned_point_count",
        "total_distance_m",
        "track_status",
        "expected_track_segments",
        "missing_segment_keys",
        "uploaded_at",
        "deduplicated",
    } <= set(track_response)
    assert track_response["track_status"]["$ref"].endswith("/TrackStatus")
    assert track_request["properties"]["segment_key"]["maxLength"] == 255

    parsed_upload = TrackUploadRequest(
        segment_key="dev-1:boot-1:0",
        start_boot_id="boot-1",
        start_elapsed_ms=0,
        points_gzip_base64="H4sIAAAA",
        expected_segment_keys=["dev-1:boot-1:0"],
    )
    assert parsed_upload.client_segment_seq is None
    assert parsed_upload.expected_segment_keys == ["dev-1:boot-1:0"]
    with pytest.raises(ValidationError):
        TrackUploadRequest(segment_key="dev-1:boot-1:0", start_boot_id="boot-1", start_elapsed_ms=0)

    assert TrackPoint(lng_wgs84=116.31, lat_wgs84=40.0, accuracy_m=4.5, elapsed_ms=0).elapsed_ms == 0
    with pytest.raises(ValidationError):
        TrackPoint(lng_wgs84=116.31, lat_wgs84=float("nan"), elapsed_ms=0)
    with pytest.raises(ValidationError):
        TrackPoint(lng_wgs84=181.0, lat_wgs84=40.0, elapsed_ms=0)
    with pytest.raises(ValidationError):
        TrackPoint(lng_wgs84=116.31, lat_wgs84=40.0, elapsed_ms=-1)

    segments = schemas["TrackSegmentsResponse"]["properties"]
    assert {
        "owner_type",
        "owner_id",
        "event_id",
        "track_status",
        "expected_track_segments",
        "max_uploaded_at",
        "segments",
    } <= set(segments)
    assert segments["segments"]["items"]["$ref"].endswith("/TrackSegmentDetail")
    assert "points" in schemas["TrackSegmentDetail"]["properties"]
    assert {"break_before", "break_reason"} <= set(schemas["TrackSegmentSummary"]["properties"])

    # --- Existing v2-compatible requests/responses stay additive -------------
    finish_intent = schemas["FinishIntentRequest"]
    assert "expected_segment_keys" in finish_intent["properties"]
    assert "expected_segment_keys" not in finish_intent.get("required", [])
    finish_response = schemas["FinishIntentResponse"]
    assert {"track_status", "expected_track_segments"} <= set(finish_response["properties"])
    assert {"track_status", "expected_track_segments"} & set(finish_response.get("required", [])) == set()
    redeem = schemas["RedeemTakeoverResponse"]
    assert redeem["properties"]["entry_mode"] == {"$ref": "#/components/schemas/EntryMode"}
    assert "entry_mode" not in redeem.get("required", [])
    # JoinRunResponse stays byte-compatible: existing join callers assert its
    # exact body, so the mode is only returned by takeover/inspection endpoints.
    assert "entry_mode" not in schemas["JoinRunResponse"]["properties"]

    # --- P6: coach analysis and arbitration track reference -----------------
    analysis = schemas["EventAnalysisResponse"]["properties"]
    assert {
        "event_id",
        "scope",
        "generated_at",
        "cache_key",
        "entry_modes",
        "track_count",
        "segment_count",
        "point_count",
        "max_uploaded_at",
        "heatmap",
        "registration",
        "leg_detours",
        "stop_hotspots",
        "previews",
    } <= set(analysis)
    assert _schema_refers_to(analysis["heatmap"], "HeatmapGrid")
    assert _schema_refers_to(analysis["registration"], "ImageRegistrationResult")
    assert _schema_refers_to(analysis["leg_detours"], "LegDetourStat")
    assert _schema_refers_to(analysis["stop_hotspots"], "StopHotspot")
    assert _schema_refers_to(analysis["previews"], "TrackPreview")
    assert {"cols", "rows", "max_value", "values", "bbox_gcj02"} <= set(
        schemas["HeatmapGrid"]["properties"]
    )
    assert {
        "mode",
        "point_count",
        "matrix",
        "rms_m",
        "condition_number",
        "rank",
        "coverage_ratio",
        "degraded_reason",
    } <= set(schemas["ImageRegistrationResult"]["properties"])
    assert {
        "leg_index",
        "from_seq",
        "to_seq",
        "sample_count",
        "direct_distance_m",
        "avg_track_distance_m",
        "max_track_distance_m",
        "detour_ratio",
    } <= set(schemas["LegDetourStat"]["properties"])
    assert {"lng_gcj02", "lat_gcj02", "count", "avg_pause_ms"} <= set(
        schemas["StopHotspot"]["properties"]
    )
    assert {
        "run_id",
        "event_id",
        "athlete_id",
        "entry_mode",
        "track_status",
        "expected_track_segments",
        "segments",
        "registration",
    } <= set(schemas["TrackReferenceResponse"]["properties"])


def test_v2_schema_dts_mirrors_frozen_contract() -> None:
    """The committed generated types carry every frozen v2 component and path."""
    schema_dts = Path(__file__).resolve().parents[3] / "client" / "src" / "shared" / "api" / "schema.d.ts"
    schema_text = schema_dts.read_text(encoding="utf-8")
    assert "auto-generated by openapi-typescript" in schema_text
    for path in ("/health", "/api/v1/health"):
        assert f'"{path}"' in schema_text, f"{path} missing from generated schema.d.ts"
    missing = [name for name in V2_SHARED_COMPONENTS if f"{name}:" not in schema_text]
    assert missing == [], f"v2 components missing from schema.d.ts: {missing}"
    for snippet in (
        "server_instance_id: string;",
        'all_runs?: components["schemas"]["HistoryRunItem"][];',
        'control_stats?: components["schemas"]["ControlStatItem"][];',
        'leg_stats?: components["schemas"]["LegStatItem"][];',
        'entry_mode?: components["schemas"]["EntryMode"];',
        "allow_post_event_training?: boolean;",
        "group_name_snapshot?: string | null;",
        "payload_sha256?: string | null;",
        "expected_track_segments?: string[] | null;",
        "training_upload_token: string;",
        "points_gzip_base64: string;",
        "missing_segment_keys?: string[];",
    ):
        assert snippet in schema_text, f"{snippet} missing from generated schema.d.ts"
