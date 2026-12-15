"""Artifact revision, atomic registration, publish/unpublish and download (M2-2).

Focus of this module:

- a render is registered only for the ``course_revision`` it snapshotted, so a
  concurrent course edit turns the losing render into ``409`` plus orphan cleanup;
- a partial render never registers anything;
- publish requires the complete three-artifact set at the current revision,
  generates the join code/QR, and retries idempotently;
- unpublish only reverts published events that still have no runners.

Basemap acquisition is replaced by a synthetic in-memory image so these tests
need neither network access nor an AMap key; the AMap client's pacing/backoff is
covered separately with a mocked transport.
"""

from __future__ import annotations

import hashlib
import io
import itertools
import threading
import time
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from PIL import Image, ImageDraw
from sqlalchemy import Engine, update
from sqlalchemy.orm import Session

from app.api import admin_artifacts
from app.config import Settings
from app.db import create_session_factory
from app.models import Event, Run
from app.services import render_geo_map, render_map
from app.services.amap_client import (
    AmapError,
    AmapKeyMissingError,
    AmapStaticMapClient,
    QpsRateLimiter,
    StaticMapImage,
    shared_rate_limiter,
)
from app.services.qr import (
    JOIN_CODE_ALPHABET,
    generate_join_code,
    join_url,
    normalize_join_code,
    render_join_qr_png,
)
from app.services.render_map import ControlPoint, CourseSnapshot
from app.services.storage import LocalDiskStorage

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
PDF_MAGIC = b"%PDF-"
EXPECTED_ARTIFACTS = {
    "map_player.png",
    "map_player.pdf",
    "map_staff.png",
    "map_staff.pdf",
    "cards.pdf",
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _admin_headers(client) -> dict[str, str]:
    login = client.post("/api/v1/admin/login", json={"password": "test-admin-password"})
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['token']}"}


def _create_event(
    client,
    headers: dict[str, str],
    *,
    name: str = "Artifact Meet",
    controls: int = 2,
) -> int:
    created = client.post(
        "/api/v1/admin/events",
        headers=headers,
        json={"name": name, "admin_pin": "2468"},
    )
    assert created.status_code == 201
    event_id = created.json()["id"]
    payload = {
        "start": {"lng": 116.300, "lat": 39.9990},
        "controls": [
            {"lng": 116.310 + 0.0008 * index, "lat": 40.0000 + 0.0006 * index, "code": code}
            for index, code in enumerate(("A7", "3K", "T4")[:controls], start=1)
        ],
        "finish": {"lng": 116.316, "lat": 40.0030},
    }
    course = client.put(
        f"/api/v1/admin/events/{event_id}/course", headers=headers, json=payload
    )
    assert course.status_code == 200
    return event_id


def _reload(session: Session, event_id: int) -> Event:
    """Drop the current read snapshot so assertions see writes from the API."""
    session.rollback()
    session.expire_all()
    event = session.get(Event, event_id)
    assert event is not None
    return event


