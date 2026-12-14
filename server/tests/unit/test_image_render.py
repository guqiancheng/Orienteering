"""IMG-2: IMAGE-mode picture upload, centres, style and dual-version rendering.

The picture flow is exercised through the real API with a synthetic PNG, and
the image compositor runs at a reduced dpi so the suite stays fast.
"""

from __future__ import annotations

import math
from io import BytesIO

import pytest
from PIL import Image
from sqlalchemy import Engine, update
from sqlalchemy.orm import Session

from app.api import admin_artifacts
from app.db import create_session_factory
from app.models import Event
from app.services import render_map
from app.services.render_map import (
    ControlPoint,
    CourseSnapshot,
    ImageMarkerPoint,
    ImagePageLayout,
    LegLabelStyle,
    MissingImageMarkers,
    compose_image_map,
    image_missing_markers,
    image_paper_length_cm,
    plan_image_layout,
    render_image_artifact_package,
)

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
PDF_MAGIC = b"%PDF-"
EXPECTED_ARTIFACTS = {
    "map_player.png",
    "map_player.pdf",
    "map_staff.png",
    "map_staff.pdf",
    "cards.pdf",
}
PICTURE_RGB = (250, 240, 230)


def _admin_headers(client) -> dict[str, str]:
    login = client.post("/api/v1/admin/login", json={"password": "test-admin-password"})
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['token']}"}


def _png_bytes(size: tuple[int, int] = (160, 120)) -> bytes:
    buffer = BytesIO()
    Image.new("RGB", size, PICTURE_RGB).save(buffer, format="PNG")
    return buffer.getvalue()


def _create_event(client, headers: dict[str, str], *, name: str = "图片制图赛") -> int:
    created = client.post(
        "/api/v1/admin/events", headers=headers, json={"name": name, "admin_pin": "2468"}
    )
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _put_course(client, headers: dict[str, str], event_id: int) -> None:
    payload = {
        "start": {"lng": 116.3000, "lat": 40.0000},
        "controls": [
            {"lng": 116.3040, "lat": 40.0020, "code": "A7"},
            {"lng": 116.3080, "lat": 40.0040, "code": "3K"},
        ],
        "finish": {"lng": 116.3100, "lat": 40.0050},
    }
    course = client.put(
        f"/api/v1/admin/events/{event_id}/course", headers=headers, json=payload
    )
    assert course.status_code == 200, course.text


def _upload_picture(
    client,
    headers: dict[str, str],
    event_id: int,
    *,
    data: bytes | None = None,
    render_mode: str | None = None,
):
    form = {"render_mode": render_mode} if render_mode is not None else None
    return client.post(
        f"/api/v1/admin/events/{event_id}/base-image",
        headers=headers,
        files={"file": ("picture.png", data if data is not None else _png_bytes(), "image/png")},
        data=form,
    )


def _markers_for(checkpoints: list[dict]) -> list[dict]:
    positions = {
        "START": (0.10, 0.90),
        "FINISH": (0.90, 0.10),
    }
    controls = [cp for cp in checkpoints if cp["kind"] == "CONTROL"]
    for index, checkpoint in enumerate(controls):
        positions.setdefault(
            checkpoint["kind"], []
        ).append((0.30 + 0.30 * index, 0.60 - 0.30 * index))
    markers = []
    control_index = 0
    for checkpoint in checkpoints:
        if checkpoint["kind"] == "CONTROL":
            x, y = positions["CONTROL"][control_index]
            control_index += 1
        else:
            x, y = positions[checkpoint["kind"]]
        markers.append({"checkpoint_id": checkpoint["id"], "x": x, "y": y})
    return markers


def _set_markers(client, headers: dict[str, str], event_id: int, markers: list[dict]):
    return client.put(
        f"/api/v1/admin/events/{event_id}/course/image-markers",
        headers=headers,
        json={"markers": markers},
    )


def _install_image_renderer(monkeypatch: pytest.MonkeyPatch, *, dpi: int = 72) -> None:
    def fake_render(snapshot: CourseSnapshot, picture: Image.Image, *, render_mode: str):
        return render_map.render_image_artifact_package(
            snapshot, picture, render_mode=render_mode, dpi=dpi
        )

    monkeypatch.setattr(admin_artifacts, "_render_image_package", fake_render)


def _reload(session: Session, event_id: int) -> Event:
    session.rollback()
    session.expire_all()
    event = session.get(Event, event_id)
    assert event is not None
    return event


