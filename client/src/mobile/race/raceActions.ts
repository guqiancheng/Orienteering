import type { ClockSnapshot } from '../native/clock';
import { assertSeq, assertSnapshot, RaceStoreError } from './raceErrors';
import { hasAttemptForEveryControl, normalizeGps } from './raceData';
import { bumpSessionGeneration } from './session';
import {
  createInitialRaceData,
  type AttemptGps,
  type EntryMode,
  type FinishReceipt,
  type FinishType,
  type PendingCapture,
  type RaceAttempt,
  type RaceData,
  type RaceEventRef,
  type RaceRunRef,
  type UploadQueueState,
} from './types';

interface CompleteCaptureInput {
  attemptId: string;
  photoFile?: string;
  mimeType?: string;
  gps?: AttemptGps | null;
  snapshot: ClockSnapshot;
}

interface StagePendingPhotoInput {
  attemptId: string;
  photoFile: string;
  mimeType?: string;
}

export interface RaceActions {
  ensureDeviceId(): string;
  applyJoinResult(input: {
    event: RaceEventRef;
    run: RaceRunRef;
    joinRequestId: string;
    entryMode?: EntryMode;
  }): void;
  startRun(snapshot: ClockSnapshot): void;
  reserveCapture(seq: number, snapshot: ClockSnapshot): PendingCapture;
  stagePendingPhoto(input: StagePendingPhotoInput): PendingCapture;
  completeCapture(input: CompleteCaptureInput): RaceAttempt;
  discardPendingCapture(attemptId?: string, reason?: string): void;
  navigate(seq: number): void;
  markFinished(type: FinishType, snapshot: ClockSnapshot): void;
  markStartReported(): void;
  applyReceipt(receipt: FinishReceipt): void;
  markAttemptUploaded(attemptId: string, uploadedAt: number): void;
  markAttemptConflict(attemptId: string, message: string): void;
  setUploadStatus(patch: Partial<UploadQueueState>): void;
  markEventEnded(): void;
  markTrackRecordingStarted(): void;
  sealTrackSegments(files: string[], keys: string[]): void;
  markTrackSealPending(files: string[], keys: string[] | null, error: string): void;
  markTrackFileUploaded(file: string, segmentKey?: string): void;
  completeTrackFileCleanup(file: string): void;
  completeTrackUpload(): void;
  abortTrackUpload(status: 'window_closed' | 'auth_failed'): void;
  markTrackConflict(message: string): void;
  setTrackUploadState(
    patch: Partial<
      Pick<
        RaceData,
        | 'pendingTrackFiles'
        | 'pendingTrackCleanupFiles'
        | 'uploadedTrackKeys'
        | 'expectedSegmentKeys'
        | 'trackSealPending'
        | 'trackSealError'
        | 'trackUploadComplete'
        | 'trackUploadStatus'
        | 'trackUploadError'
        | 'trackNextRetryAt'
      >
    >,
  ): void;
  /** Freezes the current session: every ticket issued before this call is stale. */
  invalidateSession(): number;
  resetAll(): void;
}

export type RaceState = RaceData & RaceActions;

type RaceSetState = (
  partial: Partial<RaceState> | ((state: RaceState) => Partial<RaceState>),
) => void;

export interface RaceActionContext {
  get: () => RaceState;
  set: RaceSetState;
  now: () => number;
  idFactory: () => string;
}

