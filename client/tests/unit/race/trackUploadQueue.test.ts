import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../../src/shared/api/client';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import { buildFinishIntentBody } from '../../../src/mobile/race/uploadQueue';
import {
  buildSegmentKey,
  detectTrackSegmentGaps,
  type TrackUploadRequest,
  type TrackUploadResponse,
} from '../../../src/mobile/race/trackSegments';
import { createTrackUploadQueue } from '../../../src/mobile/race/trackUploadQueue';
import type { EntryMode } from '../../../src/mobile/race/types';
import { LAST_STOP_RECORD_FILE } from '../../../src/mobile/native/files';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';
import {
  getExitWarningLevel,
  hasPendingTracks,
} from '../../../src/mobile/pages/exitFlow';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number): ClockSnapshot {
  return { bootId: 'boot-a', elapsedMs, wallClockMs: T0 + elapsedMs };
}

function line(bootId: string, nanos: number, lng: number): string {
  return `${JSON.stringify({
    bootId,
    elapsedRealtimeNanos: nanos,
    lng,
    lat: 39.9,
    accuracy: 5,
    timestamp: T0 + Math.floor(nanos / 1_000_000),
  })}\n`;
}

function okResponse(): TrackUploadResponse {
  return {
    owner_type: 'RACE',
    owner_id: 42,
    event_id: 1,
    segment_id: 1,
    segment_key: 'x',
    segment_seq: 1,
    content_sha256: 'a'.repeat(64),
    point_count: 1,
    cleaned_point_count: 1,
    total_distance_m: 0,
    track_status: 'UPLOADED',
    expected_track_segments: [],
    missing_segment_keys: [],
    uploaded_at: T0,
    deduplicated: false,
  };
}

