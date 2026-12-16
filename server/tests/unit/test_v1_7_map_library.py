"""V1.7: map_mode creation, online map library, IMAGE point binding and guards."""

from __future__ import annotations

from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api import admin_artifacts
from app.db import create_db_engine
from app.domain.codes import is_valid_code
from app.domain.geo import total_route_distance_m, wgs84_to_gcj02
from app.models import BaseImage, Checkpoint, Event, MapLibraryAsset
from app.services import render_map
from tests.conftest import run_alembic_downgrade, run_alembic_upgrade

BATCH = "batch-000001"
PICTURE_RGB = (250, 240, 230)


def _admin_headers(client) -> dict[str, str]:
    login = client.post("/api/v1/admin/login", json={"password": "test-admin-password"})
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['token']}"}


def _png_bytes(size: tuple[int, int] = (160, 120), color=PICTURE_RGB) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", size, color).save(buffer, format="PNG")
    return buffer.getvalue()


def _create_event(
    client,
    headers: dict[str, str],
    *,
    name: str = "底图库测试赛",
    map_mode: str | None = None,
) -> dict:
    payload: dict = {"name": name, "admin_pin": "2468"}
    if map_mode is not None:
        payload["map_mode"] = map_mode
    created = client.post("/api/v1/admin/events", headers=headers, json=payload)
    assert created.status_code == 201, created.text
    return created.json()


def _save_asset(
    client,
    headers: dict[str, str],
    *,
    name: str,
    render_mode: str = "BASE_MAP",
    data: bytes | None = None,
):
    return client.post(
        "/api/v1/admin/map-library",
        headers=headers,
        files={"file": ("library.png", data if data is not None else _png_bytes(), "image/png")},
        data={"name": name, "render_mode": render_mode},
    )


def _upload_event_picture(client, headers: dict[str, str], event_id: int) -> dict:
    uploaded = client.post(
        f"/api/v1/admin/events/{event_id}/base-image",
        headers=headers,
        files={"file": ("picture.png", _png_bytes(), "image/png")},
    )
    assert uploaded.status_code == 200, uploaded.text
    return uploaded.json()


def _survey_points() -> list[dict]:
    return [
        {"client_point_id": "pt-0001", "seq": 0, "lng_wgs84": 116.3000, "lat_wgs84": 40.0000},
        {"client_point_id": "pt-0002", "seq": 1, "lng_wgs84": 116.3020, "lat_wgs84": 40.0010},
        {"client_point_id": "pt-0003", "seq": 2, "lng_wgs84": 116.3040, "lat_wgs84": 40.0020},
        {"client_point_id": "pt-0004", "seq": 3, "lng_wgs84": 116.3060, "lat_wgs84": 40.0030},
    ]


def _upload_survey(client, headers: dict[str, str], event_id: int) -> list[dict]:
    uploaded = client.post(
        f"/api/v1/events/{event_id}/survey-collections",
        headers=headers,
        json={"batch_id": BATCH, "name": "现场采集", "points": _survey_points()},
    )
    assert uploaded.status_code == 201, uploaded.text
    collection_id = uploaded.json()["collection_id"]
    detail = client.get(
        f"/api/v1/events/{event_id}/survey-collections/{collection_id}", headers=headers
    )
    assert detail.status_code == 200, detail.text
    return detail.json()["points"]


def _save_points(client, headers: dict[str, str], event_id: int, points: list[dict]):
    return client.put(
        f"/api/v1/admin/events/{event_id}/course/image-points",
        headers=headers,
        json={"points": points},
    )


def _bind(client, headers: dict[str, str], event_id: int, checkpoint_id: int, survey_point_id):
    return client.put(
        f"/api/v1/admin/events/{event_id}/checkpoints/{checkpoint_id}/binding",
        headers=headers,
        json={"survey_point_id": survey_point_id},
    )


def _install_image_renderer(monkeypatch: pytest.MonkeyPatch, *, dpi: int = 72) -> None:
    def fake_render(snapshot, picture, *, render_mode: str):
        return render_map.render_image_artifact_package(
            snapshot, picture, render_mode=render_mode, dpi=dpi
        )

    monkeypatch.setattr(admin_artifacts, "_render_image_package", fake_render)


