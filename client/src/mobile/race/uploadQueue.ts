import {
  isApiClientError,
  isConflictError,
  isEventEndedError,
  type OrienteeringApiClient,
} from '../../shared/api/client';
import type { components } from '../../shared/api/schema';
import { readPhotoAsBlob } from '../native/files';
import type { TrackUploadRequest, TrackUploadResponse } from './trackSegments';
import {
  conflictingUploadAttempts,
  pendingUploadAttempts,
  type RaceStore,
} from './raceStore';
import { captureSession, isSessionCurrent, type SessionTicket } from './session';
import type {
  FinishReceipt,
  RaceAttempt,
  RaceData,
  UploadStatus,
} from './types';

type StartRunRequest = components['schemas']['StartRunRequest'];
export type FinishIntentRequest = components['schemas']['FinishIntentRequest'];
export type FinishIntentResponse = components['schemas']['FinishIntentResponse'];
type UploadAttemptResponse = components['schemas']['UploadAttemptResponse'];

export interface RaceApi {
  start(runId: number, token: string, body: StartRunRequest): Promise<unknown>;
  finishIntent(
    runId: number,
    token: string,
    body: FinishIntentRequest,
  ): Promise<FinishIntentResponse>;
  uploadAttempt(
    runId: number,
    token: string,
    attemptId: string,
    form: FormData,
  ): Promise<Pick<UploadAttemptResponse, 'upload_state' | 'missing'>>;
}

export interface TrackUploadApi {
  uploadTrack(
    runId: number,
    token: string,
    body: TrackUploadRequest,
  ): Promise<TrackUploadResponse>;
}

/** HTTP implementation against the shared typed client (M1-1 contract). */
export function createRaceApi(client: OrienteeringApiClient): RaceApi & TrackUploadApi {
  return {
    start(runId, token, body) {
      return client.request('post', '/api/v1/runs/{id}/start', {
        pathParams: { id: runId },
        token,
        body,
      });
    },
    finishIntent(runId, token, body) {
      return client.request('post', '/api/v1/runs/{id}/finish-intent', {
        pathParams: { id: runId },
        token,
        body,
      });
    },
    uploadAttempt(runId, token, attemptId, form) {
      return client.requestMultipart(
        'put',
        '/api/v1/runs/{id}/attempts/{client_attempt_id}',
        form,
        { pathParams: { id: runId, client_attempt_id: attemptId }, token },
      );
    },
    uploadTrack(runId, token, body) {
      return client.request('put', '/api/v1/runs/{id}/track', {
        pathParams: { id: runId },
        token,
        body,
      });
    },
  };
}

export function buildFinishIntentBody(state: RaceData): FinishIntentRequest | null {
  if (!state.finishSnapshot || !state.finishType) {
    return null;
  }
  const isUnstartedEmptyAbandon =
    !state.startSnapshot &&
    state.finishType === 'ABANDONED' &&
    (state.expectedAttemptIds?.length ?? 0) === 0;
  const startSnapshot = state.startSnapshot ?? (isUnstartedEmptyAbandon ? state.finishSnapshot : null);
  if (!startSnapshot) {
    return null;
  }
  const body: FinishIntentRequest = {
    type: state.finishType,
    started_at_device: startSnapshot.wallClockMs,
    started_boot_id: startSnapshot.bootId,
    started_elapsed_ms: startSnapshot.elapsedMs,
    finished_at_device: state.finishSnapshot.wallClockMs,
    finished_boot_id: state.finishSnapshot.bootId,
    finished_elapsed_ms: state.finishSnapshot.elapsedMs,
    expected_attempt_ids: [...(state.expectedAttemptIds ?? [])],
  };
  if (state.entryMode === 'MEMBER') {
    body.expected_segment_keys = [...(state.expectedSegmentKeys ?? [])];
  }
  return body;
}

/**
 * Multipart body must match `Body_uploadPunchAttempt` in schema.d.ts
 * (docs/TECH_PLAN.md §5.2). Null GPS fields are omitted, not sent empty.
 */
export function buildAttemptFormData(attempt: RaceAttempt, photo: Blob): FormData {
  const form = new FormData();
  form.set('seq', String(attempt.seq));
  form.set('attempt_seq', String(attempt.attemptSeq));
  form.set('captured_at_device', String(attempt.capturedAtDevice));
  form.set('captured_boot_id', attempt.capturedBootId);
  form.set('captured_elapsed_ms', String(attempt.capturedElapsedMs));

  const gps = attempt.gps;
  if (gps) {
    form.set('lng', String(gps.lng));
    form.set('lat', String(gps.lat));
    form.set('accuracy', String(gps.accuracy));
    if (gps.fixAgeMs !== null && gps.fixAgeMs !== undefined) {
      form.set('gps_fix_age_ms', String(gps.fixAgeMs));
    }
    if (gps.provider) {
      form.set('gps_provider', gps.provider);
    }
  }

  const extension = attempt.mimeType === 'image/png' ? 'png' : 'jpg';
  form.set('photo', photo, `${attempt.id}.${extension}`);
  return form;
}

