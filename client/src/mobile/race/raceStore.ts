import { createStore, type StoreApi } from 'zustand/vanilla';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { StateStorage } from 'zustand/middleware';
import type { ClockSnapshot } from '../native/clock';
import {
  createPreferencesStorage,
  createTrackedStorage,
  RACE_STORAGE_KEY,
  RACE_STORAGE_VERSION,
} from './persistence';
import { bumpSessionGeneration } from './session';
import {
  createInitialRaceData,
  type AttemptGps,
  type FinishReceipt,
  type FinishType,
  type PendingCapture,
  type RaceAttempt,
  type RaceData,
  type RaceEventRef,
  type RaceRunRef,
  type RaceView,
  type UploadQueueState,
  type UploadStatus,
} from './types';

export class RaceStoreError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'RaceStoreError';
  }
}

export interface CompleteCaptureInput {
  attemptId: string;
  photoFile?: string;
  mimeType?: string;
  gps?: AttemptGps | null;
  snapshot: ClockSnapshot;
}

export interface StagePendingPhotoInput {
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
  /** Freezes the current session: every ticket issued before this call is stale. */
  invalidateSession(): number;
  resetAll(): void;
}

export type RaceState = RaceData & RaceActions;

export type RaceStore = StoreApi<RaceState>;

export interface RaceStoreOptions {
  storage?: StateStorage;
  storageKey?: string;
  now?: () => number;
  idFactory?: () => string;
}

export interface RaceStoreHandle {
  store: RaceStore;
  /** Resolves after persisted state is merged, or rejects if hydration fails. */
  ready: Promise<void>;
  /** Returns the hydration error if initial storage loading or parsing failed. */
  getHydrationError(): unknown | null;
  /** Resolves once queued writes are durable (rejects if the write failed). */
  flush(): Promise<void>;
  /** Clears persisted state and resets the in-memory store. */
  clearPersisted(): Promise<void>;
}

function defaultIdFactory(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return uuid;
  }
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeGps(gps: AttemptGps | null | undefined): AttemptGps | null {
  if (!gps) {
    return null;
  }
  if (
    !Number.isFinite(gps.lng) ||
    !Number.isFinite(gps.lat) ||
    !Number.isFinite(gps.accuracy) ||
    gps.accuracy < 0
  ) {
    return null;
  }
  return {
    lng: gps.lng,
    lat: gps.lat,
    accuracy: gps.accuracy,
    fixAgeMs:
      typeof gps.fixAgeMs === 'number' && Number.isFinite(gps.fixAgeMs)
        ? Math.max(0, Math.round(gps.fixAgeMs))
        : null,
    provider: typeof gps.provider === 'string' && gps.provider ? gps.provider : null,
  };
}

function assertSeq(seq: number, n: number): void {
  if (!Number.isInteger(seq) || seq < 1 || seq > n) {
    throw new RaceStoreError('SEQ_OUT_OF_RANGE', `seq must be an integer in 1..${n}`);
  }
}

function assertSnapshot(snapshot: ClockSnapshot): void {
  if (
    !snapshot ||
    typeof snapshot.bootId !== 'string' ||
    !snapshot.bootId ||
    !Number.isFinite(snapshot.elapsedMs) ||
    !Number.isFinite(snapshot.wallClockMs)
  ) {
    throw new RaceStoreError('INVALID_CLOCK_SNAPSHOT');
  }
}

/** Extracts a plain `RaceData` copy without action functions. */
export function pickRaceData(state: RaceData): RaceData {
  return {
    deviceId: state.deviceId,
    joinRequestId: state.joinRequestId,
    event: state.event,
    run: state.run,
    startSnapshot: state.startSnapshot,
    startReported: state.startReported,
    finishSnapshot: state.finishSnapshot,
    finishType: state.finishType,
    localStopped: state.localStopped,
    expectedAttemptIds: state.expectedAttemptIds,
    receipt: state.receipt,
    retakeReturnSeq: state.retakeReturnSeq,
    currentSeq: state.currentSeq,
    unlockedThrough: state.unlockedThrough,
    attempts: state.attempts,
    nextAttemptSeq: state.nextAttemptSeq,
    pendingCapture: state.pendingCapture,
    view: state.view,
    upload: { ...state.upload },
    updatedAtWallMs: state.updatedAtWallMs,
  };
}

