"""Shared flow helpers for the M5-1 heavy suite (real HTTP against a live uvicorn server)."""

from __future__ import annotations

import io
import time
from collections.abc import Callable
from typing import Any

import httpx
from PIL import Image, ImageDraw, ImageFont

from app.domain.geo import gcj02_to_wgs84

API = "/api/v1"
ADMIN_PASSWORD = "heavy-admin-password"
EVENT_PIN = "2468"

START_SNAPSHOT: dict[str, Any] = {
    "started_at_device": 1_700_000_000_000,
    "started_boot_id": "boot-1",
    "started_elapsed_ms": 1_000,
}
FINISH_SNAPSHOT: dict[str, Any] = {
    "finished_at_device": 1_700_000_060_000,
    "finished_boot_id": "boot-1",
    "finished_elapsed_ms": 61_000,
}

COURSE_START = (116.3000, 39.9990)
COURSE_CONTROLS = [
    (116.3100, 40.0000, "A7"),
    (116.3120, 40.0010, "3K"),
    (116.3140, 40.0020, "T4"),
]
COURSE_FINISH = (116.3160, 40.0030)

ARTIFACT_NAMES = {
    "map_player.png",
    "map_player.pdf",
    "map_staff.png",
    "map_staff.pdf",
    "cards.pdf",
}
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
PDF_MAGIC = b"%PDF-"


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def admin_login(http: httpx.Client) -> dict[str, str]:
    response = http.post(f"{API}/admin/login", json={"password": ADMIN_PASSWORD})
    assert response.status_code == 200, response.text
    return bearer(response.json()["token"])


def create_event(
    http: httpx.Client,
    admin: dict[str, str],
    *,
    name: str = "M5 重型测试赛",
    max_runners: int = 50,
    gps_radius_m: int = 25,
    controls: int = 3,
) -> int:
    created = http.post(
        f"{API}/admin/events",
        headers=admin,
        json={
            "name": name,
            "admin_pin": EVENT_PIN,
            "max_runners": max_runners,
            "gps_radius_m": gps_radius_m,
        },
    )
    assert created.status_code == 201, created.text
    event_id = created.json()["id"]
    course = http.put(
        f"{API}/admin/events/{event_id}/course",
        headers=admin,
        json={
            "start": {"lng": COURSE_START[0], "lat": COURSE_START[1]},
            "controls": [
                {"lng": lng, "lat": lat, "code": code}
                for lng, lat, code in COURSE_CONTROLS[:controls]
            ],
            "finish": {"lng": COURSE_FINISH[0], "lat": COURSE_FINISH[1]},
        },
    )
    assert course.status_code == 200, course.text
    return event_id


def render_and_publish(
    http: httpx.Client,
    admin: dict[str, str],
    event_id: int,
    monkeypatch: Any,
) -> str:
    """Render with the synthetic basemap seam and publish; return the join code."""
    install_synthetic_render(monkeypatch)
    render = http.post(f"{API}/admin/events/{event_id}/render", headers=admin)
    assert render.status_code == 200, render.text
    publish = http.post(f"{API}/admin/events/{event_id}/publish", headers=admin)
    assert publish.status_code == 200, publish.text
    return publish.json()["join_code"]


def event_admin_headers(http: httpx.Client, event_id: int, *, pin: str = EVENT_PIN) -> dict[str, str]:
    session = http.post(f"{API}/events/{event_id}/admin-session", json={"pin": pin})
    assert session.status_code == 200, session.text
    return bearer(session.json()["admin_token"])


def join_run(
    http: httpx.Client,
    event_id: int,
    *,
    bib: str,
    device: str | None = None,
    name: str | None = None,
    join_request_id: str | None = None,
) -> tuple[int, str]:
    response = http.post(
        f"{API}/events/{event_id}/runs",
        json={
            "player_name": name or f"Runner {bib}",
            "bib": bib,
            "device_id": device or f"device-{bib}",
            "join_request_id": join_request_id or f"join-{bib}",
        },
    )
    assert response.status_code == 201, response.text
    body = response.json()
    return body["run_id"], body["run_token"]


def start_run(http: httpx.Client, run_id: int, token: str) -> httpx.Response:
    return http.post(f"{API}/runs/{run_id}/start", headers=bearer(token), json=START_SNAPSHOT)