def _basemap_image(size: int = 256) -> StaticMapImage:
    """Synthetic grey "map" so composition runs without the AMap service."""
    image = Image.new("RGB", (size, size), (236, 239, 233))
    draw = ImageDraw.Draw(image)
    step = max(16, size // 8)
    for offset in range(step, size, step):
        draw.line([(offset, 0), (offset, size)], fill=(214, 219, 212), width=1)
        draw.line([(0, offset), (size, offset)], fill=(214, 219, 212), width=1)
    return StaticMapImage(image=image, zoom=16, scale=2, wm_zoom=18)


def _install_renderer(monkeypatch: pytest.MonkeyPatch, *, dpi: int = 72, on_render=None) -> None:
    """Replace the render seam with the real compositor fed by a synthetic basemap."""

    def fake_render(snapshot: CourseSnapshot, settings: Settings):
        if on_render is not None:
            on_render(snapshot)
        return render_map.render_artifact_package(
            snapshot, settings, dpi=dpi, basemap=_basemap_image()
        )

    monkeypatch.setattr(admin_artifacts, "_render_package", fake_render)


def _artifact_files(storage: LocalDiskStorage) -> list[Path]:
    base = storage.root_dir / "artifacts"
    if not base.exists():
        return []
    return sorted(path for path in base.rglob("*") if path.is_file())


def _bump_course_revision(db_engine: Engine, event_id: int) -> None:
    """Simulate another editor bumping course_revision during the render."""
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


def _snapshot(*, controls: int = 2, event_id: int = 1) -> CourseSnapshot:
    return CourseSnapshot(
        event_id=event_id,
        name="并发测试赛",
        course_revision=2,
        controls=tuple(
            ControlPoint(
                seq=index + 1,
                lng=116.3100 + 0.0012 * index,
                lat=40.0000 + 0.0009 * index,
                code=code,
            )
            for index, code in enumerate(("A7", "3K", "T4")[:controls])
        ),
        start=(116.3085, 39.9990),
        finish=(116.3145, 40.0035),
        total_distance_m=420.0,
    )


def _publish_with_concurrent_call(
    client,
    headers: dict[str, str],
    event_id: int,
    action,
    monkeypatch: pytest.MonkeyPatch,
    *,
    pause: float = 0.25,
):
    """Run ``action`` from inside the publish QR step to force an interleaving."""
    real_render = admin_artifacts.render_join_qr_png
    state: dict[str, object] = {}
    fired = threading.Event()

    def hook(payload: str) -> bytes:
        if not fired.is_set():
            fired.set()

            def run() -> None:
                state["result"] = action()

            worker = threading.Thread(target=run)
            state["thread"] = worker
            worker.start()
            time.sleep(pause)
        return real_render(payload)

    monkeypatch.setattr(admin_artifacts, "render_join_qr_png", hook)
    response = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    worker = state.get("thread")
    if isinstance(worker, threading.Thread):
        worker.join(timeout=15)
        assert not worker.is_alive(), "concurrent request did not finish"
    return response, state.get("result")


# ---------------------------------------------------------------------------
# Render / registration
# ---------------------------------------------------------------------------


def test_render_registers_complete_set_and_serves_downloads(
    client,
    db_session: Session,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)

    response = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["event_id"] == event_id
    assert body["course_revision"] == 2
    assert body["artifact_revision"] == 2
    assert set(body["artifacts"]) == EXPECTED_ARTIFACTS
    for name, descriptor in body["artifacts"].items():
        assert descriptor["status"] == "READY"
        assert descriptor["revision"] == 2
        assert descriptor["download_url"] == f"/api/v1/admin/events/{event_id}/artifacts/{name}"
        assert descriptor["size_bytes"] and descriptor["size_bytes"] > 0
        assert descriptor["sha256"]
    meta = body["basemap_meta"]
    assert meta["zoom"] <= 16
    assert meta["scale"] == 2
    assert meta["scale_denominator"] > 0
    assert len(meta["bbox_gcj02"]) == 4
    assert meta["dpi"] == 72  # the test renderer runs at a reduced dpi

    stored = _reload(db_session, event_id)
    assert stored.artifact_revision == 2
    assert set(stored.artifacts_meta or {}) == EXPECTED_ARTIFACTS

    detail = client.get(f"/api/v1/admin/events/{event_id}", headers=headers).json()
    assert detail["artifact_revision"] == 2
    assert set(detail["artifacts"]) == EXPECTED_ARTIFACTS
    assert detail["artifacts"]["cards.pdf"]["revision"] == 2
    assert detail["basemap_meta"]["scale_denominator"] == meta["scale_denominator"]

    files = _artifact_files(storage)
    assert len(files) == len(EXPECTED_ARTIFACTS)
    assert all(f"/rev-2/" in path.as_posix() for path in files)

    png = client.get(f"/api/v1/admin/events/{event_id}/artifacts/map_player.png", headers=headers)
    assert png.status_code == 200
    assert png.headers["content-type"] == "image/png"
    assert png.content.startswith(PNG_MAGIC)

    pdf = client.get(f"/api/v1/admin/events/{event_id}/artifacts/cards.pdf", headers=headers)
    assert pdf.status_code == 200
    assert pdf.headers["content-type"] == "application/pdf"
    assert pdf.content.startswith(PDF_MAGIC)

    # The join QR only exists after publish.
    qr_before = client.get(f"/api/v1/admin/events/{event_id}/artifacts/join_qr.png", headers=headers)
    assert qr_before.status_code == 404
    assert qr_before.json()["code"] == "ARTIFACT_NOT_FOUND"

    # Re-rendering the same revision replaces the registered set without losing files.
    again = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert again.status_code == 200
    assert again.json()["artifact_revision"] == 2
    assert client.get(
        f"/api/v1/admin/events/{event_id}/artifacts/map_staff.pdf", headers=headers
    ).status_code == 200


def test_render_requires_draft_admin_and_a_placed_course(
    client,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)

    assert client.post("/api/v1/admin/events/1/render").status_code == 401

    empty = client.post(
        "/api/v1/admin/events", headers=headers, json={"name": "No course", "admin_pin": "2468"}
    )
    empty_id = empty.json()["id"]
    missing = client.post(f"/api/v1/admin/events/{empty_id}/render", headers=headers)
    assert missing.status_code == 409
    assert missing.json()["code"] == "COURSE_EMPTY"

    event_id = _create_event(client, headers, name="Locked Meet")
    event = _reload(db_session, event_id)
    event.status = "PUBLISHED"
    db_session.commit()
    published = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert published.status_code == 409
    assert published.json()["code"] == "EVENT_NOT_DRAFT"

    event = _reload(db_session, event_id)
    event.status = "ENDED"
    db_session.commit()
    ended = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert ended.status_code == 410
    assert ended.json()["code"] == "EVENT_ENDED"


def test_stale_render_is_rejected_and_leaves_no_registration_or_files(
    client,
    db_session: Session,
    db_engine: Engine,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="Race Meet")

    def bump_while_rendering(snapshot: CourseSnapshot) -> None:
        assert snapshot.course_revision == 2
        _bump_course_revision(db_engine, event_id)

    _install_renderer(monkeypatch, on_render=bump_while_rendering)

    response = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "ARTIFACT_REVISION_CONFLICT"
    assert body["details"] == {"rendered_revision": 2, "current_revision": 3}

    stored = _reload(db_session, event_id)
    assert stored.course_revision == 3
    assert stored.artifact_revision is None
    assert not stored.artifacts_meta
    # The losing render's files are removed instead of lingering unreferenced.
    assert _artifact_files(storage) == []

    # Publishing can still not happen until the new revision is rendered.
    outdated = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert outdated.status_code == 409
    assert outdated.json()["code"] == "ARTIFACTS_OUTDATED"


def test_incomplete_render_output_is_rejected_before_writing(
    client,
    db_session: Session,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="Broken Meet")

    def broken_render(snapshot: CourseSnapshot, settings: Settings):
        assert settings is not None
        return render_map.ArtifactPackage(
            files={"map_player.png": b"png-bytes", "zzz_unknown.bin": b"nope"},
            basemap_meta={},
        )

    monkeypatch.setattr(admin_artifacts, "_render_package", broken_render)

    response = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert response.status_code == 500
    body = response.json()
    assert body["code"] == "RENDER_OUTPUT_INVALID"
    assert body["details"]["missing"] == [
        "cards.pdf",
        "map_player.pdf",
        "map_staff.pdf",
        "map_staff.png",
    ]
    assert body["details"]["unexpected"] == ["zzz_unknown.bin"]

    stored = _reload(db_session, event_id)
    assert stored.artifact_revision is None
    # Nothing is written or registered when the set is not exactly three artifacts.
    assert _artifact_files(storage) == []


def test_registration_failure_rolls_back_and_removes_written_files(
    client,
    db_session: Session,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="Rollback Meet")

    def explode(*_args, **_kwargs):
        raise RuntimeError("registration exploded")

    monkeypatch.setattr(admin_artifacts, "_register_artifacts", explode)

    with pytest.raises(RuntimeError):
        client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)

    assert _reload(db_session, event_id).artifact_revision is None
    assert _artifact_files(storage) == []


