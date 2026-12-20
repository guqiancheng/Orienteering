#!/usr/bin/env python
"""向显式隔离的数据库写入带【演示】标记的可重复演示数据（M5-2）。

安全约定：
- 必须显式传入 --data-dir 与 --database-url；SQLite 文件必须位于 --data-dir
  之内。--data-dir 与数据库文件沿路径逐级向上检查：只要自身或任一上级是
  检出仓库，或是检出仓库的 server/data（含主目录与各 worktree）即拒绝，
  避免污染真实数据。
- 只创建/删除名称以【演示】开头的赛事及其照片、产物文件；其余赛事与文件
  一律不读不写。
- 已存在演示赛事时默认直接跳过（幂等）；--reset 仅清除演示赛事后重建。
- 写入中途异常时回滚数据库，并清理本次运行已写出的文件，可直接重跑。

运行（在仓库根目录，使用 server 的 uv 环境）：
    uv run --project server python scripts/seed_demo.py \
        --data-dir <隔离目录>/data \
        --database-url sqlite:///<隔离目录>/data/app.db \
        --public-base-url http://<手机可达地址>:<端口>
"""

from __future__ import annotations

import argparse
import io
import math
import os
import random
import sys
import uuid
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "server"))

from PIL import Image, ImageDraw, ImageFont  # noqa: E402
from sqlalchemy import select  # noqa: E402
from sqlalchemy.engine.url import make_url  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app.api.admin_events import _hash_admin_pin  # noqa: E402
from app.api.player import derive_run_token, token_digest  # noqa: E402
from app.config import BUNDLED_FONT_BOLD_PATH, load_settings  # noqa: E402
from app.db import Base, create_db_engine, create_session_factory, utc_now_ms  # noqa: E402
from app.domain.codes import generate_codes  # noqa: E402
from app.domain.geo import (  # noqa: E402
    distance_wgs84_to_gcj02_m,
    gcj02_to_wgs84,
    haversine_m,
    route_distance_m,
)
from app.domain.render_math import scale_denominator  # noqa: E402
from app.domain.scoring import Attempt as ScoringAttempt  # noqa: E402
from app.domain.scoring import ClockPoint, score_run  # noqa: E402
from app.models import Checkpoint, Event, PunchAttempt, Run  # noqa: E402
from app.services.qr import generate_join_code, join_url, render_join_qr_png  # noqa: E402
from app.services.render_cards import BUNDLED_TEXT_FONT_PATH, render_cards_pdf  # noqa: E402
from app.services.run_results import build_result_detail  # noqa: E402
from app.services.storage import (  # noqa: E402
    LocalDiskStorage,
    artifact_object_key,
    attempt_photo_object_key,
    join_qr_object_key,
)

DEMO_PREFIX = "【演示】"
DEFAULT_ADMIN_PIN = "246810"
DEFAULT_SEED = 20261212
#: 演示用虚拟校园中心（GCJ-02），仅用于合成数据，不代表真实场地。
DEMO_CENTER_GCJ02 = (116.316000, 39.992000)
PURPLE = "#A626A4"
MAP_CANVAS_PX = 2000
PRINT_MAP_AREA_PX = 2126  # 180 mm @ 300 dpi，与正式出图口径一致


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="写入可重复、隔离的演示赛事数据")
    parser.add_argument("--data-dir", required=True, help="隔离存储根目录（必填）")
    parser.add_argument("--database-url", required=True, help="隔离 SQLite URL（必填，须位于 data-dir 内）")
    parser.add_argument(
        "--public-base-url",
        default="http://127.0.0.1:8000",
        help="写入赛事二维码的服务器地址，默认 http://127.0.0.1:8000",
    )
    parser.add_argument("--admin-pin", default=DEFAULT_ADMIN_PIN, help="演示赛事 App 管理员 PIN，默认 246810")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED, help="随机种子，保证符号与赛事码可复现")
    parser.add_argument("--reset", action="store_true", help="仅删除已有【演示】赛事及其文件后重建")
    return parser.parse_args()