# ---------------------------------------------------------------------------
# Picture upload, centres and style
# ---------------------------------------------------------------------------


def test_base_picture_upload_normalises_and_bumps_revision(client, db_session: Session) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)

    uploaded = _upload_picture(client, headers, event_id)
    assert uploaded.status_code == 200, uploaded.text
    meta = uploaded.json()
    assert (meta["width_px"], meta["height_px"]) == (160, 120)
    assert meta["mime_type"] == "image/png"
    assert meta["render_mode"] == "BASE_MAP"
    assert len(meta["sha256"]) == 64
    assert meta["image_url"] == f"/api/v1/events/{event_id}/base-image"

    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["map_mode"] == "IMAGE"
    assert detail["course_revision"] == 2
    assert detail["image_meta"]["sha256"] == meta["sha256"]
    assert detail["basemap_meta"] is None

    stored = _reload(db_session, event_id)
    assert stored.map_mode == "IMAGE"
    assert stored.course_revision == 2
    assert stored.basemap_meta is None

    picture = client.get(
        f"/api/v1/events/{event_id}/base-image", headers=headers
    )
    assert picture.status_code == 200
    assert picture.headers["content-type"] == "image/png"
    assert picture.content.startswith(PNG_MAGIC)
    with Image.open(BytesIO(picture.content)) as stored_picture:
        assert stored_picture.size == (160, 120)

    # Identical bytes are idempotent and keep the printable revision stable.
    again = _upload_picture(client, headers, event_id)
    assert again.status_code == 200, again.text
    after = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert after["course_revision"] == 2

    session = client.post(f"/api/v1/events/{event_id}/admin-session", json={"pin": "2468"})
    assert session.status_code == 200
    event_headers = {"Authorization": f"Bearer {session.json()['admin_token']}"}
    assert (
        client.get(f"/api/v1/events/{event_id}/base-image", headers=event_headers).status_code
        == 200
    )
    assert client.get(f"/api/v1/events/{event_id}/base-image").status_code == 401


def test_base_picture_rejects_non_jpg_png(client) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    buffer = BytesIO()
    Image.new("RGB", (10, 10), (0, 0, 0)).save(buffer, format="GIF")
    rejected = _upload_picture(client, headers, event_id, data=buffer.getvalue())
    assert rejected.status_code == 415
    assert rejected.json()["code"] == "UNSUPPORTED_IMAGE_FORMAT"


def test_markers_and_style_only_bump_on_real_change(client) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)

    no_picture = _set_markers(
        client, headers, event_id, [{"checkpoint_id": 1, "x": 0.5, "y": 0.5}]
    )
    assert no_picture.status_code == 409
    assert no_picture.json()["code"] == "IMAGE_NOT_UPLOADED"

    assert _upload_picture(client, headers, event_id).status_code == 200
    _put_course(client, headers, event_id)
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    markers = _markers_for(detail["checkpoints"])

    first = _set_markers(client, headers, event_id, markers)
    assert first.status_code == 200, first.text
    revision = first.json()["course_revision"]
    assert revision == detail["course_revision"] + 1
    marked = {cp["id"]: cp["image_marker"] for cp in first.json()["checkpoints"]}
    assert marked[markers[0]["checkpoint_id"]]["x"] == markers[0]["x"]

    repeat = _set_markers(client, headers, event_id, markers)
    assert repeat.status_code == 200, repeat.text
    assert repeat.json()["course_revision"] == revision

    dragged = [dict(marker) for marker in markers]
    dragged[1]["label_dx_mm"] = 4.5
    moved = _set_markers(client, headers, event_id, dragged)
    assert moved.status_code == 200, moved.text
    assert moved.json()["course_revision"] == revision + 1
    offsets = {cp["id"]: cp["image_marker"] for cp in moved.json()["checkpoints"]}
    assert offsets[dragged[1]["checkpoint_id"]]["label_dx_mm"] == 4.5

    style = {
        "font_size_pt": 10,
        "color": "#112233",
        "stroke_color": "#FFFFFF",
        "stroke_width_px": 3,
        "backdrop": "DARK",
        "show_leg_table": False,
    }
    styled = client.put(
        f"/api/v1/admin/events/{event_id}/distance-style", headers=headers, json=style
    )
    assert styled.status_code == 200, styled.text
    assert styled.json()["backdrop"] == "DARK"
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["distance_style"]["font_size_pt"] == 10
    assert detail["distance_style"]["show_leg_table"] is False
    styled_revision = detail["course_revision"]
    assert styled_revision == revision + 2

    restyled = client.put(
        f"/api/v1/admin/events/{event_id}/distance-style", headers=headers, json=style
    )
    assert restyled.status_code == 200
    assert (
        client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()["course_revision"]
        == styled_revision
    )

    invalid = client.put(
        f"/api/v1/admin/events/{event_id}/distance-style",
        headers=headers,
        json={**style, "color": "red"},
    )
    assert invalid.status_code == 422