def test_create_event_persists_map_mode_and_defaults_to_online(
    client, db_session: Session
) -> None:
    headers = _admin_headers(client)

    default_event = _create_event(client, headers, name="默认模式")
    assert default_event["map_mode"] == "ONLINE"
    assert (
        client.get(f"/api/v1/admin/events/{default_event['id']}", headers=headers).json()[
            "map_mode"
        ]
        == "ONLINE"
    )

    image_event = _create_event(client, headers, name="图片模式", map_mode="IMAGE")
    assert image_event["map_mode"] == "IMAGE"
    assert (
        client.get(f"/api/v1/admin/events/{image_event['id']}", headers=headers).json()[
            "map_mode"
        ]
        == "IMAGE"
    )
    assert db_session.get(Event, default_event["id"]).map_mode == "ONLINE"
    assert db_session.get(Event, image_event["id"]).map_mode == "IMAGE"

    invalid = client.post(
        "/api/v1/admin/events",
        headers=headers,
        json={"name": "非法模式", "admin_pin": "2468", "map_mode": "SAT"},
    )
    assert invalid.status_code == 422
    assert invalid.json()["code"] == "VALIDATION_ERROR"


def test_map_library_save_list_filter_download_delete_and_errors(
    client, db_session: Session, test_settings
) -> None:
    headers = _admin_headers(client)

    base = _save_asset(client, headers, name="清华园纯净底图", render_mode="BASE_MAP")
    assert base.status_code == 201, base.text
    base_body = base.json()
    assert base_body["name"] == "清华园纯净底图"
    assert base_body["render_mode"] == "BASE_MAP"
    assert base_body["mime_type"] == "image/png"
    assert (base_body["width_px"], base_body["height_px"]) == (160, 120)
    assert base_body["size_bytes"] > 0
    assert len(base_body["sha256"]) == 64
    assert base_body["created_at"] > 0
    assert base_body["image_url"] == f"/api/v1/admin/map-library/{base_body['id']}/image"

    finished = _save_asset(
        client,
        headers,
        name="朝阳公园成品图",
        render_mode="FINISHED_MAP",
        data=_png_bytes((80, 60), (10, 120, 200)),
    )
    assert finished.status_code == 201, finished.text
    finished_id = finished.json()["id"]
    base_id = base_body["id"]

    conflict = _save_asset(client, headers, name="清华园纯净底图")
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "MAP_LIBRARY_NAME_CONFLICT"

    blank = _save_asset(client, headers, name="   ")
    assert blank.status_code == 422
    assert blank.json()["code"] == "INVALID_MAP_LIBRARY_NAME"

    gif = BytesIO()
    Image.new("RGB", (8, 8), (0, 0, 0)).save(gif, format="GIF")
    unsupported = _save_asset(client, headers, name="gif", data=gif.getvalue())
    assert unsupported.status_code == 415
    assert unsupported.json()["code"] == "UNSUPPORTED_IMAGE_FORMAT"

    library_dir = Path(test_settings.data_dir) / "media" / "map-library"
    assert len(list(library_dir.iterdir())) == 2  # rejected saves leave no orphan files

    all_items = client.get("/api/v1/admin/map-library", headers=headers)
    assert all_items.status_code == 200
    assert {item["id"] for item in all_items.json()["items"]} == {base_id, finished_id}
    only_base = client.get(
        "/api/v1/admin/map-library", headers=headers, params={"render_mode": "BASE_MAP"}
    ).json()["items"]
    assert [item["id"] for item in only_base] == [base_id]
    only_finished = client.get(
        "/api/v1/admin/map-library", headers=headers, params={"render_mode": "FINISHED_MAP"}
    ).json()["items"]
    assert [item["id"] for item in only_finished] == [finished_id]
    assert (
        client.get(
            "/api/v1/admin/map-library", headers=headers, params={"render_mode": "OTHER"}
        ).status_code
        == 422
    )

    assert client.get(f"/api/v1/admin/map-library/{base_id}/image").status_code == 401
    downloaded = client.get(f"/api/v1/admin/map-library/{base_id}/image", headers=headers)
    assert downloaded.status_code == 200
    assert downloaded.headers["content-type"] == "image/png"
    assert downloaded.content.startswith(b"\x89PNG\r\n\x1a\n")
    with Image.open(BytesIO(downloaded.content)) as picture:
        assert picture.size == (160, 120)

    assert (
        client.get("/api/v1/admin/map-library/999999/image", headers=headers).json()["code"]
        == "MAP_LIBRARY_ASSET_NOT_FOUND"
    )

    removed = client.delete(f"/api/v1/admin/map-library/{finished_id}", headers=headers)
    assert removed.status_code == 200
    assert removed.json() == {"deleted": True, "asset_id": finished_id}
    assert db_session.get(MapLibraryAsset, finished_id) is None
    assert len(list(library_dir.iterdir())) == 1
    again = client.delete(f"/api/v1/admin/map-library/{finished_id}", headers=headers)
    assert again.status_code == 404
    assert again.json()["code"] == "MAP_LIBRARY_ASSET_NOT_FOUND"
    assert (
        client.get(f"/api/v1/admin/map-library/{finished_id}/image", headers=headers).status_code
        == 404
    )