def _is_repo_checkout(path: Path) -> bool:
    """含 server/app/main.py 的目录视为检出仓库根（含主目录与其他 worktree）。"""
    return (path / "server" / "app" / "main.py").is_file()


def _is_repo_data_dir(path: Path) -> bool:
    """检出仓库的数据目录：目录名为 data 且同级 server 含 app/main.py。"""
    return path.name == "data" and (path.parent / "app" / "main.py").is_file()


def _path_chain(path: Path) -> list[Path]:
    """自身及全部上级目录，用于逐级防绕过检查。"""
    return [path, *path.parents]


def validate_isolation(data_dir: Path, database_url: str) -> None:
    default_dir = (REPO_ROOT / "server" / "data").resolve()
    if data_dir == default_dir:
        raise SystemExit("拒绝使用仓库默认 server/data，请显式指定独立隔离目录")
    # 逐级检查 --data-dir 自身及其所有上级，堵住“改传上级目录”的绕过路径。
    for candidate in _path_chain(data_dir):
        if _is_repo_data_dir(candidate):
            raise SystemExit(f"拒绝使用仓库数据目录 {candidate}，请指定任务隔离目录")
        if _is_repo_checkout(candidate):
            raise SystemExit(f"拒绝在检出仓库 {candidate} 内写入演示数据，请指定仓库外的隔离目录")
    url = make_url(database_url)
    if url.get_backend_name() != "sqlite":
        raise SystemExit("演示脚本仅支持 sqlite:/// 数据库 URL")
    if not url.database or url.database == ":memory:":
        raise SystemExit("演示脚本需要持久化 SQLite 文件，不接受内存库")
    db_path = Path(url.database).resolve()
    # 数据库文件单独设防：其自身及所有上级都不得是检出仓库的 server/data。
    for candidate in _path_chain(db_path):
        if _is_repo_data_dir(candidate):
            raise SystemExit(
                f"数据库文件 {db_path} 位于检出仓库数据目录 {candidate} 内，请改用隔离目录"
            )
    if not db_path.is_relative_to(data_dir):
        raise SystemExit(f"数据库文件必须位于 --data-dir 之内：{db_path} 不在 {data_dir}")


class RecordingStorage(LocalDiskStorage):
    """记录本次运行写出的对象键，失败回滚后可据此清理残留文件。"""

    def __init__(self, root_dir: Path) -> None:
        super().__init__(root_dir)
        self.written_keys: list[str] = []

    def put_bytes_atomic(
        self,
        object_key: str,
        data: bytes,
        *,
        overwrite: bool = True,
    ) -> tuple[str, str]:
        committed_key, sha256 = super().put_bytes_atomic(object_key, data, overwrite=overwrite)
        self.written_keys.append(committed_key)
        return committed_key, sha256


def cleanup_written(storage: LocalDiskStorage, keys: list[str]) -> int:
    """删除本次运行已写出的对象文件（失败回滚后调用），返回实际删除数。"""
    removed = 0
    for key in dict.fromkeys(keys):
        try:
            if storage.delete(key):
                removed += 1
        except OSError:
            continue
    return removed


def build_settings(data_dir: Path, database_url: str):
    os.environ["DATA_DIR"] = str(data_dir)
    os.environ["DATABASE_URL"] = database_url
    return load_settings(load_dotenv_file=False)


def offset_m(center: tuple[float, float], dx_m: float, dy_m: float) -> tuple[float, float]:
    lng, lat = center
    return (
        lng + dx_m / (111320.0 * math.cos(math.radians(lat))),
        lat + dy_m / 111320.0,
    )


def build_course(n: int, rng: random.Random) -> dict[str, Any]:
    start = offset_m(DEMO_CENTER_GCJ02, -120.0, -90.0)
    finish = offset_m(DEMO_CENTER_GCJ02, 120.0, -90.0)
    controls = []
    for i in range(n):
        angle = 2.0 * math.pi * i / n - math.pi / 2.0
        radius = rng.uniform(140.0, 240.0)
        controls.append(offset_m(DEMO_CENTER_GCJ02, radius * math.cos(angle), radius * math.sin(angle)))
    codes = generate_codes(n, rng)
    route = [start, *controls, finish]
    total = route_distance_m(route)
    return {"start": start, "finish": finish, "controls": controls, "codes": codes, "total_m": total}