# ---------------------------------------------------------------------------
# Image-mode rendering
# ---------------------------------------------------------------------------


def test_image_render_is_blocked_until_every_centre_is_marked(
    client, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_image_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    assert _upload_picture(client, headers, event_id).status_code == 200
    _put_course(client, headers, event_id)

    blocked = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert blocked.status_code == 409
    assert blocked.json()["code"] == "IMAGE_MARKERS_INCOMPLETE"
    missing = blocked.json()["details"]["missing"]
    assert "起" in missing and "终" in missing and "01" in missing


def test_image_render_registers_picture_artifacts_and_guards_publish(
    client, db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_image_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    assert _upload_picture(client, headers, event_id).status_code == 200
    _put_course(client, headers, event_id)
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    markers = _markers_for(detail["checkpoints"])
    assert _set_markers(client, headers, event_id, markers).status_code == 200

    rendered = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert rendered.status_code == 200, rendered.text
    body = rendered.json()
    assert "basemap_meta" not in body
    assert body["image_meta"]["width_px"] == 160
    assert set(body["artifacts"]) == EXPECTED_ARTIFACTS
    assert body["artifact_revision"] == body["course_revision"]

    stored = _reload(db_session, event_id)
    assert stored.artifact_revision == stored.course_revision
    assert stored.basemap_meta is None
    assert set(stored.artifacts_meta or {}) == EXPECTED_ARTIFACTS

    png = client.get(
        f"/api/v1/admin/events/{event_id}/artifacts/map_player.png", headers=headers
    )
    assert png.status_code == 200
    assert png.content.startswith(PNG_MAGIC)
    pdf = client.get(
        f"/api/v1/admin/events/{event_id}/artifacts/cards.pdf", headers=headers
    )
    assert pdf.status_code == 200
    assert pdf.content.startswith(PDF_MAGIC)

    # Moving a centre is a printable edit: the old set must not publish.
    moved = [dict(marker) for marker in markers]
    moved[0]["x"] = 0.2
    assert _set_markers(client, headers, event_id, moved).status_code == 200
    outdated = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert outdated.status_code == 409
    assert outdated.json()["code"] == "ARTIFACTS_OUTDATED"

    rerendered = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert rerendered.status_code == 200, rerendered.text
    published = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert published.status_code == 200, published.text
    assert published.json()["artifact_revision"] == rerendered.json()["artifact_revision"]


def test_stale_image_render_is_rejected(
    client, db_session: Session, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    assert _upload_picture(client, headers, event_id).status_code == 200
    _put_course(client, headers, event_id)
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert _set_markers(client, headers, event_id, _markers_for(detail["checkpoints"])).status_code == 200

    def bump() -> None:
        factory = create_session_factory(db_engine)
        session = factory()
        try:
            session.execute(
                update(Event)
                .where(Event.id == event_id)
                .values(course_revision=Event.course_revision + 1)
            )
            session.commit()
        finally:
            session.close()

    def fake_render(snapshot: CourseSnapshot, picture: Image.Image, *, render_mode: str):
        bump()
        return render_map.render_image_artifact_package(
            snapshot, picture, render_mode=render_mode, dpi=72
        )

    monkeypatch.setattr(admin_artifacts, "_render_image_package", fake_render)
    stale = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert stale.status_code == 409
    assert stale.json()["code"] == "ARTIFACT_REVISION_CONFLICT"


def test_finished_map_render_mode_is_persisted(client, monkeypatch: pytest.MonkeyPatch) -> None:
    _install_image_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    uploaded = _upload_picture(client, headers, event_id, render_mode="FINISHED_MAP")
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json()["render_mode"] == "FINISHED_MAP"
    _put_course(client, headers, event_id)
    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert _set_markers(client, headers, event_id, _markers_for(detail["checkpoints"])).status_code == 200

    rendered = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert rendered.status_code == 200, rendered.text
    assert rendered.json()["image_meta"]["render_mode"] == "FINISHED_MAP"


# ---------------------------------------------------------------------------
# Image compositor geometry and dual-version labels
# ---------------------------------------------------------------------------


def _snapshot(*, missing_marker: bool = False) -> CourseSnapshot:
    second = None if missing_marker else ImageMarkerPoint(0.80, 0.20)
    return CourseSnapshot(
        event_id=1,
        name="图片赛",
        course_revision=3,
        controls=(
            ControlPoint(
                seq=1,
                lng=116.3040,
                lat=40.0020,
                code="A7",
                marker=ImageMarkerPoint(0.50, 0.50),
            ),
            ControlPoint(seq=2, lng=116.3080, lat=40.0040, code="3K", marker=second),
        ),
        start=(116.3000, 40.0000),
        finish=(116.3100, 40.0050),
        total_distance_m=420.0,
        map_mode="IMAGE",
        start_marker=ImageMarkerPoint(0.20, 0.80),
        finish_marker=ImageMarkerPoint(0.90, 0.10),
    )


def test_image_layout_fits_aspect_ratio_and_measures_paper_cm() -> None:
    layout = plan_image_layout((400, 200), dpi=72)
    assert layout.printed_width_px == render_map.print_pixels(180.0, 72)
    assert layout.printed_height_px == layout.printed_width_px // 2
    assert layout.map_left_px == (
        render_map._mm_to_px(render_map.A4_WIDTH_MM, 72) - layout.printed_width_px
    ) // 2

    per_x, per_y = layout.paper_cm_per_unit
    assert per_x == pytest.approx(layout.printed_width_px * 25.4 / 72 / 10)
    assert per_y == pytest.approx(per_x / 2)

    square = ImagePageLayout(
        image_width_px=100,
        image_height_px=100,
        printed_width_px=100,
        printed_height_px=100,
        map_left_px=0,
        map_top_px=0,
        dpi=254,
    )
    first = render_map._RouteVertex(0.0, 0.0, 1.0, "control")
    second = render_map._RouteVertex(100.0, 0.0, 1.0, "control")
    # 100 px at 254 dpi is exactly 10 mm = 1.0 paper centimetre.
    assert image_paper_length_cm(first, second, square) == pytest.approx(1.0)


def test_player_labels_use_paper_cm_and_staff_labels_real_metres() -> None:
    layout = ImagePageLayout(
        image_width_px=100,
        image_height_px=100,
        printed_width_px=100,
        printed_height_px=100,
        map_left_px=0,
        map_top_px=0,
        dpi=254,
    )
    first = render_map._RouteVertex(0.0, 0.0, 1.0, "control")
    second = render_map._RouteVertex(100.0, 0.0, 1.0, "control")
    assert (
        render_map._format_image_leg_distance(42.0, first, second, layout, staff=False)
        == "1.0cm"
    )
    assert (
        render_map._format_image_leg_distance(42.0, first, second, layout, staff=True)
        == "42m"
    )


def test_compose_keeps_finished_picture_and_draws_base_overlay() -> None:
    picture = Image.new("RGB", (400, 400), PICTURE_RGB)
    layout = plan_image_layout(picture.size, dpi=72)
    snapshot = _snapshot()

    finished = compose_image_map(
        snapshot, layout, picture, render_mode="FINISHED_MAP", dpi=72
    )
    base = compose_image_map(snapshot, layout, picture, render_mode="BASE_MAP", dpi=72)

    assert finished.size == (
        render_map._mm_to_px(render_map.A4_WIDTH_MM, 72),
        render_map._mm_to_px(render_map.A4_HEIGHT_MM, 72),
    )
    # FINISHED_MAP keeps the original picture pixels untouched in a clear corner.
    corner = (layout.map_left_px + 3, layout.map_top_px + 3)
    assert finished.getpixel(corner) == PICTURE_RGB
    assert base.getpixel(corner) == PICTURE_RGB

    # BASE_MAP draws the route over the picture; look for ink near the leg midpoint.
    middle = layout.project(0.65, 0.35)
    found_ink = False
    for dx in range(-3, 4):
        for dy in range(-3, 4):
            pixel = base.getpixel((int(middle[0]) + dx, int(middle[1]) + dy))
            if pixel != PICTURE_RGB:
                found_ink = True
                break
        if found_ink:
            break
    assert found_ink, "BASE_MAP must draw the connecting line over the picture"


def test_missing_markers_block_the_image_package() -> None:
    snapshot = _snapshot(missing_marker=True)
    assert image_missing_markers(snapshot) == ("02",)
    picture = Image.new("RGB", (200, 200), PICTURE_RGB)
    layout = plan_image_layout(picture.size, dpi=72)
    with pytest.raises(MissingImageMarkers) as excinfo:
        compose_image_map(snapshot, layout, picture, dpi=72)
    assert excinfo.value.missing == ("02",)

    with pytest.raises(MissingImageMarkers):
        render_image_artifact_package(snapshot, picture, dpi=72)


def test_dragged_label_offset_moves_the_leg_label() -> None:
    picture = Image.new("RGB", (400, 400), PICTURE_RGB)
    layout = plan_image_layout(picture.size, dpi=72)
    baseline = _snapshot()
    dragged = CourseSnapshot(
        event_id=baseline.event_id,
        name=baseline.name,
        course_revision=baseline.course_revision,
        controls=baseline.controls,
        start=baseline.start,
        finish=baseline.finish,
        total_distance_m=baseline.total_distance_m,
        map_mode="IMAGE",
        start_marker=ImageMarkerPoint(0.20, 0.80, label_dx_mm=10.0, label_dy_mm=10.0),
        finish_marker=baseline.finish_marker,
    )
    style = LegLabelStyle()
    baseline_labels = render_map._place_image_leg_labels(
        render_map.route_legs(baseline),
        render_map._image_vertices(baseline, layout, 72),
        layout=layout,
        style=style,
        staff=False,
        dpi=72,
        occupied=[],
    )
    dragged_labels = render_map._place_image_leg_labels(
        render_map.route_legs(dragged),
        render_map._image_vertices(dragged, layout, 72),
        layout=layout,
        style=style,
        staff=False,
        dpi=72,
        occupied=[],
    )
    shift = render_map._mm_to_px(10.0, 72)
    assert dragged_labels[0].xy[0] == pytest.approx(baseline_labels[0].xy[0] + shift)
    assert dragged_labels[0].xy[1] == pytest.approx(baseline_labels[0].xy[1] + shift)


def test_image_package_contains_the_five_artifacts() -> None:
    snapshot = _snapshot()
    picture = Image.new("RGB", (300, 200), PICTURE_RGB)
    package = render_image_artifact_package(snapshot, picture, render_mode="BASE_MAP", dpi=72)
    assert set(package.files) == EXPECTED_ARTIFACTS
    assert package.basemap_meta is None
    assert package.files["map_player.png"].startswith(PNG_MAGIC)
    assert package.files["cards.pdf"].startswith(PDF_MAGIC)


def test_style_defaults_and_from_meta() -> None:
    default = LegLabelStyle.from_meta(None)
    assert default.font_size_pt == 8.0
    assert default.backdrop == "LIGHT"
    assert default.show_leg_table is True

    parsed = LegLabelStyle.from_meta(
        {
            "font_size_pt": 99,
            "color": "#00ff00",
            "stroke_color": "nope",
            "stroke_width_px": -1,
            "backdrop": "DARK",
            "show_leg_table": False,
        }
    )
    assert parsed.font_size_pt == 24.0
    assert parsed.color == (0, 255, 0)
    assert parsed.stroke_color == (255, 255, 255)
    assert parsed.stroke_width_px == 0.0
    assert parsed.backdrop == "DARK"
    assert parsed.show_leg_table is False


def _close_pair_snapshot(
    start_xy: tuple[float, float] = (0.50, 0.50),
    first_xy: tuple[float, float] = (0.50, 0.50),
) -> CourseSnapshot:
    """Start and first control a few millimetres apart, or exactly on top."""

    return CourseSnapshot(
        event_id=1,
        name="近邻图片赛",
        course_revision=3,
        controls=(
            ControlPoint(
                seq=1,
                lng=116.3002,
                lat=40.0001,
                code="A7",
                marker=ImageMarkerPoint(*first_xy),
            ),
            ControlPoint(
                seq=2,
                lng=116.3080,
                lat=40.0040,
                code="3K",
                marker=ImageMarkerPoint(0.80, 0.20),
            ),
        ),
        start=(116.3000, 40.0000),
        finish=(116.3100, 40.0050),
        total_distance_m=420.0,
        map_mode="IMAGE",
        start_marker=ImageMarkerPoint(*start_xy),
        finish_marker=ImageMarkerPoint(0.90, 0.10),
    )


def _place_labels(
    snapshot: CourseSnapshot,
    layout: ImagePageLayout,
    *,
    staff: bool = False,
    style: LegLabelStyle | None = None,
    clip_to_circles: bool = True,
):
    return render_map._place_image_leg_labels(
        render_map.route_legs(snapshot),
        render_map._image_vertices(snapshot, layout, 72),
        layout=layout,
        style=style or LegLabelStyle(),
        staff=staff,
        dpi=72,
        occupied=[],
        clip_to_circles=clip_to_circles,
    )


@pytest.mark.parametrize("first_xy", [(0.51, 0.50), (0.50, 0.50)])
def test_near_or_coincident_centres_keep_every_leg_label(
    first_xy: tuple[float, float]
) -> None:
    snapshot = _close_pair_snapshot((0.50, 0.50), first_xy)
    layout = plan_image_layout((400, 400), dpi=72)
    vertices = render_map._image_vertices(snapshot, layout, 72)
    legs = render_map.route_legs(snapshot)
    assert len(legs) == len(vertices) - 1 == 3

    for staff in (False, True):
        labels = _place_labels(snapshot, layout, staff=staff)
        # Every leg keeps its distance, even where the circles overlap.
        assert len(labels) == len(legs)
        expected = [
            render_map._format_image_leg_distance(
                leg.distance_m, vertices[index], vertices[index + 1], layout, staff=staff
            )
            for index, leg in enumerate(legs)
        ]
        assert [label.text for label in labels] == expected
        for label in labels:
            assert render_map.box_within(layout.bounds, label.box)


def test_finished_map_labels_ignore_the_system_circle_radii() -> None:
    snapshot = _close_pair_snapshot((0.50, 0.50), (0.55, 0.50))
    layout = plan_image_layout((400, 400), dpi=72)
    vertices = render_map._image_vertices(snapshot, layout, 72)
    offset = render_map._mm_to_px(render_map.LEG_LABEL_OFFSET_MM, 72)
    middle_x = (vertices[0].x + vertices[1].x) / 2.0
    middle_y = (vertices[0].y + vertices[1].y) / 2.0

    # FINISHED_MAP keeps the picture as drawn: the label sits beside the raw
    # centre-to-centre line, measured from its midpoint.
    finished = _place_labels(snapshot, layout, clip_to_circles=False)[0]
    assert finished.xy[0] == pytest.approx(middle_x)
    assert finished.xy[1] == pytest.approx(middle_y + offset)

    # BASE_MAP draws its own circles, so the visible leg starts on the edges and
    # the label midpoint moves by half the radius difference.
    clipped = _place_labels(snapshot, layout, clip_to_circles=True)[0]
    shift = (vertices[0].radius_px - vertices[1].radius_px) / 2.0
    assert shift > 0.5
    assert clipped.xy[0] == pytest.approx(middle_x + shift)
    assert clipped.xy[1] == pytest.approx(middle_y + offset)


def test_coincident_centres_fall_back_to_a_fixed_vertical_offset() -> None:
    snapshot = _close_pair_snapshot()
    layout = plan_image_layout((400, 400), dpi=72)
    vertices = render_map._image_vertices(snapshot, layout, 72)
    offset = render_map._mm_to_px(render_map.LEG_LABEL_OFFSET_MM, 72)

    label = _place_labels(snapshot, layout)[0]
    assert label.xy[0] == pytest.approx(vertices[0].x)
    assert label.xy[1] == pytest.approx(vertices[0].y - offset)
    assert render_map.box_within(layout.bounds, label.box)


@pytest.mark.parametrize("staff", [False, True])
def test_leg_labels_are_drawn_even_with_the_leg_table_off(staff: bool) -> None:
    snapshot = _close_pair_snapshot((0.50, 0.50), (0.504, 0.50))
    style = LegLabelStyle(show_leg_table=False)
    picture = Image.new("RGB", (400, 400), PICTURE_RGB)
    layout = plan_image_layout(picture.size, dpi=72)
    page = compose_image_map(
        snapshot,
        layout,
        picture,
        render_mode="FINISHED_MAP",
        staff=staff,
        style=style,
        dpi=72,
    )

    labels = _place_labels(
        snapshot, layout, staff=staff, style=style, clip_to_circles=False
    )
    assert len(labels) == 3
    for label in labels:
        pixel = page.getpixel((int(round(label.xy[0])), int(round(label.xy[1]))))
        assert pixel != PICTURE_RGB, label.text
        assert math.isfinite(label.xy[0]) and math.isfinite(label.xy[1])