def test_render_reports_basemap_outage_as_503_without_registering(
    client,
    db_session: Session,
    storage: LocalDiskStorage,
) -> None:
    # The test settings carry no AMap key, so the live client fails before any HTTP.
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="No Key Meet")

    response = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
    assert response.status_code == 503
    body = response.json()
    assert body["code"] == "BASEMAP_UNAVAILABLE"
    assert body["details"]["reason"] == "AMAP_KEY_MISSING"

    assert _reload(db_session, event_id).artifact_revision is None
    assert _artifact_files(storage) == []


# ---------------------------------------------------------------------------
# Publish / unpublish
# ---------------------------------------------------------------------------


def test_publish_requires_complete_current_artifacts_and_is_idempotent(
    client,
    db_session: Session,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="Publish Meet")

    not_rendered = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert not_rendered.status_code == 409
    assert not_rendered.json()["code"] == "ARTIFACTS_OUTDATED"

    assert client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers).status_code == 200

    # A file removed behind the database's back blocks publishing.
    stored = _reload(db_session, event_id)
    cards_path = (stored.artifacts_meta or {})["cards.pdf"]["path"]
    storage.delete(cards_path)
    incomplete = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert incomplete.status_code == 409
    assert incomplete.json()["code"] == "ARTIFACTS_INCOMPLETE"
    assert incomplete.json()["details"]["missing"] == ["cards.pdf"]

    assert client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers).status_code == 200
    published = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert published.status_code == 200, published.text
    body = published.json()
    assert body["status"] == "PUBLISHED"
    assert body["artifact_revision"] == 2
    assert len(body["join_code"]) == 6
    assert set(body["join_code"]) <= set(JOIN_CODE_ALPHABET)
    assert body["join_url"] == f"http://127.0.0.1:8000/join?code={body['join_code']}"
    assert body["join_qr_url"] == f"/api/v1/admin/events/{event_id}/artifacts/join_qr.png"
    assert body["published_at"] > 0

    retry = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert retry.status_code == 200
    assert retry.json()["join_code"] == body["join_code"]
    assert retry.json()["published_at"] == body["published_at"]

    qr = client.get(body["join_qr_url"], headers=headers)
    assert qr.status_code == 200
    assert qr.headers["content-type"] == "image/png"
    assert qr.content.startswith(PNG_MAGIC)

    stored = _reload(db_session, event_id)
    assert stored.status == "PUBLISHED"
    assert stored.join_code == body["join_code"]
    assert "join_qr.png" in (stored.artifacts_meta or {})