def _font(path: Path, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(str(path), size)


def render_placeholder_map(event_name: str, course: dict[str, Any], *, staff: bool) -> bytes:
    """本地合成占位地图（不调用高德，无网络依赖），明显标注非真实底图。"""
    points = [course["start"], *course["controls"], course["finish"]]
    lngs = [p[0] for p in points]
    lats = [p[1] for p in points]
    min_lng, max_lng = min(lngs), max(lngs)
    min_lat, max_lat = min(lats), max(lats)
    side_m = max(
        haversine_m((min_lng, min_lat), (max_lng, min_lat)),
        haversine_m((min_lng, min_lat), (min_lng, max_lat)),
        150.0,
    )
    side_m *= 1.24
    center_lng = (min_lng + max_lng) / 2.0
    center_lat = (min_lat + max_lat) / 2.0
    half_lng = side_m / 2.0 / (111320.0 * math.cos(math.radians(center_lat)))
    half_lat = side_m / 2.0 / 111320.0
    box = (center_lng - half_lng, center_lat - half_lat, center_lng + half_lng, center_lat + half_lat)

    image = Image.new("RGB", (MAP_CANVAS_PX, MAP_CANVAS_PX + 300), "white")
    draw = ImageDraw.Draw(image)
    margin = 120
    draw_size = MAP_CANVAS_PX - 2 * margin
    top = 220

    def xy(point: tuple[float, float]) -> tuple[float, float]:
        x = margin + (point[0] - box[0]) / (box[2] - box[0]) * draw_size
        y = top + (box[3] - point[1]) / (box[3] - box[1]) * draw_size
        return x, y

    title_font = _font(BUNDLED_TEXT_FONT_PATH, 64)
    label_font = _font(BUNDLED_FONT_BOLD_PATH, 44)
    note_font = _font(BUNDLED_TEXT_FONT_PATH, 36)
    draw.text((margin, 40), event_name, font=title_font, fill="black")
    draw.text(
        (margin, 130),
        "DEMO PLACEHOLDER BASEMAP - NOT REAL AMAP IMAGERY",
        font=_font(BUNDLED_FONT_BOLD_PATH, 34),
        fill="#C00000",
    )

    route_xy = [xy(p) for p in points]
    draw.line(route_xy, fill=PURPLE, width=6)
    circle_r = 40
    for idx, control in enumerate(course["controls"], start=1):
        x, y = xy(control)
        draw.ellipse((x - circle_r, y - circle_r, x + circle_r, y + circle_r), outline=PURPLE, width=6)
        draw.text((x + circle_r + 8, y - circle_r - 8), str(idx), font=label_font, fill=PURPLE)
        if staff:
            draw.text((x - circle_r - 110, y - 24), course["codes"][idx - 1], font=label_font, fill="#C00000")
    sx, sy = xy(course["start"])
    draw.polygon([(sx, sy - 46), (sx - 42, sy + 30), (sx + 42, sy + 30)], outline=PURPLE, width=6)
    fx, fy = xy(course["finish"])
    draw.ellipse((fx - 46, fy - 46, fx + 46, fy + 46), outline=PURPLE, width=6)
    draw.ellipse((fx - 28, fy - 28, fx + 28, fy + 28), outline=PURPLE, width=6)

    meters_per_px = side_m / draw_size
    bar_m = 100.0
    bar_px = bar_m / meters_per_px
    bar_y = MAP_CANVAS_PX + 60
    draw.line((margin, bar_y, margin + bar_px, bar_y), fill="black", width=8)
    draw.text((margin + bar_px + 20, bar_y - 24), f"{bar_m:.0f} m", font=label_font, fill="black")
    footer = "工作人员专用 STAFF ONLY - 演示占位图" if staff else "演示占位图 - 正式印发须使用真实出图"
    draw.text((margin, MAP_CANVAS_PX + 140), footer, font=note_font, fill="#C00000")

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def png_to_pdf(png_bytes: bytes) -> bytes:
    image = Image.open(io.BytesIO(png_bytes)).convert("RGB")
    buffer = io.BytesIO()
    image.save(buffer, format="PDF", resolution=300.0)
    return buffer.getvalue()


def render_demo_photo(code: str) -> bytes:
    image = Image.new("RGB", (640, 480), "white")
    draw = ImageDraw.Draw(image)
    code_font = _font(BUNDLED_FONT_BOLD_PATH, 200)
    bbox = draw.textbbox((0, 0), code, font=code_font)
    draw.text(
        ((640 - (bbox[2] - bbox[0])) / 2 - bbox[0], (400 - (bbox[3] - bbox[1])) / 2 - bbox[1]),
        code,
        font=code_font,
        fill="black",
    )
    draw.line((40, 420, 600, 420), fill="black", width=14)
    draw.text((40, 436), "演示照片 DEMO PHOTO", font=_font(BUNDLED_TEXT_FONT_PATH, 26), fill="#C00000")
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=80)
    return buffer.getvalue()


