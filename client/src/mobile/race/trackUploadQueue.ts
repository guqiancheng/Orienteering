import { isApiClientError } from '../../shared/api/client';
import { getActiveTrackSegmentFile } from '../native/location';
import {
  deleteTrackFileStrict,
  LAST_STOP_RECORD_FILE,
  listTrackSegmentFiles,
  readLastStopRecordText,
  readTrackFileText,
} from '../native/files';
import type { RaceStore } from './raceStore';
import { captureSession, isSessionCurrent, type SessionTicket } from './session';
import type { BackoffOptions, TrackUploadApi } from './uploadQueue';
import { computeBackoffMs } from './uploadQueue';
import {
  buildTrackUploadRequest,
  packTrackSegment,
  parseLastStopRecord,
  selectClosedTrackSegmentFiles,
} from './trackSegments';
import { stopAndSealMemberTrackRecording } from './trackRecorder';

export type TrackSyncOutcome =
  | 'idle'
  | 'complete'
  | 'retry'
  | 'window_closed'
  | 'auth_failed'
  | 'conflict';

export interface TrackSyncResult {
  outcome: TrackSyncOutcome;
  uploaded: number;
  error?: unknown;
}

export interface TrackUploadQueueOptions {
  store: RaceStore;
  api: TrackUploadApi;
  ready?: Promise<void>;
  /** Persists race state before any local track file is deleted. */
  flush?: () => Promise<void>;
  listFiles?: () => Promise<string[]>;
  readText?: (file: string) => Promise<string>;
  readLastStop?: () => Promise<string | null>;
  deleteFile?: (file: string) => Promise<void>;
  getActiveSegmentFile?: () => Promise<string | null>;
  resumeSeal?: () => Promise<void>;
  runtimePollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  backoff?: BackoffOptions;
}

const DEFAULT_RUNTIME_POLL_MS = 30_000;
const activeTrackQueues = new Set<TrackUploadQueue>();

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

function isWindowClosedError(error: unknown): boolean {
  if (!isApiClientError(error)) {
    return false;
  }
  return (
    error.code === 'TRACK_WINDOW_CLOSED' ||
    (error.status === 410 && (error.code === 'TRACK_WINDOW_CLOSED' || error.code === 'EVENT_ENDED'))
  );
}

function isAuthError(error: unknown): boolean {
  return isApiClientError(error) && (error.status === 401 || error.status === 403);
}

function isRetryableError(error: unknown): boolean {
  if (!isApiClientError(error)) {
    return true;
  }
  return error.status >= 500 || error.status === 429 || error.status === 408;
}

/**
 * Member-only track segment upload queue. Runs independently from the photo
 * queue so a pending track never turns payload-complete photos into a strong
 * "photos not uploaded" warning.
 *
 * - During a MEMBER race it uploads only closed segments (never the active
 *   native writer file) without sealing a manifest.
 * - After stop it seals recoverable pending state, confirms uploads durably
 *   before deleting files, and retries cleanup/read/seal failures.
 * - Handles 72h retry and terminal 410/401 cleanup.
 */
export class TrackUploadQueue {
  private readonly store: RaceStore;
  private readonly api: TrackUploadApi;
  private readonly ready: Promise<void> | null;
  private readonly flush: () => Promise<void>;
  private readonly listFiles: () => Promise<string[]>;
  private readonly readText: (file: string) => Promise<string>;
  private readonly readLastStop: () => Promise<string | null>;
  private readonly deleteFile: (file: string) => Promise<void>;
  private readonly getActiveSegmentFile: () => Promise<string | null>;
  private readonly resumeSeal: () => Promise<void>;
  private readonly runtimePollMs: number;
  private readonly now: () => number;
  private readonly customSleep: ((ms: number) => Promise<void>) | null;
  private readonly backoff: BackoffOptions;