/**
 * Persisted projection. Transient queue progress is normalized so a run that
 * was killed mid-upload resumes from `idle` rather than a stale `running`.
 */
export function snapshotPersisted(state: RaceData): RaceData {
  const data = pickRaceData(state);
  const status = data.upload.status;
  return {
    ...data,
    upload: {
      status: status === 'running' || status === 'waiting' ? 'idle' : status,
      failures: 0,
      lastError: data.upload.lastError,
      nextRetryAt: null,
      lastSyncedAt: data.upload.lastSyncedAt,
    },
  };
}

function normalizePendingCapture(raw: unknown): PendingCapture | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const p = raw as Partial<PendingCapture>;
  if (
    typeof p.runId !== 'number' ||
    typeof p.seq !== 'number' ||
    typeof p.attemptId !== 'string' ||
    !p.attemptId ||
    typeof p.attemptSeq !== 'number' ||
    typeof p.requestedAtDevice !== 'number' ||
    typeof p.requestedBootId !== 'string' ||
    typeof p.requestedElapsedMs !== 'number'
  ) {
    return null;
  }
  return {
    runId: p.runId,
    seq: p.seq,
    attemptId: p.attemptId,
    attemptSeq: p.attemptSeq,
    requestedAtDevice: p.requestedAtDevice,
    requestedBootId: p.requestedBootId,
    requestedElapsedMs: p.requestedElapsedMs,
    photoFile: typeof p.photoFile === 'string' && p.photoFile ? p.photoFile : null,
    mimeType: typeof p.mimeType === 'string' && p.mimeType ? p.mimeType : null,
  };
}

const VALID_VIEWS = new Set<RaceView>(['join', 'race', 'confirm', 'upload', 'result']);
const VALID_FINISH_TYPES = new Set<FinishType>(['FINISHED', 'ABANDONED']);
const VALID_UPLOAD_STATUSES = new Set<UploadStatus>([
  'idle',
  'running',
  'waiting',
  'complete',
  'event_ended',
  'conflict',
  'auth_failed',
  'rejected',
]);

function normalizeRunRef(raw: unknown): RaceRunRef | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const run = raw as Partial<RaceRunRef>;
  if (
    typeof run.runId !== 'number' ||
    !Number.isInteger(run.runId) ||
    run.runId <= 0 ||
    typeof run.runToken !== 'string' ||
    !run.runToken ||
    typeof run.n !== 'number' ||
    !Number.isInteger(run.n) ||
    run.n < 1
  ) {
    return null;
  }
  return {
    runId: run.runId,
    runToken: run.runToken,
    playerName: typeof run.playerName === 'string' ? run.playerName : '',
    bib: typeof run.bib === 'string' ? run.bib : '',
    n: run.n,
  };
}

function normalizeSnapshot(raw: unknown): ClockSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const s = raw as Partial<ClockSnapshot>;
  if (
    typeof s.bootId !== 'string' ||
    !s.bootId ||
    typeof s.elapsedMs !== 'number' ||
    !Number.isFinite(s.elapsedMs) ||
    typeof s.wallClockMs !== 'number' ||
    !Number.isFinite(s.wallClockMs)
  ) {
    return null;
  }
  return { bootId: s.bootId, elapsedMs: s.elapsedMs, wallClockMs: s.wallClockMs };
}

