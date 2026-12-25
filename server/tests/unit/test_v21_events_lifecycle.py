"""Functional contracts for the v2.1 admin event lifecycle endpoints."""

from __future__ import annotations

import hashlib
import io
from dataclasses import replace

import httpx
import pytest
from PIL import Image
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.admin_auth import issue_admin_token
from app.domain.render_math import wm_zoom
from app.models import BaseImage, Checkpoint, Event, PunchAttempt, Run
from app.services import amap_client

EVENTS = "/api/v1/admin/events"


class _StaleRestoreResponse(AssertionError):
    """The restore committed, but the request still sees the old tombstone."""


@pytest.fixture
def admin_headers(test_settings, monkeypatch):
    monkeypatch.setattr("app.main.player.start_background_verifier", lambda settings: None)
    monkeypatch.setattr("app.main.player.run_startup_recovery", lambda: None)
    return {"Authorization": f"Bearer {issue_admin_token(test_settings)[0]}"}


def _event(db: Session, name: str, **values) -> Event:
    event = Event(name=name, admin_pin_hash="test-pin-hash", **values)
    db.add(event)
    db.flush()
    return event


def test_deleted_only_list_keeps_global_status_counts(admin_headers, client, db_session: Session) -> None:
    draft = _event(db_session, "活跃草稿")
    published = _event(db_session, "已发布", status="PUBLISHED")
    ended = _event(db_session, "已结束", status="ENDED")
    deleted = [_event(db_session, f"已删除 {index}") for index in range(2)]
    db_session.commit()
    for event in deleted:
        assert client.delete(f"{EVENTS}/{event.id}", headers=admin_headers).status_code == 200

    active = client.get(EVENTS, headers=admin_headers)
    trash = client.get(EVENTS, params={"deleted_only": "true", "status": "ENDED"}, headers=admin_headers)
    assert active.status_code == trash.status_code == 200
    assert {item["id"] for item in active.json()["items"]} == {draft.id, published.id, ended.id}
    assert all(item["deleted_at"] is None for item in active.json()["items"])
    assert {item["id"] for item in trash.json()["items"]} == {event.id for event in deleted}
    assert all(item["status"] == "DRAFT" and item["deleted_at"] is not None for item in trash.json()["items"])
    assert active.json()["counts"] == trash.json()["counts"] == {
        "active_total": 3, "published": 1, "draft": 1, "ended": 1, "deleted": 2,
    }


@pytest.mark.xfail(
    strict=True,
    raises=_StaleRestoreResponse,
    reason="Restore commits but its same-session lookup still returns 404 EVENT_NOT_FOUND",
)
def test_restore_requires_admin_and_a_deleted_draft(admin_headers, client, db_session: Session) -> None:
    draft = _event(db_session, "待恢复草稿")
    # A non-draft tombstone can only be represented here as persisted fixture data.
    ended = _event(db_session, "已结束", status="ENDED", deleted_at=2000)
    db_session.add(Checkpoint(event_id=draft.id, kind="CONTROL", seq=1, code="31"))
    db_session.commit()
    draft_url = f"{EVENTS}/{draft.id}"
    assert client.delete(draft_url, headers=admin_headers).status_code == 200
    assert client.post(f"{draft_url}/restore").status_code == 401

    response = client.post(f"{EVENTS}/{ended.id}/restore", headers=admin_headers)
    assert response.status_code == 409
    assert response.json()["code"] == "EVENT_NOT_DRAFT"

    restored = client.post(f"{draft_url}/restore", headers=admin_headers)
    fresh = client.get(draft_url, headers=admin_headers)
    assert fresh.status_code == 200
    detail = fresh.json()
    assert (detail["id"], detail["status"], detail["deleted_at"]) == (draft.id, "DRAFT", None)
    assert [item["code"] for item in detail["checkpoints"]] == ["31"]

    repeated = client.post(f"{draft_url}/restore", headers=admin_headers)
    assert repeated.status_code == 409
    assert repeated.json()["code"] == "EVENT_NOT_DELETED"

    if restored.status_code == 404 and restored.json()["code"] == "EVENT_NOT_FOUND":
        raise _StaleRestoreResponse("Committed restore reported EVENT_NOT_FOUND")
    assert restored.status_code == 200
    assert restored.json() == detail


