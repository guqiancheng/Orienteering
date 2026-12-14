"""IMG-2: offline survey collection upload/list and the draft-course load.

The App only ever stores WGS84; ``load-survey`` is the single conversion point
into GCJ-02 checkpoints, and already-marked centres survive a reload through
stable ``client_point_id`` values.
"""

from __future__ import annotations

import copy

import pytest
from sqlalchemy import update
from sqlalchemy.orm import Session

from app.domain.codes import is_valid_code
from app.domain.geo import wgs84_to_gcj02
from app.models import Checkpoint, Event, SurveyCollection

BATCH_A = "batch-000001"
BATCH_B = "batch-000002"
BATCH_C = "batch-000003"

POINTS = [
    {
        "client_point_id": "pt-0001",
        "seq": 0,
        "lng_wgs84": 116.3000,
        "lat_wgs84": 40.0000,
        "accuracy_m": 5.0,
        "captured_at_device": 1_700_000_000_000,
        "note": "起点",
    },
    {
        "client_point_id": "pt-0002",
        "seq": 1,
        "lng_wgs84": 116.3020,
        "lat_wgs84": 40.0010,
        "accuracy_m": 4.0,
        "captured_at_device": 1_700_000_060_000,
        "note": None,
    },
    {
        "client_point_id": "pt-0003",
        "seq": 2,
        "lng_wgs84": 116.3040,
        "lat_wgs84": 40.0020,
        "accuracy_m": 4.5,
        "captured_at_device": 1_700_000_120_000,
        "note": None,
    },
    {
        "client_point_id": "pt-0004",
        "seq": 3,
        "lng_wgs84": 116.3060,
        "lat_wgs84": 40.0030,
        "accuracy_m": 6.0,
        "captured_at_device": 1_700_000_180_000,
        "note": "终点",
    },
]


def _admin_headers(client) -> dict[str, str]:
    login = client.post("/api/v1/admin/login", json={"password": "test-admin-password"})
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['token']}"}


def _create_event(client, headers: dict[str, str], *, name: str = "图片制图赛") -> int:
    created = client.post(
        "/api/v1/admin/events", headers=headers, json={"name": name, "admin_pin": "2468"}
    )
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _event_admin_headers(client, event_id: int, pin: str = "2468") -> dict[str, str]:
    session = client.post(f"/api/v1/events/{event_id}/admin-session", json={"pin": pin})
    assert session.status_code == 200, session.text
    return {"Authorization": f"Bearer {session.json()['admin_token']}"}


def _upload(client, event_id: int, headers: dict[str, str], *, batch_id: str, points):
    return client.post(
        f"/api/v1/events/{event_id}/survey-collections",
        headers=headers,
        json={"batch_id": batch_id, "name": "第一组采集", "points": points},
    )


def test_upload_is_idempotent_and_conflicts_on_changed_content(
    client, db_session: Session
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)

    first = _upload(client, event_id, headers, batch_id=BATCH_A, points=POINTS)
    assert first.status_code == 201, first.text
    receipt = first.json()
    assert receipt["deduplicated"] is False
    assert receipt["point_count"] == len(POINTS)
    assert len(receipt["content_sha256"]) == 64

    retry = _upload(client, event_id, headers, batch_id=BATCH_A, points=POINTS)
    assert retry.status_code == 200, retry.text
    assert retry.json()["deduplicated"] is True
    assert retry.json()["collection_id"] == receipt["collection_id"]

    changed = copy.deepcopy(POINTS)
    changed[1]["lng_wgs84"] += 0.0005
    conflict = _upload(client, event_id, headers, batch_id=BATCH_A, points=changed)
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "SURVEY_BATCH_CONFLICT"
    assert conflict.json()["details"]["collection_id"] == receipt["collection_id"]

    db_session.rollback()
    stored = db_session.query(SurveyCollection).filter_by(event_id=event_id).all()
    assert len(stored) == 1
    assert stored[0].point_count == len(POINTS)


def test_upload_scope_and_draft_only(client, db_session: Session) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    other_id = _create_event(client, headers, name="另一场")

    event_headers = _event_admin_headers(client, event_id)
    accepted = _upload(client, event_id, event_headers, batch_id=BATCH_B, points=POINTS)
    assert accepted.status_code == 201, accepted.text

    foreign = _upload(client, other_id, event_headers, batch_id=BATCH_B, points=POINTS)
    assert foreign.status_code == 403
    assert foreign.json()["code"] == "FORBIDDEN"

    db_session.execute(
        update(Event).where(Event.id == event_id).values(status="PUBLISHED")
    )
    db_session.commit()
    rejected = _upload(client, event_id, headers, batch_id=BATCH_C, points=POINTS)
    assert rejected.status_code == 409
    assert rejected.json()["code"] == "EVENT_NOT_DRAFT"