export function normalizeRaceData(persisted: unknown, nowMs: number = Date.now()): RaceData {
  const base = createInitialRaceData(nowMs);
  if (!persisted || typeof persisted !== 'object') {
    return base;
  }
  const partial = persisted as Partial<RaceData>;
  const run = normalizeRunRef(partial.run);
  const startSnapshot = normalizeSnapshot(partial.startSnapshot);
  const finishSnapshot = normalizeSnapshot(partial.finishSnapshot);
  const attempts = Array.isArray(partial.attempts)
    ? partial.attempts
        .filter(
          (attempt): attempt is RaceAttempt =>
            Boolean(
              attempt &&
                typeof attempt.id === 'string' &&
                typeof attempt.seq === 'number' &&
                typeof attempt.attemptSeq === 'number' &&
                typeof attempt.photoFile === 'string' &&
                typeof attempt.capturedBootId === 'string' &&
                typeof attempt.capturedElapsedMs === 'number' &&
                typeof attempt.capturedAtDevice === 'number',
            ),
        )
        .map((attempt) => ({
          ...attempt,
          uploadState:
            attempt.uploadState === 'uploaded' || attempt.uploadState === 'conflict'
              ? attempt.uploadState
              : ('pending' as const),
        }))
    : [];

  const rawUpload = { ...base.upload, ...(partial.upload ?? {}) };
  const candidateStatus = VALID_UPLOAD_STATUSES.has(rawUpload.status) ? rawUpload.status : 'idle';
  const uploadStatus: UploadStatus =
    candidateStatus === 'running' || candidateStatus === 'waiting' ? 'idle' : candidateStatus;

  const finishType: FinishType | null =
    partial.finishType && VALID_FINISH_TYPES.has(partial.finishType) ? partial.finishType : null;
  const localStopped = Boolean(run && partial.localStopped && finishSnapshot && finishType);
  const pendingCapture =
    run && startSnapshot ? normalizePendingCapture(partial.pendingCapture) : null;

  const maxSeq = run?.n ?? partial.event?.controlCount ?? 1;
  const unlockedThrough =
    typeof partial.unlockedThrough === 'number' && Number.isInteger(partial.unlockedThrough)
      ? Math.min(Math.max(1, partial.unlockedThrough), Math.max(1, maxSeq))
      : 1;
  const currentSeq =
    typeof partial.currentSeq === 'number' && Number.isInteger(partial.currentSeq)
      ? Math.min(Math.max(1, partial.currentSeq), unlockedThrough)
      : 1;

  let view: RaceView =
    partial.view && VALID_VIEWS.has(partial.view)
      ? partial.view
      : localStopped
        ? 'upload'
        : run
          ? 'race'
          : 'join';
  if (!run) {
    view = 'join';
  } else if (view === 'confirm' && !pendingCapture) {
    view = localStopped ? 'upload' : 'race';
  } else if (localStopped && view !== 'upload' && view !== 'result') {
    view = 'upload';
  }

  return {
    ...base,
    ...partial,
    run,
    startSnapshot,
    finishSnapshot: localStopped ? finishSnapshot : null,
    finishType: localStopped ? finishType : null,
    localStopped,
    expectedAttemptIds: localStopped && Array.isArray(partial.expectedAttemptIds)
      ? partial.expectedAttemptIds.filter((id): id is string => typeof id === 'string')
      : null,
    receipt: localStopped ? (partial.receipt ?? null) : null,
    attempts,
    pendingCapture,
    unlockedThrough,
    retakeReturnSeq: partial.event?.ruleVersion === 'RETAKE_V2' &&
      typeof partial.retakeReturnSeq === 'number' && Number.isInteger(partial.retakeReturnSeq) &&
      partial.retakeReturnSeq >= 1 && partial.retakeReturnSeq <= unlockedThrough
        ? partial.retakeReturnSeq : null,
    currentSeq,
    view,
    nextAttemptSeq:
      typeof partial.nextAttemptSeq === 'number' && partial.nextAttemptSeq > 0
        ? partial.nextAttemptSeq
        : Math.max(1, ...attempts.map((attempt) => attempt.attemptSeq + 1)),
    upload: {
      ...rawUpload,
      status: uploadStatus,
      failures: 0,
      nextRetryAt: null,
    },
  };
}