def test_retry_uses_published_url_across_hosts_without_rewriting_qr(
    client, db_session: Session, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    client.app.state.settings = replace(client.app.state.settings, public_base_url="")
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    path = f"/api/v1/admin/events/{event_id}"
    assert client.post(f"{path}/render", headers=headers).status_code == 200
    first = client.post(f"{path}/publish", headers={**headers, "host": "192.168.1.23:8000"})
    assert first.status_code == 200
    body = first.json()
    assert body["join_url"] == join_url("http://192.168.1.23:8000", body["join_code"])
    qr = _reload(db_session, event_id).artifacts_meta["join_qr.png"]
    assert qr["join_url"] == body["join_url"]
    detail = client.get(path, headers=headers).json()
    assert "join_url" not in detail["artifacts"]["join_qr.png"]

    def unexpected(*args, **kwargs):
        pytest.fail("a retry must reuse the stored URL and QR")

    monkeypatch.setattr(admin_artifacts, "_public_base_url", unexpected)
    monkeypatch.setattr(LocalDiskStorage, "put_bytes_atomic", unexpected)
    retry = client.post(f"{path}/publish", headers={**headers, "host": "192.168.1.24:9000"})
    assert retry.status_code == 200
    assert retry.json() == body
    assert client.get(body["join_qr_url"], headers=headers).content == render_join_qr_png(
        body["join_url"]
    )


@pytest.mark.parametrize("legacy_base", [
    "http://127.0.0.1:8000", "http://race-pc:9000", "", "https://old.example.org",
])
def test_legacy_publish_retry_verifies_original_qr(
    client, db_session: Session, storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch, legacy_base: str,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers)
    path = f"/api/v1/admin/events/{event_id}"
    assert client.post(f"{path}/render", headers=headers).status_code == 200
    first = client.post(f"{path}/publish", headers=headers)
    assert first.status_code == 200
    body = first.json()
    original = join_url(legacy_base, body["join_code"])
    png = render_join_qr_png(original)
    event = _reload(db_session, event_id)
    meta = dict(event.artifacts_meta)
    qr = dict(meta["join_qr.png"])
    del qr["join_url"]
    storage.put_bytes_atomic(qr["path"], png, overwrite=True)
    qr.update(sha256=hashlib.sha256(png).hexdigest(), size_bytes=len(png))
    event.artifacts_meta = {**meta, "join_qr.png": qr}
    db_session.commit()

    retry = client.post(f"{path}/publish", headers={**headers, "host": "race-pc:9000"})
    if legacy_base == "https://old.example.org":
        assert retry.status_code == 409
        assert retry.json()["code"] == "PUBLISHED_JOIN_URL_UNVERIFIED"
    else:
        assert retry.status_code == 200
        assert retry.json() == {**body, "join_url": original}
    assert client.get(body["join_qr_url"], headers=headers).content == png
    assert _reload(db_session, event_id).artifacts_meta["join_qr.png"] == qr


def test_publish_cannot_register_a_stale_batch_onto_a_newer_revision(
    client,
    db_session: Session,
    storage: LocalDiskStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="Stale Publish")
    assert client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers).status_code == 200

    def edit_and_rerender():
        patched = client.patch(
            f"/api/v1/admin/events/{event_id}",
            headers=headers,
            json={"name": "Edited While Publishing"},
        )
        rendered = client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers)
        return patched, rendered

    published, concurrent = _publish_with_concurrent_call(
        client, headers, event_id, edit_and_rerender, monkeypatch
    )
    assert published.status_code == 200, published.text
    assert concurrent is not None
    patched, rendered = concurrent
    # The concurrent edit is blocked until the publish commits, then rejected.
    assert patched.status_code == 409
    assert patched.json()["code"] == "EVENT_NOT_DRAFT"
    assert rendered.status_code == 409

    stored = _reload(db_session, event_id)
    assert stored.status == "PUBLISHED"
    assert stored.course_revision == stored.artifact_revision == 2
    assert (stored.artifacts_meta or {})["cards.pdf"]["revision"] == 2
    assert len(_artifact_files(storage)) == 6  # five artifacts plus the join QR