def test_list_and_detail_keep_wgs84_points(client) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    uploaded = _upload(client, event_id, headers, batch_id=BATCH_A, points=POINTS)
    assert uploaded.status_code == 201, uploaded.text
    collection_id = uploaded.json()["collection_id"]

    event_headers = _event_admin_headers(client, event_id)
    listing = client.get(
        f"/api/v1/events/{event_id}/survey-collections", headers=event_headers
    )
    assert listing.status_code == 200, listing.text
    items = listing.json()["items"]
    assert [item["batch_id"] for item in items] == [BATCH_A]
    assert items[0]["point_count"] == len(POINTS)

    detail = client.get(
        f"/api/v1/events/{event_id}/survey-collections/{collection_id}",
        headers=event_headers,
    )
    assert detail.status_code == 200, detail.text
    points = detail.json()["points"]
    assert [point["client_point_id"] for point in points] == [
        point["client_point_id"] for point in POINTS
    ]
    # Stored WGS84 is never converted at upload time.
    assert [round(point["lng_wgs84"], 6) for point in points] == [
        round(point["lng_wgs84"], 6) for point in POINTS
    ]


def test_load_writes_gcj02_checkpoints_and_bumps_revision(client, db_session: Session) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    uploaded = _upload(client, event_id, headers, batch_id=BATCH_A, points=POINTS)
    assert uploaded.status_code == 201, uploaded.text
    collection_id = uploaded.json()["collection_id"]
    before = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()

    loaded = client.post(
        f"/api/v1/admin/events/{event_id}/course/load-survey",
        headers=headers,
        json={"collection_id": collection_id},
    )
    assert loaded.status_code == 200, loaded.text
    body = loaded.json()
    assert body["course_revision"] == before["course_revision"] + 1
    assert body["control_count"] == len(POINTS) - 2
    checkpoints = body["checkpoints"]
    assert [cp["kind"] for cp in checkpoints] == ["START", "CONTROL", "CONTROL", "FINISH"]
    assert [cp["seq"] for cp in checkpoints] == [0, 1, 2, 3]
    assert checkpoints[0]["code"] is None and checkpoints[-1]["code"] is None
    assert all(is_valid_code(cp["code"]) for cp in checkpoints[1:-1])
    assert len({cp["code"] for cp in checkpoints[1:-1]}) == len(POINTS) - 2

    # The single WGS84 -> GCJ-02 conversion happens on this write.
    for checkpoint, point in zip(checkpoints, POINTS):
        lng, lat = wgs84_to_gcj02(point["lng_wgs84"], point["lat_wgs84"])
        assert checkpoint["lng_gcj02"] == pytest.approx(lng, abs=1e-12)
        assert checkpoint["lat_gcj02"] == pytest.approx(lat, abs=1e-12)
    assert body["total_distance_m"] and body["total_distance_m"] > 0

    db_session.rollback()
    stored = (
        db_session.query(Checkpoint).filter_by(event_id=event_id).order_by(Checkpoint.seq).all()
    )
    assert [cp.survey_point_id for cp in stored] == [point["client_point_id"] for point in POINTS]