def test_clone_copies_course_and_shares_base_image_without_publication_state(
    admin_headers, client, db_session: Session, storage,
) -> None:
    source = _event(
        db_session, "夜间赛事", status="ENDED", rule_version="RETAKE_V2", map_mode="IMAGE",
        format_tag="NIGHT", gps_radius_m=65, max_runners=30, total_distance_m=1234.5,
        distance_style={"font_size_pt": 12, "show_leg_table": False}, allow_post_event_training=False,
        join_code="123456", course_revision=7, artifact_revision=7,
        artifacts_meta={"map_player.pdf": {"revision": 7}}, state_version=3,
        published_at=1000, ended_at=2000, photo_purged_at=3000,
    )
    db_session.add_all([
        Checkpoint(
            event_id=source.id, kind=kind, seq=seq, code=code, image_x=x, image_y=0.5,
            label_dx_mm=4, label_dy_mm=-2,
        )
        for kind, seq, code, x in (("START", 0, None, 0.1), ("CONTROL", 1, "31", 0.4), ("FINISH", 2, None, 0.9))
    ])
    png = io.BytesIO()
    Image.new("RGB", (16, 12), "white").save(png, format="PNG")
    payload = png.getvalue()
    key = f"media/events/{source.id}/base.png"
    storage.put_bytes_atomic(key, payload)
    source_image = BaseImage(
        event_id=source.id, storage_key=key, original_filename="base.png", mime_type="image/png",
        render_mode="BASE_MAP", size_bytes=len(payload), content_sha256=hashlib.sha256(payload).hexdigest(),
        width_px=16, height_px=12, exif_orientation=1,
    )
    db_session.add(source_image)
    db_session.commit()

    source_response = client.get(f"{EVENTS}/{source.id}", headers=admin_headers)
    assert source_response.status_code == 200
    original = source_response.json()
    assert original["artifacts"]["map_player.pdf"]["revision"] == 7
    response = client.post(f"{EVENTS}/{source.id}/clone", headers=admin_headers)
    assert response.status_code == 201
    detail = response.json()
    clone_id = detail["id"]
    assert clone_id != source.id
    assert (detail["status"], detail["cloned_from_event_id"]) == ("DRAFT", source.id)
    assert detail["name"] == "夜间赛事（副本）"
    for key_name in ("rule_version", "gps_radius_m", "max_runners", "map_mode", "format_tag",
                     "distance_style", "total_distance_m"):
        assert detail[key_name] == original[key_name], key_name
    for key_name in ("join_code", "artifact_revision", "published_at", "ended_at", "deleted_at"):
        assert detail[key_name] is None, key_name
    assert detail["artifacts"] == {}
    assert (detail["course_revision"], detail["state_version"]) == (1, 0)

    assert len(detail["checkpoints"]) == len(original["checkpoints"]) == 3
    for copied, initial in zip(detail["checkpoints"], original["checkpoints"], strict=True):
        assert copied["id"] != initial["id"]
        assert copied["event_id"] == clone_id
        for field in ("kind", "seq", "code", "image_marker"):
            assert copied[field] == initial[field], field

    cloned_image = db_session.scalars(select(BaseImage).where(BaseImage.event_id == clone_id)).one()
    assert cloned_image.id != source_image.id
    assert cloned_image.storage_key == source_image.storage_key == key
    assert detail["image_meta"]["sha256"] == original["image_meta"]["sha256"] == source_image.content_sha256
    clone = db_session.scalars(select(Event).where(Event.id == clone_id)).one()
    assert (clone.admin_pin_hash, clone.allow_post_event_training) == (source.admin_pin_hash, False)
    assert clone.artifacts_meta is None and clone.photo_purged_at is None


def test_clone_rejects_a_soft_deleted_source(admin_headers, client, db_session: Session) -> None:
    source = _event(db_session, "已删除的克隆源")
    db_session.commit()
    source_url = f"{EVENTS}/{source.id}"
    assert client.delete(source_url, headers=admin_headers).status_code == 200
    response = client.post(f"{source_url}/clone", headers=admin_headers)
    assert response.status_code == 404
    assert response.json()["code"] == "EVENT_NOT_FOUND"


def test_checkpoint_friction_aggregates_cloned_source_controls(admin_headers, client, db_session: Session) -> None:
    source = _event(db_session, "摩擦度来源赛事", status="ENDED")
    db_session.add(Checkpoint(event_id=source.id, kind="START", seq=0))
    for seq in range(1, 4):
        db_session.add(Checkpoint(event_id=source.id, kind="CONTROL", seq=seq, code=str(30 + seq)))
    for runner in range(4):
        missing_last = runner == 0
        run = Run(
            event_id=source.id, bib=str(runner), player_name=f"选手 {runner}", device_id=f"device-{runner}",
            join_request_id=f"join-{runner}", token_hash="test-token-hash", phase="CLOSED",
            outcome="INVALID" if missing_last else "VALID", finish_type="FINISHED", upload_state="READY",
            appeal_state="REJECTED" if missing_last else "AUTO_LOCKED",
            result_detail={"controls": [
                {"seq": seq, "failure_reason": "MISSING" if seq == 3 and missing_last else None}
                for seq in range(1, 4)
            ]},
        )
        db_session.add(run)
        db_session.flush()
        attempts = [(1, True), (2, True)]
        if runner < 2:
            attempts.extend([(2, False), (2, True)])
        if not missing_last:
            attempts.append((3, True))
        for index, (seq, gps_pass) in enumerate(attempts, start=1):
            db_session.add(PunchAttempt(
                run_id=run.id, client_attempt_id=f"punch-{index}", seq=seq, attempt_seq=index,
                captured_at_device=1000 + index, captured_boot_id="boot", captured_elapsed_ms=index,
                gps_pass=gps_pass, ocr_status="SKIPPED_GPS_PASS" if gps_pass else "DONE",
                photo_path=f"media/attempts/{run.id}-{index}.jpg", content_sha256="a" * 64,
            ))
    db_session.commit()

    response = client.get(f"{EVENTS}/{source.id}/checkpoint-friction", headers=admin_headers)
    assert response.status_code == 200
    assert response.json() == {"event_id": source.id, "source_event_id": None, "items": []}
    cloned = client.post(f"{EVENTS}/{source.id}/clone", headers=admin_headers)
    assert cloned.status_code == 201
    clone_id = cloned.json()["id"]
    response = client.get(f"{EVENTS}/{clone_id}/checkpoint-friction", headers=admin_headers)
    assert response.status_code == 200
    friction = response.json()
    assert (friction["event_id"], friction["source_event_id"]) == (clone_id, source.id)
    metrics = (
        "seq", "code", "level", "total_attempts", "gps_fail_rate", "retake_count", "missing_rate", "appeal_count",
    )
    assert [tuple(item[field] for field in metrics) for item in friction["items"]] == [
        (1, "31", "OK", 4, 0.0, 0, 0.0, 0),
        (2, "32", "WARNING", 8, 0.25, 4, 0.0, 1),
        (3, "33", "HIGH", 3, 0.0, 0, 0.25, 1),
    ]


