"""G28 90,000-point coach analysis benchmark (heavy).

Mirrors the deterministic unit bound test but runs over real HTTP against an
isolated live uvicorn server and adds the two checks that belong on a baseline
machine:

* 3 consecutive samples with **p95 < 1.5 s** (GATE-V2.2-AUTO / G28).
* A SQLite native memory probe via the SQLite C API (``sqlite3_memory_used`` /
  ``sqlite3_memory_highwater``) around the analysis request, covering the
  ``V2-COACH-ANALYSIS-BACKEND`` R3 T2 memo about the window query carrying
  ``points_blob``.

Machine details (CPU/RAM/SQLite version), per-sample timings, p95 and the
native memory high-water mark are printed and, when
``PRE_DEVICE_GATES_METRICS_DIR`` is set, written as ``g28.json`` for the
unified gate summary report.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import gzip
import hashlib
import json
import os
import platform
import sqlite3
import statistics
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import select

from app.db import create_session_factory
from app.models import Athlete, Checkpoint, Event, Run, RunTrack
from app.services.admin_pin import hash_admin_pin
from app.services.athlete_auth import hash_pin as hash_athlete_pin
from app.services.run_tokens import derive_run_token, token_digest
from tests.heavy.helpers import API, admin_login

pytestmark = pytest.mark.heavy

OWNER_COUNT = 3
POINT_COUNT_PER_OWNER = 30_000
TOTAL_POINTS = OWNER_COUNT * POINT_COUNT_PER_OWNER
P95_THRESHOLD_MS = 1_500.0
#: Bounded native peak for the 90k-point read; a full-table blob copy would be
#: tens of MB, while the bounded streaming query stays in single-digit MB.
SQLITE_NATIVE_PEAK_MB_MAX = 64.0

_START_GCJ = (116.3900, 39.9000)
_CONTROLS_GCJ = [
    (1, "31", 116.3940, 39.9040),
    (2, "32", 116.3980, 39.9080),
]
_FINISH_GCJ = (116.4020, 39.9120)


def _total_ram_mb() -> float | None:
    try:
        if sys.platform == "win32":
            class MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = MemoryStatusEx()
            status.dwLength = ctypes.sizeof(MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return round(status.ullTotalPhys / (1024 * 1024), 0)
            return None
        meminfo = Path("/proc/meminfo")
        if meminfo.is_file():
            for line in meminfo.read_text(encoding="utf-8").splitlines():
                if line.startswith("MemTotal:"):
                    return round(int(line.split()[1]) / 1024, 0)
    except Exception:  # pragma: no cover - best-effort environment banner
        return None
    return None


def _load_sqlite_library() -> ctypes.CDLL:
    candidates: list[str] = []
    found = ctypes.util.find_library("sqlite3")
    if found:
        candidates.append(found)
    if sys.platform == "win32":
        candidates.extend(["sqlite3.dll", str(Path(sys.base_prefix) / "DLLs" / "sqlite3.dll")])
    elif sys.platform == "darwin":
        candidates.extend(["libsqlite3.dylib", "/usr/lib/libsqlite3.dylib"])
    else:
        candidates.extend(["libsqlite3.so.0", "libsqlite3.so"])
    for candidate in candidates:
        try:
            library = ctypes.CDLL(candidate)
            break
        except OSError:
            continue
    else:
        raise RuntimeError(f"Unable to load SQLite native library from {candidates!r}")

    library.sqlite3_memory_used.restype = ctypes.c_int64
    library.sqlite3_memory_used.argtypes = []
    library.sqlite3_memory_highwater.restype = ctypes.c_int64
    library.sqlite3_memory_highwater.argtypes = [ctypes.c_int]
    return library


def _generate_points(owner_index: int, count: int) -> list[dict[str, Any]]:
    base_lng = 116.3900 + owner_index * 0.001
    base_lat = 39.9000
    return [
        {
            "lng_wgs84": base_lng + (index % 1000) * 1e-5,
            "lat_wgs84": base_lat + (index // 1000) * 1e-5,
            "accuracy_m": 5.0,
            "elapsed_ms": index * 1000,
            "captured_at_device": 1_700_000_000_000 + index * 1000,
        }
        for index in range(count)
    ]


def _seed_event(db: Any) -> Event:
    event = Event(
        name="G28 九万点分析基准赛",
        status="ENDED",
        rule_version="RETAKE_V2",
        gps_radius_m=30,
        admin_pin_hash=hash_admin_pin("1234"),
        map_mode="ONLINE",
        total_distance_m=400.0,
        state_version=3,
        max_runners=50,
        published_at=1_699_990_000_000,
        ended_at=1_700_000_000_000,
        allow_post_event_training=True,
    )
    db.add(event)
    db.flush()
    rows = [
        Checkpoint(
            event_id=event.id, kind="START", seq=0, lng_gcj02=_START_GCJ[0], lat_gcj02=_START_GCJ[1]
        ),
        *(
            Checkpoint(
                event_id=event.id,
                kind="CONTROL",
                seq=seq,
                code=code,
                lng_gcj02=lng,
                lat_gcj02=lat,
            )
            for seq, code, lng, lat in _CONTROLS_GCJ
        ),
        Checkpoint(
            event_id=event.id, kind="FINISH", seq=3, lng_gcj02=_FINISH_GCJ[0], lat_gcj02=_FINISH_GCJ[1]
        ),
    ]
    db.add_all(rows)
    db.flush()
    return event


def _seed_race_run(db: Any, settings: Any, event: Event, athlete: Athlete, index: int) -> Run:
    run = Run(
        event_id=event.id,
        player_name=f"基准选手{index + 1}",
        bib=f"G28-{index + 1}",
        join_request_id=f"g28-join-{index + 1}",
        device_id=f"g28-device-{index + 1}",
        token_hash="pending",
        token_version=1,
        phase="CLOSED",
        outcome="VALID",
        upload_state="READY",
        finish_type="FINISHED",
        started_at_device=1_700_000_000_000,
        finished_at_device=1_700_000_200_000,
        started_boot_id=f"boot-{index}",
        finished_boot_id=f"boot-{index}",
        started_elapsed_ms=None,
        finished_elapsed_ms=None,
        clock_anomaly=False,
        entry_mode="MEMBER",
        athlete_id=athlete.id,
        track_status="UPLOADED",
        expected_track_segments=[f"dev{index}:boot-{index}:0"],
    )
    db.add(run)
    db.flush()
    token = derive_run_token(settings, event.id, run.id, run.token_version)
    run.token_hash = token_digest(token)
    db.flush()
    return run


def _seed_track(db: Any, run: Run, index: int) -> int:
    points = _generate_points(index, POINT_COUNT_PER_OWNER)
    raw = "\n".join(json.dumps(point, separators=(",", ":")) for point in points).encode("utf-8")
    compressed = gzip.compress(raw)
    track = RunTrack(
        owner_type="RACE",
        run_id=run.id,
        event_id=run.event_id,
        training_run_id=None,
        segment_key=f"dev{index}:boot-{index}:0",
        segment_seq=1,
        start_boot_id=f"boot-{index}",
        start_elapsed_ms=1000,
        content_sha256=hashlib.sha256(raw).hexdigest(),
        point_count=len(points),
        cleaned_point_count=len(points),
        total_distance_m=200.0,
        points_blob=compressed,
        uploaded_at=1_000 + index,
    )
    db.add(track)
    db.flush()
    return len(compressed)


def _emit_metrics(payload: dict[str, Any]) -> None:
    out_dir = os.getenv("PRE_DEVICE_GATES_METRICS_DIR", "").strip()
    if not out_dir:
        return
    target = Path(out_dir)
    target.mkdir(parents=True, exist_ok=True)
    (target / "g28.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def _p95_ms(samples_ms: list[float]) -> float:
    ordered = sorted(samples_ms)
    index = min(len(ordered) - 1, max(0, (95 * len(ordered) + 99) // 100 - 1))
    return ordered[index]


def test_g28_analysis_90k_points_three_samples_p95_and_sqlite_memory(
    http, live_server, capsys
) -> None:
    settings = live_server.settings
    session_factory = create_session_factory(live_server.engine)
    now = 1_700_000_000_000
    blob_bytes = 0
    with session_factory() as db:
        event = _seed_event(db)
        athlete = Athlete(
            member_code="G28A001",
            name="基准队员甲",
            group_name="A组",
            pin_hash=hash_athlete_pin("2468"),
            token_version=1,
            is_active=True,
            created_at=now,
            updated_at=now,
        )
        db.add(athlete)
        db.flush()
        runs = [_seed_race_run(db, settings, event, athlete, index) for index in range(OWNER_COUNT)]
        blob_bytes = sum(_seed_track(db, run, index) for index, run in enumerate(runs))
        db.commit()
        event_id = event.id
        assert db.scalar(select(Run).where(Run.event_id == event_id).limit(1)) is not None

    admin = admin_login(http)
    probe = _load_sqlite_library()

    samples_ms: list[float] = []
    native_peaks_bytes: list[int] = []
    native_deltas_bytes: list[int] = []
    body: dict[str, Any] = {}
    for sample_index in range(3):
        probe.sqlite3_memory_highwater(1)
        baseline_used = int(probe.sqlite3_memory_used())
        started = time.perf_counter()
        response = http.get(
            f"{API}/admin/events/{event_id}/analysis",
            headers=admin,
            params={"scope": "RACE"},
        )
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        peak_used = int(probe.sqlite3_memory_highwater(0))
        samples_ms.append(round(elapsed_ms, 2))
        native_peaks_bytes.append(peak_used)
        native_deltas_bytes.append(max(0, peak_used - baseline_used))
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["point_count"] == TOTAL_POINTS, sample_index
        assert body["track_count"] == OWNER_COUNT, sample_index
        assert body["segment_count"] == OWNER_COUNT, sample_index
        assert sum(body["heatmap"]["values"]) == pytest.approx(TOTAL_POINTS), sample_index
        assert len(body["previews"]) == OWNER_COUNT, sample_index

    p95 = round(_p95_ms(samples_ms), 2)
    native_peak_mb = round(max(native_peaks_bytes) / (1024 * 1024), 2)
    native_delta_mb = round(max(native_deltas_bytes) / (1024 * 1024), 2)
    machine = {
        "platform": platform.platform(),
        "python": platform.python_version(),
        "sqlite": sqlite3.sqlite_version,
        "cpu_count": os.cpu_count(),
        "cpu": platform.processor() or os.environ.get("PROCESSOR_IDENTIFIER", ""),
        "ram_mb": _total_ram_mb(),
    }
    report = {
        "gate": "G28",
        "status": "passed",
        "points": TOTAL_POINTS,
        "owners": OWNER_COUNT,
        "blob_bytes": blob_bytes,
        "samples_ms": samples_ms,
        "p95_ms": p95,
        "mean_ms": round(statistics.fmean(samples_ms), 2),
        "native_peak_mb": native_peak_mb,
        "native_delta_mb": native_delta_mb,
        "thresholds": {
            "p95_ms_max": P95_THRESHOLD_MS,
            "sqlite_native_peak_mb_max": SQLITE_NATIVE_PEAK_MB_MAX,
        },
        "threshold_results": {
            "p95_ms": p95 < P95_THRESHOLD_MS,
            "sqlite_native_peak_mb": max(native_peaks_bytes) < SQLITE_NATIVE_PEAK_MB_MAX * 1024 * 1024,
        },
        "machine": machine,
    }
    _emit_metrics(report)
    with capsys.disabled():
        print("\n[G28] " + json.dumps(report, ensure_ascii=False))

    assert report["threshold_results"]["p95_ms"] is True, report
    assert report["threshold_results"]["sqlite_native_peak_mb"] is True, report
