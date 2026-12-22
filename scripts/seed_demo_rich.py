#!/usr/bin/env python
"""向持久化本地隔离目录写入丰富的全场景演示数据（覆盖队员模式、轨迹热力、地图库、图像赛事与课后训练）。

默认不触碰仓库 `server/data`，请始终传入仓库外的 `--data-dir` 与 `--database-url`。

运行示例：
    uv run --project server python scripts/seed_demo_rich.py \
        --data-dir "C:/Users/Administrator/OrienteeringDemoData/data" \
        --database-url "sqlite:///C:/Users/Administrator/OrienteeringDemoData/data/app.db" \
        --public-base-url "http://127.0.0.1:5173" \
        --reset
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import math
import random
import sys
import uuid
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "server"))
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import seed_demo as base  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402
from sqlalchemy import select  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app.api.admin_events import _hash_admin_pin  # noqa: E402
from app.db import Base, create_db_engine, create_session_factory, utc_now_ms  # noqa: E402
from app.domain.geo import gcj02_to_wgs84, haversine_m  # noqa: E402
from app.models import (  # noqa: E402
    Athlete,
    Checkpoint,
    BaseImage,
    Event,
    MapLibraryAsset,
    Run,
    RunTrack,
    SurveyCollection,
    SurveyPoint,
    TrainingRun,
)
from app.services.athlete_auth import hash_pin as hash_athlete_pin  # noqa: E402
from app.services.qr import join_url  # noqa: E402
from app.services.storage import LocalDiskStorage  # noqa: E402

DEMO_ATHLETE_PIN = "demo1234"
DEMO_MAP_PREFIX = "【演示】"
CORE_ATHLETE_CODES: tuple[str, ...] = (
    "M001",
    "W001",
    "M002",
    "W002",
    "M003",
    "W003",
    "M004",
    "W004",
)

ATHLETE_SPECS: list[tuple[str, str, str, bool]] = [
    ("M001", "林泽宇", "精英男子组", True),
    ("M002", "陈浩然", "精英男子组", True),
    ("M003", "张嘉明", "精英男子组", True),
    ("M004", "周子昂", "精英男子组", True),
    ("W001", "苏婉清", "精英女子组", True),
    ("W002", "许知夏", "精英女子组", True),
    ("W003", "沈雨桐", "精英女子组", True),
    ("W004", "顾思瑶", "精英女子组", True),
    ("O001", "陆远航", "大众体验组", True),
    ("O002", "叶安然", "大众体验组", True),
    ("J001", "唐小川", "青少年组", False),
    ("J002", "白沐风", "青少年组", False),
    ("M005", "韩亦辰", "精英男子组", True),
    ("M006", "邓子墨", "精英男子组", True),
    ("M007", "曹望舒", "精英男子组", True),
    ("W005", "江若曦", "精英女子组", True),
    ("W006", "方语嫣", "精英女子组", True),
    ("W007", "魏清妍", "精英女子组", True),
    ("O003", "贺云帆", "大众体验组", True),
    ("O004", "傅知行", "大众体验组", True),
    ("O005", "罗晓雯", "大众体验组", True),
    ("O006", "程景川", "大众体验组", True),
    ("O007", "谭可心", "大众体验组", False),
    ("J003", "潘小北", "青少年组", True),
    ("J004", "柳芷若", "青少年组", True),
    ("J005", "丁逸飞", "青少年组", True),
    ("J006", "蒋明哲", "青少年组", False),
    ("S001", "高启航", "教职工组", True),
]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="写入丰富的全场景演示数据")
    parser.add_argument("--data-dir", required=True, help="隔离存储根目录（必填，须位于仓库外）")
    parser.add_argument("--database-url", required=True, help="隔离 SQLite URL（必填，须位于 data-dir 内）")
    parser.add_argument("--public-base-url", default="http://127.0.0.1:5173", help="加入二维码基准 URL")
    parser.add_argument("--admin-pin", default=base.DEFAULT_ADMIN_PIN, help="演示赛事 App 管理员 PIN")
    parser.add_argument("--athlete-pin", default=DEMO_ATHLETE_PIN, help="演示队员账号默认口令")
    parser.add_argument("--seed", type=int, default=base.DEFAULT_SEED, help="随机种子")
    parser.add_argument("--reset", action="store_true", help="清除已有【演示】赛事、演示队员与演示地图库后重建")
    return parser.parse_args()


def _make_synthetic_map_png(title: str, subtitle: str, bg: tuple[int, int, int], accent: tuple[int, int, int]) -> bytes:
    img = Image.new("RGB", (1400, 1000), bg)
    draw = ImageDraw.Draw(img)
    # 等高线风格装饰
    for i in range(1, 9):
        margin = i * 48
        draw.ellipse(
            (margin + 120, margin + 80, 1280 - margin, 920 - margin),
            outline=(accent[0], accent[1], accent[2]),
            width=2,
        )
    # 道路网格
    for x in range(100, 1301, 200):
        draw.line((x, 40, x, 960), fill=(255, 255, 255), width=2)
    for y in range(100, 901, 160):
        draw.line((40, y, 1360, y), fill=(255, 255, 255), width=2)
    # 标题徽章
    font_big = base.ImageFont.truetype(str(base.BUNDLED_FONT_BOLD_PATH), 46)
    font_sm = base.ImageFont.truetype(str(base.BUNDLED_FONT_BOLD_PATH), 26)
    draw.rounded_rectangle((60, 48, 760, 176), radius=18, fill=(255, 255, 255), outline=accent, width=3)
    draw.text((92, 70), title, font=font_big, fill=(30, 41, 59))
    draw.text((92, 128), subtitle, font=font_sm, fill=(100, 116, 139))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def seed_athletes(db: Session, athlete_pin: str) -> dict[str, Athlete]:
    pin_hash = hash_athlete_pin(athlete_pin)
    now = utc_now_ms()
    result: dict[str, Athlete] = {}
    for code, name, group_name, is_active in ATHLETE_SPECS:
        existing = db.scalar(select(Athlete).where(Athlete.member_code == code))
        if existing is not None:
            result[code] = existing
            continue
        athlete = Athlete(
            member_code=code,
            name=name,
            group_name=group_name,
            pin_hash=pin_hash,
            token_version=1,
            is_active=is_active,
            created_at=now - 14 * 86_400_000,
            updated_at=now - 86_400_000,
        )
        db.add(athlete)
        db.flush()
        result[code] = athlete
    return result


DEMO_MAPS_DIR = Path(__file__).resolve().parent / "assets" / "demo_maps"


def seed_map_library(db: Session, storage: LocalDiskStorage) -> list[MapLibraryAsset]:
    specs = [
        # 6 × 纯净底图（BASE_MAP）
        (f"{DEMO_MAP_PREFIX}西山公园·山地等高线底图", "BASE_MAP", "demo_xishan_base.png", (248, 244, 232), (180, 120, 48)),
        (f"{DEMO_MAP_PREFIX}香山北坡·陡坡冲沟底图", "BASE_MAP", "demo_xiangshan_base.png", (244, 246, 231), (156, 102, 42)),
        (f"{DEMO_MAP_PREFIX}百望山·森林山脊底图", "BASE_MAP", "demo_baiwangshan_base.png", (240, 248, 236), (34, 150, 94)),
        (f"{DEMO_MAP_PREFIX}八大处·双峰鞍部底图", "BASE_MAP", "demo_badachu_base.png", (244, 246, 232), (168, 106, 42)),
        (f"{DEMO_MAP_PREFIX}鹫峰·坡地山咀底图", "BASE_MAP", "demo_jiufeng_base.png", (249, 245, 232), (176, 112, 40)),
        (f"{DEMO_MAP_PREFIX}凤凰岭·花岗岩峡谷底图", "BASE_MAP", "demo_fenghuangling_base.png", (250, 246, 234), (162, 92, 34)),
        # 4 × 成品图（FINISHED_MAP）
        (f"{DEMO_MAP_PREFIX}蟒山森林·长距离越野成图", "FINISHED_MAP", "demo_mangshan_finished.png", (242, 246, 234), (166, 38, 164)),
        (f"{DEMO_MAP_PREFIX}妙峰山·山地中距离成图", "FINISHED_MAP", "demo_miaofengshan_finished.png", (248, 244, 232), (166, 38, 164)),
        (f"{DEMO_MAP_PREFIX}杭州西湖·宝石山冲刺成图", "FINISHED_MAP", "demo_westlake_finished.png", (240, 248, 246), (166, 38, 164)),
        (f"{DEMO_MAP_PREFIX}南京紫金山·经典接力成图", "FINISHED_MAP", "demo_zijinshan_finished.png", (244, 248, 234), (166, 38, 164)),
    ]
    assets: list[MapLibraryAsset] = []
    for name, render_mode, filename, bg, accent in specs:
        existing = db.scalar(select(MapLibraryAsset).where(MapLibraryAsset.name == name))
        if existing is not None:
            assets.append(existing)
            continue
        asset_path = DEMO_MAPS_DIR / filename
        if asset_path.is_file():
            png = asset_path.read_bytes()
        else:
            png = _make_synthetic_map_png(name, f"模式：{render_mode} · 1400×1000 本地合成占位", bg, accent)
        key = f"media/map_library/{uuid.uuid4().hex}.png"
        storage.put_bytes_atomic(key, png)
        asset = MapLibraryAsset(
            name=name,
            storage_key=key,
            original_filename=filename,
            mime_type="image/png",
            render_mode=render_mode,
            size_bytes=len(png),
            content_sha256=hashlib.sha256(png).hexdigest(),
            width_px=1400,
            height_px=1000,
            exif_orientation=1,
            created_at=utc_now_ms() - 5 * 86_400_000,
        )
        db.add(asset)
        db.flush()
        assets.append(asset)
    return assets


def _add_synthetic_track(
    db: Session,
    *,
    owner_type: str,
    run: Run | None,
    training_run: TrainingRun | None,
    course: dict[str, Any],
    start_wall_ms: int,
    duration_ms: int,
    rng: random.Random,
) -> None:
    """为队员模式比赛或训练写入 gzip NDJSON 轨迹片段，支撑热力图与轨迹回放。"""
    waypoints_gcj = [course["start"], *course["controls"], course["finish"]]
    points: list[dict[str, Any]] = []
    total_dist = 0.0
    prev_wgs: tuple[float, float] | None = None
    steps_per_leg = 8
    total_steps = max(1, (len(waypoints_gcj) - 1) * steps_per_leg)
    step_idx = 0
    for leg in range(len(waypoints_gcj) - 1):
        p0 = waypoints_gcj[leg]
        p1 = waypoints_gcj[leg + 1]
        for s in range(steps_per_leg):
            t = s / steps_per_leg
            # 略带弯曲的真实路线抖动
            jitter_lng = rng.gauss(0, 0.00008)
            jitter_lat = rng.gauss(0, 0.00006)
            lng_gcj = p0[0] + (p1[0] - p0[0]) * t + jitter_lng
            lat_gcj = p0[1] + (p1[1] - p0[1]) * t + jitter_lat
            lng_wgs, lat_wgs = gcj02_to_wgs84(lng_gcj, lat_gcj)
            if prev_wgs is not None:
                total_dist += haversine_m(prev_wgs, (lng_wgs, lat_wgs))
            prev_wgs = (lng_wgs, lat_wgs)
            elapsed = 1_000_000 + int(duration_ms * (step_idx / total_steps))
            points.append(
                {
                    "lng": round(lng_wgs, 6),
                    "lat": round(lat_wgs, 6),
                    "t": start_wall_ms + int(duration_ms * (step_idx / total_steps)),
                    "elapsed_ms": elapsed,
                    "acc": round(rng.uniform(3.0, 9.5), 1),
                    "speed": round(rng.uniform(2.4, 4.8), 2),
                }
            )
            step_idx += 1

    ndjson = "\n".join(json.dumps(pt, separators=(",", ":")) for pt in points).encode("utf-8")
    blob = gzip.compress(ndjson)
    sha = hashlib.sha256(blob).hexdigest()

    seg_key = "seg-001"
    if owner_type == "RACE":
        assert run is not None
        track = RunTrack(
            owner_type="RACE",
            run_id=run.id,
            event_id=run.event_id,
            training_run_id=None,
            segment_key=seg_key,
            segment_seq=1,
            start_boot_id=run.started_boot_id or "demo-boot",
            start_elapsed_ms=run.started_elapsed_ms or 1_000_000,
            content_sha256=sha,
            point_count=len(points),
            cleaned_point_count=len(points),
            total_distance_m=round(total_dist, 1),
            points_blob=blob,
            uploaded_at=start_wall_ms + duration_ms + 30_000,
        )
        run.track_status = "UPLOADED"
        run.expected_track_segments = [seg_key]
    else:
        assert training_run is not None
        track = RunTrack(
            owner_type="TRAINING",
            run_id=None,
            event_id=None,
            training_run_id=training_run.id,
            segment_key=seg_key,
            segment_seq=1,
            start_boot_id=training_run.started_boot_id or "demo-boot-train",
            start_elapsed_ms=training_run.started_elapsed_ms or 1_000_000,
            content_sha256=sha,
            point_count=len(points),
            cleaned_point_count=len(points),
            total_distance_m=round(total_dist, 1),
            points_blob=blob,
            uploaded_at=start_wall_ms + duration_ms + 30_000,
        )
        training_run.track_status = "UPLOADED"
        training_run.expected_track_segments = [seg_key]
    db.add(track)
    db.flush()


def _create_member_run(
    db: Session,
    settings,
    event: Event,
    bib: str,
    athlete: Athlete,
    start_wall_ms: int,
) -> Run:
    run = base.create_run(db, settings, event, bib, athlete.name, start_wall_ms)
    run.entry_mode = "MEMBER"
    run.athlete_id = athlete.id
    run.group_name_snapshot = athlete.group_name
    db.flush()
    return run


def _build_control_elapsed_ms(
    total_ms: int,
    control_count: int,
    rng: random.Random,
    *,
    has_mistake: bool,
) -> list[int]:
    """把总用时拆成带真实快慢波动的各赛段用时，并返回各控制点的累计用时。

    赛段共 ``control_count + 1`` 段（起点→各控制点→终点）；当 ``has_mistake`` 为真时，
    随机挑一段放大 1.55–1.9 倍，用于制造慢于全场均值 ≥15% 的典型失误损耗样本。
    """
    leg_count = control_count + 1
    weights = [rng.uniform(0.82, 1.18) for _ in range(leg_count)]
    if has_mistake:
        mistake_leg = rng.randrange(leg_count)
        weights[mistake_leg] *= rng.uniform(1.55, 1.9)
    weight_sum = sum(weights)
    durations = [max(1, round(total_ms * weight / weight_sum)) for weight in weights]
    durations[-1] += total_ms - sum(durations)
    if durations[-1] <= 0:
        durations = [max(1, total_ms // leg_count) for _ in range(leg_count)]
        durations[-1] += total_ms - sum(durations)
    elapsed: list[int] = []
    acc = 0
    for leg in range(control_count):
        acc += durations[leg]
        elapsed.append(1_000_000 + acc)
    return elapsed


def seed_rich_ended_runs(
    db: Session,
    storage: LocalDiskStorage,
    settings,
    event: Event,
    course: dict[str, Any],
    base_ms: int,
    athletes: dict[str, Athlete],
    rng: random.Random,
    *,
    specs: list[tuple[str, str | None, str, str, int | None]],
) -> None:
    """specs: (bib, member_code_or_none, display_name, kind, total_ms)"""
    n = len(course["controls"])
    for idx, (bib, member_code, name, kind, total_ms) in enumerate(specs):
        start_wall = base_ms + idx * 45_000
        if member_code and member_code in athletes:
            run = _create_member_run(db, settings, event, bib, athletes[member_code], start_wall)
            is_member = True
        else:
            run = base.create_run(db, settings, event, bib, name, start_wall)
            is_member = False

        if kind == "dnf":
            run.phase = "CLOSED"
            run.outcome = "DNF"
            run.appeal_state = "AUTO_LOCKED"
            continue
        if kind == "abandoned":
            base.finish_run_with_score(
                db, event, run, course, [], finish_type="ABANDONED", finished_wall_ms=start_wall + 60_000
            )
            run.phase = "CLOSED"
            run.appeal_state = "AUTO_LOCKED"
            continue

        assert total_ms is not None
        finish_elapsed = 1_000_000 + total_ms
        finish_wall = start_wall + total_ms
        has_mistake = idx == 1 or idx % 4 == 3
        control_elapsed_ms = _build_control_elapsed_ms(
            total_ms, n, rng, has_mistake=has_mistake
        )

        if kind == "incomplete":
            expected = [f"demo-{event.id}-{bib}-{seq}-{seq}" for seq in range(1, n + 1)]
            attempts = [
                base.add_attempt(
                    db, storage, event, run, course, seq, seq, control_elapsed_ms[seq - 1]
                )
                for seq in range(1, max(2, n - 1))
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
            gps_fail = kind == "invalid_rejected" and seq == min(3, n)
            attempts.append(
                base.add_attempt(
                    db,
                    storage,
                    event,
                    run,
                    course,
                    seq,
                    seq,
                    control_elapsed_ms[seq - 1],
                    gps_offset_m=250.0 if gps_fail else 5.0,
                    gps_fail=gps_fail,
                )
            )
        finish_boot = f"demo-boot-{bib}-reboot" if kind == "clock_approved" else None
        base.finish_run_with_score(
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
            run.approved_duration_ms = max(60_000, total_ms - 20_000)
            run.clock_review_note = "演示：跨开机周期，人工核准用时"
            run.clock_reviewed_by = "demo-admin"
            run.appeal_state = "AUTO_LOCKED"
        elif kind == "invalid_rejected":
            run.appeal_state = "REJECTED"
            run.appeal_reason = "演示：3 号点定位漂移，申请复核"
            run.resolve_note = "演示：仲裁驳回，照片与定位证据不足"
        else:
            run.appeal_state = "AUTO_LOCKED"

        if is_member and kind != "incomplete":
            _add_synthetic_track(
                db,
                owner_type="RACE",
                run=run,
                training_run=None,
                course=course,
                start_wall_ms=start_wall,
                duration_ms=total_ms,
                rng=rng,
            )
    db.flush()


def seed_training_runs(
    db: Session,
    event: Event,
    course: dict[str, Any],
    athletes: dict[str, Athlete],
    now: int,
    rng: random.Random,
) -> int:
    """主要队员按每周 2–4 次节奏铺满过去 365 天，其余启用队员约每两周一次；近 30 天附带轨迹。"""
    active_codes = [code for code, athlete in athletes.items() if athlete.is_active]
    core_codes = [
        code
        for code in CORE_ATHLETE_CODES
        if code in athletes and athletes[code].is_active
    ]
    other_codes = [code for code in active_codes if code not in core_codes]
    schedule: list[tuple[str, int]] = []
    for code in core_codes:
        for week in range(52):
            sessions = rng.randint(2, 4)
            for weekday in rng.sample(range(7), sessions):
                days_ago = week * 7 + weekday
                if days_ago <= 364:
                    schedule.append((code, days_ago))
    for code in other_codes:
        for week in range(0, 52, 2):
            days_ago = week * 7 + rng.randint(0, 6)
            if days_ago <= 364:
                schedule.append((code, days_ago))
    rng.shuffle(schedule)

    count = 0
    for idx, (code, days_ago) in enumerate(schedule):
        athlete = athletes[code]
        dur = rng.randint(8, 24) * 60_000 + rng.randint(5_000, 45_000)
        started = now - days_ago * DAY_MS - rng.randint(1, 10) * 3_600_000
        tr = TrainingRun(
            event_id=event.id,
            athlete_id=athlete.id,
            client_training_id=f"demo-train-{event.id}-{code}-{idx}",
            status="SUBMITTED",
            rule_version="RETAKE_V2",
            group_name_snapshot=athlete.group_name,
            started_at_device=started,
            started_boot_id=f"demo-boot-train-{code}-{idx}",
            started_elapsed_ms=1_000_000,
            server_started_at=started,
            finished_at_device=started + dur,
            finished_boot_id=f"demo-boot-train-{code}-{idx}",
            finished_elapsed_ms=1_000_000 + dur,
            duration_ms=dur,
            clock_anomaly=False,
            outcome="VALID",
            track_status="NONE",
            prepared_at=started - 60_000,
            expires_at=started + 72 * 3_600_000,
            finished_received_at=started + dur + 15_000,
        )
        db.add(tr)
        if days_ago <= 30:
            db.flush()
            _add_synthetic_track(
                db,
                owner_type="TRAINING",
                run=None,
                training_run=tr,
                course=course,
                start_wall_ms=started,
                duration_ms=dur,
                rng=rng,
            )
        count += 1
    db.flush()
    return count


DAY_MS = 86_400_000

# (场景名, 控制点数, 赛制 format_tag, GPS 半径)
SCENARIOS: list[tuple[str, int, str, int]] = [
    ("百米定向", 4, "MICRO", 20),
    ("短距离冲刺", 6, "STANDARD", 25),
    ("中距离", 8, "STANDARD", 25),
    ("长距离", 11, "STANDARD", 30),
    ("积分赛", 9, "SCORE", 30),
    ("接力赛", 7, "STANDARD", 25),
    ("夜间定向", 7, "NIGHT", 30),
]
ENDED_KINDS = [
    "valid_confirmed", "valid_confirmed", "valid_locked", "valid_confirmed", "valid_locked",
    "incomplete", "invalid_rejected", "valid_confirmed", "clock_approved", "dnf",
    "valid_locked", "abandoned",
]


def _finalize_ended(event: Event, base_ms: int, code: str | None) -> None:
    event.status = "ENDED"
    event.join_code = code
    event.created_at = base_ms - 3 * DAY_MS
    event.published_at = base_ms - 10 * 60_000
    event.ended_at = base_ms + 120 * 60_000
    event.state_version = 60


def _new_online_event(db, storage, args, rng, pin_hash, name, n, fmt, radius):
    course = base.build_course(n, rng)
    event = base.create_event(db, f"{base.DEMO_PREFIX}{name}", course, radius, pin_hash)
    event.format_tag = fmt
    code = base.unique_join_code(db, rng)
    base.register_demo_artifacts(db, storage, event, course, args.public_base_url, code)
    return event, course, code


def _create_image_draft(db, storage, pin_hash, name, title, accent, now, days_ago) -> Event:
    event = Event(
        name=f"{base.DEMO_PREFIX}{name}",
        status="DRAFT",
        rule_version="RETAKE_V2",
        gps_radius_m=25,
        admin_pin_hash=pin_hash,
        map_mode="IMAGE",
        max_runners=40,
        course_revision=1,
        state_version=0,
        created_at=now - days_ago * DAY_MS,
    )
    db.add(event)
    db.flush()
    img = _make_synthetic_map_png(title, "IMAGE 模式 · BASE_MAP 示例（1400×1000）", (238, 246, 236), accent)
    key = f"media/events/{event.id}/base_image_{uuid.uuid4().hex}.png"
    storage.put_bytes_atomic(key, img)
    db.add(
        BaseImage(
            event_id=event.id,
            storage_key=key,
            original_filename="demo_base.png",
            mime_type="image/png",
            render_mode="BASE_MAP",
            size_bytes=len(img),
            content_sha256=hashlib.sha256(img).hexdigest(),
            width_px=1400,
            height_px=1000,
            exif_orientation=1,
            created_at=now - days_ago * DAY_MS,
        )
    )
    db.flush()
    return event


def seed_survey_batches(db: Session, event: Event, batch_names: list[str], rng: random.Random, now: int, bind_first: int) -> int:
    """为草稿 IMAGE 赛事写入多批手机采集点池（WGS84），前 bind_first 点绑定到路线点。"""
    total = 0
    points_all: list[SurveyPoint] = []
    for b_idx, bname in enumerate(batch_names):
        count = rng.randint(8, 12)
        created = now - (3 - b_idx) * 6 * 3_600_000
        col = SurveyCollection(
            event_id=event.id,
            batch_id=f"demo-survey-{event.id}-{b_idx + 1}",
            name=bname,
            content_sha256=hashlib.sha256(f"{event.id}-{b_idx}-{count}".encode()).hexdigest(),
            point_count=count,
            device_id=f"demo-phone-{b_idx % 2 + 1}",
            created_at=created,
        )
        db.add(col)
        db.flush()
        for i in range(count):
            lng_gcj, lat_gcj = base.offset_m(
                base.DEMO_CENTER_GCJ02, (b_idx - 1) * 260 + rng.uniform(-90, 90), (i - count / 2) * 55 + rng.uniform(-20, 20)
            )
            lng, lat = gcj02_to_wgs84(lng_gcj, lat_gcj)
            pt = SurveyPoint(
                collection_id=col.id,
                client_point_id=f"p-{event.id}-{b_idx + 1}-{i + 1:02d}",
                seq=i + 1,
                lng_wgs84=round(lng, 7),
                lat_wgs84=round(lat, 7),
                accuracy_m=round(rng.uniform(2.5, 9.5), 1),
                captured_at_device=created - (count - i) * 4 * 60_000,
                note=f"{bname}·第 {i + 1} 点" if i % 3 == 0 else None,
            )
            db.add(pt)
            points_all.append(pt)
        total += count
    db.flush()
    for seq, pt in enumerate(points_all[:bind_first], start=1):
        from app.domain.geo import wgs84_to_gcj02  # noqa: E402

        lng_gcj, lat_gcj = wgs84_to_gcj02(pt.lng_wgs84, pt.lat_wgs84)
        db.add(
            Checkpoint(
                event_id=event.id,
                kind="CONTROL",
                seq=seq,
                code=str(30 + seq),
                lng_gcj02=lng_gcj,
                lat_gcj02=lat_gcj,
                image_x=round(0.12 + 0.07 * seq, 3),
                image_y=round(0.2 + 0.05 * ((seq * 3) % 11), 3),
                survey_point_id=pt.client_point_id,
                bound_survey_point_id=pt.id,
            )
        )
    db.flush()
    return total


def seed_bulk_events(db, storage, settings, args, athletes, rng, pin_hash, now) -> dict[str, int]:
    """补足至约 62 场：已结束 50（另 2 场在主流程）、进行中 3、草稿 2、已删除草稿 2。"""
    active = [c for c, a in athletes.items() if a.is_active]
    core_codes = [code for code in CORE_ATHLETE_CODES if code in active]
    other_active = [code for code in active if code not in core_codes]
    stats = {"ended": 0, "published": 0, "draft": 0, "deleted": 0}

    # 已结束 50 场，覆盖过去约 365 天；核心队员轮转参赛，保证每月都有正式赛记录
    for i in range(50):
        scen, n, fmt, radius = SCENARIOS[i % len(SCENARIOS)]
        days_ago = 9 + int(i * 354 / 49)
        base_ms = now - days_ago * DAY_MS
        event, course, code = _new_online_event(
            db, storage, args, rng, pin_hash, f"{scen}第{i + 1:02d}站·已结束", n, fmt, radius
        )
        event.status = "PUBLISHED"
        db.flush()
        run_count = rng.randint(6, 8)
        core_count = min(len(core_codes), 3)
        core_slots = (
            [core_codes[(i + k) % len(core_codes)] for k in range(core_count)]
            if core_codes
            else []
        )
        remaining = max(0, run_count - len(core_slots))
        other_slots = rng.sample(other_active, min(max(remaining - 1, 0), len(other_active)))
        guest_slots = max(0, remaining - len(other_slots))
        member_slots: list[str | None] = [*core_slots, *other_slots, *([None] * guest_slots)]
        member_slots = (member_slots + [None] * run_count)[:run_count]
        specs = []
        for r_idx in range(run_count):
            kind = ENDED_KINDS[(i + r_idx) % len(ENDED_KINDS)]
            if r_idx < 2:
                kind = "valid_confirmed"
            total = None if kind in ("dnf", "abandoned") else int((4 + n * 1.3 + r_idx * 0.6) * 60_000 + rng.randint(0, 50_000))
            member = member_slots[r_idx]
            name = athletes[member].name if member else f"演示·访客{r_idx + 1}"
            specs.append((str(100 + r_idx + 1), member, name, kind, total))
        seed_rich_ended_runs(db, storage, settings, event, course, base_ms, athletes, rng, specs=specs)
        _finalize_ended(event, base_ms, code)
        stats["ended"] += 1

    # 进行中 / 已发布 3 场
    for j, (scen, n, fmt, radius) in enumerate(SCENARIOS[:3]):
        event, course, code = _new_online_event(
            db, storage, args, rng, pin_hash, f"{scen}·近期开赛{j + 1}", n, fmt, radius
        )
        event.status = "PUBLISHED"
        event.join_code = code
        event.published_at = now - (j + 1) * 3_600_000
        event.created_at = now - (j + 2) * DAY_MS
        event.state_version = 5
        db.flush()
        if j == 0:
            for r_idx in range(3):
                run = _create_member_run(db, settings, event, str(401 + r_idx), athletes[active[r_idx + 4]], now - (r_idx + 2) * 240_000)
                run.phase = "RUNNING"
                run.last_contact_at = now - r_idx * 15_000
        stats["published"] += 1

    # 新增草稿 2 场 IMAGE（连同主流程共 4 场草稿，含采集点池）
    img_specs = [
        ("奥森北线图像赛·草稿", "奥森北线图像底图", (46, 125, 50), ["外业踩点·北线", "外业踩点·南线", "补采修正批"], 5),
        ("校园夜跑图像赛·草稿", "校园夜跑图像底图", (30, 90, 160), ["外业踩点·东区", "补采修正批"], 0),
    ]
    for k, (name, title, accent, batches, bind) in enumerate(img_specs):
        ev = _create_image_draft(db, storage, pin_hash, name, title, accent, now, 2 + k * 3)
        if batches:
            seed_survey_batches(db, ev, batches, rng, now, bind)
        stats["draft"] += 1

    # 已删除草稿 2 场
    for d in range(2):
        event, course, _ = _new_online_event(
            db, storage, args, rng, pin_hash, f"已删除草稿{d + 1}", 5, "STANDARD", 25
        )
        event.join_code = None
        event.created_at = now - (20 + d * 15) * DAY_MS
        event.deleted_at = now - (5 + d) * DAY_MS
        stats["deleted"] += 1
    db.flush()
    return stats


def reset_all_demo(db: Session, storage: LocalDiskStorage) -> None:
    removed_events = base.reset_demo(db, storage)
    demo_assets = db.scalars(select(MapLibraryAsset).where(MapLibraryAsset.name.startswith(DEMO_MAP_PREFIX))).all()
    for asset in demo_assets:
        storage.delete(asset.storage_key)
        db.delete(asset)
    # 仅删除本次定义的演示队员（先删其训练记录）
    demo_codes = [code for code, *_ in ATHLETE_SPECS]
    demo_athletes = db.scalars(select(Athlete).where(Athlete.member_code.in_(demo_codes))).all()
    for athlete in demo_athletes:
        trs = db.scalars(select(TrainingRun).where(TrainingRun.athlete_id == athlete.id)).all()
        for tr in trs:
            db.delete(tr)
        db.delete(athlete)
    db.commit()
    print(f"--reset：已清理 {removed_events} 个演示赛事、{len(demo_assets)} 张演示地图、{len(demo_athletes)} 名演示队员。")


def main() -> None:
    args = parse_args()
    data_dir = Path(args.data_dir).resolve()
    base.validate_isolation(data_dir, args.database_url)
    data_dir.mkdir(parents=True, exist_ok=True)
    settings = base.build_settings(data_dir, args.database_url)
    storage = base.RecordingStorage(data_dir)
    engine = create_db_engine(args.database_url)
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    db = session_factory()
    rng = random.Random(args.seed)

    try:
        if args.reset:
            reset_all_demo(db, storage)

        athletes = seed_athletes(db, args.athlete_pin)
        assets = seed_map_library(db, storage)
        pin_hash = _hash_admin_pin(args.admin_pin)
        now = utc_now_ms()

        # 1) 进行中赛事（混合队员 + 轻量，展示实时状态）
        pub_course = base.build_course(5, rng)
        pub_event = base.create_event(db, f"{base.DEMO_PREFIX}百米定向·进行中", pub_course, 20, pin_hash)
        pub_code = base.unique_join_code(db, rng)
        base.register_demo_artifacts(db, storage, pub_event, pub_course, args.public_base_url, pub_code)
        pub_event.status = "PUBLISHED"
        pub_event.join_code = pub_code
        pub_event.published_at = now - 30 * 60_000
        pub_event.state_version = 10
        db.flush()
        for idx, (bib, mcode) in enumerate([("201", "M001"), ("202", "W001"), ("203", None)]):
            sw = now - (15 - idx * 3) * 60_000
            if mcode:
                r = _create_member_run(db, settings, pub_event, bib, athletes[mcode], sw)
            else:
                r = base.create_run(db, settings, pub_event, bib, "演示·游客甲", sw)
            r.phase = "RUNNING"
            r.last_contact_at = now - idx * 20_000
        db.flush()

        # 2) 已结束赛事 #1（14 人混合，含队员模式 + 轻量模式 + 全状态 + GPS 轨迹热力图）
        ended_course = base.build_course(6, rng)
        ended_event = base.create_event(db, f"{base.DEMO_PREFIX}短距离冲刺·已结束", ended_course, 30, pin_hash)
        ended_code = base.unique_join_code(db, rng)
        base.register_demo_artifacts(db, storage, ended_event, ended_course, args.public_base_url, ended_code)
        base_ms = now - 2 * 86_400_000
        ended_event.status = "PUBLISHED"
        ended_event.join_code = ended_code
        ended_event.published_at = base_ms - 10 * 60_000
        db.flush()
        sprint_specs: list[tuple[str, str | None, str, str, int | None]] = [
            ("101", "M001", "林泽宇", "valid_confirmed", 7 * 60_000 + 48_000),
            ("102", "W001", "苏婉清", "valid_confirmed", 8 * 60_000 + 15_000),
            ("103", "M002", "陈浩然", "valid_locked", 8 * 60_000 + 32_000),
            ("104", None, "演示·张一", "valid_confirmed", 8 * 60_000 + 55_000),
            ("105", "M003", "张嘉明", "valid_tie", 9 * 60_000 + 5_000),
            ("106", None, "演示·李二", "valid_locked", 9 * 60_000 + 5_000),
            ("107", "W002", "许知夏", "valid_confirmed", 9 * 60_000 + 28_000),
            ("108", "M004", "周子昂", "clock_approved", 10 * 60_000),
            ("109", "W003", "沈雨桐", "valid_locked", 10 * 60_000 + 18_000),
            ("110", None, "演示·王三", "invalid_rejected", 10 * 60_000 + 40_000),
            ("111", "O001", "陆远航", "valid_confirmed", 11 * 60_000 + 12_000),
            ("112", None, "演示·钱五", "abandoned", None),
            ("113", None, "演示·孙六", "dnf", None),
            ("114", None, "演示·周七", "incomplete", 11 * 60_000 + 50_000),
        ]
        seed_rich_ended_runs(
            db, storage, settings, ended_event, ended_course, base_ms, athletes, rng, specs=sprint_specs
        )
        ended_event.status = "ENDED"
        ended_event.ended_at = base_ms + 120 * 60_000
        ended_event.state_version = 90
        db.flush()

        # 3) 已结束赛事 #2（队员模式为主，撑起队员历次战绩趋势）
        score_course = base.build_course(7, rng)
        score_event = base.create_event(db, f"{base.DEMO_PREFIX}校园积分赛·已结束", score_course, 30, pin_hash)
        score_code = base.unique_join_code(db, rng)
        base.register_demo_artifacts(db, storage, score_event, score_course, args.public_base_url, score_code)
        base_ms2 = now - 7 * 86_400_000
        score_event.status = "PUBLISHED"
        score_event.join_code = score_code
        score_event.published_at = base_ms2 - 15 * 60_000
        db.flush()
        score_specs: list[tuple[str, str | None, str, str, int | None]] = [
            ("301", "M001", "林泽宇", "valid_confirmed", 12 * 60_000 + 10_000),
            ("302", "M002", "陈浩然", "valid_confirmed", 12 * 60_000 + 42_000),
            ("303", "W001", "苏婉清", "valid_confirmed", 13 * 60_000 + 5_000),
            ("304", "M003", "张嘉明", "valid_locked", 13 * 60_000 + 38_000),
            ("305", "W002", "许知夏", "valid_locked", 14 * 60_000 + 12_000),
            ("306", "W003", "沈雨桐", "valid_confirmed", 14 * 60_000 + 50_000),
            ("307", "O001", "陆远航", "valid_confirmed", 15 * 60_000 + 25_000),
            ("308", "O002", "叶安然", "valid_confirmed", 16 * 60_000 + 8_000),
            ("309", None, "演示·游客乙", "valid_locked", 16 * 60_000 + 40_000),
        ]
        seed_rich_ended_runs(
            db, storage, settings, score_event, score_course, base_ms2, athletes, rng, specs=score_specs
        )
        score_event.status = "ENDED"
        score_event.ended_at = base_ms2 + 150 * 60_000
        score_event.state_version = 75
        db.flush()

        # 4) 在线草稿赛事
        draft_course = base.build_course(9, rng)
        draft_event = base.create_event(db, f"{base.DEMO_PREFIX}中距离·草稿", draft_course, 40, pin_hash)

        # 5) 图像底图模式草稿赛事（带 BaseImage）
        img_event = Event(
            name=f"{base.DEMO_PREFIX}森林公园图像赛·草稿",
            status="DRAFT",
            rule_version="RETAKE_V2",
            gps_radius_m=25,
            admin_pin_hash=pin_hash,
            map_mode="IMAGE",
            max_runners=40,
            course_revision=1,
            state_version=0,
        )
        db.add(img_event)
        db.flush()
        img_bytes = _make_synthetic_map_png(
            "森林公园图像底图", "IMAGE 模式 · BASE_MAP 示例（1400×1000）", (238, 246, 236), (46, 125, 50)
        )
        img_key = f"media/events/{img_event.id}/base_image_{uuid.uuid4().hex}.png"
        storage.put_bytes_atomic(img_key, img_bytes)
        db.add(
            BaseImage(
                event_id=img_event.id,
                storage_key=img_key,
                original_filename="demo_forest_base.png",
                mime_type="image/png",
                render_mode="BASE_MAP",
                size_bytes=len(img_bytes),
                content_sha256=hashlib.sha256(img_bytes).hexdigest(),
                width_px=1400,
                height_px=1000,
                exif_orientation=1,
                created_at=now,
            )
        )
        db.flush()

        bulk = seed_bulk_events(db, storage, settings, args, athletes, rng, pin_hash, now)
        print(f"  批量赛事：{bulk}")

        # 6) 课后训练记录
        training_count = seed_training_runs(db, ended_event, ended_course, athletes, now, rng)

        db.commit()
        print("全场景演示数据写入完成：")
        print(f"  数据目录：{data_dir}")
        print(f"  队员账号：{len(athletes)} 人（启用与停用混合，默认口令：{args.athlete_pin}）")
        base_count = sum(1 for asset in assets if asset.render_mode == "BASE_MAP")
        finished_count = sum(1 for asset in assets if asset.render_mode == "FINISHED_MAP")
        print(f"  地图库资产：{len(assets)} 张（BASE_MAP × {base_count} / FINISHED_MAP × {finished_count}）")
        print(f"  id={pub_event.id} {pub_event.name} PUBLISHED join_code={pub_code} url={join_url(args.public_base_url, pub_code)}")
        print(f"  id={ended_event.id} {ended_event.name} ENDED 14人（8队员+6轻量，含GPS轨迹热力）")
        print(f"  id={score_event.id} {score_event.name} ENDED 9人（8队员+1轻量，历史趋势数据）")
        print(f"  id={draft_event.id} {draft_event.name} DRAFT ONLINE 9点标")
        print(f"  id={img_event.id} {img_event.name} DRAFT IMAGE BASE_MAP")
        print(f"  课后训练记录：{training_count} 条（含GPS轨迹）")
    except BaseException:
        try:
            db.rollback()
        except Exception:
            pass
        base.cleanup_written(storage, storage.written_keys)
        raise
    finally:
        db.close()
        engine.dispose()


if __name__ == "__main__":
    main()