  private stopped = false;
  private running: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  constructor(options: TrackUploadQueueOptions) {
    activeTrackQueues.add(this);
    this.store = options.store;
    this.api = options.api;
    this.ready = options.ready ?? null;
    this.flush = options.flush ?? (async () => undefined);
    this.listFiles = options.listFiles ?? listTrackSegmentFiles;
    this.readText = options.readText ?? readTrackFileText;
    this.readLastStop = options.readLastStop ?? readLastStopRecordText;
    this.deleteFile = options.deleteFile ?? deleteTrackFileStrict;
    this.getActiveSegmentFile = options.getActiveSegmentFile ?? getActiveTrackSegmentFile;
    this.resumeSeal =
      options.resumeSeal ?? (() => stopAndSealMemberTrackRecording(this.store).then(() => undefined));
    this.runtimePollMs = options.runtimePollMs ?? DEFAULT_RUNTIME_POLL_MS;
    this.now = options.now ?? (() => Date.now());
    this.customSleep = options.sleep ?? null;
    this.backoff = options.backoff ?? {};
  }

  start(): Promise<void> {
    this.stopped = false;
    if (this.running) {
      this.wake?.();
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

  nudge(): void {
    this.wake?.();
  }

  private isRuntimeActive(): boolean {
    const state = this.store.getState();
    return Boolean(
      state.run &&
        state.entryMode === 'MEMBER' &&
        !state.localStopped &&
        state.startSnapshot !== null,
    );
  }

  private async loop(): Promise<void> {
    let session: SessionTicket | null = null;
    let failures = 0;
    while (!this.stopped) {
      if (this.ready) {
        await this.ready;
        if (this.stopped) {
          return;
        }
      }
      if (!session || !isSessionCurrent(this.store, session)) {
        session = captureSession(this.store);
      }
      const result = await this.syncSession(session);
      if (!isSessionCurrent(this.store, session)) {
        if (this.stopped) {
          return;
        }
        session = null;
        failures = 0;
        continue;
      }
      if (this.stopped) {
        this.store.getState().setTrackUploadState({ trackNextRetryAt: null });
        return;
      }
      if (result.outcome === 'retry') {
        failures += 1;
        const delayMs = computeBackoffMs(failures, this.backoff);
        this.store.getState().setTrackUploadState({
          trackUploadStatus: 'waiting',
          trackUploadError: errorText(result.error),
          trackNextRetryAt: this.now() + delayMs,
        });
        await (this.customSleep ? this.customSleep(delayMs) : this.wait(delayMs));
        continue;
      }
      if (result.outcome === 'idle' && this.isRuntimeActive()) {
        await this.wait(this.runtimePollMs);
        continue;
      }
      failures = 0;
      this.store.getState().setTrackUploadState({ trackNextRetryAt: null });
      return;
    }
  }

  async syncOnce(): Promise<TrackSyncResult> {
    if (this.ready) {
      await this.ready;
      if (this.stopped) {
        return { outcome: 'idle', uploaded: 0 };
      }
    }
    return this.syncSession(captureSession(this.store));
  }

  private async syncSession(session: SessionTicket): Promise<TrackSyncResult> {
    const stale = () => !isSessionCurrent(this.store, session);
    const dropped = (uploaded: number): TrackSyncResult => ({ outcome: 'idle', uploaded });
    const initial = this.store.getState();
    if (!initial.run || initial.entryMode !== 'MEMBER') {
      return { outcome: 'idle', uploaded: 0 };
    }
    if (initial.trackUploadStatus === 'window_closed') {
      return { outcome: 'window_closed', uploaded: 0 };
    }
    if (initial.trackUploadStatus === 'auth_failed') {
      return { outcome: 'auth_failed', uploaded: 0 };
    }
    if (initial.trackUploadStatus === 'conflict') {
      return { outcome: 'conflict', uploaded: 0 };
    }

    const runtime = !initial.localStopped;
    if (runtime) {
      if (!initial.startSnapshot) {
        return { outcome: 'idle', uploaded: 0 };
      }
    } else {
      if (!initial.receipt) {
        return { outcome: 'idle', uploaded: 0 };
      }
      if (
        initial.trackUploadStatus === 'complete' &&
        initial.pendingTrackFiles.length === 0 &&
        initial.pendingTrackCleanupFiles.length === 0 &&
        !initial.trackSealPending
      ) {
        return { outcome: 'complete', uploaded: 0 };
      }
    }

    const cleanupErrors = await this.processCleanupLedger(session);
    if (stale()) {
      return dropped(0);
    }
    if (this.stopped) {
      return { outcome: 'retry', uploaded: 0, error: new Error('QUEUE_STOPPED') };
    }

    if (runtime) {
      const result = await this.syncRuntime(session, cleanupErrors);
      if (stale()) {
        return dropped(result.uploaded);
      }
      return result;
    }
    return this.syncFinished(session, cleanupErrors);
  }

  private async processCleanupLedger(session: SessionTicket): Promise<unknown[]> {
    const errors: unknown[] = [];
    const files = [...this.store.getState().pendingTrackCleanupFiles];
    if (files.length === 0) {
      return errors;
    }
    const stale = () => !isSessionCurrent(this.store, session);
    for (const file of files) {
      if (this.stopped || stale()) {
        break;
      }
      try {
        await this.deleteFile(file);
      } catch (error) {
        errors.push(new Error(`TRACK_CLEANUP_PENDING: ${file}: ${errorText(error)}`));
        continue;
      }
      if (this.stopped || stale()) {
        break;
      }
      this.store.getState().completeTrackFileCleanup(file);
    }
    if (!stale()) {
      await this.flush().catch(() => undefined);
    }
    return errors;
  }

  /**
   * Persists the upload confirmation (removing pending, adding cleanup ledger,
   * recording the uploaded key) before the caller is allowed to delete a file.
   * A failed persistence restores the previous in-memory snapshot so a retry
   * still sees the file pending.
   */
  private async persistUploadConfirmed(
    file: string,
    segmentKey?: string,
    serverExpectedKeys?: string[] | null | undefined,
  ): Promise<void> {
    const before = this.store.getState();
    const snapshot = {
      pendingTrackFiles: [...before.pendingTrackFiles],
      pendingTrackCleanupFiles: [...before.pendingTrackCleanupFiles],
      uploadedTrackKeys: [...before.uploadedTrackKeys],
      expectedSegmentKeys:
        before.expectedSegmentKeys === null ? null : [...before.expectedSegmentKeys],
      trackUploadComplete: before.trackUploadComplete,
      trackUploadStatus: before.trackUploadStatus,
      trackUploadError: before.trackUploadError,
      trackNextRetryAt: before.trackNextRetryAt,
    };
    this.store.getState().markTrackFileUploaded(file, segmentKey);
    if (Array.isArray(serverExpectedKeys)) {
      const current = this.store.getState().expectedSegmentKeys;
      const next =
        serverExpectedKeys.length > 0 || current === null || current.length === 0
          ? [...serverExpectedKeys]
          : [...current];
      this.store.getState().setTrackUploadState({ expectedSegmentKeys: next });
    }
    try {
      await this.flush();
    } catch (error) {
      this.store.setState({ ...snapshot, updatedAtWallMs: this.now() });
      throw error;
    }
  }

  private async deleteConfirmedFile(session: SessionTicket, file: string): Promise<unknown | null> {
    try {
      await this.deleteFile(file);
    } catch (error) {
      return new Error(`TRACK_CLEANUP_PENDING: ${file}: ${errorText(error)}`);
    }
    if (isSessionCurrent(this.store, session)) {
      this.store.getState().completeTrackFileCleanup(file);
    }
    return null;
  }

  private async syncRuntime(
    session: SessionTicket,
    precedingCleanupErrors: unknown[],
  ): Promise<TrackSyncResult> {
    const stale = () => !isSessionCurrent(this.store, session);
    const dropped = (uploaded: number): TrackSyncResult => ({ outcome: 'idle', uploaded });
    const state = this.store.getState();
    const run = state.run;
    if (!run) {
      return { outcome: 'idle', uploaded: 0 };
    }
    const { runId, runToken } = run;

    let listed: string[];
    try {
      listed = await this.listFiles();
    } catch (error) {
      if (stale()) return dropped(0);
      return { outcome: 'retry', uploaded: 0, error };
    }
    if (stale()) return dropped(0);

    let activeFile: string | null;
    try {
      activeFile = await this.getActiveSegmentFile();
    } catch (error) {
      if (stale()) return dropped(0);
      return { outcome: 'retry', uploaded: 0, error };
    }
    if (stale()) return dropped(0);

    this.store.getState().setTrackUploadState({
      trackUploadStatus: 'running',
      trackUploadError: null,
      trackNextRetryAt: null,
    });

    const closedFiles = selectClosedTrackSegmentFiles(listed, activeFile);
    let lastStopText: string | null;
    try {
      lastStopText = await this.readLastStop();
    } catch (error) {
      if (stale()) return dropped(0);
      return { outcome: 'retry', uploaded: 0, error };
    }
    const lastStop = parseLastStopRecord(lastStopText);
    const failures: unknown[] = [...precedingCleanupErrors];
    let uploaded = 0;

    for (const file of closedFiles) {
      if (this.stopped || stale()) {
        return { outcome: 'retry', uploaded, error: new Error('QUEUE_STOPPED') };
      }
      let text: string;
      try {
        text = await this.readText(file);
      } catch (error) {
        failures.push(new Error(`TRACK_UNREADABLE: ${file}: ${errorText(error)}`));
        continue;
      }
      if (stale()) return dropped(uploaded);

      const segment = await packTrackSegment({
        file,
        text,
        deviceId: this.store.getState().deviceId,
        lastStop,
      });
      if (!segment) {
        try {
          await this.persistUploadConfirmed(file);
          const cleanupError = await this.deleteConfirmedFile(session, file);
          if (cleanupError) failures.push(cleanupError);
        } catch (error) {
          return { outcome: 'retry', uploaded, error };
        }
        continue;
      }

      if (this.store.getState().uploadedTrackKeys.includes(segment.segmentKey)) {
        try {
          await this.persistUploadConfirmed(file, segment.segmentKey);
          const cleanupError = await this.deleteConfirmedFile(session, file);
          if (cleanupError) failures.push(cleanupError);
        } catch (error) {
          return { outcome: 'retry', uploaded, error };
        }
        continue;
      }

      // Runtime uploads never carry expected_segment_keys: the manifest is
      // sealed only by finish-intent so a takeover device is never blocked.
      const body = buildTrackUploadRequest(segment, undefined);
      try {
        const response = await this.api.uploadTrack(runId, runToken, body);
        if (stale()) return dropped(uploaded);
        try {
          await this.persistUploadConfirmed(file, segment.segmentKey, response.expected_track_segments);
        } catch (error) {
          return { outcome: 'retry', uploaded, error };
        }
        const cleanupError = await this.deleteConfirmedFile(session, file);
        if (cleanupError) {
          failures.push(cleanupError);
        }
        uploaded += 1;
      } catch (error) {
        if (stale()) return dropped(uploaded);
        if (isWindowClosedError(error)) {
          await this.cleanupLocalTracks();
          this.store.getState().abortTrackUpload('window_closed');
          return { outcome: 'window_closed', uploaded, error };
        }
        if (isAuthError(error)) {
          await this.cleanupLocalTracks();
          this.store.getState().abortTrackUpload('auth_failed');
          return { outcome: 'auth_failed', uploaded, error };
        }
        if (!isRetryableError(error)) {
          this.store.getState().markTrackConflict(errorText(error));
          return { outcome: 'conflict', uploaded, error };
        }
        return { outcome: 'retry', uploaded, error };
      }
    }

    if (stale()) return dropped(uploaded);
    if (failures.length > 0) {
      return { outcome: 'retry', uploaded, error: failures[0] };
    }
    await this.flush().catch(() => undefined);
    this.store.getState().setTrackUploadState({
      trackUploadStatus: 'idle',
      trackUploadError: null,
      trackNextRetryAt: null,
    });
    return { outcome: 'idle', uploaded };
  }

  private async syncFinished(
    session: SessionTicket,
    precedingCleanupErrors: unknown[],
  ): Promise<TrackSyncResult> {
    const stale = () => !isSessionCurrent(this.store, session);
    const dropped = (uploaded: number): TrackSyncResult => ({ outcome: 'idle', uploaded });
    let state = this.store.getState();
    const run = state.run;
    if (!run) {
      return { outcome: 'idle', uploaded: 0 };
    }
    const { runId, runToken } = run;

    if (state.trackSealPending) {
      await this.resumeSeal();
      if (stale()) return dropped(0);
      state = this.store.getState();
      if (state.trackSealPending && state.expectedSegmentKeys === null) {
        return {
          outcome: 'retry',
          uploaded: 0,
          error: new Error(state.trackSealError ?? 'TRACK_SEAL_PENDING'),
        };
      }
    }

    const failures: unknown[] = [...precedingCleanupErrors];
    let uploaded = 0;

    if (state.pendingTrackFiles.length === 0) {
      if (state.pendingTrackCleanupFiles.length > 0) {
        return { outcome: 'retry', uploaded, error: failures[0] ?? new Error('TRACK_CLEANUP_PENDING') };
      }
      if (state.trackSealPending) {
        return {
          outcome: 'retry',
          uploaded,
          error: failures[0] ?? new Error(state.trackSealError ?? 'TRACK_SEAL_PENDING'),
        };
      }
      if (failures.length > 0) {
        return { outcome: 'retry', uploaded, error: failures[0] };
      }
      return this.finishUpload(session, uploaded);
    }

    this.store.getState().setTrackUploadState({
      trackUploadStatus: 'running',
      trackUploadError: null,
      trackNextRetryAt: null,
    });

    let lastStopText: string | null;
    try {
      lastStopText = await this.readLastStop();
    } catch (error) {
      if (stale()) return dropped(uploaded);
      return { outcome: 'retry', uploaded, error };
    }
    const lastStop = parseLastStopRecord(lastStopText);
    const pendingFiles = [...this.store.getState().pendingTrackFiles];
    for (const file of pendingFiles) {
      if (this.stopped || stale()) {
        return { outcome: 'retry', uploaded, error: new Error('QUEUE_STOPPED') };
      }
      let text: string;
      try {
        text = await this.readText(file);
      } catch (error) {
        if (stale()) return dropped(uploaded);
        failures.push(new Error(`TRACK_UNREADABLE: ${file}: ${errorText(error)}`));
        continue;
      }
      if (stale()) return dropped(uploaded);

      const segment = await packTrackSegment({
        file,
        text,
        deviceId: this.store.getState().deviceId,
        lastStop,
      });
      if (!segment) {
        try {
          await this.persistUploadConfirmed(file);
          const cleanupError = await this.deleteConfirmedFile(session, file);
          if (cleanupError) failures.push(cleanupError);
        } catch (error) {
          if (stale()) return dropped(uploaded);
          return { outcome: 'retry', uploaded, error };
        }
        continue;
      }

      const body = buildTrackUploadRequest(
        segment,
        this.store.getState().trackSealPending ? undefined : this.store.getState().expectedSegmentKeys,
      );
      try {
        const response = await this.api.uploadTrack(runId, runToken, body);
        if (stale()) return dropped(uploaded);
        try {
          await this.persistUploadConfirmed(
            file,
            segment.segmentKey,
            response.expected_track_segments,
          );
        } catch (error) {
          return { outcome: 'retry', uploaded, error };
        }
        const cleanupError = await this.deleteConfirmedFile(session, file);
        if (cleanupError) {
          failures.push(cleanupError);
        }
        uploaded += 1;
      } catch (error) {
        if (stale()) return dropped(uploaded);
        if (isWindowClosedError(error)) {
          await this.cleanupLocalTracks();
          this.store.getState().abortTrackUpload('window_closed');
          return { outcome: 'window_closed', uploaded, error };
        }
        if (isAuthError(error)) {
          await this.cleanupLocalTracks();
          this.store.getState().abortTrackUpload('auth_failed');
          return { outcome: 'auth_failed', uploaded, error };
        }
        if (!isRetryableError(error)) {
          this.store.getState().markTrackConflict(errorText(error));
          return { outcome: 'conflict', uploaded, error };
        }
        return { outcome: 'retry', uploaded, error };
      }
    }

    if (stale()) return dropped(uploaded);
    state = this.store.getState();
    if (failures.length > 0) {
      return { outcome: 'retry', uploaded, error: failures[0] };
    }
    if (state.pendingTrackFiles.length > 0) {
      return {
        outcome: 'retry',
        uploaded,
        error: new Error(state.trackUploadError ?? 'TRACK_PENDING_REMAINS'),
      };
    }
    if (state.pendingTrackCleanupFiles.length > 0) {
      return { outcome: 'retry', uploaded, error: new Error('TRACK_CLEANUP_PENDING') };
    }
    if (state.trackSealPending) {
      return {
        outcome: 'retry',
        uploaded,
        error: new Error(state.trackSealError ?? 'TRACK_SEAL_PENDING'),
      };
    }
    return this.finishUpload(session, uploaded);
  }

  private async finishUpload(session: SessionTicket, uploaded: number): Promise<TrackSyncResult> {
    const stale = () => !isSessionCurrent(this.store, session);
    const before = this.store.getState();
    const snapshot = {
      pendingTrackFiles: [...before.pendingTrackFiles],
      pendingTrackCleanupFiles: [...before.pendingTrackCleanupFiles],
      trackSealPending: before.trackSealPending,
      trackSealError: before.trackSealError,
      trackUploadComplete: before.trackUploadComplete,
      trackUploadStatus: before.trackUploadStatus,
      trackUploadError: before.trackUploadError,
      trackNextRetryAt: before.trackNextRetryAt,
    };
    this.store.getState().completeTrackUpload();
    try {
      await this.flush();
    } catch (error) {
      this.store.setState({ ...snapshot, updatedAtWallMs: this.now() });
      return { outcome: 'retry', uploaded, error };
    }
    if (stale()) {
      return { outcome: 'idle', uploaded };
    }
    await this.deleteFile(LAST_STOP_RECORD_FILE).catch(() => undefined);
    return { outcome: 'complete', uploaded };
  }

  private async cleanupLocalTracks(): Promise<void> {
    const pending = [
      ...this.store.getState().pendingTrackFiles,
      ...this.store.getState().pendingTrackCleanupFiles,
    ];
    let listed: string[] = [];
    try {
      listed = await this.listFiles();
    } catch {
      listed = [];
    }
    const all = [...new Set([...pending, ...listed, LAST_STOP_RECORD_FILE])];
    for (const file of all) {
      await this.deleteFile(file).catch(() => undefined);
    }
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

export function createTrackUploadQueue(options: TrackUploadQueueOptions): TrackUploadQueue {
  return new TrackUploadQueue(options);
}

/** Stops every track upload queue in this app runtime; used when exiting a run. */
export function stopAllTrackUploadQueues(): void {
  for (const queue of activeTrackQueues) {
    queue.stop();
  }
}
