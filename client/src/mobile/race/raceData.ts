import type { ClockSnapshot } from '../native/clock';
import {
  createInitialRaceData,
  type AttemptGps,
  type FinishType,
  type PendingCapture,
  type RaceAttempt,
  type RaceData,
  type RaceRunRef,
  type RaceView,
  type UploadStatus,
} from './types';

export function defaultIdFactory(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return uuid;
  }
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0')).join('').slice(0, 8);
  return `att-${Date.now().toString(36)}-${suffix}`;
}

export function normalizeGps(gps: AttemptGps | null | undefined): AttemptGps | null {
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

/** Extracts a plain `RaceData` copy without action functions. */
export function pickRaceData(state: RaceData): RaceData {
  return {
    deviceId: state.deviceId,
    joinRequestId: state.joinRequestId,
    entryMode: state.entryMode,
    event: state.event,
    run: state.run,
    startSnapshot: state.startSnapshot,
    startReported: state.startReported,
    finishSnapshot: state.finishSnapshot,
    finishType: state.finishType,
    localStopped: state.localStopped,
    expectedAttemptIds: state.expectedAttemptIds,
    receipt: state.receipt,
    expectedSegmentKeys: state.expectedSegmentKeys,
    pendingTrackFiles: [...state.pendingTrackFiles],
    pendingTrackCleanupFiles: [...state.pendingTrackCleanupFiles],
    uploadedTrackKeys: [...state.uploadedTrackKeys],
    trackSealPending: state.trackSealPending,
    trackSealError: state.trackSealError,
    trackUploadComplete: state.trackUploadComplete,
    trackUploadStatus: state.trackUploadStatus,
    trackUploadError: state.trackUploadError,
    trackNextRetryAt: state.trackNextRetryAt,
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
const VALID_TRACK_STATUSES = new Set<string>([
  'idle',
  'running',
  'waiting',
  'complete',
  'window_closed',
  'auth_failed',
  'conflict',
]);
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

  const entryMode = partial.entryMode === 'MEMBER' ? 'MEMBER' : 'LIGHTWEIGHT';
  const trackStatusCandidate =
    typeof partial.trackUploadStatus === 'string' &&
    VALID_TRACK_STATUSES.has(partial.trackUploadStatus)
      ? partial.trackUploadStatus
      : 'idle';
  const trackUploadStatus = (
    trackStatusCandidate === 'running' ? 'idle' : trackStatusCandidate
  ) as RaceData['trackUploadStatus'];
  const pendingTrackFiles = Array.isArray(partial.pendingTrackFiles)
    ? partial.pendingTrackFiles.filter(
        (file): file is string => typeof file === 'string' && file.length > 0,
      )
    : [];
  const pendingTrackCleanupFiles = Array.isArray(partial.pendingTrackCleanupFiles)
    ? partial.pendingTrackCleanupFiles.filter(
        (file): file is string => typeof file === 'string' && file.length > 0,
      )
    : [];
  const uploadedTrackKeys = Array.isArray(partial.uploadedTrackKeys)
    ? partial.uploadedTrackKeys.filter(
        (key): key is string => typeof key === 'string' && key.length > 0,
      )
    : [];
  const trackSealPending = partial.trackSealPending === true;

  return {
    ...base,
    ...partial,
    entryMode,
    run,
    startSnapshot,
    finishSnapshot: localStopped ? finishSnapshot : null,
    finishType: localStopped ? finishType : null,
    localStopped,
    expectedAttemptIds: localStopped && Array.isArray(partial.expectedAttemptIds)
      ? partial.expectedAttemptIds.filter((id): id is string => typeof id === 'string')
      : null,
    receipt: localStopped ? (partial.receipt ?? null) : null,
    expectedSegmentKeys: localStopped && Array.isArray(partial.expectedSegmentKeys)
      ? partial.expectedSegmentKeys.filter((key): key is string => typeof key === 'string')
      : null,
    pendingTrackFiles,
    pendingTrackCleanupFiles,
    uploadedTrackKeys,
    trackSealPending,
    trackSealError:
      typeof partial.trackSealError === 'string' ? partial.trackSealError : null,
    trackUploadComplete: trackSealPending
      ? false
      : typeof partial.trackUploadComplete === 'boolean'
        ? partial.trackUploadComplete
        : true,
    trackUploadStatus,
    trackUploadError: typeof partial.trackUploadError === 'string' ? partial.trackUploadError : null,
    trackNextRetryAt:
      typeof partial.trackNextRetryAt === 'number' && Number.isFinite(partial.trackNextRetryAt)
        ? partial.trackNextRetryAt
        : null,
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

export type TrackCompletionState = Pick<
  RaceData,
  'localStopped' | 'pendingTrackFiles' | 'pendingTrackCleanupFiles' | 'trackSealPending'
>;

/**
 * Single source of truth for whether a member run's track upload may be marked
 * complete: the run must be locally stopped, fully sealed, have zero pending
 * segment uploads, and have zero pending local file cleanups.
 */
export function getTrackCompletionBlocker(
  state: TrackCompletionState,
  sealError?: string | null,
): string | null {
  if (!state.localStopped) {
    return 'TRACK_RUN_NOT_STOPPED';
  }
  if (state.trackSealPending) {
    return sealError || 'TRACK_SEAL_PENDING';
  }
  if (state.pendingTrackFiles.length > 0) {
    return 'TRACK_PENDING_REMAINS';
  }
  if (state.pendingTrackCleanupFiles.length > 0) {
    return 'TRACK_CLEANUP_PENDING';
  }
  return null;
}

export function canCompleteTrackUpload(state: TrackCompletionState): boolean {
  return getTrackCompletionBlocker(state) === null;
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
