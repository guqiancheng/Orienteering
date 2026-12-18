"""Bounded background verification / OCR dispatcher and startup recovery.

Moved out of ``app.api.player`` so the player router no longer owns process-wide
worker state; ``player.py`` re-exports the public entry points used by the app
lifespan and M4-1 arbitration reruns.
"""

from __future__ import annotations

import logging
import queue
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from sqlalchemy import select

from app.config import Settings
from app.db import create_db_engine, create_session_factory, utc_now_ms
from app.domain.scoring import Attempt as ScoringAttempt
from app.domain.scoring import ClockPoint, ScoreResult, score_run
from app.models import BaseImage, Checkpoint, Event, MapLibraryAsset, PunchAttempt, Run
from app.services.db_locking import write_transaction
from app.services.ocr import OCRResult, recognize_control_code
from app.services.run_helpers import bump_state_version, control_rows
from app.services.run_results import build_result_detail
from app.services.storage import LocalDiskStorage

logger = logging.getLogger(__name__)

#: Bounded dispatcher capacity; overflow stays persisted and is retried by the sweep.
_VERIFY_QUEUE_SIZE = 64
_SWEEP_INTERVAL_SECONDS = 2.0
_WORKER_POLL_SECONDS = 0.2
_TEMP_FILE_MIN_AGE_SECONDS = 60.0

Recognizer = Callable[[str | Path, str], OCRResult]


