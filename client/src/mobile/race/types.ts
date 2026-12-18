import type { ClockSnapshot } from '../native/clock';

export type RaceView = 'join' | 'race' | 'confirm' | 'upload' | 'result';

export type ExitIntent = 'CANCEL_REGISTRATION' | 'ABANDON';

export type EntryMode = 'LIGHTWEIGHT' | 'MEMBER';

/** Minimal Capacitor Preferences surface used by exit/cleanup helpers. */
export interface PreferencesLike {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
  keys?(): Promise<{ keys: string[] }>;
}

export type FinishType = 'FINISHED' | 'ABANDONED';

export type TrackUploadStatus =
  | 'idle'
  | 'running'
  | 'waiting'
  | 'complete'
  | 'window_closed'
  | 'auth_failed'
  | 'conflict';

type UploadStateName =
  | 'NONE'
  | 'FINISHING'
  | 'UPLOADING'
  | 'VERIFYING'
  | 'READY';

type RunOutcomeName =
  | 'VALID'
  | 'INVALID'
  | 'ABANDONED'
  | 'DNF'
  | 'INCOMPLETE_UPLOAD';

export interface RaceEventRef {
  ruleVersion?: 'LEGACY' | 'RETAKE_V2';
  eventId: number;
  name: string;
  controlCount: number;
  joinCode?: string | null;
  serverUrl?: string | null;
}

export interface RaceRunRef {
  runId: number;
  runToken: string;
  playerName: string;
  bib: string;
  /** Number of photographed controls (server `n`). */
  n: number;
}

export interface AttemptGps {
  lng: number;
  lat: number;
  accuracy: number;
  fixAgeMs: number | null;
  provider: string | null;
}

/**
 * One captured photo. Re-shooting a point appends a new attempt with a higher
 * `attemptSeq`; earlier attempts are kept to fix the first visit order and select passing
 * evidence under the event rule version (docs/TECH_PLAN.md §4.4).
 */
export interface RaceAttempt {
  /** Client-generated UUID, used as the idempotency key on upload. */
  id: string;
  /** Checkpoint seq, 1..n. */
  seq: number;
  /** Monotonic per run across all checkpoints and re-shoots. */
  attemptSeq: number;
  capturedAtDevice: number;
  capturedBootId: string;
  capturedElapsedMs: number;
  photoFile: string;
  mimeType: string;
  gps: AttemptGps | null;
  uploadState: 'pending' | 'uploaded' | 'conflict';
  uploadError?: string | null;
  uploadedAt?: number | null;
}

/**
 * Persisted before the camera is launched so a cold-start restore can recover
 * the photo into the right attempt (docs/TECH_PLAN.md §4.5).
 */
export interface PendingCapture {
  runId: number;
  seq: number;
  attemptId: string;
  attemptSeq: number;
  requestedAtDevice: number;
  requestedBootId: string;
  requestedElapsedMs: number;
  /** Populated once the captured or restored photo is safely copied to Directory.Data. */
  photoFile: string | null;
  mimeType: string | null;
}

export interface FinishReceipt {
  finishReceivedAt: number;
  uploadState: UploadStateName;
  missing: string[];
  outcome?: RunOutcomeName | null;
  receivedAtDevice: number;
  trackStatus?: string | null;
  expectedTrackSegments?: string[] | null;
}

export type UploadStatus =
  | 'idle'
  | 'running'
  | 'waiting'
  | 'complete'
  | 'event_ended'
  | 'conflict'
  | 'auth_failed'
  | 'rejected';

export interface UploadQueueState {
  status: UploadStatus;
  failures: number;
  lastError: string | null;
  nextRetryAt: number | null;
  lastSyncedAt: number | null;
}

export interface RaceData {
  deviceId: string | null;
  joinRequestId: string | null;
  entryMode: EntryMode;
  event: RaceEventRef | null;
  run: RaceRunRef | null;
  startSnapshot: ClockSnapshot | null;
  startReported: boolean;
  finishSnapshot: ClockSnapshot | null;
  finishType: FinishType | null;
  localStopped: boolean;
  expectedAttemptIds: string[] | null;
  receipt: FinishReceipt | null;
  /** Member-only sealed track segment keys sent with finish-intent / track uploads. */
  expectedSegmentKeys: string[] | null;
  pendingTrackFiles: string[];
  /** Files confirmed uploaded in persisted state and awaiting recoverable deletion. */
  pendingTrackCleanupFiles: string[];
  /** Segment keys already confirmed by the server (runtime + post-finish). */
  uploadedTrackKeys: string[];
  /** Stop/list/read failures keep sealing pending until a retry completes. */
  trackSealPending: boolean;
  trackSealError: string | null;
  trackUploadComplete: boolean;
  trackUploadStatus: TrackUploadStatus;
  trackUploadError: string | null;
  trackNextRetryAt: number | null;
  retakeReturnSeq: number | null;
  currentSeq: number;
  unlockedThrough: number;
  attempts: RaceAttempt[];
  /** Next `attempt_seq` handed out; never decreases, even when a capture is discarded. */
  nextAttemptSeq: number;
  pendingCapture: PendingCapture | null;
  view: RaceView;
  upload: UploadQueueState;
  updatedAtWallMs: number;
}

export function createInitialRaceData(nowMs: number = Date.now()): RaceData {
  return {
    deviceId: null,
    joinRequestId: null,
    entryMode: 'LIGHTWEIGHT',
    event: null,
    run: null,
    startSnapshot: null,
    startReported: false,
    finishSnapshot: null,
    finishType: null,
    localStopped: false,
    expectedAttemptIds: null,
    receipt: null,
    expectedSegmentKeys: null,
    pendingTrackFiles: [],
    pendingTrackCleanupFiles: [],
    uploadedTrackKeys: [],
    trackSealPending: false,
    trackSealError: null,
    trackUploadComplete: true,
    trackUploadStatus: 'idle',
    trackUploadError: null,
    trackNextRetryAt: null,
    retakeReturnSeq: null,
    currentSeq: 1,
    unlockedThrough: 1,
    attempts: [],
    nextAttemptSeq: 1,
    pendingCapture: null,
    view: 'join',
    upload: {
      status: 'idle',
      failures: 0,
      lastError: null,
      nextRetryAt: null,
      lastSyncedAt: null,
    },
    updatedAtWallMs: nowMs,
  };
}