export function createRaceActions({ get, set, now, idFactory }: RaceActionContext): RaceActions {
  return {
    ensureDeviceId(): string {
      const current = get().deviceId;
      if (current) {
        return current;
      }
      const deviceId = idFactory();
      set({ deviceId, updatedAtWallMs: now() });
      return deviceId;
    },

    applyJoinResult(input): void {
      const state = get();
      if (state.run && input.run && state.run.runId === input.run.runId) {
        // Idempotent re-join retry or takeover token rotation on the same run:
        // keep every captured attempt, and re-arm auth-failed uploads if token changed.
        const tokenRotated = input.run.runToken !== state.run.runToken;
        const resetAuth = tokenRotated && state.upload.status === 'auth_failed';
        set({
          entryMode: input.entryMode ?? state.entryMode,
          event: input.event,
          run: input.run,
          joinRequestId: input.joinRequestId,
          upload: resetAuth
            ? { ...state.upload, status: 'idle', lastError: null, nextRetryAt: null }
            : state.upload,
          updatedAtWallMs: now(),
        });
        return;
      }
      // A different run replaces the session: callbacks of the previous run are now stale.
      bumpSessionGeneration();
      const entryMode = input.entryMode ?? 'LIGHTWEIGHT';
      set({
        ...createInitialRaceData(now()),
        deviceId: state.deviceId,
        entryMode,
        trackUploadComplete: entryMode === 'MEMBER' ? false : true,
        joinRequestId: input.joinRequestId,
        event: input.event,
        run: input.run,
        view: 'race',
      });
    },

    startRun(snapshot): void {
      assertSnapshot(snapshot);
      const state = get();
      if (!state.run) {
        throw new RaceStoreError('NO_RUN');
      }
      if (state.startSnapshot) {
        if (
          state.startSnapshot.bootId === snapshot.bootId &&
          state.startSnapshot.elapsedMs === snapshot.elapsedMs
        ) {
          return;
        }
        throw new RaceStoreError('ALREADY_STARTED');
      }
      if (state.localStopped) {
        throw new RaceStoreError('ALREADY_FINISHED');
      }
      set({
        startSnapshot: { ...snapshot },
        startReported: false,
        view: 'race',
        updatedAtWallMs: now(),
      });
    },

    reserveCapture(seq, snapshot): PendingCapture {
      assertSnapshot(snapshot);
      const state = get();
      const run = state.run;
      if (!run) {
        throw new RaceStoreError('NO_RUN');
      }
      if (!state.startSnapshot) {
        throw new RaceStoreError('RUN_NOT_STARTED');
      }
      if (state.localStopped) {
        throw new RaceStoreError('ALREADY_FINISHED');
      }
      if (state.pendingCapture) {
        throw new RaceStoreError('PENDING_CAPTURE_ACTIVE');
      }
      assertSeq(seq, run.n);
      if (seq > state.unlockedThrough) {
        throw new RaceStoreError('SEQ_LOCKED', `seq ${seq} is not unlocked yet`);
      }

      const pending: PendingCapture = {
        runId: run.runId,
        seq,
        attemptId: idFactory(),
        attemptSeq: state.nextAttemptSeq,
        requestedAtDevice: snapshot.wallClockMs,
        requestedBootId: snapshot.bootId,
        requestedElapsedMs: snapshot.elapsedMs,
        photoFile: null,
        mimeType: null,
      };

      set({
        pendingCapture: pending,
        nextAttemptSeq: state.nextAttemptSeq + 1,
        view: 'confirm',
        updatedAtWallMs: now(),
      });
      return pending;
    },

    stagePendingPhoto(input): PendingCapture {
      const state = get();
      const pending = state.pendingCapture;
      if (!pending || pending.attemptId !== input.attemptId) {
        throw new RaceStoreError('NO_PENDING_CAPTURE');
      }
      if (!input.photoFile) {
        throw new RaceStoreError('PHOTO_NOT_PERSISTED');
      }
      const staged: PendingCapture = {
        ...pending,
        photoFile: input.photoFile,
        mimeType: input.mimeType || pending.mimeType || 'image/jpeg',
      };
      set({
        pendingCapture: staged,
        view: 'confirm',
        updatedAtWallMs: now(),
      });
      return staged;
    },

    completeCapture(input): RaceAttempt {
      const state = get();
      const pending = state.pendingCapture;
      if (!pending || pending.attemptId !== input.attemptId) {
        throw new RaceStoreError('NO_PENDING_CAPTURE');
      }
      if (state.localStopped) {
        throw new RaceStoreError('ALREADY_FINISHED');
      }
      const photoFile = input.photoFile || pending.photoFile;
      if (!photoFile) {
        throw new RaceStoreError('PHOTO_NOT_PERSISTED');
      }
      assertSnapshot(input.snapshot);

      const attempt: RaceAttempt = {
        id: pending.attemptId,
        seq: pending.seq,
        attemptSeq: pending.attemptSeq,
        capturedAtDevice: input.snapshot.wallClockMs,
        capturedBootId: input.snapshot.bootId,
        capturedElapsedMs: input.snapshot.elapsedMs,
        photoFile,
        mimeType: input.mimeType || pending.mimeType || 'image/jpeg',
        gps: normalizeGps(input.gps),
        uploadState: 'pending',
        uploadError: null,
        uploadedAt: null,
      };

      const run = state.run;
      const n = run?.n ?? state.event?.controlCount ?? pending.seq;
      const unlockedThrough = Math.max(
        state.unlockedThrough,
        Math.min(pending.seq + 1, n),
      );
      // Confirming a point advances to the next unlocked point; confirming
      // the frontier keeps the user there until they leave the course view.
      const isRetake = state.event?.ruleVersion === 'RETAKE_V2' &&
        state.attempts.some((a) => a.seq === pending.seq);
      const currentSeq = isRetake
        ? (state.retakeReturnSeq ?? unlockedThrough)
        : Math.min(pending.seq + 1, unlockedThrough);

      set({
        retakeReturnSeq: null,
        attempts: [...state.attempts, attempt],
        pendingCapture: null,
        unlockedThrough,
        currentSeq,
        view: 'race',
        updatedAtWallMs: now(),
      });
      return attempt;
    },

    discardPendingCapture(attemptId?: string, _reason?: string): void {
      const state = get();
      if (!state.pendingCapture) {
        return;
      }
      if (attemptId && state.pendingCapture.attemptId !== attemptId) {
        return;
      }
      set({
        pendingCapture: null,
        view: state.run && state.startSnapshot ? 'race' : state.view,
        updatedAtWallMs: now(),
      });
    },

    navigate(seq): void {
      const state = get();
      const run = state.run;
      if (!run) {
        throw new RaceStoreError('NO_RUN');
      }
      if (state.pendingCapture) {
        throw new RaceStoreError('PENDING_CAPTURE_ACTIVE');
      }
      if (state.localStopped) {
        throw new RaceStoreError('ALREADY_FINISHED');
      }
      assertSeq(seq, run.n);
      if (seq > state.unlockedThrough) {
        throw new RaceStoreError('SEQ_LOCKED', `seq ${seq} is not unlocked yet`);
      }
      const retakeReturnSeq = state.event?.ruleVersion === 'RETAKE_V2'
        ? seq < state.currentSeq
          ? (state.retakeReturnSeq ?? state.currentSeq)
          : seq >= (state.retakeReturnSeq ?? state.unlockedThrough) ? null : state.retakeReturnSeq
        : null;
      set({ currentSeq: seq, retakeReturnSeq, view: 'race', updatedAtWallMs: now() });
    },

    markFinished(type, snapshot): void {
      assertSnapshot(snapshot);
      const state = get();
      if (!state.run) {
        throw new RaceStoreError('NO_RUN');
      }
      if (state.pendingCapture) {
        throw new RaceStoreError('PENDING_CAPTURE_ACTIVE');
      }
      if (state.localStopped) {
        if (state.finishType === type) {
          return;
        }
        throw new RaceStoreError('ALREADY_FINISHED');
      }
      if (type === 'FINISHED' && !hasAttemptForEveryControl(state)) {
        throw new RaceStoreError('FINISHED_REQUIRES_ALL_CONTROLS');
      }

      const expectedAttemptIds = [...state.attempts]
        .sort((a, b) => a.attemptSeq - b.attemptSeq)
        .map((attempt) => attempt.id);

      set({
        finishSnapshot: { ...snapshot },
        finishType: type,
        localStopped: true,
        expectedAttemptIds,
        view: 'upload',
        upload: {
          ...state.upload,
          status: 'idle',
          failures: 0,
          lastError: null,
          nextRetryAt: null,
        },
        updatedAtWallMs: now(),
      });
    },

    markStartReported(): void {
      set({ startReported: true, updatedAtWallMs: now() });
    },

    applyReceipt(receipt): void {
      const state = get();
      const missing = Array.from(new Set(receipt.missing ?? []));
      const terminal = ['event_ended', 'conflict', 'auth_failed', 'rejected'].includes(
        state.upload.status,
      );
      // The server manifest backfills runtime-uploaded segment keys; keep the
      // local sealed keys as a union so gap detection and uploads match it.
      let expectedSegmentKeys = state.expectedSegmentKeys;
      if (state.entryMode === 'MEMBER' && Array.isArray(receipt.expectedTrackSegments)) {
        const merged = [...receipt.expectedTrackSegments];
        for (const key of state.expectedSegmentKeys ?? []) {
          if (!merged.includes(key)) {
            merged.push(key);
          }
        }
        expectedSegmentKeys = merged;
      }
      set({
        startReported: state.startReported || Boolean(state.startSnapshot),
        expectedSegmentKeys,
        receipt: { ...receipt, missing },
        view: 'upload',
        upload: terminal
          ? state.upload
          : {
              ...state.upload,
              status: missing.length === 0 ? 'complete' : state.upload.status,
              lastSyncedAt: now(),
            },
        updatedAtWallMs: now(),
      });
    },

    markAttemptUploaded(attemptId, uploadedAt): void {
      const state = get();
      set({
        attempts: state.attempts.map((attempt) =>
          attempt.id === attemptId
            ? { ...attempt, uploadState: 'uploaded', uploadedAt, uploadError: null }
            : attempt,
        ),
        updatedAtWallMs: now(),
      });
    },

    markAttemptConflict(attemptId, message): void {
      const state = get();
      set({
        attempts: state.attempts.map((attempt) =>
          attempt.id === attemptId
            ? { ...attempt, uploadState: 'conflict', uploadError: message }
            : attempt,
        ),
        updatedAtWallMs: now(),
      });
    },

    setUploadStatus(patch): void {
      set((state) => ({
        upload: { ...state.upload, ...patch },
        updatedAtWallMs: now(),
      }));
    },

    /**
     * `410 EVENT_ENDED`: stop retrying but keep the run token and every
     * local photo, per docs/TECH_PLAN.md §3.2 and §4.5.
     */
    markEventEnded(): void {
      set((state) => ({
        upload: {
          ...state.upload,
          status: 'event_ended',
          nextRetryAt: null,
          lastError: 'EVENT_ENDED',
        },
        updatedAtWallMs: now(),
      }));
    },

    markTrackRecordingStarted(): void {
      const state = get();
      if (state.entryMode !== 'MEMBER' || state.localStopped) {
        return;
      }
      set({
        trackUploadComplete: false,
        updatedAtWallMs: now(),
      });
    },

    sealTrackSegments(files, keys): void {
      const uniqueFiles = [...new Set(files.filter((file) => typeof file === 'string' && file))];
      const uniqueKeys = [...new Set(keys.filter((key) => typeof key === 'string' && key))];
      const nothingToUpload = uniqueFiles.length === 0 && uniqueKeys.length === 0;
      set({
        pendingTrackFiles: uniqueFiles,
        expectedSegmentKeys: uniqueKeys,
        trackSealPending: false,
        trackSealError: null,
        trackUploadComplete: nothingToUpload,
        trackUploadStatus: nothingToUpload ? 'complete' : 'idle',
        trackUploadError: null,
        trackNextRetryAt: null,
        updatedAtWallMs: now(),
      });
    },

    markTrackSealPending(files, keys, error): void {
      const state = get();
      const uniqueFiles = [
        ...new Set([
          ...files.filter((file) => typeof file === 'string' && file),
          ...state.pendingTrackFiles,
        ]),
      ];
      const uniqueKeys =
        keys === null
          ? state.expectedSegmentKeys
          : [
              ...new Set([
                ...(state.expectedSegmentKeys ?? []),
                ...keys.filter((key) => typeof key === 'string' && key),
              ]),
            ];
      set({
        pendingTrackFiles: uniqueFiles,
        expectedSegmentKeys: uniqueKeys,
        trackSealPending: true,
        trackSealError: error,
        trackUploadComplete: false,
        trackUploadStatus:
          state.trackUploadStatus === 'complete' ? 'idle' : state.trackUploadStatus,
        trackNextRetryAt: null,
        updatedAtWallMs: now(),
      });
    },

    markTrackFileUploaded(file, segmentKey?): void {
      const state = get();
      const remaining = state.pendingTrackFiles.filter((item) => item !== file);
      const cleanup = state.pendingTrackCleanupFiles.includes(file)
        ? state.pendingTrackCleanupFiles
        : [...state.pendingTrackCleanupFiles, file];
      const uploadedTrackKeys =
        segmentKey && !state.uploadedTrackKeys.includes(segmentKey)
          ? [...state.uploadedTrackKeys, segmentKey]
          : state.uploadedTrackKeys;
      set({
        pendingTrackFiles: remaining,
        pendingTrackCleanupFiles: cleanup,
        uploadedTrackKeys,
        trackUploadComplete: false,
        updatedAtWallMs: now(),
      });
    },

    completeTrackFileCleanup(file): void {
      const state = get();
      const cleanup = state.pendingTrackCleanupFiles.filter((item) => item !== file);
      const done =
        state.localStopped &&
        state.pendingTrackFiles.length === 0 &&
        cleanup.length === 0 &&
        !state.trackSealPending;
      set({
        pendingTrackCleanupFiles: cleanup,
        trackUploadComplete: done ? true : state.trackUploadComplete,
        trackUploadStatus: done ? 'complete' : state.trackUploadStatus,
        trackUploadError: done ? null : state.trackUploadError,
        trackNextRetryAt: done ? null : state.trackNextRetryAt,
        updatedAtWallMs: now(),
      });
    },

    completeTrackUpload(): void {
      if (get().trackSealPending) {
        return;
      }
      set({
        pendingTrackFiles: [],
        pendingTrackCleanupFiles: [],
        trackSealPending: false,
        trackSealError: null,
        trackUploadComplete: true,
        trackUploadStatus: 'complete',
        trackUploadError: null,
        trackNextRetryAt: null,
        updatedAtWallMs: now(),
      });
    },

    abortTrackUpload(status: 'window_closed' | 'auth_failed'): void {
      set({
        pendingTrackFiles: [],
        pendingTrackCleanupFiles: [],
        trackSealPending: false,
        trackSealError: null,
        trackUploadComplete: true,
        trackUploadStatus: status,
        trackUploadError: status,
        trackNextRetryAt: null,
        updatedAtWallMs: now(),
      });
    },

    markTrackConflict(message): void {
      set({
        trackUploadComplete: false,
        trackUploadStatus: 'conflict',
        trackUploadError: message,
        trackNextRetryAt: null,
        updatedAtWallMs: now(),
      });
    },

    setTrackUploadState(patch): void {
      set({
        ...patch,
        updatedAtWallMs: now(),
      });
    },

    invalidateSession(): number {
      return bumpSessionGeneration();
    },

    resetAll(): void {
      const state = get();
      bumpSessionGeneration();
      set({
        ...createInitialRaceData(now()),
        deviceId: state.deviceId,
      });
    },
  };
}