function toFinishReceipt(
  response: FinishIntentResponse,
  nowMs: number,
): FinishReceipt {
  const receipt: FinishReceipt = {
    finishReceivedAt: response.finish_received_at,
    uploadState: response.upload_state,
    missing: response.missing ?? [],
    outcome: response.outcome ?? null,
    receivedAtDevice: nowMs,
  };
  if (response.track_status !== undefined) {
    receipt.trackStatus = response.track_status;
  }
  if (response.expected_track_segments !== undefined) {
    receipt.expectedTrackSegments = response.expected_track_segments ?? null;
  }
  return receipt;
}

// ---------------------------------------------------------------------------
// Backoff
// ---------------------------------------------------------------------------

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

const DEFAULT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;

/**
 * Exponential backoff capped at 30 s (docs/TECH_PLAN.md §4.5). Failure #1 waits
 * ~1 s, then 2 s, 4 s … until the cap. Jitter defaults to ±20 %.
 */
export function computeBackoffMs(failures: number, options: BackoffOptions = {}): number {
  const baseMs = options.baseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const maxMs = options.maxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? 0.2));
  const random = options.random ?? Math.random;
  const exponent = Math.max(1, Math.floor(failures)) - 1;
  const raw = Math.min(baseMs * 2 ** exponent, maxMs);
  const jittered = raw * (1 + jitterRatio * (random() * 2 - 1));
  return Math.max(0, Math.min(maxMs, Math.round(jittered)));
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

export type SyncOutcome =
  | 'idle'
  | 'complete'
  | 'retry'
  | 'event_ended'
  | 'conflict'
  | 'auth_failed'
  | 'rejected';

export interface SyncResult {
  outcome: SyncOutcome;
  uploaded: number;
  error?: unknown;
}

export interface UploadQueueOptions {
  store: RaceStore;
  api: RaceApi;
  /** Optional hydration gate; waits for persisted store rehydration before reading state. */
  ready?: Promise<void>;
  readPhoto?: (photoFile: string, mimeType: string) => Promise<Blob>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  backoff?: BackoffOptions;
}

function isRetryableError(error: unknown): boolean {
  if (!isApiClientError(error)) {
    // Network/cleartext failures surface as TypeError/AbortError, never ApiClientError.
    return true;
  }
  return error.status >= 500 || error.status === 429;
}