def test_reload_keeps_marked_centres_and_codes_by_stable_id(
    client, db_session: Session
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    first = _upload(client, event_id, headers, batch_id=BATCH_A, points=POINTS)
    assert first.status_code == 201, first.text
    loaded = client.post(
        f"/api/v1/admin/events/{event_id}/course/load-survey",
        headers=headers,
        json={"collection_id": first.json()["collection_id"]},
    )
    assert loaded.status_code == 200, loaded.text
    first_codes = [cp["code"] for cp in loaded.json()["checkpoints"]]

    db_session.rollback()
    control = (
        db_session.query(Checkpoint)
        .filter_by(event_id=event_id, survey_point_id="pt-0002")
        .one()
    )
    control.image_x = 0.25
    control.image_y = 0.75
    control.label_dx_mm = 3.0
    control.label_dy_mm = -2.0
    db_session.commit()

    shifted = copy.deepcopy(POINTS)
    for point in shifted:
        point["lng_wgs84"] += 0.0004
        point["lat_wgs84"] += 0.0004
    second = _upload(client, event_id, headers, batch_id=BATCH_B, points=shifted)
    assert second.status_code == 201, second.text
    reloaded = client.post(
        f"/api/v1/admin/events/{event_id}/course/load-survey",
        headers=headers,
        json={"collection_id": second.json()["collection_id"]},
    )
    assert reloaded.status_code == 200, reloaded.text
    body = reloaded.json()
    assert [cp["code"] for cp in body["checkpoints"]] == first_codes

    preserved = next(cp for cp in body["checkpoints"] if cp["seq"] == 1)
    assert preserved["image_marker"] == {
        "x": 0.25,
        "y": 0.75,
        "label_dx_mm": 3.0,
        "label_dy_mm": -2.0,
    }


def test_load_rejects_short_foreign_and_non_draft_collections(
    client, db_session: Session
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    other_id = _create_event(client, headers, name="另一场")

    short = _upload(client, other_id, headers, batch_id=BATCH_C, points=POINTS[:2])
    assert short.status_code == 201, short.text
    too_short = client.post(
        f"/api/v1/admin/events/{other_id}/course/load-survey",
        headers=headers,
        json={"collection_id": short.json()["collection_id"]},
    )
    assert too_short.status_code == 422
    assert too_short.json()["code"] == "SURVEY_COLLECTION_TOO_SHORT"

    uploaded = _upload(client, event_id, headers, batch_id=BATCH_A, points=POINTS)
    assert uploaded.status_code == 201, uploaded.text
    foreign = client.post(
        f"/api/v1/admin/events/{other_id}/course/load-survey",
        headers=headers,
        json={"collection_id": uploaded.json()["collection_id"]},
    )
    assert foreign.status_code == 404
    assert foreign.json()["code"] == "SURVEY_COLLECTION_NOT_FOUND"

    db_session.execute(update(Event).where(Event.id == event_id).values(status="PUBLISHED"))
    db_session.commit()
    rejected = client.post(
        f"/api/v1/admin/events/{event_id}/course/load-survey",
        headers=headers,
        json={"collection_id": uploaded.json()["collection_id"]},
    )
    assert rejected.status_code == 409
    assert rejected.json()["code"] == "EVENT_NOT_DRAFT"


def _survey_points(count: int) -> list[dict]:
    """A straight, strictly increasing survey so every leg keeps a real length."""

    return [
        {
            "client_point_id": f"cap-{index:04d}",
            "seq": index,
            "lng_wgs84": 116.3000 + 0.001 * index,
            "lat_wgs84": 40.0000 + 0.0005 * index,
            "accuracy_m": 5.0,
            "captured_at_device": 1_700_000_000_000 + index * 60_000,
            "note": None,
        }
        for index in range(count)
    ]


@pytest.mark.parametrize("point_count", [3, 32])
def test_load_accepts_collections_that_fit_the_printed_tables(
    client, db_session: Session, point_count: int
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    uploaded = _upload(
        client, event_id, headers, batch_id=BATCH_A, points=_survey_points(point_count)
    )
    assert uploaded.status_code == 201, uploaded.text

    loaded = client.post(
        f"/api/v1/admin/events/{event_id}/course/load-survey",
        headers=headers,
        json={"collection_id": uploaded.json()["collection_id"]},
    )
    assert loaded.status_code == 200, loaded.text
    body = loaded.json()
    assert body["control_count"] == point_count - 2
    checkpoints = body["checkpoints"]
    assert len(checkpoints) == point_count
    assert checkpoints[0]["kind"] == "START"
    assert checkpoints[-1]["kind"] == "FINISH"
    assert all(cp["kind"] == "CONTROL" for cp in checkpoints[1:-1])
    assert len({cp["code"] for cp in checkpoints[1:-1]}) == point_count - 2

    db_session.rollback()
    stored = db_session.query(Checkpoint).filter_by(event_id=event_id).all()
    assert len(stored) == point_count


def test_load_rejects_over_capacity_collection_without_half_write(
    client, db_session: Session
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    fitted = _upload(client, event_id, headers, batch_id=BATCH_A, points=POINTS)
    assert fitted.status_code == 201, fitted.text
    loaded = client.post(
        f"/api/v1/admin/events/{event_id}/course/load-survey",
        headers=headers,
        json={"collection_id": fitted.json()["collection_id"]},
    )
    assert loaded.status_code == 200, loaded.text
    revision = loaded.json()["course_revision"]

    too_long = _upload(
        client, event_id, headers, batch_id=BATCH_B, points=_survey_points(33)
    )
    assert too_long.status_code == 201, too_long.text
    rejected = client.post(
        f"/api/v1/admin/events/{event_id}/course/load-survey",
        headers=headers,
        json={"collection_id": too_long.json()["collection_id"]},
    )
    assert rejected.status_code == 422
    assert rejected.json()["code"] == "SURVEY_COLLECTION_TOO_LONG"
    assert rejected.json()["details"] == {
        "point_count": 33,
        "max_points": 32,
        "max_controls": 30,
    }

    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["course_revision"] == revision
    assert [cp["seq"] for cp in detail["checkpoints"]] == [0, 1, 2, 3]
    assert detail["total_distance_m"] == loaded.json()["total_distance_m"]

    db_session.rollback()
    stored = db_session.query(Checkpoint).filter_by(event_id=event_id).all()
    assert len(stored) == len(POINTS)