def build_basemap_meta(course: dict[str, Any]) -> dict[str, Any]:
    points = [course["start"], *course["controls"], course["finish"]]
    lngs = [p[0] for p in points]
    lats = [p[1] for p in points]
    side_m = max(
        haversine_m((min(lngs), min(lats)), (max(lngs), min(lats))),
        haversine_m((min(lngs), min(lats)), (min(lngs), max(lats))),
        150.0,
    ) * 1.24
    return {
        "zoom": 17,
        "scale": 2,
        "wm_zoom": 18.0,
        "center_lng_gcj02": (min(lngs) + max(lngs)) / 2.0,
        "center_lat_gcj02": (min(lats) + max(lats)) / 2.0,
        "width_px": 1024,
        "height_px": 1024,
        "meters_per_px": round(side_m / 1024, 4),
        "bbox_gcj02": [min(lngs), min(lats), max(lngs), max(lats)],
        "dpi": 300,
        "scale_denominator": scale_denominator(side_m / PRINT_MAP_AREA_PX, 300),
        "demo_placeholder": True,
    }


def register_demo_artifacts(
    db: Session,
    storage: LocalDiskStorage,
    event: Event,
    course: dict[str, Any],
    public_base_url: str,
    join_code: str | None,
) -> None:
    revision = event.course_revision
    render_id = uuid.uuid4().hex
    player_png = render_placeholder_map(event.name, course, staff=False)
    staff_png = render_placeholder_map(event.name, course, staff=True)
    payloads = {
        "map_player.png": player_png,
        "map_player.pdf": png_to_pdf(player_png),
        "map_staff.png": staff_png,
        "map_staff.pdf": png_to_pdf(staff_png),
        "cards.pdf": render_cards_pdf(event.name, course["codes"]),
    }
    descriptors: dict[str, dict[str, Any]] = {}
    for name, payload in payloads.items():
        key = artifact_object_key(event.id, revision, render_id, name)
        committed, sha256 = storage.put_bytes_atomic(key, payload, overwrite=False)
        descriptors[name] = {
            "name": name,
            "download_url": f"/api/v1/admin/events/{event.id}/artifacts/{name}",
            "status": "READY",
            "revision": revision,
            "path": committed,
            "sha256": sha256,
            "size_bytes": len(payload),
        }
    if join_code:
        qr_bytes = render_join_qr_png(join_url(public_base_url, join_code))
        qr_key, qr_sha = storage.put_bytes_atomic(
            join_qr_object_key(event.id, join_code), qr_bytes, overwrite=True
        )
        descriptors["join_qr.png"] = {
            "name": "join_qr.png",
            "download_url": f"/api/v1/admin/events/{event.id}/artifacts/join_qr.png",
            "status": "READY",
            "revision": revision,
            "path": qr_key,
            "sha256": qr_sha,
            "size_bytes": len(qr_bytes),
        }
    event.artifact_revision = revision
    event.artifacts_meta = descriptors
    event.basemap_meta = build_basemap_meta(course)