def finish_payload(
    attempt_ids: list[str],
    *,
    finish_type: str = "FINISHED",
    start: dict[str, Any] | None = None,
    finish: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "type": finish_type,
        **START_SNAPSHOT,
        **FINISH_SNAPSHOT,
        **(start or {}),
        **(finish or {}),
        "expected_attempt_ids": attempt_ids,
    }


def finish_intent(
    http: httpx.Client,
    run_id: int,
    token: str,
    attempt_ids: list[str],
    **kwargs: Any,
) -> httpx.Response:
    return http.post(
        f"{API}/runs/{run_id}/finish-intent",
        headers=bearer(token),
        json=finish_payload(attempt_ids, **kwargs),
    )


def passing_fix(seq: int) -> tuple[float, float]:
    """WGS-84 fix that the server's GCJ-02 conversion lands on control ``seq``."""
    lng, lat, _code = COURSE_CONTROLS[seq - 1]
    return gcj02_to_wgs84(lng, lat)


def upload_attempt(
    http: httpx.Client,
    run_id: int,
    token: str,
    client_attempt_id: str,
    *,
    seq: int,
    attempt_seq: int | None = None,
    captured_elapsed_ms: int = 5_000,
    lng: float | None = None,
    lat: float | None = None,
    content: bytes | None = None,
) -> httpx.Response:
    data: dict[str, str] = {
        "seq": str(seq),
        "attempt_seq": str(attempt_seq if attempt_seq is not None else seq),
        "captured_at_device": "1700000005000",
        "captured_boot_id": "boot-1",
        "captured_elapsed_ms": str(captured_elapsed_ms),
    }
    if lng is not None and lat is not None:
        data.update(
            {
                "lng": str(lng),
                "lat": str(lat),
                "accuracy": "5.0",
                "gps_fix_age_ms": "100",
                "gps_provider": "gps",
            }
        )
    return http.put(
        f"{API}/runs/{run_id}/attempts/{client_attempt_id}",
        headers=bearer(token),
        data=data,
        files={"photo": ("p.jpg", content or photo_bytes(client_attempt_id), "image/jpeg")},
    )


def photo_bytes(tag: str) -> bytes:
    """Unique JPEG-sniffable payload; GPS-passing uploads never decode it."""
    return b"\xff\xd8\xff\xe0" + f"photo-{tag}".encode("utf-8") + b"\xff\xd9"


def code_card_png(text: str) -> bytes:
    """Clean high-contrast point-card image for real RapidOCR inference."""
    image = Image.new("RGB", (480, 320), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=170)
    left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    draw.text(
        ((480 - (right - left)) / 2 - left, (320 - (bottom - top)) / 2 - top),
        text,
        font=font,
        fill="black",
    )
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def install_synthetic_render(monkeypatch: Any) -> None:
    """Feed the real compositor a synthetic basemap (no AMap key / network needed)."""
    from app.api import admin_artifacts
    from app.services.amap_client import StaticMapImage
    from app.services.render_map import CourseSnapshot, render_artifact_package

    def fake_render(snapshot: CourseSnapshot, settings: Any):
        image = Image.new("RGB", (256, 256), (236, 239, 233))
        draw = ImageDraw.Draw(image)
        for offset in range(32, 256, 32):
            draw.line([(offset, 0), (offset, 256)], fill=(214, 219, 212), width=1)
            draw.line([(0, offset), (256, offset)], fill=(214, 219, 212), width=1)
        basemap = StaticMapImage(image=image, zoom=16, scale=2, wm_zoom=18)
        return render_artifact_package(snapshot, settings, dpi=72, basemap=basemap)

    monkeypatch.setattr(admin_artifacts, "_render_package", fake_render)


def get_result(http: httpx.Client, run_id: int, token: str) -> dict[str, Any]:
    response = http.get(f"{API}/runs/{run_id}/result", headers=bearer(token))
    assert response.status_code == 200, response.text
    return response.json()


def poll_result(
    http: httpx.Client,
    run_id: int,
    token: str,
    predicate: Callable[[dict[str, Any]], bool],
    *,
    timeout: float = 90.0,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    body: dict[str, Any] = {}
    while time.monotonic() < deadline:
        body = get_result(http, run_id, token)
        if predicate(body):
            return body
        time.sleep(0.1)
    raise AssertionError(f"result did not reach expected state: {body}")
