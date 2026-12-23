"""Independent, read-only checks on actual downloaded bytes, artifacts and the run's database."""
import csv
import hashlib
import io
import json
import os
import sqlite3
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageStat


def connect(root):
    db = root / "data" / "app.db"
    con = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only=ON")
    return con


def rows(root, sql, params=()):
    con = connect(root)
    try:
        return [dict(r) for r in con.execute(sql, params)]
    finally:
        con.close()


# The heat card follows variable-height title, metrics, podium and analytics sections.
POSTER_PAD = 40
HEATMAP_HEIGHT = 360
HEATMAP_CARD_PAD = 24
HEAT_DELTA = 48 + 72 + HEATMAP_HEIGHT
CARD_BORDER = (38, 52, 78)


def _heat_band(image):
    # Locate the 360px card by its straight top/bottom and side borders. Other
    # purple elements (hero, podium and legend) must not become the sample area.
    pixels = image.load()
    x = image.width // 2
    candidates = []
    for top in range(image.height - HEATMAP_HEIGHT):
        bottom = top + HEATMAP_HEIGHT
        if (pixels[x, top] == CARD_BORDER and pixels[x, bottom] == CARD_BORDER
                and pixels[POSTER_PAD, top + HEATMAP_HEIGHT // 2] == CARD_BORDER
                and pixels[image.width - POSTER_PAD, top + HEATMAP_HEIGHT // 2] == CARD_BORDER):
            band = (POSTER_PAD + HEATMAP_CARD_PAD, top + HEATMAP_CARD_PAD,
                    image.width - POSTER_PAD - HEATMAP_CARD_PAD, bottom - HEATMAP_CARD_PAD)
            if _heat_pixels(image, band):
                candidates.append(band)
    assert len(candidates) == 1, f"expected one heat card, found {len(candidates)}"
    return candidates[0]


def _heat_pixels(image, band):
    # Cells interpolate CARD (16, 24, 40) towards ACCENT (166, 38, 170).
    return sum(1 for r, g, b in image.crop(band).getdata()
               if r > g + 20 and b > g + 40)


def downloads(root):
    raw = (root / "results.csv").read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf")
    parsed = list(csv.DictReader(io.StringIO(raw.decode("utf-8-sig"), newline="")))
    assert len(parsed) == 4 and len({row["run_id"] for row in parsed}) == 4
    assert all(None not in row and row["effective_duration_ms"] == "180000" for row in parsed)
    assert {row["player_name"] for row in parsed} == {"张明", "李华", "'+小林", '王"强,甲'}
    assert sorted(row["entry_mode"] for row in parsed) == ["LIGHTWEIGHT"] * 2 + ["MEMBER"] * 2
    images = {}
    heights = []
    for name in ["plain.png", "heat.png"]:
        path = root / name
        assert path.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
        with Image.open(path) as image:
            image.load()
            assert image.width == 1080 and 500 < image.height <= 12000000 // 1080
            rgb = image.convert("RGB")
            assert max(ImageStat.Stat(rgb).stddev) > 10
            heights.append(image.height)
            images[name] = rgb
    band = _heat_band(images["heat.png"])
    assert heights[1] >= heights[0] + HEAT_DELTA, heights
    assert heights[0] > band[3], heights
    assert _heat_pixels(images["heat.png"], band) > 0, "heat poster must draw heat cells"
    assert _heat_pixels(images["plain.png"], band) == 0, "plain poster must not draw heat cells"


def snapshot(root, event, purged):
    data = root / "data"
    con = connect(root)
    try:
        found = con.execute("""select photo_path, lng_wgs84, lat_wgs84, lng_gcj02, lat_gcj02, accuracy_m
            from punch_attempts join runs on run_id=runs.id where event_id=?""", (event,)).fetchall()
        assert len(found) == 8
        if purged:
            assert all(tuple(r) == ("", None, None, None, None, None) for r in found)
        else:
            assert all(r[1] and (data / r[0]).is_file() for r in found)
        tracks = [dict(r) for r in con.execute("select * from run_tracks order by id")]
        scores = [dict(r) for r in con.execute("select id,outcome,phase from runs order by id")]
        assert tracks and scores
    finally:
        con.close()
    dirs = [data / "media", data / "artifacts"]
    hashes = {f.relative_to(data).as_posix(): hashlib.sha256(f.read_bytes()).hexdigest()
              for d in dirs for f in d.rglob("*") if f.is_file()}
    assert any("map-library/" in k for k in hashes)
    assert any("base-image/" in k for k in hashes)
    assert any("artifacts/" in k for k in hashes)
    return dict(files=hashes, tracks=hashlib.sha256(repr(tracks).encode()).hexdigest(), scores=scores)


def png(root, args):
    source, saved, digest = args
    raw = (root / saved).read_bytes()
    assert raw[:8] == b"\x89PNG\r\n\x1a\n"
    assert hashlib.sha256(raw).hexdigest() == digest
    with Image.open(root / source) as uploaded, Image.open(root / saved) as stored:
        uploaded.load()
        stored.load()
        assert uploaded.size == stored.size == (960, 640)
        diff = ImageChops.difference(uploaded.convert("RGBA"), stored.convert("RGBA"))
        assert diff.getbbox() is None
        print(json.dumps({"width": stored.width, "height": stored.height, "pixels": "identical"}))


def detail_of(run):
    return json.loads(run["result_detail"]) if run["result_detail"] else None


def s01(root, event_id, expected_codes):
    event = rows(root, "select * from events where id=?", (event_id,))[0]
    assert event["status"] == "ENDED" and event["map_mode"] == "IMAGE"
    artifacts = json.loads(event["artifacts_meta"] or "{}")
    for name in ["map_player.png", "map_player.pdf", "map_staff.png", "map_staff.pdf",
                 "cards.pdf", "join_qr.png"]:
        assert artifacts[name]["status"] == "READY", name
        assert (root / "data" / artifacts[name]["path"]).is_file(), name
    members = rows(root, "select member_code, name, group_name from athletes order by member_code")
    assert [tuple(m.values()) for m in members] == [
        ("S01001", "陈晨", "A组"), ("S01002", "林晓", "B组"), ("S01004", "无组散员", None),
    ], members
    runs = rows(root, "select * from runs where event_id=? order by id", (event_id,))
    assert len(runs) == 2, len(runs)
    member = next(r for r in runs if r["entry_mode"] == "MEMBER")
    light = next(r for r in runs if r["entry_mode"] == "LIGHTWEIGHT")
    assert member["player_name"] == "陈晨" and member["athlete_id"] is not None
    assert member["group_name_snapshot"] == "A组"
    assert light["player_name"] == "赵敏" and light["athlete_id"] is None
    assert light["group_name_snapshot"] is None
    assert len(member["bib"]) == 3 and len(light["bib"]) == 3 and member["bib"] != light["bib"]
    for run in runs:
        assert run["outcome"] == "VALID" and run["finish_type"] == "FINISHED"
        assert run["upload_state"] == "READY" and run["phase"] == "CLOSED"
        assert run["appeal_state"] in ("CONFIRMED", "AUTO_LOCKED")
        detail = detail_of(run)
        assert [c["passed"] for c in detail["controls"]] == [True, True]
        assert [c["expected_code"] for c in detail["controls"]] == expected_codes
        assert detail["uploaded_count"] == detail["expected_count"] == 2
    print(json.dumps({"event": event_id, "join_code": event["join_code"],
                      "bibs": sorted([member["bib"], light["bib"]]),
                      "member_group": member["group_name_snapshot"], "modes": ["LIGHTWEIGHT", "MEMBER"]}))


def s02(root, event_id):
    runs = rows(root, "select * from runs where event_id=? order by id", (event_id,))
    assert len(runs) == 4, len(runs)
    by_name = {r["player_name"]: r for r in runs}
    confirmed = by_name["陈晨"]
    assert confirmed["entry_mode"] == "MEMBER" and confirmed["outcome"] == "VALID"
    assert confirmed["phase"] == "CLOSED" and confirmed["appeal_state"] == "CONFIRMED"
    logged_out = by_name["林晓"]
    assert logged_out["entry_mode"] == "MEMBER" and logged_out["outcome"] == "INVALID"
    assert logged_out["appeal_state"] == "NONE" and logged_out["phase"] != "CLOSED"
    abandoned = by_name["孙浩"]
    assert abandoned["finish_type"] == "ABANDONED" and abandoned["outcome"] == "ABANDONED"
    assert abandoned["upload_state"] == "READY" and abandoned["registration_cancelled_at"] is None
    left_verifying = by_name["周杰"]
    assert left_verifying["outcome"] == "VALID" and left_verifying["finish_type"] == "FINISHED"
    assert left_verifying["finish_type"] != "ABANDONED"
    assert left_verifying["upload_state"] == "READY"
    assert sum(1 for r in runs if r["outcome"] == "ABANDONED") == 1
    print(json.dumps({"event": event_id, "runs": [
        {"name": r["player_name"], "mode": r["entry_mode"], "outcome": r["outcome"],
         "phase": r["phase"], "appeal": r["appeal_state"]} for r in runs]}))


def s03(root, event_id, run_id, sha_file, forbidden_file):
    first_segment_sha = (root / sha_file).read_text(encoding="utf-8").strip()
    forbidden = set(json.loads((root / forbidden_file).read_text(encoding="utf-8") or "[]"))
    runs = rows(root, "select * from runs where event_id=? and id=?", (event_id, run_id))
    assert len(runs) == 1
    run = runs[0]
    assert run["entry_mode"] == "MEMBER" and run["athlete_id"] is not None
    assert run["player_name"] == "陈晨" and run["group_name_snapshot"] == "A组"
    same_athlete = rows(root, "select id from runs where event_id=? and athlete_id=?",
                        (event_id, run["athlete_id"]))
    assert len(same_athlete) == 1
    assert run["outcome"] == "VALID" and run["phase"] == "CLOSED"
    assert run["upload_state"] == "READY" and run["finish_type"] == "FINISHED"
    tracks = rows(root, "select * from run_tracks where run_id=? order by segment_seq", (run_id,))
    assert len(tracks) == 2, len(tracks)
    first, second = tracks
    assert first["content_sha256"] == first_segment_sha, (first["content_sha256"], first_segment_sha)
    assert first["segment_seq"] < second["segment_seq"]
    assert first["segment_key"] != second["segment_key"]
    assert first["start_boot_id"] != second["start_boot_id"]
    attempts = rows(root, "select * from punch_attempts where run_id=? order by attempt_seq", (run_id,))
    assert [a["attempt_seq"] for a in attempts] == [1, 2], [a["attempt_seq"] for a in attempts]
    assert all(a["photo_path"] and (root / "data" / a["photo_path"]).is_file() for a in attempts)
    assert not ({a["client_attempt_id"] for a in attempts} & forbidden), "old device attempts must not migrate"
    assert run["track_status"] == "UPLOADED", run["track_status"]
    detail = detail_of(run)
    assert [c["passed"] for c in detail["controls"]] == [True, True]
    assert detail["uploaded_count"] == detail["expected_count"] == 2
    codes = [r["code"] for r in rows(
        root, "select code from checkpoints where event_id=? and kind='CONTROL' order by seq", (event_id,))]
    assert codes == ["A7", "T4"]
    takeover = rows(root, "select count(*) as n from takeover_codes where run_id=?", (run_id,))
    assert takeover[0]["n"] >= 1
    segs = rows(root, "select owner_type, segment_key, segment_seq, start_boot_id from run_tracks "
                      "where run_id=? order by segment_seq", (run_id,))
    assert [s["owner_type"] for s in segs] == ["RACE", "RACE"]
    print(json.dumps({"run_id": run_id, "bib": run["bib"], "segments": len(tracks),
                      "gap_at": second["segment_key"], "attempts": len(attempts)}))


def scores(root, run_id):
    run = rows(root, "select * from runs where id=?", (int(run_id),))[0]
    print(json.dumps({k: run[k] for k in (
        "outcome", "phase", "appeal_state", "resolve_note", "clock_anomaly", "clock_review_state",
        "approved_duration_ms", "result_ready_at",
    )} | {"detail_sha": hashlib.sha256((run["result_detail"] or "").encode()).hexdigest()},
        ensure_ascii=False, sort_keys=True))


def s04(root, event_id):
    event = rows(root, "select * from events where id=?", (event_id,))[0]
    assert event["status"] == "ENDED" and event["photo_purged_at"] is None
    runs = rows(root, "select * from runs where event_id=? order by id", (event_id,))
    by_name = {r["player_name"]: r for r in runs}
    assert len(runs) == 5, len(runs)
    retake = by_name["陈晨"]
    assert retake["outcome"] == "VALID" and retake["phase"] == "CLOSED"
    assert retake["appeal_state"] == "CONFIRMED"
    detail = detail_of(retake)
    assert [c["passed"] for c in detail["controls"]] == [True, True]
    first_attempts = rows(root, "select attempt_seq from punch_attempts where run_id=? and seq=1 "
                                "order by attempt_seq", (retake["id"],))
    assert len(first_attempts) >= 2, first_attempts
    adopted = detail["controls"][0]["adopted_attempt"]
    assert adopted["ocr_pass"] is True and adopted["gps_pass"] is False
    assert adopted["attempt_seq"] == first_attempts[-1]["attempt_seq"]

    appealed = by_name["林晓"]
    assert appealed["outcome"] == "INVALID" and appealed["phase"] == "CLOSED"
    assert appealed["appeal_state"] == "REJECTED" and appealed["appeal_reason"]
    assert appealed["resolve_note"]

    clock = by_name["周杰"]
    assert clock["clock_anomaly"] == 1 and clock["clock_review_state"] == "APPROVED"
    assert clock["outcome"] == "VALID" and clock["phase"] == "CLOSED"
    assert clock["approved_duration_ms"] and clock["approved_duration_ms"] != clock["duration_ms"]
    assert clock["appeal_state"] == "CONFIRMED"

    drift = by_name["吴瑶"]
    assert drift["outcome"] == "VALID" and drift["phase"] == "CLOSED"
    drift_detail = detail_of(drift)
    assert all(not c["adopted_attempt"]["gps_pass"] for c in drift_detail["controls"])
    assert all(c["adopted_attempt"]["ocr_pass"] for c in drift_detail["controls"])
    assert all(c["passed"] for c in drift_detail["controls"])

    missing = by_name["孙浩"]
    assert missing["outcome"] == "INVALID"
    missing_detail = detail_of(missing)
    assert missing_detail["controls"][0]["failure_reason"] == "MISSING"
    assert missing_detail["controls"][1]["passed"] is True
    assert any(r["appeal_state"] == "AUTO_LOCKED" for r in runs if r["player_name"] == "孙浩")

    history = json.loads((root / "history.json").read_text(encoding="utf-8"))
    assert history["registered_count"] == 5
    assert history["finished_count"] == 5 and history["valid_count"] == 3
    assert history["control_count"] == 2
    # independent recomputation from stored result_detail
    buckets = {1: {"total": 0, "passed": 0, "missing": 0}, 2: {"total": 0, "passed": 0, "missing": 0}}
    leg_samples = {1: [], 2: [], 3: []}
    for run in runs:
        detail = detail_of(run)
        assert detail is not None
        for control in detail["controls"]:
            seq = control["seq"]
            buckets[seq]["total"] += 1
            buckets[seq]["passed"] += int(control["passed"] is True)
            buckets[seq]["missing"] += int(control["failure_reason"] == "MISSING")
        if run["clock_anomaly"] or not run["result_detail"]:
            continue
        adopted = {c["seq"]: c["adopted_attempt"] for c in detail["controls"] if c["passed"]}
        points = {0: (run["started_elapsed_ms"], run["started_boot_id"]),
                  1: (adopted[1]["captured_elapsed_ms"], adopted[1]["captured_boot_id"]) if 1 in adopted else None,
                  2: (adopted[2]["captured_elapsed_ms"], adopted[2]["captured_boot_id"]) if 2 in adopted else None,
                  3: (run["finished_elapsed_ms"], run["finished_boot_id"])}
        for leg in (1, 2, 3):
            a, b = points[leg - 1], points[leg]
            if a and b and a[1] == b[1] and b[0] >= a[0]:
                leg_samples[leg].append(b[0] - a[0])
    stats = {row["seq"]: row for row in history["control_stats"]}
    for seq, bucket in buckets.items():
        row = stats[seq]
        assert row["total"] == bucket["total"] and row["passed"] == bucket["passed"]
        assert row["failed"] == bucket["total"] - bucket["passed"]
        assert row["missing"] == bucket["missing"]
        assert abs(row["pass_rate"] - bucket["passed"] / bucket["total"]) < 1e-9
    legs = {row["leg_index"]: row for row in history["leg_stats"]}
    for leg, samples in leg_samples.items():
        row = legs[leg]
        assert row["sample_count"] == len(samples), (leg, row, samples)
        if samples:
            assert abs(row["avg_duration_ms"] - sum(samples) / len(samples)) < 1e-6
            assert row["min_duration_ms"] == min(samples) and row["max_duration_ms"] == max(samples)
        assert row["distance_m"] is not None and row["distance_m"] > 0
    print(json.dumps({"event": event_id, "runs": len(runs),
                      "control_stats": history["control_stats"],
                      "leg_samples": {k: len(v) for k, v in leg_samples.items()},
                      "valid": history["valid_count"]}))


def s06(root, event_id, training_run_id, mock_run_id, before_facts, after_facts):
    before = json.loads((root / before_facts).read_text(encoding="utf-8"))
    after = json.loads((root / after_facts).read_text(encoding="utf-8"))
    assert before["state_version"] == after["state_version"]
    assert before["runs"] == after["runs"] and before["leaderboard"] == after["leaderboard"]
    assert before["max_runners"] == after["max_runners"] and before["capacity"] == after["capacity"]
    assert before["media"] == after["media"], "training must not add photo or map media"
    event = rows(root, "select * from events where id=?", (event_id,))[0]
    assert event["state_version"] == after["state_version"]
    runs = rows(root, "select * from training_runs where event_id=? order by id", (event_id,))
    run = next(r for r in runs if r["id"] == training_run_id)
    assert run["athlete_id"] is not None and run["status"] == "SUBMITTED"
    assert run["outcome"] == "VALID", run["outcome"]
    detail = json.loads(run["punch_detail"] or "[]")
    assert isinstance(detail, list) and len(detail) == 2, detail
    first, second = detail
    assert first["seq"] == 1 and first["passed"] is True
    coarse = [a for a in first["attempts"] if a["gps_pass"] is False]
    assert coarse and all((a["accuracy_m"] or 0) > 50 for a in coarse), first["attempts"]
    assert first["attempts"][-1]["gps_pass"] is True and first["attempts"][-1]["accuracy_m"] <= 50
    assert second["seq"] == 2 and second["passed"] is True
    assert all(a["gps_pass"] is True for a in second["attempts"])
    assert all(a["is_mock_location"] is False for item in detail for a in item["attempts"])
    assert all(a["gps_provider"] == "gps" for a in second["attempts"])
    mock = next(r for r in runs if r["id"] == mock_run_id)
    assert mock["outcome"] == "INVALID", mock["outcome"]
    mock_detail = json.loads(mock["punch_detail"] or "[]")
    assert mock_detail and all(item["passed"] is False for item in mock_detail)
    for item in mock_detail:
        for attempt in item["attempts"]:
            assert attempt["gps_pass"] is False and attempt["is_mock_location"] is False
            assert attempt["lng_wgs84"] is None and attempt["lat_wgs84"] is None
    print(json.dumps({"training_run": training_run_id, "outcome": run["outcome"],
                      "punches": [len(item["attempts"]) for item in detail],
                      "mock_run": mock_run_id, "mock_outcome": mock["outcome"],
                      "state_version": event["state_version"]}))


def main():
    root = Path(os.environ["SIM_DIR"])
    cmd, *args = sys.argv[1:]
    if cmd == "downloads":
        downloads(root)
    elif cmd == "png":
        png(root, args)
    elif cmd in ("before", "after"):
        print(json.dumps(snapshot(root, int(args[0]), cmd == "after")))
    elif cmd == "s01":
        s01(root, int(args[0]), args[1].split(","))
    elif cmd == "s02":
        s02(root, int(args[0]))
    elif cmd == "s03":
        s03(root, int(args[0]), int(args[1]), args[2], args[3])
    elif cmd == "scores":
        scores(root, args[0])
    elif cmd == "s04":
        s04(root, int(args[0]))
    elif cmd == "s06":
        s06(root, int(args[0]), int(args[1]), int(args[2]), args[3], args[4])
    else:
        raise ValueError(cmd)


if __name__ == "__main__":
    main()