def test_import_map_library_asset_into_draft_event(
    client, db_session: Session, test_settings
) -> None:
    headers = _admin_headers(client)
    base_asset = _save_asset(client, headers, name="导入纯净底图", render_mode="BASE_MAP").json()
    event = _create_event(client, headers, name="导入赛事", map_mode="IMAGE")
    event_id = event["id"]

    imported = client.post(
        f"/api/v1/admin/events/{event_id}/base-image/import",
        headers=headers,
        json={"asset_id": base_asset["id"]},
    )
    assert imported.status_code == 200, imported.text
    meta = imported.json()
    assert meta["render_mode"] == "BASE_MAP"
    assert (meta["width_px"], meta["height_px"]) == (160, 120)
    assert meta["sha256"] == base_asset["sha256"]
    assert meta["image_url"] == f"/api/v1/events/{event_id}/base-image"

    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["map_mode"] == "IMAGE"
    assert detail["course_revision"] == 2
    assert detail["image_meta"]["render_mode"] == "BASE_MAP"
    assert detail["image_meta"]["sha256"] == base_asset["sha256"]

    library_picture = client.get(
        f"/api/v1/admin/map-library/{base_asset['id']}/image", headers=headers
    ).content
    event_picture = client.get(f"/api/v1/events/{event_id}/base-image", headers=headers)
    assert event_picture.status_code == 200
    assert event_picture.content == library_picture

    retry = client.post(
        f"/api/v1/admin/events/{event_id}/base-image/import",
        headers=headers,
        json={"asset_id": base_asset["id"]},
    )
    assert retry.status_code == 200, retry.text
    assert (
        client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()["course_revision"]
        == 2
    )

    finished_asset = _save_asset(
        client,
        headers,
        name="导入成品图",
        render_mode="FINISHED_MAP",
        data=_png_bytes((90, 70), (20, 90, 40)),
    ).json()
    switched = client.post(
        f"/api/v1/admin/events/{event_id}/base-image/import",
        headers=headers,
        json={"asset_id": finished_asset["id"]},
    )
    assert switched.status_code == 200, switched.text
    assert switched.json()["render_mode"] == "FINISHED_MAP"
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["course_revision"] == 3
    assert detail["image_meta"]["render_mode"] == "FINISHED_MAP"
    db_session.expire_all()
    stored = db_session.execute(
        text("SELECT render_mode FROM base_images WHERE event_id = :id"), {"id": event_id}
    ).scalar_one()
    assert stored == "FINISHED_MAP"

    # Event keeps its own copy after the library asset is deleted.
    assert client.delete(
        f"/api/v1/admin/map-library/{base_asset['id']}", headers=headers
    ).status_code == 200
    assert client.get(f"/api/v1/events/{event_id}/base-image", headers=headers).status_code == 200

    missing_asset = client.post(
        f"/api/v1/admin/events/{event_id}/base-image/import",
        headers=headers,
        json={"asset_id": 999999},
    )
    assert missing_asset.status_code == 404
    assert missing_asset.json()["code"] == "MAP_LIBRARY_ASSET_NOT_FOUND"

    absent_event = client.post(
        "/api/v1/admin/events/999999/base-image/import",
        headers=headers,
        json={"asset_id": finished_asset["id"]},
    )
    assert absent_event.status_code == 404
    assert absent_event.json()["code"] == "EVENT_NOT_FOUND"

    broken = _save_asset(client, headers, name="损坏文件", render_mode="BASE_MAP").json()
    db_session.expire_all()
    broken_row = db_session.get(MapLibraryAsset, broken["id"])
    assert broken_row is not None
    (Path(test_settings.data_dir) / broken_row.storage_key).unlink()
    draft_other = _create_event(client, headers, name="另一草稿", map_mode="IMAGE")
    file_missing = client.post(
        f"/api/v1/admin/events/{draft_other['id']}/base-image/import",
        headers=headers,
        json={"asset_id": broken["id"]},
    )
    assert file_missing.status_code == 404
    assert file_missing.json()["code"] == "MAP_LIBRARY_ASSET_FILE_MISSING"

    published_target = _create_event(client, headers, name="已发布赛事", map_mode="IMAGE")
    db_session.execute(
        text("UPDATE events SET status = 'PUBLISHED' WHERE id = :id"),
        {"id": published_target["id"]},
    )
    db_session.commit()
    not_draft = client.post(
        f"/api/v1/admin/events/{published_target['id']}/base-image/import",
        headers=headers,
        json={"asset_id": finished_asset["id"]},
    )
    assert not_draft.status_code == 409
    assert not_draft.json()["code"] == "EVENT_NOT_DRAFT"