async function createMemberStoppedStore(options: {
  files: string[];
  entryMode?: EntryMode;
}): Promise<{ handle: RaceStoreHandle; keys: string[] }> {
  const data = new Map<string, string>();
  let counter = 0;
  const handle = createRaceStore({
    storage: {
      async getItem(name: string) {
        return data.get(name) ?? null;
      },
      async setItem(name: string, value: string) {
        data.set(name, value);
      },
      async removeItem(name: string) {
        data.delete(name);
      },
    },
    storageKey: 'orienteering.race.v1',
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  const entryMode = options.entryMode ?? 'MEMBER';
  handle.store.getState().ensureDeviceId();
  handle.store.getState().applyJoinResult({
    entryMode,
    event: { eventId: 1, name: '正式赛', controlCount: 1 },
    run: { runId: 42, runToken: 'token-42', playerName: '张三', bib: 'M001', n: 1 },
    joinRequestId: 'join-42',
  });
  handle.store.getState().startRun(clock(0));
  const deviceId = handle.store.getState().deviceId ?? 'device';
  const keys =
    entryMode === 'MEMBER'
      ? [
          buildSegmentKey(deviceId, 'boot-a', 5000),
          buildSegmentKey(deviceId, 'boot-a', 6000),
        ]
      : [];
  if (entryMode === 'MEMBER') {
    handle.store.getState().sealTrackSegments(options.files, keys);
  }
  handle.store.getState().markFinished('ABANDONED', clock(60_000));
  handle.store.getState().applyReceipt({
    finishReceivedAt: T0 + 60_000,
    uploadState: 'READY',
    missing: [],
    outcome: null,
    receivedAtDevice: T0 + 60_000,
    trackStatus: 'RECORDING',
    expectedTrackSegments: keys,
  });
  handle.store.setState({
    upload: {
      status: 'complete',
      failures: 0,
      lastError: null,
      nextRetryAt: null,
      lastSyncedAt: T0 + 61_000,
    },
  });
  return { handle, keys };
}

const FILE_TEXTS: Record<string, string> = {
  'tracks/a.ndjson': line('boot-a', 5_000_000_000, 116.3),
  'tracks/b.ndjson': line('boot-a', 6_000_000_000, 116.3001),
};

describe('TrackUploadQueue member segment upload flow (G11, G12, G17, G18, G23)', () => {
  it('only adds expected_segment_keys to finish-intent for MEMBER runs (G04, G11)', async () => {
    const member = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    const memberBody = buildFinishIntentBody(member.handle.store.getState());
    expect(memberBody?.expected_segment_keys).toEqual(member.keys);

    const lightweight = await createMemberStoppedStore({
      files: [],
      entryMode: 'LIGHTWEIGHT',
    });
    const lightBody = buildFinishIntentBody(lightweight.handle.store.getState());
    expect(lightBody).not.toBeNull();
    expect(lightBody).not.toHaveProperty('expected_segment_keys');
  });

  it('uploads pending segments in order, dedupes cleanup and completes the state', async () => {
    const { handle, keys } = await createMemberStoppedStore({
      files: ['tracks/b.ndjson', 'tracks/a.ndjson'],
    });
    const calls: Array<{ runId: number; token: string; body: TrackUploadRequest }> = [];
    const deleted: string[] = [];
    const api = {
      uploadTrack: vi.fn(async (runId: number, token: string, body: TrackUploadRequest) => {
        calls.push({ runId, token, body });
        return okResponse();
      }),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('complete');
    expect(result.uploaded).toBe(2);
    expect(calls.map((call) => call.body.segment_key)).toEqual([keys[1], keys[0]]);
    expect(calls.every((call) => call.runId === 42 && call.token === 'token-42')).toBe(true);
    expect(calls[0].body.expected_segment_keys).toEqual(keys);
    expect(deleted).toEqual([
      'tracks/b.ndjson',
      'tracks/a.ndjson',
      LAST_STOP_RECORD_FILE,
    ]);
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().trackUploadStatus).toBe('complete');
    expect(getExitWarningLevel(handle.store.getState())).toBe('normal');
  });

  it('keeps retrying transient failures and resumes from remaining pending files', async () => {
    const { handle, keys } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    let attempt = 0;
    const uploadedKeys: string[] = [];
    const api = {
      uploadTrack: vi.fn(async (_runId: number, _token: string, body: TrackUploadRequest) => {
        attempt += 1;
        uploadedKeys.push(body.segment_key);
        if (attempt === 1) {
          throw new ApiClientError(503, 'SERVICE_UNAVAILABLE', 'busy');
        }
        return okResponse();
      }),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async () => undefined,
      sleep: async () => undefined,
      now: () => T0,
      backoff: { baseMs: 1, maxMs: 1 },
    });

    const first = await queue.syncOnce();
    expect(first.outcome).toBe('retry');
    expect(handle.store.getState().pendingTrackFiles).toHaveLength(2);

    await queue.start();
    expect(api.uploadTrack).toHaveBeenCalledTimes(3);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(uploadedKeys).toEqual([keys[0], keys[0], keys[1]]);
  });

  it('stops and cleans local tracks on 410 TRACK_WINDOW_CLOSED and clears exit warning', async () => {
    const { handle } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    expect(hasPendingTracks(handle.store.getState())).toBe(true);
    expect(getExitWarningLevel(handle.store.getState())).toBe('strong');

    const deleted: string[] = [];
    const api = {
      uploadTrack: vi.fn(async () => {
        throw new ApiClientError(410, 'TRACK_WINDOW_CLOSED', 'window closed');
      }),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      listFiles: async () => ['tracks/a.ndjson', 'tracks/b.ndjson', 'tracks/empty.ndjson'],
      deleteFile: async (file) => {
        deleted.push(file);
      },
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('window_closed');
    expect(new Set(deleted)).toEqual(
      new Set([
        'tracks/a.ndjson',
        'tracks/b.ndjson',
        'tracks/empty.ndjson',
        LAST_STOP_RECORD_FILE,
      ]),
    );
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().trackUploadStatus).toBe('window_closed');
    expect(hasPendingTracks(handle.store.getState())).toBe(false);
    expect(getExitWarningLevel(handle.store.getState())).toBe('normal');

    // Terminal state does not auto-upload again.
    await queue.syncOnce();
    expect(api.uploadTrack).toHaveBeenCalledTimes(1);
  });

  it('stops and cleans local tracks on 401 INVALID_TOKEN and clears exit warning', async () => {
    const { handle } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson'],
    });
    const deleted: string[] = [];
    const api = {
      uploadTrack: vi.fn(async () => {
        throw new ApiClientError(401, 'INVALID_TOKEN', 'token invalid');
      }),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      listFiles: async () => ['tracks/a.ndjson'],
      deleteFile: async (file) => {
        deleted.push(file);
      },
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('auth_failed');
    expect(deleted).toEqual(expect.arrayContaining(['tracks/a.ndjson', LAST_STOP_RECORD_FILE]));
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().trackUploadStatus).toBe('auth_failed');
    expect(hasPendingTracks(handle.store.getState())).toBe(false);
    expect(getExitWarningLevel(handle.store.getState())).toBe('normal');
  });

  it('holds pending files on TRACK_CONFLICT and keeps the strong exit warning', async () => {
    const { handle } = await createMemberStoppedStore({ files: ['tracks/a.ndjson'] });
    const api = {
      uploadTrack: vi.fn(async () => {
        throw new ApiClientError(409, 'TRACK_CONFLICT', 'segment differs');
      }),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async () => undefined,
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('conflict');
    expect(handle.store.getState().trackUploadStatus).toBe('conflict');
    expect(handle.store.getState().trackUploadComplete).toBe(false);
    expect(handle.store.getState().pendingTrackFiles).toEqual(['tracks/a.ndjson']);
    expect(hasPendingTracks(handle.store.getState())).toBe(true);
    expect(getExitWarningLevel(handle.store.getState())).toBe('strong');
  });

  it('waits for the finish-intent receipt and never uploads before it lands', async () => {
    const { handle } = await createMemberStoppedStore({ files: ['tracks/a.ndjson'] });
    handle.store.setState({ receipt: null });
    const api = { uploadTrack: vi.fn(async () => okResponse()) };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('idle');
    expect(api.uploadTrack).not.toHaveBeenCalled();
  });

  it('never uploads or deletes tracks for lightweight runs', async () => {
    const { handle } = await createMemberStoppedStore({
      files: [],
      entryMode: 'LIGHTWEIGHT',
    });
    const api = { uploadTrack: vi.fn(async () => okResponse()) };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      deleteFile: async () => {
        throw new Error('should not delete');
      },
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('idle');
    expect(api.uploadTrack).not.toHaveBeenCalled();
  });
});