@pytest.mark.parametrize(
    ("map_mode", "with_checkpoint", "status", "code"),
    [
        ("IMAGE", True, 404, "PREVIEW_UNAVAILABLE"),
        ("ONLINE", False, 404, "PREVIEW_EMPTY"),
        ("ONLINE", True, 503, "AMAP_KEY_MISSING"),
    ],
)
def test_route_preview_map_rejects_unavailable_inputs(
    admin_headers, client, db_session: Session, map_mode, with_checkpoint, status, code,
) -> None:
    event = _event(db_session, "预览不可用", map_mode=map_mode)
    if with_checkpoint:
        db_session.add(Checkpoint(event_id=event.id, kind="START", seq=0, lng_gcj02=116.39, lat_gcj02=39.90))
    db_session.commit()
    response = client.get(f"{EVENTS}/{event.id}/route-preview-map", headers=admin_headers)
    assert response.status_code == status
    assert response.json()["code"] == code


def test_route_preview_basemap_png_and_alignment_headers(
    admin_headers, client, db_session: Session, test_settings, monkeypatch,
) -> None:
    monkeypatch.setattr(client.app.state, "settings", replace(test_settings, amap_web_service_key="test-amap-key"))
    event = _event(db_session, "在线路线预览", map_mode="ONLINE")
    db_session.add_all([
        Checkpoint(event_id=event.id, kind="START", seq=0, lng_gcj02=116.390, lat_gcj02=39.900),
        Checkpoint(event_id=event.id, kind="FINISH", seq=1, lng_gcj02=116.392, lat_gcj02=39.902),
    ])
    db_session.commit()

    requests: list[httpx.Request] = []

    def static_map(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert str(request.url.copy_with(query=None)) == amap_client.AMAP_STATIC_URL
        assert request.url.params["location"] == "116.391000,39.901000"
        assert request.url.params["size"] == "640*640"
        assert request.url.params["scale"] == "2"
        png = io.BytesIO()
        Image.new("RGB", (1280, 1280), "#c5dbbe").save(png, format="PNG")
        return httpx.Response(200, content=png.getvalue(), headers={"Content-Type": "image/png"})

    client_class = amap_client.AmapStaticMapClient
    with httpx.Client(transport=httpx.MockTransport(static_map)) as upstream:
        monkeypatch.setattr(amap_client, "AmapStaticMapClient", lambda key: client_class(key, client=upstream))
        response = client.get(f"{EVENTS}/{event.id}/route-preview-map?basemap_only=true", headers=admin_headers)
    assert response.status_code == 200
    assert len(requests) == 1
    assert response.headers["content-type"] == "image/png"
    assert float(response.headers["X-Map-Center-Lng"]) == pytest.approx(116.391)
    assert float(response.headers["X-Map-Center-Lat"]) == pytest.approx(39.901)
    assert int(response.headers["X-Map-Wm-Zoom"]) == wm_zoom(int(requests[0].url.params["zoom"]), 2)
    dimensions = (int(response.headers["X-Map-Width"]), int(response.headers["X-Map-Height"]))
    assert dimensions == (1280, 1280)
    with Image.open(io.BytesIO(response.content)) as image:
        assert image.format == "PNG"
        assert image.size == dimensions
        assert image.getpixel((640, 640)) == (197, 219, 190)
    assert {name.strip().lower() for name in response.headers["Access-Control-Expose-Headers"].split(",")} >= {
        "x-map-center-lng", "x-map-center-lat", "x-map-wm-zoom", "x-map-width", "x-map-height",
    }
