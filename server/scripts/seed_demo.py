"""Idempotent demo data seeder for Web Command Upgrade (Wave 1).

Creates relative-timestamp demo data matching ``docs/plans/web-command-upgrade-spec.md``:
- 71 events total:
  - 1 ``PUBLISHED`` event (today)
  - 50 ``ENDED`` events (history page)
  - 14 active ``DRAFT`` events
  - 6 soft-deleted ``DRAFT`` events (``deleted_at`` set)
- 18 athletes total (3 groups, including 1 inactive boundary athlete)
- 10 rich showcase ``ENDED`` events with multi-runner results, checkpoints,
  high-friction punch attempts, tracks (and 4 with post-event training runs)
- 40 lightweight ``ENDED`` events with results/splits and no heavy track blobs

Usage:
    python server/scripts/seed_demo.py
    python server/scripts/seed_demo.py --reset-demo
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import random
import sys
from pathlib import Path

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from app.config import Settings  # noqa: E402
from app.db import SessionLocal, create_db_engine, utc_now_ms  # noqa: E402
from app.domain.codes import generate_codes  # noqa: E402
from app.domain.geo import total_route_distance_m  # noqa: E402
from app.models import (  # noqa: E402
    Athlete,
    Checkpoint,
    Event,
    PunchAttempt,
    Run,
    RunTrack,
    TrainingRun,
)
from app.services.admin_pin import hash_admin_pin  # noqa: E402
from app.services.athlete_auth import hash_pin  # noqa: E402

DEMO_NAME_PREFIX = "[DEMO] "
DEMO_MEMBER_PREFIX = "DEMO_"
DAY_MS = 86_400_000
FORMAT_TAGS = ("STANDARD", "MICRO", "SCORE", "NIGHT")
GROUPS = ("精英组", "进阶组", "校园新星")


def _encode_track(points: list[dict[str, object]]) -> tuple[bytes, str, int]:
    ndjson = "\n".join(json.dumps(point, separators=(",", ":")) for point in points).encode("utf-8")
    digest = hashlib.sha256(ndjson).hexdigest()
    return gzip.compress(ndjson), digest, len(points)


def _seed_athletes(db: Session, now_ms: int) -> list[Athlete]:
    existing = list(db.scalars(select(Athlete).order_by(Athlete.id)).all())
    needed = max(0, 18 - len(existing))
    existing_codes = {a.member_code for a in existing}
    pin_hashed = hash_pin("1234")
    idx = 1
    while needed > 0:
        code = f"{DEMO_MEMBER_PREFIX}{idx:02d}"
        idx += 1
        if code in existing_codes:
            continue
        group = GROUPS[(idx - 2) % len(GROUPS)]
        athlete = Athlete(
            member_code=code,
            name=f"演示队员{idx - 1:02d}",
            group_name=group,
            pin_hash=pin_hashed,
            token_version=1,
            is_active=(idx - 1 != 18),
            created_at=now_ms - (200 - idx * 5) * DAY_MS,
            updated_at=now_ms - (200 - idx * 5) * DAY_MS,
        )
        db.add(athlete)
        existing.append(athlete)
        existing_codes.add(code)
        needed -= 1
    db.flush()
    return existing


def _make_course(
    db: Session,
    event_id: int,
    control_count: int,
    base_lng: float,
    base_lat: float,
    rng: random.Random,
) -> tuple[list[Checkpoint], float]:
    codes = generate_codes(control_count)
    points: list[tuple[float, float]] = []
    cps: list[Checkpoint] = []

    start_lng, start_lat = base_lng, base_lat
    points.append((start_lng, start_lat))
    cps.append(
        Checkpoint(
            event_id=event_id,
            kind="START",
            seq=0,
            lng_gcj02=start_lng,
            lat_gcj02=start_lat,
            code=None,
        )
    )

    for seq in range(1, control_count + 1):
        angle = (seq / (control_count + 1)) * math.pi * 1.8
        radius = 0.002 + rng.uniform(0.0005, 0.0022)
        lng = round(base_lng + math.cos(angle) * radius, 6)
        lat = round(base_lat + math.sin(angle) * radius, 6)
        points.append((lng, lat))
        cps.append(
            Checkpoint(
                event_id=event_id,
                kind="CONTROL",
                seq=seq,
                lng_gcj02=lng,
                lat_gcj02=lat,
                code=codes[seq - 1],
            )
        )

    finish_lng = round(base_lng + 0.0004, 6)
    finish_lat = round(base_lat + 0.0003, 6)
    points.append((finish_lng, finish_lat))
    cps.append(
        Checkpoint(
            event_id=event_id,
            kind="FINISH",
            seq=control_count + 1,
            lng_gcj02=finish_lng,
            lat_gcj02=finish_lat,
            code=None,
        )
    )

    db.add_all(cps)
    db.flush()
    return cps, round(total_route_distance_m(points), 2)


def _offset_days(index: int, total: int) -> int:
    """Spread events across today/7d, 30d, quarter, earlier this year, last year."""
    ratio = index / max(1, total - 1)
    if ratio < 0.11:
        return int(ratio / 0.11 * 7)
    if ratio < 0.28:
        return 8 + int((ratio - 0.11) / 0.17 * 22)
    if ratio < 0.50:
        return 31 + int((ratio - 0.28) / 0.22 * 59)
    if ratio < 0.78:
        return 91 + int((ratio - 0.50) / 0.28 * 129)
    return 221 + int((ratio - 0.78) / 0.22 * 229)


def _seed_event_runs(
    db: Session,
    event: Event,
    controls: list[Checkpoint],
    athletes: list[Athlete],
    *,
    rich: bool,
    with_training: bool,
    rng: random.Random,
    base_time_ms: int,
) -> None:
    runner_count = rng.randint(8, 12) if rich else rng.randint(5, 9)
    chosen = rng.sample(athletes, k=min(runner_count, len(athletes)))
    boot_id = f"demo-boot-{event.id}"

    for idx, athlete in enumerate(chosen, start=1):
        bib = f"{idx:03d}"
        is_member = (idx != runner_count) or (not rich)
        start_ms = base_time_ms + idx * 45_000
        elapsed_acc = 0
        controls_detail: list[dict[str, object]] = []
        missing_any = False

        for cp in controls:
            leg_ms = rng.randint(130_000, 290_000)
            elapsed_acc += leg_ms
            is_missing = (idx % 7 == 0 and cp.seq == min(2, len(controls)))
            if is_missing:
                missing_any = True
                controls_detail.append(
                    {
                        "seq": cp.seq,
                        "expected_code": cp.code,
                        "passed": False,
                        "failure_reason": "MISSING",
                        "adopted_attempt": None,
                    }
                )
            else:
                controls_detail.append(
                    {
                        "seq": cp.seq,
                        "expected_code": cp.code,
                        "passed": True,
                        "failure_reason": None,
                        "adopted_attempt": {
                            "client_attempt_id": f"demo-{event.id}-{idx}-{cp.seq}",
                            "captured_boot_id": boot_id,
                            "captured_elapsed_ms": elapsed_acc,
                            "captured_at_device": start_ms + elapsed_acc,
                        },
                    }
                )

        total_duration = elapsed_acc + rng.randint(60_000, 140_000)
        finish_ms = start_ms + total_duration
        outcome = "INVALID" if missing_any else "VALID"
        appeal_state = "APPEALED" if (rich and idx == 2) else "NONE"
        clock_review = "PENDING" if (rich and idx == 3) else "NONE"

        run = Run(
            event_id=event.id,
            player_name=athlete.name if is_member else f"公开选手{idx:02d}",
            bib=bib,
            join_request_id=f"demo-join-{event.id}-{idx}",
            device_id=f"demo-dev-{event.id}-{idx}",
            token_hash=hashlib.sha256(f"demo-tok-{event.id}-{idx}".encode()).hexdigest(),
            token_version=1,
            phase="CLOSED" if event.status == "ENDED" else "RUNNING",
            outcome=outcome if event.status == "ENDED" else None,
            appeal_state=appeal_state,
            clock_review_state=clock_review,
            upload_state="READY" if event.status == "ENDED" else "NONE",
            finish_type="FINISHED" if event.status == "ENDED" else None,
            started_at_device=start_ms,
            finished_at_device=finish_ms if event.status == "ENDED" else None,
            started_boot_id=boot_id,
            finished_boot_id=boot_id if event.status == "ENDED" else None,
            started_elapsed_ms=0,
            finished_elapsed_ms=total_duration if event.status == "ENDED" else None,
            duration_ms=total_duration if event.status == "ENDED" else None,
            server_started_at=start_ms,
            last_contact_at=finish_ms if event.status == "ENDED" else start_ms + 30_000,
            result_ready_at=finish_ms + 10_000 if event.status == "ENDED" else None,
            result_detail={"controls": controls_detail} if event.status == "ENDED" else None,
            athlete_id=athlete.id if is_member else None,
            entry_mode="MEMBER" if is_member else "LIGHTWEIGHT",
            track_status="UPLOADED" if (rich and is_member and idx <= 5) else "NONE",
            group_name_snapshot=athlete.group_name if is_member else "公开组",
        )
        db.add(run)
        db.flush()

        if rich and event.status == "ENDED":
            for cp in controls:
                if cp.seq > 3:
                    break
                gps_pass = not (cp.seq == 1 and idx % 2 == 0)
                db.add(
                    PunchAttempt(
                        run_id=run.id,
                        client_attempt_id=f"demo-{event.id}-{idx}-{cp.seq}",
                        seq=cp.seq,
                        attempt_seq=cp.seq,
                        captured_at_device=start_ms + cp.seq * 180_000,
                        captured_boot_id=boot_id,
                        captured_elapsed_ms=cp.seq * 180_000,
                        lng_gcj02=cp.lng_gcj02,
                        lat_gcj02=cp.lat_gcj02,
                        distance_m=5.0 if gps_pass else 52.0,
                        gps_pass=gps_pass,
                        photo_path=f"demo/event_{event.id}/run_{run.id}_cp_{cp.seq}.jpg",
                        content_sha256=hashlib.sha256(f"{event.id}-{run.id}-{cp.seq}".encode()).hexdigest(),
                        ocr_status="DONE",
                        ocr_code=cp.code,
                        ocr_pass=True,
                    )
                )
            if is_member and idx <= 5 and controls:
                track_points = []
                for step in range(18):
                    frac = step / 17.0
                    lng = (controls[0].lng_gcj02 or 114.41) + frac * 0.002 + math.sin(step) * 0.0002
                    lat = (controls[0].lat_gcj02 or 23.11) + frac * 0.0015 + math.cos(step) * 0.0002
                    track_points.append(
                        {
                            "lng_wgs84": round(lng - 0.0049, 6),
                            "lat_wgs84": round(lat + 0.0027, 6),
                            "accuracy_m": 6.0,
                            "elapsed_ms": step * 60_000,
                            "captured_at_device": start_ms + step * 60_000,
                        }
                    )
                blob, sha, count = _encode_track(track_points)
                db.add(
                    RunTrack(
                        owner_type="RACE",
                        owner_id=run.id,
                        event_id=event.id,
                        segment_key=f"demo-dev-{event.id}-{idx}:1:0",
                        segment_seq=0,
                        start_boot_id=boot_id,
                        start_elapsed_ms=0,
                        content_sha256=sha,
                        point_count=count,
                        cleaned_point_count=count,
                        total_distance_m=1420.0,
                        points_blob=blob,
                        uploaded_at=finish_ms + 5_000,
                    )
                )

    if with_training and athletes:
        tr_athlete = chosen[0]
        tr_start = base_time_ms + 7 * DAY_MS
        db.add(
            TrainingRun(
                event_id=event.id,
                athlete_id=tr_athlete.id,
                client_training_id=f"demo-tr-{event.id}-{tr_athlete.id}",
                status="FINISHED",
                rule_version="RETAKE_V2",
                group_name_snapshot=tr_athlete.group_name,
                started_at_device=tr_start,
                started_boot_id=f"demo-tr-boot-{event.id}",
                started_elapsed_ms=0,
                server_started_at=tr_start,
                finished_at_device=tr_start + 1_800_000,
                finished_boot_id=f"demo-tr-boot-{event.id}",
                finished_elapsed_ms=1_800_000,
                duration_ms=1_800_000,
                outcome="VALID",
                track_status="NONE",
                prepared_at=tr_start - 60_000,
                expires_at=tr_start + 7_200_000,
            )
        )


def seed_demo(db: Session, *, reset_demo: bool = False) -> dict[str, int]:
    now_ms = utc_now_ms()
    rng = random.Random(20261222)
    admin_pin_hashed = hash_admin_pin("1234")

    if reset_demo:
        demo_events = list(
            db.scalars(select(Event).where(Event.name.startswith(DEMO_NAME_PREFIX))).all()
        )
        for ev in demo_events:
            db.delete(ev)
        db.execute(delete(Athlete).where(Athlete.member_code.startswith(DEMO_MEMBER_PREFIX)))
        db.commit()

    existing_demo_count = len(
        list(db.scalars(select(Event.id).where(Event.name.startswith(DEMO_NAME_PREFIX))).all())
    )
    if existing_demo_count > 0:
        return {"skipped_existing_demo_events": existing_demo_count}

    athletes = _seed_athletes(db, now_ms)
    base_lng, base_lat = 114.415, 23.112
    created = {"published": 0, "ended": 0, "draft": 0, "deleted": 0}

    # 1. Strictly 1 PUBLISHED event (today)
    pub = Event(
        rule_version="RETAKE_V2",
        name=f"{DEMO_NAME_PREFIX}今日校园定向挑战赛",
        status="PUBLISHED",
        join_code="DEMO01",
        gps_radius_m=25,
        admin_pin_hash=admin_pin_hashed,
        map_mode="ONLINE",
        format_tag="STANDARD",
        max_runners=50,
        created_at=now_ms - 3_600_000,
        published_at=now_ms - 1_800_000,
    )
    db.add(pub)
    db.flush()
    cps, total_m = _make_course(db, pub.id, 6, base_lng, base_lat, rng)
    pub.total_distance_m = total_m
    _seed_event_runs(
        db,
        pub,
        [c for c in cps if c.kind == "CONTROL"],
        athletes,
        rich=True,
        with_training=False,
        rng=rng,
        base_time_ms=now_ms - 1_200_000,
    )
    created["published"] += 1

    # 2. 50 ENDED events (10 rich showcase + 40 lightweight)
    for i in range(50):
        rich = i < 10
        days_ago = _offset_days(i, 50)
        ended_at = now_ms - days_ago * DAY_MS - rng.randint(1, 8) * 3_600_000
        ev = Event(
            rule_version="RETAKE_V2",
            name=f"{DEMO_NAME_PREFIX}历史赛 #{i + 1:02d}" + ("（精装样板）" if rich else ""),
            status="ENDED",
            join_code=f"DM{i + 10:02d}E",
            gps_radius_m=25 if i % 3 else 40,
            admin_pin_hash=admin_pin_hashed,
            map_mode="ONLINE",
            format_tag=FORMAT_TAGS[i % len(FORMAT_TAGS)],
            max_runners=50,
            created_at=ended_at - DAY_MS,
            published_at=ended_at - 6 * 3_600_000,
            ended_at=ended_at,
            allow_post_event_training=True,
        )
        db.add(ev)
        db.flush()
        cps, total_m = _make_course(db, ev.id, rng.randint(5, 8), base_lng + i * 0.0002, base_lat, rng)
        ev.total_distance_m = total_m
        _seed_event_runs(
            db,
            ev,
            [c for c in cps if c.kind == "CONTROL"],
            athletes,
            rich=rich,
            with_training=(i < 4),
            rng=rng,
            base_time_ms=ended_at - 2 * 3_600_000,
        )
        created["ended"] += 1

    # 3. 14 active DRAFT events
    for i in range(14):
        days_ago = _offset_days(i, 14)
        ev = Event(
            rule_version="RETAKE_V2",
            name=f"{DEMO_NAME_PREFIX}筹备草稿 #{i + 1:02d}",
            status="DRAFT",
            gps_radius_m=25,
            admin_pin_hash=admin_pin_hashed,
            map_mode="ONLINE" if i % 3 != 0 else "IMAGE",
            format_tag=FORMAT_TAGS[i % len(FORMAT_TAGS)],
            max_runners=50,
            created_at=now_ms - days_ago * DAY_MS,
        )
        db.add(ev)
        db.flush()
        cps, total_m = _make_course(db, ev.id, 5, base_lng, base_lat + i * 0.0002, rng)
        ev.total_distance_m = total_m
        created["draft"] += 1

    # 4. 6 soft-deleted DRAFT events
    for i in range(6):
        ev = Event(
            rule_version="RETAKE_V2",
            name=f"{DEMO_NAME_PREFIX}已删除草稿 #{i + 1:02d}",
            status="DRAFT",
            gps_radius_m=25,
            admin_pin_hash=admin_pin_hashed,
            map_mode="ONLINE",
            format_tag=FORMAT_TAGS[i % len(FORMAT_TAGS)],
            max_runners=50,
            created_at=now_ms - (i + 5) * DAY_MS,
            deleted_at=now_ms - (i + 1) * 3_600_000,
        )
        db.add(ev)
        created["deleted"] += 1

    db.commit()
    return created


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed demo data for Orienteering Web Command Upgrade.")
    parser.add_argument("--reset-demo", action="store_true", help="Remove existing [DEMO] rows before seeding.")
    args = parser.parse_args()

    settings = Settings()
    engine = create_db_engine(settings.database_url)
    with SessionLocal(bind=engine) as db:
        summary = seed_demo(db, reset_demo=args.reset_demo)
    print(f"seed_demo result: {summary}")


if __name__ == "__main__":
    main()