class BackgroundVerifier:
    """Single-worker bounded dispatcher plus a periodic persistence sweep."""

    def __init__(self, settings: Settings, *, recognizer: Recognizer | None = None) -> None:
        self._storage = LocalDiskStorage(settings.data_dir)
        self._engine = create_db_engine(settings.database_url)
        self._session_factory = create_session_factory(self._engine)
        self._recognizer = recognizer
        self._queue: queue.Queue[tuple[str, int] | None] = queue.Queue(maxsize=_VERIFY_QUEUE_SIZE)
        self._pending: set[tuple[str, int]] = set()
        self._lock = threading.Lock()
        self._stopped = threading.Event()
        self._worker = threading.Thread(
            target=self._run_worker, name="orienteering-verifier", daemon=True
        )
        self._sweeper = threading.Thread(
            target=self._run_sweeper, name="orienteering-sweeper", daemon=True
        )

    def start(self) -> None:
        self._worker.start()
        self._sweeper.start()

    def stop(self) -> None:
        self._stopped.set()
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            # The worker also polls the stop event, so a full queue cannot strand it.
            pass
        self._worker.join(timeout=2.0)
        self._sweeper.join(timeout=2.0)
        self._engine.dispose()

    def submit(self, kind: str, target_id: int) -> bool:
        key = (kind, target_id)
        with self._lock:
            if key in self._pending:
                return False
            try:
                self._queue.put_nowait(key)
            except queue.Full:
                # Capacity is full: leave the persisted PENDING/VERIFYING state
                # for the next sweep instead of dropping the work.
                return False
            self._pending.add(key)
        return True

    def _run_worker(self) -> None:
        # Poll with a timeout so shutdown never depends on a queue slot being
        # free for the exit sentinel; persisted work stays for the next recovery.
        while not self._stopped.is_set():
            try:
                item = self._queue.get(timeout=_WORKER_POLL_SECONDS)
            except queue.Empty:
                continue
            if item is None:
                return
            try:
                if item[0] == "verify":
                    self._verify_run(item[1])
                else:
                    self._ocr_attempt(item[1])
            except Exception:
                logger.exception("Background %s job failed for %s", item[0], item[1])
            finally:
                with self._lock:
                    self._pending.discard(item)

    def _run_sweeper(self) -> None:
        while not self._stopped.wait(_SWEEP_INTERVAL_SECONDS):
            try:
                self.sweep_once()
            except Exception:
                logger.exception("Background verification sweep failed")

    def sweep_once(self) -> None:
        session = self._session_factory()
        try:
            run_ids = session.scalars(
                select(Run.id)
                .join(Event, Event.id == Run.event_id)
                .where(
                    Run.upload_state == "VERIFYING",
                    Run.phase == "FINISHING",
                    Event.status == "PUBLISHED",
                )
            ).all()
            for run_id in run_ids:
                self.submit("verify", int(run_id))
            attempt_ids = session.scalars(
                select(PunchAttempt.id)
                .join(Run, Run.id == PunchAttempt.run_id)
                .join(Event, Event.id == Run.event_id)
                .where(
                    PunchAttempt.ocr_status == "PENDING",
                    Run.upload_state == "READY",
                    Run.phase != "CLOSED",
                    Event.status == "PUBLISHED",
                )
            ).all()
            for attempt_id in attempt_ids:
                self.submit("ocr", int(attempt_id))
        finally:
            session.close()

    def recover(self, min_age_seconds: float | None = None) -> None:
        """Clean orphans and resume unfinished verification / arbitration OCR.

        ``min_age_seconds`` overrides the default 60s grace period so tests can
        inject a zero threshold without touching the clock. Referenced keys
        cover punch photos plus base pictures and shared map-library assets,
        so startup cleanup can never delete those protected pictures.
        """
        age_seconds = (
            _TEMP_FILE_MIN_AGE_SECONDS
            if min_age_seconds is None
            else max(0.0, float(min_age_seconds))
        )
        session = self._session_factory()
        try:
            referenced: set[str] = {
                key
                for key in session.scalars(
                    select(PunchAttempt.photo_path)
                ).all()
                if key
            }
            referenced.update(
                key for key in session.scalars(select(BaseImage.storage_key)).all() if key
            )
            referenced.update(
                key for key in session.scalars(select(MapLibraryAsset.storage_key)).all() if key
            )
        finally:
            session.close()
        self._storage.cleanup_orphan_temps(max_age_seconds=age_seconds)
        self._storage.cleanup_unreferenced(
            referenced_keys=referenced,
            prefixes=("media/",),
            min_age_seconds=age_seconds,
        )
        self.sweep_once()

    def _run_ocr(self, attempt: PunchAttempt, code: str | None) -> tuple[str, str | None, Any]:
        if code is None:
            return "FAILED", None, None
        try:
            recognize = self._recognizer or recognize_control_code
            result: OCRResult = recognize(
                self._storage.resolve_existing_path(attempt.photo_path), code
            )
        except FileNotFoundError:
            logger.warning("Attempt photo missing for attempt %s", attempt.id)
            return "FAILED", None, None
        except Exception:
            logger.exception("OCR execution failed for attempt %s", attempt.id)
            return "FAILED", None, None
        return "DONE", result.ocr_code, result.ocr_raw

    def _verify_run(self, run_id: int) -> None:
        session = self._session_factory()
        try:
            run = session.get(Run, run_id)
            if run is None:
                return
            event = session.get(Event, run.event_id)
            if event is None or event.status != "PUBLISHED":
                return
            # A run closed by exit never reopens: verification only applies to a
            # run still in FINISHING with its verification in flight.
            if (
                run.phase != "FINISHING"
                or run.upload_state != "VERIFYING"
                or run.finish_type is None
            ):
                return
            if run.started_boot_id is None or run.finished_boot_id is None:
                return

            codes = {
                checkpoint.seq: checkpoint.code for checkpoint in control_rows(session, run.event_id)
            }

            # Inference runs outside the SQLite write transaction.
            pending = list(
                session.scalars(
                    select(PunchAttempt)
                    .where(PunchAttempt.run_id == run_id, PunchAttempt.ocr_status == "PENDING")
                    .order_by(PunchAttempt.attempt_seq)
                ).all()
            )
            ocr_results: dict[int, tuple[str, str | None, Any]] = {
                attempt.id: self._run_ocr(attempt, codes.get(attempt.seq)) for attempt in pending
            }

            # Write-back re-reads the event, run and attempts after the lock is held,
            # so a race with event end keeps the original score and evidence.
            with write_transaction(session):
                run = session.get(Run, run_id)
                if run is None:
                    return
                event_status = session.scalar(
                    select(Event.status).where(Event.id == run.event_id)
                )
                if event_status != "PUBLISHED":
                    return
                if (
                    run.phase != "FINISHING"
                    or run.upload_state != "VERIFYING"
                    or run.finish_type is None
                ):
                    # Closed by exit before the write-back: drop the result.
                    return
                if run.started_boot_id is None or run.finished_boot_id is None:
                    return

                expected = list(run.expected_attempt_ids or [])
                attempts = list(
                    session.scalars(
                        select(PunchAttempt)
                        .where(PunchAttempt.run_id == run_id)
                        .order_by(PunchAttempt.attempt_seq)
                    ).all()
                )
                if not set(expected) <= {attempt.client_attempt_id for attempt in attempts}:
                    # Not actually complete; fall back to uploading and wait for the retry.
                    run.upload_state = "UPLOADING"
                    bump_state_version(session, run.event_id)
                    session.commit()
                    return

                for attempt in attempts:
                    update_result = ocr_results.get(attempt.id)
                    if update_result is None or attempt.ocr_status != "PENDING":
                        continue
                    ocr_status, ocr_code, ocr_raw = update_result
                    attempt.ocr_status = ocr_status
                    attempt.ocr_code = ocr_code
                    attempt.ocr_raw = ocr_raw
                    attempt.ocr_pass = ocr_code is not None

                scoring_attempts = [
                    ScoringAttempt(
                        attempt_id=str(attempt.id),
                        seq=attempt.seq,
                        attempt_seq=attempt.attempt_seq,
                        captured_boot_id=attempt.captured_boot_id,
                        captured_elapsed_ms=attempt.captured_elapsed_ms,
                        gps_pass=attempt.gps_pass,
                        ocr_pass=attempt.ocr_pass,
                        captured_at_device=attempt.captured_at_device,
                    )
                    for attempt in attempts
                ]
                score: ScoreResult = score_run(
                    n=len(codes),
                    started=ClockPoint(run.started_boot_id, run.started_elapsed_ms or 0),
                    finished=ClockPoint(run.finished_boot_id, run.finished_elapsed_ms or 0),
                    attempts=scoring_attempts,
                    finish_type=run.finish_type,
                    rule_version=session.get(Event, run.event_id).rule_version,
                )

                now = utc_now_ms()
                run.outcome = score.outcome
                run.duration_ms = score.duration_ms
                run.clock_anomaly = score.clock_anomaly
                run.phase = "SUBMITTED"
                run.upload_state = "READY"
                run.result_ready_at = run.result_ready_at or now
                run.last_contact_at = now
                run.result_detail = build_result_detail(
                    score,
                    {attempt.id: attempt for attempt in attempts},
                    codes,
                    expected_count=len(expected),
                    uploaded_count=len({attempt.client_attempt_id for attempt in attempts}),
                    finish_type=run.finish_type,
                )
                if score.outcome == "VALID" and score.clock_anomaly:
                    run.clock_review_state = "PENDING"
                bump_state_version(session, run.event_id)
                session.commit()
        except Exception:
            session.rollback()
            logger.exception("Run verification failed for run %s", run_id)
        finally:
            session.close()

    def _ocr_attempt(self, attempt_id: int) -> None:
        session = self._session_factory()
        try:
            attempt = session.get(PunchAttempt, attempt_id)
            if attempt is None:
                return
            run = session.get(Run, attempt.run_id)
            if run is None:
                return
            event = session.get(Event, run.event_id)
            if event is None or event.status != "PUBLISHED":
                return
            # A record closed by exit keeps its stored evidence untouched.
            if run.phase == "CLOSED":
                return
            if run.upload_state != "READY" or attempt.ocr_status != "PENDING":
                return

            code = session.scalar(
                select(Checkpoint.code).where(
                    Checkpoint.event_id == run.event_id,
                    Checkpoint.kind == "CONTROL",
                    Checkpoint.seq == attempt.seq,
                )
            )
            ocr_status, ocr_code, ocr_raw = self._run_ocr(attempt, code)

            # Re-read under the write lock: evidence is never rewritten after the
            # event ended or the attempt or run moved on during inference.
            with write_transaction(session):
                attempt = session.get(PunchAttempt, attempt_id)
                run = session.get(Run, attempt.run_id) if attempt is not None else None
                if attempt is None or run is None:
                    return
                if session.scalar(select(Event.status).where(Event.id == run.event_id)) != "PUBLISHED":
                    return
                if run.phase == "CLOSED":
                    return
                if run.upload_state != "READY" or attempt.ocr_status != "PENDING":
                    return
                attempt.ocr_status = ocr_status
                attempt.ocr_code = ocr_code
                attempt.ocr_raw = ocr_raw
                attempt.ocr_pass = ocr_code is not None
                bump_state_version(session, run.event_id)
                session.commit()
        except Exception:
            session.rollback()
            logger.exception("Arbitration OCR rerun failed for attempt %s", attempt_id)
        finally:
            session.close()


_verifier: BackgroundVerifier | None = None
_verifier_lock = threading.Lock()


def start_background_verifier(
    settings: Settings, *, recognizer: Recognizer | None = None
) -> None:
    """Start the bounded dispatcher once per process (FastAPI lifespan)."""

    global _verifier
    with _verifier_lock:
        if _verifier is None:
            _verifier = BackgroundVerifier(settings, recognizer=recognizer)
            _verifier.start()


def stop_background_verifier() -> None:
    global _verifier
    with _verifier_lock:
        if _verifier is not None:
            _verifier.stop()
            _verifier = None


def run_startup_recovery() -> None:
    """Resume unfinished verification and clean orphan storage at startup."""

    verifier = _verifier
    if verifier is None:
        return
    verifier.recover()


def queue_run_verification(run_id: int) -> bool:
    """Shared main-verification entry; returns False when the queue is full."""

    verifier = _verifier
    return verifier.submit("verify", run_id) if verifier is not None else False


def queue_ocr_rerun(attempt_id: int) -> bool:
    """Shared arbitration rerun entry used by M4-1; False when the queue is full."""

    verifier = _verifier
    return verifier.submit("ocr", attempt_id) if verifier is not None else False