async function createMemberRuntimeStore(): Promise<{ handle: RaceStoreHandle }> {
  const data = new Map<string, string>();
  let counter = 0;
  const handle = createRaceStore({
    storage: {
      async getItem(name: string) {
        return data.get(name) ?? null;
      },
      async setItem(name: string, value: string) {
        data.set(name, value);
      },
      async removeItem(name: string) {
        data.delete(name);
      },
    },
    storageKey: 'orienteering.race.v1',
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  handle.store.getState().ensureDeviceId();
  handle.store.getState().applyJoinResult({
    entryMode: 'MEMBER',
    event: { eventId: 1, name: '正式赛', controlCount: 1 },
    run: { runId: 42, runToken: 'token-42', playerName: '张三', bib: 'M001', n: 1 },
    joinRequestId: 'join-42',
  });
  handle.store.getState().startRun(clock(0));
  return { handle };
}

async function createStoppedStoreWithStorage(): Promise<{
  handle: RaceStoreHandle;
  keys: string[];
  data: Map<string, string>;
}> {
  const data = new Map<string, string>();
  let counter = 0;
  const handle = createRaceStore({
    storage: {
      async getItem(name: string) {
        return data.get(name) ?? null;
      },
      async setItem(name: string, value: string) {
        data.set(name, value);
      },
      async removeItem(name: string) {
        data.delete(name);
      },
    },
    storageKey: 'orienteering.race.v1',
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  handle.store.getState().ensureDeviceId();
  handle.store.getState().applyJoinResult({
    entryMode: 'MEMBER',
    event: { eventId: 1, name: '正式赛', controlCount: 1 },
    run: { runId: 42, runToken: 'token-42', playerName: '张三', bib: 'M001', n: 1 },
    joinRequestId: 'join-42',
  });
  handle.store.getState().startRun(clock(0));
  const deviceId = handle.store.getState().deviceId ?? 'device';
  const keys = [
    buildSegmentKey(deviceId, 'boot-a', 5000),
    buildSegmentKey(deviceId, 'boot-a', 6000),
  ];
  handle.store.getState().sealTrackSegments(['tracks/a.ndjson', 'tracks/b.ndjson'], keys);
  handle.store.getState().markFinished('ABANDONED', clock(60_000));
  handle.store.getState().applyReceipt({
    finishReceivedAt: T0 + 60_000,
    uploadState: 'READY',
    missing: [],
    outcome: null,
    receivedAtDevice: T0 + 60_000,
    trackStatus: 'RECORDING',
    expectedTrackSegments: keys,
  });
  handle.store.setState({
    upload: {
      status: 'complete',
      failures: 0,
      lastError: null,
      nextRetryAt: null,
      lastSyncedAt: T0 + 61_000,
    },
  });
  await handle.flush();
  return { handle, keys, data };
}

async function hydrateStoreFrom(
  data: Map<string, string>,
): Promise<{ handle: RaceStoreHandle; apiUpload: ReturnType<typeof vi.fn> }> {
  let counter = 0;
  const handle = createRaceStore({
    storage: {
      async getItem(name: string) {
        return data.get(name) ?? null;
      },
      async setItem(name: string, value: string) {
        data.set(name, value);
      },
      async removeItem(name: string) {
        data.delete(name);
      },
    },
    storageKey: 'orienteering.race.v1',
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  const apiUpload = vi.fn(async () => okResponse());
  return { handle, apiUpload };
}

describe('TrackUploadQueue runtime uploads, recoverable failures and restart ordering', () => {
  it('uploads only closed segments during a live race without sealing a manifest', async () => {
    const { handle } = await createMemberRuntimeStore();
    const calls: TrackUploadRequest[] = [];
    const deleted: string[] = [];
    const api = {
      uploadTrack: vi.fn(async (_runId: number, _token: string, body: TrackUploadRequest) => {
        calls.push(body);
        return { ...okResponse(), expected_track_segments: null };
      }),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      listFiles: async () => ['tracks/a.ndjson', 'tracks/b.ndjson'],
      getActiveSegmentFile: async () => 'tracks/b.ndjson',
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('idle');
    expect(result.uploaded).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty('expected_segment_keys');
    expect(deleted).toEqual(['tracks/a.ndjson']);
    expect(handle.store.getState().uploadedTrackKeys).toEqual([calls[0].segment_key]);
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(handle.store.getState().trackUploadComplete).toBe(false);
    expect(handle.store.getState().expectedSegmentKeys).toBeNull();
  });

  it('keeps uploading other segments when one pending file is unreadable', async () => {
    const { handle, keys } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    let aReadable = false;
    const deleted: string[] = [];
    const api = {
      uploadTrack: vi.fn(async () => okResponse()),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => {
        if (file === 'tracks/a.ndjson' && !aReadable) {
          throw new Error('temporarily unreadable');
        }
        return FILE_TEXTS[file] ?? '';
      },
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
      flush: async () => handle.flush(),
    });
    const first = await queue.syncOnce();
    expect(first.outcome).toBe('retry');
    expect(first.uploaded).toBe(1);
    expect(api.uploadTrack).toHaveBeenCalledTimes(1);
    expect(deleted).toEqual(['tracks/b.ndjson']);
    expect(handle.store.getState().pendingTrackFiles).toEqual(['tracks/a.ndjson']);

    aReadable = true;
    const second = await queue.syncOnce();
    expect(second.outcome).toBe('complete');
    expect(api.uploadTrack).toHaveBeenCalledTimes(2);
    expect(deleted).toEqual(['tracks/b.ndjson', 'tracks/a.ndjson', LAST_STOP_RECORD_FILE]);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().expectedSegmentKeys).toEqual(keys);
  });

  it('does not delete a file when persisting the upload confirmation fails, and retries after restart', async () => {
    const { handle, data } = await createStoppedStoreWithStorage();
    const persistedBeforeUpload = new Map(data);
    const deleted: string[] = [];
    let failFlush = true;
    const api = {
      uploadTrack: vi.fn(async () => okResponse()),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
      flush: async () => {
        if (failFlush) {
          throw new Error('disk full');
        }
        await handle.flush();
      },
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('retry');
    expect(deleted).toEqual([]);
    expect(handle.store.getState().pendingTrackFiles).toEqual([
      'tracks/a.ndjson',
      'tracks/b.ndjson',
    ]);

    failFlush = false;
    // Simulate a crash before the confirmation state reached storage.
    const restarted = await hydrateStoreFrom(persistedBeforeUpload);
    const restartedApi = {
      uploadTrack: vi.fn(async () => okResponse()),
    };
    const restartedQueue = createTrackUploadQueue({
      store: restarted.handle.store,
      api: restartedApi,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
      flush: async () => restarted.handle.flush(),
    });
    const retry = await restartedQueue.syncOnce();
    expect(retry.outcome).toBe('complete');
    expect(restartedApi.uploadTrack).toHaveBeenCalledTimes(2);
    expect(deleted).toContain('tracks/a.ndjson');
    expect(deleted).toContain('tracks/b.ndjson');
  });

  it('recovers a persisted cleanup ledger after a crash before deletion', async () => {
    const { handle, data } = await createStoppedStoreWithStorage();
    let failDelete = true;
    const queue = createTrackUploadQueue({
      store: handle.store,
      api: { uploadTrack: vi.fn(async () => okResponse()) },
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async () => {
        if (failDelete) {
          throw new Error('delete failed');
        }
      },
      flush: async () => handle.flush(),
    });
    const first = await queue.syncOnce();
    expect(first.outcome).toBe('retry');
    const state = handle.store.getState();
    expect(state.pendingTrackFiles).toEqual([]);
    expect(new Set(state.pendingTrackCleanupFiles)).toEqual(
      new Set(['tracks/a.ndjson', 'tracks/b.ndjson']),
    );
    expect(state.trackUploadComplete).toBe(false);

    failDelete = false;
    const restarted = await hydrateStoreFrom(data);
    const restartedApi = { uploadTrack: vi.fn(async () => okResponse()) };
    const deleted: string[] = [];
    const restartedQueue = createTrackUploadQueue({
      store: restarted.handle.store,
      api: restartedApi,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
      flush: async () => restarted.handle.flush(),
    });
    const retry = await restartedQueue.syncOnce();
    expect(retry.outcome).toBe('complete');
    expect(restartedApi.uploadTrack).not.toHaveBeenCalled();
    expect(new Set(deleted)).toEqual(
      new Set(['tracks/a.ndjson', 'tracks/b.ndjson', LAST_STOP_RECORD_FILE]),
    );
    expect(restarted.handle.store.getState().pendingTrackCleanupFiles).toEqual([]);
    expect(restarted.handle.store.getState().trackUploadComplete).toBe(true);
  });

  it('finishes cleanup when a crash happened after deleting files before cleanup state persisted', async () => {
    const { handle } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    handle.store.setState({
      pendingTrackFiles: [],
      pendingTrackCleanupFiles: ['tracks/a.ndjson', 'tracks/b.ndjson'],
      trackUploadComplete: false,
      trackUploadStatus: 'idle',
    });
    const api = { uploadTrack: vi.fn(async () => okResponse()) };
    const deleted: string[] = [];
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
      flush: async () => handle.flush(),
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('complete');
    expect(api.uploadTrack).not.toHaveBeenCalled();
    expect(new Set(deleted)).toEqual(
      new Set(['tracks/a.ndjson', 'tracks/b.ndjson', LAST_STOP_RECORD_FILE]),
    );
    expect(handle.store.getState().pendingTrackCleanupFiles).toEqual([]);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
  });

  it('stays recoverable when sealing is still pending and resumes once sealed', async () => {
    const { handle, keys } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    handle.store.setState({
      expectedSegmentKeys: null,
      trackSealPending: true,
      trackSealError: 'TRACK_SEAL_FAILED: stop timeout',
      trackUploadComplete: false,
      trackUploadStatus: 'idle',
    });
    let sealSucceeds = false;
    const api = { uploadTrack: vi.fn(async () => okResponse()) };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      resumeSeal: async () => {
        if (!sealSucceeds) {
          handle.store.getState().markTrackSealPending([], null, 'TRACK_SEAL_FAILED: still');
          return;
        }
        handle.store.getState().sealTrackSegments(
          ['tracks/a.ndjson', 'tracks/b.ndjson'],
          keys,
        );
      },
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async () => undefined,
      flush: async () => handle.flush(),
    });
    const pending = await queue.syncOnce();
    expect(pending.outcome).toBe('retry');
    expect(api.uploadTrack).not.toHaveBeenCalled();
    expect(handle.store.getState().trackUploadComplete).toBe(false);

    sealSucceeds = true;
    const resumed = await queue.syncOnce();
    expect(resumed.outcome).toBe('complete');
    expect(api.uploadTrack).toHaveBeenCalledTimes(2);
    expect(handle.store.getState().trackSealPending).toBe(false);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
  });

  it('merges the server-backfilled manifest on receipt and exposes takeover gaps', async () => {
    const { handle, keys } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    const oldKey = 'old-device:boot-old:0';
    handle.store.getState().applyReceipt({
      finishReceivedAt: T0 + 60_000,
      uploadState: 'READY',
      missing: [],
      outcome: null,
      receivedAtDevice: T0 + 60_000,
      trackStatus: 'PARTIAL',
      expectedTrackSegments: [oldKey, ...keys],
    });
    expect(handle.store.getState().expectedSegmentKeys).toEqual([oldKey, ...keys]);
    expect(detectTrackSegmentGaps(handle.store.getState().expectedSegmentKeys ?? [])).toEqual({
      hasGap: true,
      reasons: ['DEVICE_CHANGE'],
    });
  });

  it('keeps trackSealPending blocking completion even when partial keys exist', async () => {
    const { handle, keys } = await createMemberStoppedStore({
      files: ['tracks/a.ndjson', 'tracks/b.ndjson'],
    });
    handle.store.setState({
      expectedSegmentKeys: keys,
      trackSealPending: true,
      trackSealError: 'TRACK_SEAL_INCOMPLETE: tracks/last-stop.json: unreadable',
      trackUploadComplete: false,
      trackUploadStatus: 'idle',
    });

    let sealRecovered = false;
    const uploadedBodies: TrackUploadRequest[] = [];
    const api = {
      uploadTrack: vi.fn(async (_runId: number, _token: string, body: TrackUploadRequest) => {
        uploadedBodies.push(body);
        return okResponse();
      }),
    };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      resumeSeal: async () => {
        if (!sealRecovered) {
          handle.store.getState().markTrackSealPending(
            handle.store.getState().pendingTrackFiles,
            keys,
            'TRACK_SEAL_INCOMPLETE: tracks/last-stop.json: still unreadable',
          );
          return;
        }
        handle.store.getState().sealTrackSegments([], keys);
      },
      readText: async (file) => FILE_TEXTS[file] ?? '',
      readLastStop: async () => null,
      deleteFile: async () => undefined,
      flush: async () => handle.flush(),
    });

    const first = await queue.syncOnce();
    expect(first.outcome).toBe('retry');
    expect(api.uploadTrack).toHaveBeenCalledTimes(2);
    // Partial seal uploads must not send a potentially incomplete manifest.
    for (const body of uploadedBodies) {
      expect(body.expected_segment_keys).toBeUndefined();
    }
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackUploadComplete).toBe(false);
    expect(handle.store.getState().trackUploadStatus).not.toBe('complete');

    // Defensive store guard: completeTrackUpload cannot clear pending seal.
    handle.store.getState().completeTrackUpload();
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackUploadComplete).toBe(false);

    // Once seal recovery succeeds, queue finishes cleanly.
    sealRecovered = true;
    const second = await queue.syncOnce();
    expect(second.outcome).toBe('complete');
    expect(handle.store.getState().trackSealPending).toBe(false);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
  });

  it('never consumes or deletes unpublished .ndjson.active files during runtime rotation', async () => {
    const data = new Map<string, string>();
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) {
          return data.get(name) ?? null;
        },
        async setItem(name: string, value: string) {
          data.set(name, value);
        },
        async removeItem(name: string) {
          data.delete(name);
        },
      },
      storageKey: 'orienteering.race.v1',
      now: () => T0,
    });
    await handle.ready;
    handle.store.setState({
      entryMode: 'MEMBER',
      event: { eventId: 1, name: 'Test', controlCount: 1 },
      run: {
        runId: 101,
        runToken: 'tok-1',
        playerName: 'Runner',
        bib: '101',
        n: 1,
      },
      startSnapshot: {
        bootId: 'boot-7',
        elapsedMs: 1_000,
        wallClockMs: T0,
      },
      localStopped: false,
    });

    const deleted: string[] = [];
    const api = { uploadTrack: vi.fn(async () => okResponse()) };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      listFiles: async () => ['tracks/old.ndjson', 'tracks/new.ndjson.active'],
      // Simulate the rotation race where activeSegmentFile still reports the
      // previous file while the new segment is already created as .ndjson.active.
      getActiveSegmentFile: async () => 'tracks/old.ndjson.active',
      readText: async (file) => (file === 'tracks/new.ndjson.active' ? '' : FILE_TEXTS['tracks/a.ndjson']),
      readLastStop: async () => null,
      deleteFile: async (file) => {
        deleted.push(file);
      },
      flush: async () => handle.flush(),
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('idle');
    expect(api.uploadTrack).toHaveBeenCalledTimes(1);
    expect(deleted).toEqual(['tracks/old.ndjson']);
    expect(deleted).not.toContain('tracks/new.ndjson.active');
  });

  it('keeps pending and blocks completion when only unpublished residues remain after stop', async () => {
    const { handle } = await createMemberStoppedStore({ files: [] });
    handle.store.setState({
      pendingTrackFiles: [],
      pendingTrackCleanupFiles: [],
      expectedSegmentKeys: [],
      trackSealPending: true,
      trackSealError: 'TRACK_UNPUBLISHED_PENDING: tracks/orphan.ndjson.active',
      trackUploadComplete: false,
      trackUploadStatus: 'idle',
    });
    const deleted: string[] = [];
    const api = { uploadTrack: vi.fn(async () => okResponse()) };
    const queue = createTrackUploadQueue({
      store: handle.store,
      api,
      resumeSeal: async () => {
        handle.store
          .getState()
          .markTrackSealPending([], [], 'TRACK_UNPUBLISHED_PENDING: tracks/orphan.ndjson.active');
      },
      listFiles: async () => [],
      deleteFile: async (file) => {
        deleted.push(file);
      },
      flush: async () => handle.flush(),
    });
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('retry');
    expect(api.uploadTrack).not.toHaveBeenCalled();
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackUploadComplete).toBe(false);
    expect(hasPendingTracks(handle.store.getState())).toBe(true);
    expect(getExitWarningLevel(handle.store.getState())).toBe('strong');
    expect(deleted).not.toContain('tracks/orphan.ndjson.active');
  });
});