def test_concurrent_republish_keeps_the_winner_qr_readable(
    client,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="Republish Race")
    assert client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers).status_code == 200
    first_publish = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert first_publish.status_code == 200
    join_code = first_publish.json()["join_code"]
    assert (
        client.post(f"/api/v1/admin/events/{event_id}/unpublish", headers=headers).status_code
        == 200
    )

    client.app.state.settings = replace(client.app.state.settings, public_base_url="")

    def second_publish():
        return client.post(
            f"/api/v1/admin/events/{event_id}/publish", headers={**headers, "host": "other:9000"}
        )

    winner, losing = _publish_with_concurrent_call(
        client, {**headers, "host": "race-pc:8000"}, event_id, second_publish, monkeypatch
    )
    assert winner.status_code == 200, winner.text
    assert losing is not None and losing.status_code == 200
    assert winner.json()["join_code"] == join_code
    assert winner.json()["join_url"] == join_url("http://race-pc:8000", join_code)
    assert winner.json()["join_url"] != first_publish.json()["join_url"]
    assert losing.json() == winner.json()
    assert _reload(db_session, event_id).status == "PUBLISHED"

    qr = client.get(f"/api/v1/admin/events/{event_id}/artifacts/join_qr.png", headers=headers)
    assert qr.status_code == 200, "the winner's QR must not be deleted by the loser"
    assert qr.content == render_join_qr_png(winner.json()["join_url"])