def create_event(
    db: Session,
    name: str,
    course: dict[str, Any],
    gps_radius_m: int,
    pin_hash: str,
) -> Event:
    event = Event(
        name=name,
        status="DRAFT",
        gps_radius_m=gps_radius_m,
        admin_pin_hash=pin_hash,
        map_mode="ONLINE",
        total_distance_m=round(course["total_m"], 2),
        course_revision=1,
        max_runners=50,
    )
    db.add(event)
    db.flush()
    db.add(
        Checkpoint(
            event_id=event.id,
            kind="START",
            seq=0,
            lng_gcj02=course["start"][0],
            lat_gcj02=course["start"][1],
        )
    )
    for idx, (point, code) in enumerate(zip(course["controls"], course["codes"]), start=1):
        db.add(
            Checkpoint(
                event_id=event.id,
                kind="CONTROL",
                seq=idx,
                lng_gcj02=point[0],
                lat_gcj02=point[1],
                code=code,
            )
        )
    db.add(
        Checkpoint(
            event_id=event.id,
            kind="FINISH",
            seq=len(course["controls"]) + 1,
            lng_gcj02=course["finish"][0],
            lat_gcj02=course["finish"][1],
        )
    )
    db.flush()
    return event


def unique_join_code(db: Session, rng: random.Random) -> str:
    while True:
        candidate = generate_join_code(rng)
        if db.scalar(select(Event.id).where(Event.join_code == candidate)) is None:
            return candidate


def create_run(
    db: Session,
    settings,
    event: Event,
    bib: str,
    player_name: str,
    start_wall_ms: int,
) -> Run:
    run = Run(
        event_id=event.id,
        player_name=player_name,
        bib=bib,
        join_request_id=f"demo-join-{event.id}-{bib}",
        device_id=f"demo-device-{event.id}-{bib}",
        token_hash="pending",
        phase="REGISTERED",
        appeal_state="NONE",
        clock_review_state="NONE",
        upload_state="NONE",
        started_at_device=start_wall_ms,
        started_boot_id=f"demo-boot-{bib}",
        started_elapsed_ms=1_000_000,
        server_started_at=start_wall_ms,
        last_contact_at=start_wall_ms,
    )
    db.add(run)
    db.flush()
    run.token_hash = token_digest(derive_run_token(settings, event.id, run.id, 1))
    return run


def add_attempt(
    db: Session,
    storage: LocalDiskStorage,
    event: Event,
    run: Run,
    course: dict[str, Any],
    seq: int,
    attempt_seq: int,
    captured_elapsed_ms: int,
    *,
    gps_offset_m: float = 5.0,
    gps_fail: bool = False,
) -> PunchAttempt:
    control = course["controls"][seq - 1]
    code = course["codes"][seq - 1]
    client_attempt_id = f"demo-{event.id}-{run.bib}-{seq}-{attempt_seq}"
    jitter_lng = control[0] + gps_offset_m / 111320.0
    jitter_lat = control[1] + gps_offset_m / 111320.0
    raw_lng, raw_lat = gcj02_to_wgs84(jitter_lng, jitter_lat)
    distance = distance_wgs84_to_gcj02_m((raw_lng, raw_lat), control)
    gps_pass = distance <= event.gps_radius_m and not gps_fail
    # 演示照片内容由赛事/记录/尝试标识决定，属确定性合成产物：允许覆盖，
    # 以便上次中途失败留下的同名文件不会阻断重跑（失败路径由 main 清理）。
    key, sha256 = storage.put_bytes_atomic(
        attempt_photo_object_key(event.id, run.id, client_attempt_id),
        render_demo_photo(code),
        overwrite=True,
    )
    attempt = PunchAttempt(
        run_id=run.id,
        client_attempt_id=client_attempt_id,
        seq=seq,
        attempt_seq=attempt_seq,
        captured_at_device=(run.started_at_device or 0) + captured_elapsed_ms - 1_000_000,
        captured_boot_id=run.started_boot_id or f"demo-boot-{run.bib}",
        captured_elapsed_ms=captured_elapsed_ms,
        lng_wgs84=raw_lng,
        lat_wgs84=raw_lat,
        accuracy_m=8.0,
        gps_fix_age_ms=1500,
        gps_provider="gps",
        lng_gcj02=jitter_lng,
        lat_gcj02=jitter_lat,
        distance_m=round(distance, 2),
        gps_pass=gps_pass,
        photo_path=key,
        content_sha256=sha256,
        ocr_status="SKIPPED_GPS_PASS" if gps_pass else "DONE",
        ocr_raw=None if gps_pass else {"text": "??", "confidence": 0.62},
        ocr_code=None,
        ocr_pass=False,
    )
    db.add(attempt)
    db.flush()
    return attempt