def test_image_points_save_and_bind_unbind_rebind_with_validation(
    client, db_session: Session
) -> None:
    headers = _admin_headers(client)
    event = _create_event(client, headers, name="图片点位赛", map_mode="IMAGE")
    event_id = event["id"]

    before_picture = _save_points(
        client,
        headers,
        event_id,
        [{"kind": "START", "x": 0.1, "y": 0.9}],
    )
    assert before_picture.status_code == 409
    assert before_picture.json()["code"] == "IMAGE_NOT_UPLOADED"

    _upload_event_picture(client, headers, event_id)
    points = _upload_survey(client, headers, event_id)
    point_ids = [point["id"] for point in points]
    assert len(point_ids) == 4

    online_event = _create_event(client, headers, name="在线赛事")
    online_rejected = _save_points(
        client, headers, online_event["id"], [{"kind": "START", "x": 0.1, "y": 0.9}]
    )
    assert online_rejected.status_code == 409
    assert online_rejected.json()["code"] == "EVENT_NOT_IMAGE_MODE"

    foreign_event = _create_event(client, headers, name="外场赛事")
    foreign_point = _upload_survey(client, headers, foreign_event["id"])[0]

    bad_order = _save_points(
        client,
        headers,
        event_id,
        [
            {"kind": "CONTROL", "x": 0.4, "y": 0.4},
            {"kind": "START", "x": 0.1, "y": 0.9},
        ],
    )
    assert bad_order.status_code == 422

    bad_code = _save_points(
        client,
        headers,
        event_id,
        [{"kind": "CONTROL", "x": 0.4, "y": 0.4, "code": "0O"}],
    )
    assert bad_code.status_code == 422
    assert bad_code.json()["code"] == "INVALID_CONTROL_CODE"

    unknown_ref = _save_points(
        client,
        headers,
        event_id,
        [{"kind": "START", "x": 0.1, "y": 0.9, "survey_point_id": 999999}],
    )
    assert unknown_ref.status_code == 404
    assert unknown_ref.json()["code"] == "SURVEY_POINT_NOT_FOUND"
    assert unknown_ref.json()["details"]["missing"] == [999999]

    foreign_ref = _save_points(
        client,
        headers,
        event_id,
        [{"kind": "START", "x": 0.1, "y": 0.9, "survey_point_id": foreign_point["id"]}],
    )
    assert foreign_ref.status_code == 404
    assert foreign_ref.json()["code"] == "SURVEY_POINT_NOT_FOUND"

    duplicate_ref = _save_points(
        client,
        headers,
        event_id,
        [
            {"kind": "START", "x": 0.1, "y": 0.9, "survey_point_id": point_ids[0]},
            {"kind": "CONTROL", "x": 0.3, "y": 0.6, "survey_point_id": point_ids[0]},
        ],
    )
    assert duplicate_ref.status_code == 409
    assert duplicate_ref.json()["code"] == "SURVEY_POINT_ALREADY_BOUND"
    still_empty = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert still_empty["checkpoints"] == []
    assert still_empty["course_revision"] == 2

    saved = _save_points(
        client,
        headers,
        event_id,
        [
            {"kind": "START", "x": 0.10, "y": 0.90, "survey_point_id": point_ids[0]},
            {"kind": "CONTROL", "x": 0.30, "y": 0.60, "code": "A7"},
            {"kind": "CONTROL", "x": 0.50, "y": 0.40, "label_dx_mm": 3.0},
            {"kind": "FINISH", "x": 0.90, "y": 0.10},
        ],
    )
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["course_revision"] == 3
    assert body["control_count"] == 2
    assert body["bound_count"] == 1
    assert body["unbound_count"] == 3
    assert body["total_distance_m"] is None
    checkpoints = body["checkpoints"]
    assert [cp["kind"] for cp in checkpoints] == ["START", "CONTROL", "CONTROL", "FINISH"]
    assert [cp["seq"] for cp in checkpoints] == [0, 1, 2, 3]
    assert checkpoints[0]["code"] is None and checkpoints[3]["code"] is None
    assert checkpoints[1]["code"] == "A7"
    assert is_valid_code(checkpoints[2]["code"]) and checkpoints[2]["code"] != "A7"
    expected_lng, expected_lat = wgs84_to_gcj02(116.3000, 40.0000)
    assert checkpoints[0]["lng_gcj02"] == pytest.approx(expected_lng, abs=1e-12)
    assert checkpoints[0]["lat_gcj02"] == pytest.approx(expected_lat, abs=1e-12)
    assert checkpoints[0]["bound_survey_point_id"] == point_ids[0]
    assert checkpoints[0]["image_marker"]["x"] == 0.10
    assert checkpoints[0]["image_marker"]["y"] == 0.90
    for index in (1, 2, 3):
        assert checkpoints[index]["lng_gcj02"] is None
        assert checkpoints[index]["lat_gcj02"] is None
        assert checkpoints[index]["bound_survey_point_id"] is None
    assert checkpoints[1]["bound_survey_point_id"] is None
    assert checkpoints[2]["image_marker"]["label_dx_mm"] == 3.0
    assert checkpoints[2]["image_marker"]["x"] == 0.50
    assert checkpoints[2]["image_marker"]["y"] == 0.40

    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["total_distance_m"] is None
    assert detail["checkpoints"][2]["lng_gcj02"] is None
    assert detail["checkpoints"][0]["bound_survey_point_id"] == point_ids[0]

    # Bind, idempotent retry, rebind and conflict.
    first_bind = _bind(client, headers, event_id, checkpoints[1]["id"], point_ids[2])
    assert first_bind.status_code == 200, first_bind.text
    bound = first_bind.json()
    assert bound["course_revision"] == 4
    assert bound["bound_count"] == 2 and bound["unbound_count"] == 2
    bound_lng, bound_lat = wgs84_to_gcj02(116.3040, 40.0020)
    assert bound["checkpoints"][1]["lng_gcj02"] == pytest.approx(bound_lng)
    assert bound["checkpoints"][1]["lat_gcj02"] == pytest.approx(bound_lat)
    assert bound["checkpoints"][1]["bound_survey_point_id"] == point_ids[2]

    repeat = _bind(client, headers, event_id, checkpoints[1]["id"], point_ids[2])
    assert repeat.status_code == 200
    assert repeat.json()["course_revision"] == 4

    rebound = _bind(client, headers, event_id, checkpoints[1]["id"], point_ids[3])
    assert rebound.status_code == 200, rebound.text
    assert rebound.json()["course_revision"] == 5
    re_lng, re_lat = wgs84_to_gcj02(116.3060, 40.0030)
    assert rebound.json()["checkpoints"][1]["lng_gcj02"] == pytest.approx(re_lng)
    assert rebound.json()["checkpoints"][1]["bound_survey_point_id"] == point_ids[3]

    conflict = _bind(client, headers, event_id, checkpoints[2]["id"], point_ids[3])
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "SURVEY_POINT_ALREADY_BOUND"
    assert conflict.json()["details"]["checkpoint_id"] == checkpoints[1]["id"]

    foreign_bind = _bind(client, headers, event_id, checkpoints[2]["id"], foreign_point["id"])
    assert foreign_bind.status_code == 404
    assert foreign_bind.json()["code"] == "SURVEY_POINT_NOT_FOUND"
    missing_bind = _bind(client, headers, event_id, checkpoints[2]["id"], 999999)
    assert missing_bind.status_code == 404
    assert missing_bind.json()["code"] == "SURVEY_POINT_NOT_FOUND"
    unknown_checkpoint = _bind(client, headers, event_id, 999999, point_ids[1])
    assert unknown_checkpoint.status_code == 404
    assert unknown_checkpoint.json()["code"] == "CHECKPOINT_NOT_FOUND"

    unbound = _bind(client, headers, event_id, checkpoints[1]["id"], None)
    assert unbound.status_code == 200, unbound.text
    assert unbound.json()["course_revision"] == 6
    unbound_cp = unbound.json()["checkpoints"][1]
    assert unbound_cp["lng_gcj02"] is None
    assert unbound_cp["lat_gcj02"] is None
    assert unbound_cp["bound_survey_point_id"] is None
    assert unbound.json()["bound_count"] == 1
    unbound_again = _bind(client, headers, event_id, checkpoints[1]["id"], None)
    assert unbound_again.json()["course_revision"] == 6

    # Bind every remaining point; once complete the route distance is computed.
    assignment = {
        checkpoints[1]["id"]: point_ids[1],
        checkpoints[2]["id"]: point_ids[2],
        checkpoints[3]["id"]: point_ids[3],
    }
    latest = None
    for checkpoint_id, point_id in assignment.items():
        response = _bind(client, headers, event_id, checkpoint_id, point_id)
        assert response.status_code == 200, response.text
        latest = response.json()
    assert latest is not None
    assert latest["bound_count"] == 4 and latest["unbound_count"] == 0
    assert latest["course_revision"] == 9
    route = [
        wgs84_to_gcj02(116.3000, 40.0000),
        wgs84_to_gcj02(116.3020, 40.0010),
        wgs84_to_gcj02(116.3040, 40.0020),
        wgs84_to_gcj02(116.3060, 40.0030),
    ]
    assert latest["total_distance_m"] == pytest.approx(
        round(total_route_distance_m(route), 2)
    )
    assert (
        client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()[
            "total_distance_m"
        ]
        == latest["total_distance_m"]
    )

    # Binding is draft-only.
    db_session.execute(
        text("UPDATE events SET status = 'PUBLISHED' WHERE id = :id"), {"id": event_id}
    )
    db_session.commit()
    not_draft = _bind(client, headers, event_id, checkpoints[0]["id"], None)
    assert not_draft.status_code == 409
    assert not_draft.json()["code"] == "EVENT_NOT_DRAFT"