def test_unpublish_only_reverts_published_events_without_runners(
    client,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_renderer(monkeypatch)
    headers = _admin_headers(client)
    event_id = _create_event(client, headers, name="Revert Meet")

    draft = client.post(f"/api/v1/admin/events/{event_id}/unpublish", headers=headers)
    assert draft.status_code == 409
    assert draft.json()["code"] == "EVENT_NOT_PUBLISHED"

    assert client.post(f"/api/v1/admin/events/{event_id}/render", headers=headers).status_code == 200
    first = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert first.status_code == 200
    join_code = first.json()["join_code"]

    reverted = client.post(f"/api/v1/admin/events/{event_id}/unpublish", headers=headers)
    assert reverted.status_code == 200
    assert reverted.json() == {"event_id": event_id, "status": "DRAFT"}
    assert _reload(db_session, event_id).status == "DRAFT"

    # Re-publishing keeps the already generated code instead of burning a new one.
    republished = client.post(f"/api/v1/admin/events/{event_id}/publish", headers=headers)
    assert republished.status_code == 200
    assert republished.json()["join_code"] == join_code

    db_session.add(
        Run(
            event_id=event_id,
            player_name="Alice",
            bib="101",
            join_request_id="join-revert-1",
            device_id="dev-1",
            token_hash="th-1",
        )
    )
    db_session.commit()

    blocked = client.post(f"/api/v1/admin/events/{event_id}/unpublish", headers=headers)
    assert blocked.status_code == 409
    assert blocked.json()["code"] == "EVENT_HAS_RUNNERS"
    assert _reload(db_session, event_id).status == "PUBLISHED"


# ---------------------------------------------------------------------------
# Join code / QR helpers
# ---------------------------------------------------------------------------


def test_join_code_alphabet_and_qr_payload() -> None:
    codes = {generate_join_code() for _ in range(20)}
    for code in codes:
        assert len(code) == 6
        assert set(code) <= set(JOIN_CODE_ALPHABET)

    assert normalize_join_code(" a7x3k4 ") == "A7X3K4"
    for invalid in ("A7X3K", "A7X3K40", "A7X3K!", ""):
        with pytest.raises(ValueError):
            normalize_join_code(invalid)

    assert join_url("https://example.com/", "a7x3k4") == "https://example.com/join?code=A7X3K4"
    assert join_url("", "A7X3K4") == "/join?code=A7X3K4"

    png = render_join_qr_png(join_url("", "A7X3K4"))
    assert png.startswith(PNG_MAGIC)
    with pytest.raises(ValueError):
        render_join_qr_png("")


# ---------------------------------------------------------------------------
# AMap client pacing and backoff (mocked transport, no network)
# ---------------------------------------------------------------------------


class _FakeTime:
    def __init__(self) -> None:
        self.now = 1_000.0
        self.sleeps: list[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def _png_bytes(size: int = 32) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (size, size), (180, 190, 200)).save(out, format="PNG")
    return out.getvalue()


def test_qps_limiter_spaces_requests() -> None:
    fake = _FakeTime()
    limiter = QpsRateLimiter(3.0, clock=fake.clock, sleep=fake.sleep)

    assert limiter.acquire() == 0.0
    assert limiter.acquire() == pytest.approx(1 / 3, abs=1e-6)
    assert limiter.acquire() == pytest.approx(1 / 3, abs=1e-6)
    assert fake.sleeps == pytest.approx([1 / 3, 1 / 3])


def test_amap_client_backs_off_on_qps_rejection_then_succeeds() -> None:
    fake = _FakeTime()
    calls = itertools.count()

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["scale"] == "2"
        assert request.url.params["size"] == "1024*1024"
        if next(calls) == 0:
            return httpx.Response(
                200,
                json={"status": "0", "info": "CUQPS_HAS_EXCEEDED_THE_LIMIT", "infocode": "10004"},
            )
        return httpx.Response(200, content=_png_bytes(), headers={"content-type": "image/png"})

    transport = httpx.MockTransport(handler)
    with httpx.Client(transport=transport) as http_client:
        amap = AmapStaticMapClient(
            "test-key",
            client=http_client,
            clock=fake.clock,
            sleep=fake.sleep,
            limiter=QpsRateLimiter(3.0, clock=fake.clock, sleep=fake.sleep),
        )
        result = amap.fetch(116.3, 40.0, zoom=16, scale=2)

    assert result.width_px == result.height_px == 32
    assert result.wm_zoom == 18
    assert fake.sleeps and fake.sleeps[0] == pytest.approx(0.5)


def test_renders_share_one_rate_limiter_for_the_same_key(
    test_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = _FakeTime()
    key = "shared-qps-key"
    shared_rate_limiter(key, qps=3.0, clock=fake.clock, sleep=fake.sleep)

    starts: list[float] = []
    png = _png_bytes(2048)

    def handler(_request: httpx.Request) -> httpx.Response:
        starts.append(fake.now)
        return httpx.Response(200, content=png, headers={"content-type": "image/png"})

    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:

        def factory(amap_key: str) -> AmapStaticMapClient:
            assert amap_key == key
            return AmapStaticMapClient(
                amap_key, client=http_client, clock=fake.clock, sleep=fake.sleep
            )

        monkeypatch.setattr(render_geo_map, "AmapStaticMapClient", factory)
        settings = replace(test_settings, amap_web_service_key=key)
        snapshot = _snapshot()
        for _ in range(4):
            render_map.render_artifact_package(
                snapshot, settings, dpi=36, map_size_mm=60.0
            )

    assert len(starts) == 4
    for earlier, later in zip(starts, starts[1:]):
        assert later - earlier == pytest.approx(1 / 3, abs=1e-9)
    # Each render starts a new client, so sharing must come from the registry.
    assert len([wait for wait in fake.sleeps if abs(wait - 1 / 3) < 1e-9]) == 3


def test_small_basemap_grid_replans_to_a_lower_zoom(
    test_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    zooms: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        zooms.append(int(request.url.params["zoom"]))
        size = 256 if len(zooms) == 1 else 2048
        return httpx.Response(
            200, content=_png_bytes(size), headers={"content-type": "image/png"}
        )

    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:

        def factory(amap_key: str) -> AmapStaticMapClient:
            return AmapStaticMapClient(
                amap_key,
                client=http_client,
                limiter=QpsRateLimiter(1000.0),
            )

        monkeypatch.setattr(render_geo_map, "AmapStaticMapClient", factory)
        snapshot = _snapshot()
        package = render_map.render_artifact_package(
            snapshot,
            replace(test_settings, amap_web_service_key="replan-key"),
            dpi=36,
            map_size_mm=60.0,
        )

    # The first tile was too small to contain the bbox, so the plan dropped a zoom.
    assert len(zooms) == 2
    assert zooms[1] < zooms[0]
    assert package.basemap_meta["width_px"] == package.basemap_meta["height_px"] == 2048


def test_amap_client_reports_key_errors_and_rejections() -> None:
    with pytest.raises(AmapKeyMissingError):
        AmapStaticMapClient("").fetch(116.3, 40.0, zoom=15)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, json={"status": "0", "info": "INVALID_USER_KEY", "infocode": "10001"}
        )

    with httpx.Client(transport=httpx.MockTransport(handler)) as http_client:
        amap = AmapStaticMapClient("bad-key", client=http_client)
        with pytest.raises(AmapError) as excinfo:
            amap.fetch(116.3, 40.0, zoom=15)
    assert excinfo.value.code == "AMAP_REJECTED"


# ---------------------------------------------------------------------------
# Composition (shared basemap, player vs staff)
# ---------------------------------------------------------------------------


def test_single_basemap_composes_player_and_staff_pages(test_settings: Settings) -> None:
    snapshot = CourseSnapshot(
        event_id=7,
        name="校园百米定向",
        course_revision=2,
        controls=(
            ControlPoint(seq=1, lng=116.3100, lat=40.0000, code="A7"),
            ControlPoint(seq=2, lng=116.3120, lat=40.0010, code="3K"),
            ControlPoint(seq=3, lng=116.3140, lat=40.0020, code="T4"),
        ),
        start=(116.3000, 39.9990),
        finish=(116.3160, 40.0030),
        total_distance_m=1234.5,
    )
    package = render_map.render_artifact_package(
        snapshot, test_settings, dpi=72, basemap=_basemap_image()
    )

    assert set(package.files) == EXPECTED_ARTIFACTS
    assert package.files["map_player.png"].startswith(PNG_MAGIC)
    assert package.files["map_staff.png"].startswith(PNG_MAGIC)
    assert package.files["map_player.pdf"].startswith(PDF_MAGIC)
    assert package.files["map_staff.pdf"].startswith(PDF_MAGIC)
    assert package.files["cards.pdf"].startswith(PDF_MAGIC)
    # Staff page adds codes and the point table on top of the player page.
    assert package.files["map_player.png"] != package.files["map_staff.png"]

    for name in ("map_player.png", "map_staff.png"):
        image = Image.open(io.BytesIO(package.files[name]))
        assert image.size == (round(210 / 25.4 * 72), round(297 / 25.4 * 72))

    meta = package.basemap_meta
    assert meta["width_px"] == meta["height_px"] == 256
    assert meta["scale"] == 2
    assert meta["scale_denominator"] > 0
    assert len(meta["bbox_gcj02"]) == 4

    plan = render_map.plan_basemap(snapshot, dpi=72)
    assert plan.bbox.side_m >= 150.0
    assert 1 <= plan.zoom <= 16