def finish_run_with_score(
    db: Session,
    event: Event,
    run: Run,
    course: dict[str, Any],
    attempts: list[PunchAttempt],
    *,
    finish_type: str = "FINISHED",
    finished_elapsed_ms: int | None = None,
    finish_boot_id: str | None = None,
    finished_wall_ms: int,
) -> None:
    n = len(course["controls"])
    run.finish_type = finish_type
    run.expected_attempt_ids = [a.client_attempt_id for a in attempts]
    run.finished_at_device = finished_wall_ms
    run.finished_boot_id = finish_boot_id or run.started_boot_id
    run.finished_elapsed_ms = finished_elapsed_ms if finished_elapsed_ms is not None else 1_000_000
    run.finish_received_at = finished_wall_ms
    run.last_contact_at = finished_wall_ms
    run.phase = "SUBMITTED"
    run.upload_state = "READY"
    score = score_run(
        n=n,
        started=ClockPoint(run.started_boot_id or "", run.started_elapsed_ms or 0),
        finished=ClockPoint(run.finished_boot_id, run.finished_elapsed_ms),
        attempts=[
            ScoringAttempt(
                attempt_id=str(a.id),
                seq=a.seq,
                attempt_seq=a.attempt_seq,
                captured_boot_id=a.captured_boot_id,
                captured_elapsed_ms=a.captured_elapsed_ms,
                gps_pass=a.gps_pass,
                ocr_pass=a.ocr_pass,
                captured_at_device=a.captured_at_device,
            )
            for a in attempts
        ],
        finish_type=finish_type,
    )
    run.outcome = score.outcome
    run.duration_ms = score.duration_ms
    run.clock_anomaly = score.clock_anomaly
    run.result_ready_at = finished_wall_ms + 5_000
    codes = {idx: code for idx, code in enumerate(course["codes"], start=1)}
    run.result_detail = build_result_detail(
        score,
        {a.id: a for a in attempts},
        codes,
        expected_count=len(run.expected_attempt_ids),
        uploaded_count=len({a.client_attempt_id for a in attempts}),
        finish_type=finish_type,
    )
    if score.outcome == "VALID" and score.clock_anomaly:
        run.clock_review_state = "PENDING"
    db.flush()