def test_render_and_publish_block_unbound_or_unmarked_image_points(
    client, db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_image_renderer(monkeypatch)
    headers = _admin_headers(client)
    event = _create_event(client, headers, name="出图校验赛", map_mode="IMAGE")
    event_id = event["id"]
    _upload_event_picture(client, headers, event_id)
    points = _upload_survey(client, headers, event_id)
    point_ids = [point["id"] for point in points]

    saved = _save_points(
        client,
        headers,
        event_id,
        [
            {"kind": "START", "x": 0.10, "y": 0.90, "survey_point_id": point_ids[0]},
            {"kind": "CONTROL", "x": 0.30, "y": 0.60, "survey_point_id": point_ids[1]},
            {"kind": "CONTROL", "x": 0.50, "y": 0.40},
            {"kind": "FINISH", "x": 0.90, "y": 0.10},
        ],
    )
    assert saved.status_code == 200, saved.text
    checkpoints = saved.json()["checkpoints"]
    assert saved.json()["unbound_count"] == 2

    blocked_render = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert blocked_render.status_code == 409
    assert blocked_render.json()["code"] == "IMAGE_COORDINATES_UNBOUND"
    assert set(blocked_render.json()["details"]["missing"]) == {"02", "终"}
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["artifacts"] == {}
    assert detail["artifact_revision"] is None

    blocked_publish = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert blocked_publish.status_code == 409
    assert blocked_publish.json()["code"] == "IMAGE_COORDINATES_UNBOUND"
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["status"] == "DRAFT"
    assert detail["join_code"] is None
    db_session.expire_all()
    stored = db_session.get(Event, event_id)
    assert stored.status == "DRAFT"
    assert stored.artifact_revision is None
    assert stored.artifacts_meta is None

    for checkpoint_id, point_id in (
        (checkpoints[2]["id"], point_ids[2]),
        (checkpoints[3]["id"], point_ids[3]),
    ):
        bound = _bind(client, headers, event_id, checkpoint_id, point_id)
        assert bound.status_code == 200, bound.text

    rendered = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert rendered.status_code == 200, rendered.text
    assert rendered.json()["artifact_revision"] == rendered.json()["course_revision"]
    published = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert published.status_code == 200, published.text
    assert published.json()["status"] == "PUBLISHED"

    # Publish also rejects a picture event whose points still lack centres.
    unmarked = _create_event(client, headers, name="缺圆心赛", map_mode="IMAGE")
    _upload_event_picture(client, headers, unmarked["id"])
    course = client.put(
        f"/api/v1/admin/events/{unmarked['id']}/course",
        headers=headers,
        json={
            "start": {"lng": 116.30, "lat": 40.00},
            "controls": [{"lng": 116.31, "lat": 40.01, "code": "A7"}],
            "finish": {"lng": 116.32, "lat": 40.02},
        },
    )
    assert course.status_code == 200, course.text
    unmarked_publish = client.post(f"/api/v1/admin/events/{unmarked['id']}/publish", headers=headers)
    assert unmarked_publish.status_code == 409
    assert unmarked_publish.json()["code"] == "IMAGE_MARKERS_INCOMPLETE"


def test_alembic_0007_map_library_and_nullable_binding(
    test_settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    url = f"sqlite:///{(test_settings.data_dir / 'map_0007.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    run_alembic_upgrade(url, "0006_run_registration_cancelled_at")
    engine = create_db_engine(url)
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO events (id,name,admin_pin_hash,created_at,status) "
                "VALUES (1,'Old','dummy',1,'DRAFT')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO checkpoints (id,event_id,kind,seq,lng_gcj02,lat_gcj02,code) "
                "VALUES (1,1,'CONTROL',1,116.3,40.0,'A7')"
            )
        )
    engine.dispose()

    run_alembic_upgrade(url)
    engine = create_db_engine(url)
    with engine.connect() as conn:
        assert "map_library_assets" in {
            row[0] for row in conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))
        }
        columns = {row[1]: row for row in conn.execute(text("PRAGMA table_info(checkpoints)"))}
        assert "bound_survey_point_id" in columns
        assert columns["bound_survey_point_id"][3] == 0
        assert columns["lng_gcj02"][3] == 0 and columns["lat_gcj02"][3] == 0
        row = conn.execute(
            text("SELECT lng_gcj02,lat_gcj02,code FROM checkpoints WHERE id=1")
        ).one()
        assert tuple(row) == (116.3, 40.0, "A7")
        conn.execute(
            text(
                "INSERT INTO checkpoints (id,event_id,kind,seq,lng_gcj02,lat_gcj02,code) "
                "VALUES (2,1,'START',0,NULL,NULL,NULL)"
            )
        )
        conn.commit()
    with pytest.raises(IntegrityError), engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO checkpoints (id,event_id,kind,seq,lng_gcj02,lat_gcj02,code) "
                "VALUES (3,1,'CONTROL',3,116.4,NULL,'3K')"
            )
        )
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM checkpoints WHERE id=2"))
    engine.dispose()

    run_alembic_downgrade(url, "0006_run_registration_cancelled_at")
    engine = create_db_engine(url)
    with engine.connect() as conn:
        columns = {row[1]: row for row in conn.execute(text("PRAGMA table_info(checkpoints)"))}
        assert "bound_survey_point_id" not in columns
        assert columns["lng_gcj02"][3] == 1 and columns["lat_gcj02"][3] == 1
        assert conn.execute(text("SELECT count(*) FROM checkpoints")).scalar_one() == 1
        assert conn.execute(text("PRAGMA foreign_key_check")).all() == []
    engine.dispose()