export function createRaceStore(options: RaceStoreOptions = {}): RaceStoreHandle {
  const now = options.now ?? (() => Date.now());
  const idFactory = options.idFactory ?? defaultIdFactory;
  const tracked = createTrackedStorage(options.storage ?? createPreferencesStorage());

  let hydrationError: unknown | null = null;
  let resolveReady: () => void = () => undefined;
  let rejectReady: (error: unknown) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => undefined);

  const store = createStore<RaceState>()(
    persist(
      (set, get) => ({
        ...createInitialRaceData(now()),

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
          set({
            ...createInitialRaceData(now()),
            deviceId: state.deviceId,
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
          set({
            startReported: state.startReported || Boolean(state.startSnapshot),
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
      }),
      {
        name: options.storageKey ?? RACE_STORAGE_KEY,
        version: RACE_STORAGE_VERSION,
        storage: createJSONStorage(() => tracked),
        partialize: (state) => snapshotPersisted(state),
        merge: (persisted, current) => ({
          ...current,
          ...normalizeRaceData(persisted, now()),
        }),
        migrate: (persisted, _version) => normalizeRaceData(persisted, now()),
        onRehydrateStorage: () => (_state, error) => {
          if (error !== undefined) {
            hydrationError = error;
            rejectReady(error);
            return;
          }
          resolveReady();
        },
      },
    ),
  );

  return {
    store,
    ready,
    getHydrationError: () => hydrationError,
    flush: () => tracked.flush(),
    async clearPersisted(): Promise<void> {
      store.getState().resetAll();
      await tracked.flush();
      await tracked.removeItem(options.storageKey ?? RACE_STORAGE_KEY);
      await tracked.flush();
    },
  };
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export function attemptsForSeq(
  state: Pick<RaceData, 'attempts'>,
  seq: number,
): RaceAttempt[] {
  return state.attempts.filter((attempt) => attempt.seq === seq);
}

export function latestAttempt(
  state: Pick<RaceData, 'attempts'>,
  seq: number,
): RaceAttempt | null {
  let latest: RaceAttempt | null = null;
  for (const attempt of state.attempts) {
    if (attempt.seq !== seq) {
      continue;
    }
    if (!latest || attempt.attemptSeq > latest.attemptSeq) {
      latest = attempt;
    }
  }
  return latest;
}

export function hasAttemptForEveryControl(
  state: Pick<RaceData, 'attempts' | 'run' | 'event'>,
): boolean {
  const n = state.run?.n ?? state.event?.controlCount ?? 0;
  if (n <= 0) {
    return false;
  }
  const covered = new Set(state.attempts.map((attempt) => attempt.seq));
  for (let seq = 1; seq <= n; seq += 1) {
    if (!covered.has(seq)) {
      return false;
    }
  }
  return true;
}

export function canFinishRun(state: RaceState | RaceData): boolean {
  return Boolean(
    state.run && !state.pendingCapture && !state.localStopped && hasAttemptForEveryControl(state),
  );
}

/** Attempts frozen at stop time that still need to be uploaded to the server. */
export function pendingUploadAttempts(state: RaceData): RaceAttempt[] {
  if (!state.localStopped || !state.expectedAttemptIds) {
    return [];
  }
  if (state.receipt) {
    const missing = new Set(state.receipt.missing);
    return state.attempts
      .filter((attempt) => missing.has(attempt.id) && attempt.uploadState !== 'conflict')
      .sort((a, b) => a.attemptSeq - b.attemptSeq);
  }
  const expected = new Set(state.expectedAttemptIds);
  return state.attempts
    .filter((attempt) => expected.has(attempt.id) && attempt.uploadState === 'pending')
    .sort((a, b) => a.attemptSeq - b.attemptSeq);
}

export function conflictingUploadAttempts(state: RaceData): RaceAttempt[] {
  return state.attempts.filter((attempt) => attempt.uploadState === 'conflict');
}

// ---------------------------------------------------------------------------
// Lazy app singleton (avoids touching Preferences in unit tests)
// ---------------------------------------------------------------------------

let defaultHandle: RaceStoreHandle | null = null;

export function getRaceStore(): RaceStoreHandle {
  if (!defaultHandle) {
    defaultHandle = createRaceStore();
  }
  return defaultHandle;
}