def seed_ended_runs(
    db: Session,
    storage: LocalDiskStorage,
    settings,
    event: Event,
    course: dict[str, Any],
    base_ms: int,
) -> None:
    n = len(course["controls"])
    specs = [
        ("101", "演示·张一", "valid_confirmed", 8 * 60_000 + 12_000),
        ("102", "演示·李二", "valid_locked", 9 * 60_000 + 5_000),
        ("103", "演示·王三", "clock_approved", 10 * 60_000),
        ("104", "演示·赵四", "invalid_rejected", 10 * 60_000 + 30_000),
        ("105", "演示·钱五", "abandoned", None),
        ("106", "演示·孙六", "dnf", None),
        ("107", "演示·周七", "incomplete", 11 * 60_000),
        ("108", "演示·吴八", "valid_tie", 9 * 60_000 + 5_000),
    ]
    for idx, (bib, name, kind, total_ms) in enumerate(specs):
        start_wall = base_ms + idx * 60_000
        run = create_run(db, settings, event, bib, name, start_wall)
        if kind == "dnf":
            run.phase = "CLOSED"
            run.outcome = "DNF"
            run.appeal_state = "AUTO_LOCKED"
            continue
        if kind == "abandoned":
            finish_run_with_score(
                db, event, run, course, [], finish_type="ABANDONED", finished_wall_ms=start_wall + 60_000
            )
            run.phase = "CLOSED"
            run.appeal_state = "AUTO_LOCKED"
            continue
        assert total_ms is not None
        finish_elapsed = 1_000_000 + total_ms
        finish_wall = start_wall + total_ms
        if kind == "incomplete":
            expected = [f"demo-{event.id}-{bib}-{seq}-{seq}" for seq in range(1, n + 1)]
            attempts = [
                add_attempt(
                    db, storage, event, run, course, seq, seq, 1_000_000 + round(total_ms * seq / (n + 1))
                )
                for seq in range(1, n - 1)
            ]
            run.finish_type = "FINISHED"
            run.expected_attempt_ids = expected
            run.finished_at_device = finish_wall
            run.finished_boot_id = run.started_boot_id
            run.finished_elapsed_ms = finish_elapsed
            run.finish_received_at = finish_wall
            run.last_contact_at = finish_wall
            run.phase = "CLOSED"
            run.upload_state = "UPLOADING"
            run.outcome = "INCOMPLETE_UPLOAD"
            run.incomplete_upload_reason = f"演示：强制关赛仍缺 {len(expected) - len(attempts)} 张照片"
            run.appeal_state = "AUTO_LOCKED"
            db.flush()
            continue
        attempts = []
        for seq in range(1, n + 1):
            gps_fail = kind == "invalid_rejected" and seq == 3
            attempts.append(
                add_attempt(
                    db,
                    storage,
                    event,
                    run,
                    course,
                    seq,
                    seq,
                    1_000_000 + round(total_ms * seq / (n + 1)),
                    gps_offset_m=250.0 if gps_fail else 5.0,
                    gps_fail=gps_fail,
                )
            )
        finish_boot = f"demo-boot-{bib}-reboot" if kind == "clock_approved" else None
        finish_run_with_score(
            db,
            event,
            run,
            course,
            attempts,
            finished_elapsed_ms=finish_elapsed,
            finish_boot_id=finish_boot,
            finished_wall_ms=finish_wall,
        )
        run.phase = "CLOSED"
        if kind == "valid_confirmed":
            run.appeal_state = "CONFIRMED"
        elif kind == "clock_approved":
            run.clock_review_state = "APPROVED"
            run.approved_duration_ms = 9 * 60_000 + 40_000
            run.clock_review_note = "演示：跨开机周期，人工核准用时"
            run.clock_reviewed_by = "demo-admin"
            run.appeal_state = "AUTO_LOCKED"
        elif kind == "invalid_rejected":
            run.appeal_state = "REJECTED"
            run.appeal_reason = "演示：3 号点定位漂移，申请复核"
            run.resolve_note = "演示：仲裁驳回，照片与定位证据不足"
        else:
            run.appeal_state = "AUTO_LOCKED"
    db.flush()


def collect_demo_keys(db: Session, event: Event) -> set[str]:
    keys: set[str] = set()
    for run in event.runs:
        for attempt in run.attempts:
            keys.add(attempt.photo_path)
    meta = event.artifacts_meta or {}
    for descriptor in meta.values():
        if isinstance(descriptor, dict) and isinstance(descriptor.get("path"), str):
            keys.add(descriptor["path"])
    return keys


def reset_demo(db: Session, storage: LocalDiskStorage) -> int:
    demo_events = db.scalars(select(Event).where(Event.name.startswith(DEMO_PREFIX))).all()
    removed = 0
    for event in demo_events:
        for key in collect_demo_keys(db, event):
            storage.delete(key)
        db.delete(event)
        removed += 1
    db.commit()
    return removed