function isAuthError(error: unknown): boolean {
  return isApiClientError(error) && (error.status === 401 || error.status === 403);
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

export class UploadQueue {
  private readonly store: RaceStore;
  private readonly api: RaceApi;
  private readonly ready: Promise<void> | null;
  private readonly readPhoto: (photoFile: string, mimeType: string) => Promise<Blob>;
  private readonly now: () => number;
  private readonly customSleep: ((ms: number) => Promise<void>) | null;
  private readonly backoff: BackoffOptions;

  private stopped = false;
  private running: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  constructor(options: UploadQueueOptions) {
    activeQueues.add(this);
    this.store = options.store;
    this.api = options.api;
    this.ready = options.ready ?? null;
    this.readPhoto =
      options.readPhoto ?? ((photoFile, mimeType) => readPhotoAsBlob(photoFile, mimeType));
    this.now = options.now ?? (() => Date.now());
    this.customSleep = options.sleep ?? null;
    this.backoff = options.backoff ?? {};
  }

  /** Runs until the queue is complete or hits a terminal contract error. */
  start(): Promise<void> {
    // A new session may call start() while the previous loop is still awaiting
    // an in-flight request: reset the stop flag so that loop re-captures the
    // current session instead of exiting once the stale request settles.
    this.stopped = false;
    if (this.running) {
      return this.running;
    }
    this.running = this.loop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  /** Wakes a backoff wait early, e.g. when connectivity is restored. */
  nudge(): void {
    this.wake?.();
  }

  private async loop(): Promise<void> {
    let session: SessionTicket | null = null;
    let failures = 0;
    while (!this.stopped) {
      if (this.ready) {
        await this.ready;
        if (this.stopped) {
          this.setStatus('idle', { nextRetryAt: null });
          return;
        }
      }
      // The ticket is issued after hydration so it carries the rehydrated runId.
      // Refresh it when the session changed while this loop was waiting.
      if (!session || !isSessionCurrent(this.store, session)) {
        session = captureSession(this.store);
      }
      const result = await this.syncSession(session);
      if (!isSessionCurrent(this.store, session)) {
        // The run was exited or replaced while a request was in flight: drop
        // every pending write instead of landing it on the new session.
        if (this.stopped) {
          return;
        }
        // A new session called start() while the old request was in flight:
        // re-capture the current session and keep syncing instead of exiting.
        session = null;
        failures = 0;
        continue;
      }
      if (this.stopped) {
        this.setStatus('idle', { nextRetryAt: null });
        return;
      }
      if (result.outcome === 'retry') {
        failures += 1;
        const delayMs = computeBackoffMs(failures, this.backoff);
        this.setStatus('waiting', {
          failures,
          lastError: errorText(result.error),
          nextRetryAt: this.now() + delayMs,
        });
        await (this.customSleep ? this.customSleep(delayMs) : this.wait(delayMs));
        continue;
      }
      failures = 0;
      this.setStatus(this.statusForOutcome(result.outcome), {
        failures: 0,
        nextRetryAt: null,
        lastError: result.outcome === 'complete' ? null : this.store.getState().upload.lastError,
        lastSyncedAt: this.now(),
      });
      return;
    }
  }

  /**
   * One full pass: start report → finish receipt → missing-list uploads →
   * receipt refresh. Safe to call repeatedly; every upload reuses the persisted
   * `client_attempt_id`, so a retried request is idempotent on the server.
   */
  async syncOnce(): Promise<SyncResult> {
    if (this.ready) {
      await this.ready;
      if (this.stopped) {
        return { outcome: 'idle', uploaded: 0 };
      }
    }
    return this.syncSession(captureSession(this.store));
  }

  private async syncSession(session: SessionTicket): Promise<SyncResult> {
    const stale = () => !isSessionCurrent(this.store, session);
    const dropped = (count: number): SyncResult => ({ outcome: 'idle', uploaded: count });
    const initial = this.store.getState();
    if (!initial.run) {
      return { outcome: 'idle', uploaded: 0 };
    }
    if (initial.upload.status === 'event_ended') {
      return { outcome: 'event_ended', uploaded: 0 };
    }

    const { runId, runToken } = initial.run;
    let uploaded = 0;
    let startRetryError: unknown = null;

    // 1. Silent start report. Offline start is legal: the finish receipt
    // backfills the start snapshot (docs/TECH_PLAN.md §4.5).
    if (initial.startSnapshot && !initial.startReported) {
      const body: StartRunRequest = {
        started_at_device: initial.startSnapshot.wallClockMs,
        started_boot_id: initial.startSnapshot.bootId,
        started_elapsed_ms: initial.startSnapshot.elapsedMs,
      };
      try {
        await this.api.start(runId, runToken, body);
        if (stale()) {
          return dropped(uploaded);
        }
        this.store.getState().markStartReported();
      } catch (error) {
        if (stale()) {
          return dropped(uploaded);
        }
        if (isEventEndedError(error)) {
          this.store.getState().markEventEnded();
          return { outcome: 'event_ended', uploaded };
        }
        if (isConflictError(error)) {
          return this.abort('conflict', error, uploaded);
        }
        if (isAuthError(error)) {
          return this.abort('auth_failed', error, uploaded);
        }
        if (!isRetryableError(error)) {
          return this.abort('rejected', error, uploaded);
        }
        // Retryable: finish-intent can still carry the start snapshot.
        startRetryError = error;
      }
    }

    // 2. Freeze the stop-clock receipt before uploading photos.
    let state = this.store.getState();
    if (state.localStopped && !state.receipt) {
      const body = buildFinishIntentBody(state);
      if (!body) {
        return this.abort('rejected', new Error('FINISH_SNAPSHOT_INCOMPLETE'), uploaded);
      }
      try {
        const response = await this.api.finishIntent(runId, runToken, body);
        if (stale()) {
          return dropped(uploaded);
        }
        this.store.getState().applyReceipt(toFinishReceipt(response, this.now()));
      } catch (error) {
        if (stale()) {
          return dropped(uploaded);
        }
        return this.handleFinishIntentError(error, uploaded);
      }
    }

    state = this.store.getState();
    if (stale()) {
      return dropped(uploaded);
    }
    if (!state.localStopped) {
      // Keep retrying the silent start report while the runner is still racing.
      if (startRetryError) {
        return { outcome: 'retry', uploaded, error: startRetryError };
      }
      return { outcome: 'idle', uploaded };
    }

    // 3. Upload everything still missing, in attempt order.
    for (const attempt of pendingUploadAttempts(state)) {
      if (this.stopped || stale()) {
        return { outcome: 'retry', uploaded, error: new Error('QUEUE_STOPPED') };
      }
      let form: FormData;
      try {
        const blob = await this.readPhoto(attempt.photoFile, attempt.mimeType);
        if (stale()) {
          return dropped(uploaded);
        }
        form = buildAttemptFormData(attempt, blob);
      } catch (error) {
        if (stale()) {
          return dropped(uploaded);
        }
        // A lost local photo can never succeed; keep it pending for an operator.
        this.store.getState().markAttemptConflict(attempt.id, `PHOTO_UNREADABLE: ${errorText(error)}`);
        continue;
      }

      try {
        await this.api.uploadAttempt(runId, runToken, attempt.id, form);
        if (stale()) {
          return dropped(uploaded);
        }
        this.store.getState().markAttemptUploaded(attempt.id, this.now());
        uploaded += 1;
      } catch (error) {
        if (stale()) {
          return dropped(uploaded);
        }
        if (isEventEndedError(error)) {
          this.store.getState().markEventEnded();
          return { outcome: 'event_ended', uploaded };
        }
        if (isConflictError(error)) {
          this.store.getState().markAttemptConflict(attempt.id, errorText(error));
          continue;
        }
        if (isAuthError(error)) {
          return this.abort('auth_failed', error, uploaded);
        }
        if (isRetryableError(error)) {
          return { outcome: 'retry', uploaded, error };
        }
        return this.abort('rejected', error, uploaded);
      }
    }

    state = this.store.getState();

    // 4. Refresh the authoritative missing list. Same content → same receipt.
    if (uploaded > 0) {
      const body = buildFinishIntentBody(state);
      if (body) {
        try {
          const response = await this.api.finishIntent(runId, runToken, body);
          if (stale()) {
            return dropped(uploaded);
          }
          this.store.getState().applyReceipt(toFinishReceipt(response, this.now()));
        } catch (error) {
          if (stale()) {
            return dropped(uploaded);
          }
          return this.handleFinishIntentError(error, uploaded);
        }
      }
    }

    state = this.store.getState();
    if (stale()) {
      return dropped(uploaded);
    }
    const conflicts = conflictingUploadAttempts(state);
    if (conflicts.length > 0) {
      return this.abort(
        'conflict',
        new Error(`UPLOAD_CONTRACT_CONFLICT: ${conflicts.map((a) => a.id).join(',')}`),
        uploaded,
      );
    }

    const missing = state.receipt?.missing ?? [];
    if (missing.length > 0) {
      // Server expects attempts we no longer hold locally: contract mismatch.
      return this.abort('conflict', new Error(`MISSING_WITHOUT_LOCAL_ATTEMPT: ${missing.join(',')}`), uploaded);
    }

    return { outcome: 'complete', uploaded };
  }

  private handleFinishIntentError(error: unknown, uploaded: number): SyncResult {
    if (isEventEndedError(error)) {
      this.store.getState().markEventEnded();
      return { outcome: 'event_ended', uploaded };
    }
    if (isConflictError(error)) {
      return this.abort('conflict', error, uploaded);
    }
    if (isAuthError(error)) {
      return this.abort('auth_failed', error, uploaded);
    }
    if (isRetryableError(error)) {
      return { outcome: 'retry', uploaded, error };
    }
    return this.abort('rejected', error, uploaded);
  }

  private abort(outcome: SyncOutcome, error: unknown, uploaded: number): SyncResult {
    this.setStatus(outcome as UploadStatus, {
      lastError: errorText(error),
      nextRetryAt: null,
    });
    return { outcome, uploaded, error };
  }

  private statusForOutcome(outcome: SyncOutcome): UploadStatus {
    switch (outcome) {
      case 'complete':
        return 'complete';
      case 'idle':
        return 'idle';
      case 'event_ended':
        return 'event_ended';
      case 'conflict':
        return 'conflict';
      case 'auth_failed':
        return 'auth_failed';
      case 'rejected':
        return 'rejected';
      default:
        return 'idle';
    }
  }

  private setStatus(status: UploadStatus, patch: Partial<RaceData['upload']> = {}): void {
    this.store.getState().setUploadStatus({ status, ...patch });
  }

  private wait(ms: number): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }
}

export function createUploadQueue(options: UploadQueueOptions): UploadQueue {
  return new UploadQueue(options);
}

const activeQueues = new Set<UploadQueue>();

/** Stops every upload queue in this app runtime; used when exiting a run. */
export function stopAllUploadQueues(): void {
  for (const queue of activeQueues) {
    queue.stop();
  }
}
