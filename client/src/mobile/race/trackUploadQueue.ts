import { isApiClientError } from '../../shared/api/client';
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
} from './trackSegments';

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
  listFiles?: () => Promise<string[]>;
  readText?: (file: string) => Promise<string>;
  readLastStop?: () => Promise<string | null>;
  deleteFile?: (file: string) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  backoff?: BackoffOptions;
}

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
 * "photos not uploaded" warning. Handles 72h retry and terminal 410/401 cleanup.
 */
export class TrackUploadQueue {
  private readonly store: RaceStore;
  private readonly api: TrackUploadApi;
  private readonly ready: Promise<void> | null;
  private readonly listFiles: () => Promise<string[]>;
  private readonly readText: (file: string) => Promise<string>;
  private readonly readLastStop: () => Promise<string | null>;
  private readonly deleteFile: (file: string) => Promise<void>;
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
    this.listFiles = options.listFiles ?? listTrackSegmentFiles;
    this.readText = options.readText ?? readTrackFileText;
    this.readLastStop = options.readLastStop ?? readLastStopRecordText;
    this.deleteFile = options.deleteFile ?? deleteTrackFileStrict;
    this.now = options.now ?? (() => Date.now());
    this.customSleep = options.sleep ?? null;
    this.backoff = options.backoff ?? {};
  }

  start(): Promise<void> {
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
    if (
      !initial.run ||
      initial.entryMode !== 'MEMBER' ||
      !initial.localStopped ||
      !initial.receipt
    ) {
      return { outcome: 'idle', uploaded: 0 };
    }

    if (initial.trackUploadStatus === 'complete' && initial.pendingTrackFiles.length === 0) {
      return { outcome: 'complete', uploaded: 0 };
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

    const { runId, runToken } = initial.run;
    const expectedSegmentKeys = initial.expectedSegmentKeys;
    if (initial.pendingTrackFiles.length === 0) {
      await this.deleteFile(LAST_STOP_RECORD_FILE).catch(() => undefined);
      this.store.getState().completeTrackUpload();
      return { outcome: 'complete', uploaded: 0 };
    }

    this.store.getState().setTrackUploadState({
      trackUploadStatus: 'running',
      trackUploadError: null,
      trackNextRetryAt: null,
    });

    const lastStop = parseLastStopRecord(await this.readLastStop().catch(() => null));
    let uploaded = 0;

    const pendingFiles = this.store.getState().pendingTrackFiles;
    for (const file of pendingFiles) {
      if (this.stopped || stale()) {
        return { outcome: 'retry', uploaded, error: new Error('QUEUE_STOPPED') };
      }
      let text: string;
      try {
        text = await this.readText(file);
      } catch (error) {
        if (stale()) {
          return dropped(uploaded);
        }
        this.store.getState().markTrackConflict(`TRACK_UNREADABLE: ${errorText(error)}`);
        return { outcome: 'conflict', uploaded, error };
      }
      if (stale()) {
        return dropped(uploaded);
      }

      const segment = await packTrackSegment({
        file,
        text,
        deviceId: this.store.getState().deviceId,
        lastStop,
      });
      if (!segment) {
        // No usable points left in this file: drop it and continue with the rest.
        await this.deleteFile(file).catch(() => undefined);
        if (stale()) {
          return dropped(uploaded);
        }
        this.store.getState().markTrackFileUploaded(file);
        continue;
      }

      const body = buildTrackUploadRequest(segment, expectedSegmentKeys);
      try {
        await this.api.uploadTrack(runId, runToken, body);
        if (stale()) {
          return dropped(uploaded);
        }
        await this.deleteFile(file).catch(() => undefined);
        if (stale()) {
          return dropped(uploaded);
        }
        this.store.getState().markTrackFileUploaded(file);
        uploaded += 1;
      } catch (error) {
        if (stale()) {
          return dropped(uploaded);
        }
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

    if (stale()) {
      return dropped(uploaded);
    }
    await this.deleteFile(LAST_STOP_RECORD_FILE).catch(() => undefined);
    this.store.getState().completeTrackUpload();
    return { outcome: 'complete', uploaded };
  }

  private async cleanupLocalTracks(): Promise<void> {
    const pending = [...this.store.getState().pendingTrackFiles];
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

const activeTrackQueues = new Set<TrackUploadQueue>();

/** Stops every track upload queue in this app runtime; used when exiting a run. */
export function stopAllTrackUploadQueues(): void {
  for (const queue of activeTrackQueues) {
    queue.stop();
  }
}