def main() -> None:
    args = parse_args()
    data_dir = Path(args.data_dir).resolve()
    validate_isolation(data_dir, args.database_url)
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = build_settings(data_dir, args.database_url)
    storage = RecordingStorage(data_dir)
    engine = create_db_engine(args.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    db = session_factory()
    rng = random.Random(args.seed)
    try:
        existing = db.scalars(select(Event).where(Event.name.startswith(DEMO_PREFIX))).all()
        if existing and not args.reset:
            print("已存在演示赛事，跳过写入（幂等）。如需重建请加 --reset：")
            for event in existing:
                print(f"  id={event.id} {event.name} status={event.status} join_code={event.join_code or '-'}")
            return
        if args.reset:
            removed = reset_demo(db, storage)
            print(f"--reset：已删除 {removed} 个【演示】赛事及其文件（未触碰其他数据）")
        real_count = db.scalar(
            select(Event.id).where(~Event.name.startswith(DEMO_PREFIX)).limit(1)
        )
        if real_count is not None:
            print("提示：库中存在非演示赛事，脚本不会读写它们。")

        pin_hash = _hash_admin_pin(args.admin_pin)
        now = utc_now_ms()
        summary: list[str] = []

        published_course = build_course(5, rng)
        published = create_event(db, f"{DEMO_PREFIX}百米定向·进行中", published_course, 20, pin_hash)
        join_code = unique_join_code(db, rng)
        register_demo_artifacts(db, storage, published, published_course, args.public_base_url, join_code)
        published.status = "PUBLISHED"
        published.join_code = join_code
        published.published_at = now
        published.state_version = 1
        db.flush()
        summary.append(
            f"  id={published.id} {published.name} PUBLISHED join_code={join_code} "
            f"controls=5 join_url={join_url(args.public_base_url, join_code)}"
        )

        ended_course = build_course(6, rng)
        ended = create_event(db, f"{DEMO_PREFIX}短距离冲刺·已结束", ended_course, 30, pin_hash)
        ended_code = unique_join_code(db, rng)
        register_demo_artifacts(db, storage, ended, ended_course, args.public_base_url, ended_code)
        base_ms = now - 2 * 86_400_000
        ended.status = "PUBLISHED"
        ended.join_code = ended_code
        ended.published_at = base_ms - 10 * 60_000
        db.flush()
        seed_ended_runs(db, storage, settings, ended, ended_course, base_ms)
        ended.status = "ENDED"
        ended.ended_at = base_ms + 120 * 60_000
        ended.state_version = 60
        db.flush()
        summary.append(
            f"  id={ended.id} {ended.name} ENDED controls=6 runs=8"
            "（VALID确认/锁榜/核时批准并列、INVALID驳回、弃权、DNF、缺件）"
        )

        draft_course = build_course(9, rng)
        draft = create_event(db, f"{DEMO_PREFIX}中距离·草稿", draft_course, 40, pin_hash)
        summary.append(f"  id={draft.id} {draft.name} DRAFT controls=9（可用于编辑器演示）")

        db.commit()
        print("演示数据写入完成：")
        print("\n".join(summary))
        print(f"演示赛事 App 管理员 PIN：{args.admin_pin}（网页登录口令由 ADMIN_PASSWORD 环境变量配置）")
        print("所有演示照片与地图均为本地合成占位内容，地图不调用高德、不产生真实底图。")
    except BaseException:
        # 提交前失败：库内事务回滚，同时删除本次已写出的文件，避免残留阻断重跑。
        try:
            db.rollback()
        except Exception:  # noqa: BLE001 - 回滚失败也必须继续清理文件
            pass
        removed = cleanup_written(storage, storage.written_keys)
        print(
            f"写入失败：数据库已回滚，并清理本次写出的 {removed} 个文件；"
            "可直接用原参数重跑，或加 --reset 重建。",
            file=sys.stderr,
        )
        raise
    finally:
        db.close()
        engine.dispose()


if __name__ == "__main__":
    main()