import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAllTrackFiles: vi.fn(async () => [
    'tracks/t2.ndjson',
    'tracks/last-stop.json',
  ]),
  deletePersistedPhotoStrict: vi.fn(async (_file: string) => undefined),
  deleteTrackFileStrict: vi.fn(async (_file: string) => undefined),
  listPersistedPhotos: vi.fn(async () => [] as string[]),
  archiveStoppedTrackDirectory: vi.fn(async (_id: string) => undefined),
  gcRetainedTrackDirectories: vi.fn(async () => ({
    total: 0,
    deleted: [] as string[],
    failed: [] as Array<{ name: string; error: unknown }>,
    remaining: [] as Array<{ name: string; mtime: number; sizeBytes: number }>,
  })),
}));

vi.mock('../../../src/mobile/native/files', () => ({
  LAST_STOP_RECORD_FILE: 'tracks/last-stop.json',
  TRACK_ACTIVE_SUFFIX: '.ndjson.active',
  TRACK_PUBLISHED_SUFFIX: '.ndjson',
  deletePersistedPhotoStrict: mocks.deletePersistedPhotoStrict,
  deleteTrackFileStrict: mocks.deleteTrackFileStrict,
  listAllTrackFiles: mocks.listAllTrackFiles,
  archiveStoppedTrackDirectory: mocks.archiveStoppedTrackDirectory,
  gcRetainedTrackDirectories: mocks.gcRetainedTrackDirectories,
  listPersistedPhotos: mocks.listPersistedPhotos,
  listTrackSegmentFiles: vi.fn(async () => []),
  listUnpublishedTrackFiles: vi.fn(async () => []),
  readLastStopRecordText: vi.fn(async () => null),
  readPhotoAsBlob: vi.fn(),
  readTrackFileText: vi.fn(async () => ''),
}));

import {
  exitCurrentRun,
  PENDING_CLEANUP_KEY,
  resumePendingCleanup,
} from '../../../src/mobile/race/exitRun';
import {
  TRACK_DIRECTORY_OWNER_KEY,
  trackDirectoryOwner,
} from '../../../src/mobile/race/trackRecorder';
import { buildExitConfirmCopy } from '../../../src/mobile/pages/exitFlow';
import { createRaceStore } from '../../../src/mobile/race/raceStore';

function memoryPreferences() {
  const data = new Map<string, string>();
  return {
    data,
    async get({ key }: { key: string }) {
      return { value: data.get(key) ?? null };
    },
    async set({ key, value }: { key: string; value: string }) {
      data.set(key, value);
    },
    async remove({ key }: { key: string }) {
      data.delete(key);
    },
  };
}

describe('exitRun default tracks/ cleanup (G18)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listAllTrackFiles.mockResolvedValue(['tracks/t2.ndjson', 'tracks/last-stop.json']);
  });

  it('archives remaining Directory.Data/tracks files when owner cannot be verified on exit', async () => {
    const prefs = memoryPreferences();
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) {
          return prefs.data.get(name) ?? null;
        },
        async setItem(name: string, value: string) {
          prefs.data.set(name, value);
        },
        async removeItem(name: string) {
          prefs.data.delete(name);
        },
      },
      storageKey: 'orienteering.race.v1',
      now: () => 1_700_000_000_000,
    });
    await handle.ready;
    handle.store.setState({
      pendingTrackFiles: ['tracks/t1.ndjson'],
      trackUploadComplete: false,
    });

    const navigate = vi.fn();
    let capturedRecord: Record<string, unknown> | null = null;
    const prefsSet = prefs.set.bind(prefs);
    prefs.set = async (options: { key: string; value: string }) => {
      if (options.key === PENDING_CLEANUP_KEY) {
        capturedRecord = JSON.parse(options.value);
      }
      await prefsSet(options);
    };

    await exitCurrentRun({
      handle,
      preferences: prefs,
      scope: 'RACE_LEAVE',
      intent: 'ABANDON',
      notifyServer: false,
      playerSession: null,
      memberSession: null,
      listPhotos: async () => [],
      navigate,
      isOnline: () => true,
      now: () => 1_700_000_000_000,
    });

    expect(mocks.listAllTrackFiles).toHaveBeenCalledTimes(1);
    expect(capturedRecord).toMatchObject({
      trackFiles: ['tracks/t1.ndjson', 'tracks/t2.ndjson', 'tracks/last-stop.json'],
    });
    const deleted = mocks.deletePersistedPhotoStrict.mock.calls.map((call) => call[0]);
    expect(deleted).toEqual([]);
    expect(mocks.deleteTrackFileStrict).not.toHaveBeenCalled();
    expect(mocks.archiveStoppedTrackDirectory).toHaveBeenCalledWith(
      capturedRecord!.trackArchiveId,
    );
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
  });

  it('strictly deletes verified owned published track files and retries on failure without archiving', async () => {
    const prefs = memoryPreferences();
    const owner = trackDirectoryOwner({ runId: 42, serverInstanceId: 'srv-a' });
    await prefs.set({ key: TRACK_DIRECTORY_OWNER_KEY, value: owner });
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) { return prefs.data.get(name) ?? null; },
        async setItem(name: string, value: string) { prefs.data.set(name, value); },
        async removeItem(name: string) { prefs.data.delete(name); },
      },
      storageKey: 'orienteering.race.v1',
      now: () => 1_700_000_000_000,
    });
    await handle.ready;
    handle.store.setState({
      pendingTrackFiles: ['tracks/t1.ndjson'],
      trackUploadComplete: false,
    });

    let failOnce = true;
    mocks.deleteTrackFileStrict.mockImplementation(async (file: string) => {
      if (failOnce && file === 'tracks/t2.ndjson') {
        failOnce = false;
        throw new Error('disk busy');
      }
    });

    const navigate = vi.fn();
    const playerSession = {
      ruleVersion: 'RETAKE_V2' as const,
      eventId: 7,
      eventName: '校园赛',
      playerName: '张三',
      bib: '001',
      runId: 42,
      runToken: 'tok',
      n: 1,
      started: true,
      joinedAt: 1_700_000_000_000,
      entryMode: 'MEMBER' as const,
      athleteId: 1,
      serverInstanceId: 'srv-a',
    };

    await expect(exitCurrentRun({
      handle,
      preferences: prefs,
      scope: 'RACE_LEAVE',
      intent: 'ABANDON',
      notifyServer: false,
      playerSession,
      memberSession: null,
      stopService: vi.fn(async () => undefined),
      listPhotos: async () => [],
      navigate,
      isOnline: () => true,
      now: () => 1_700_000_000_000,
    })).rejects.toThrow();

    expect(mocks.archiveStoppedTrackDirectory).not.toHaveBeenCalled();
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(true);
    expect(prefs.data.get(TRACK_DIRECTORY_OWNER_KEY)).toBe(owner);

    const journal = JSON.parse(prefs.data.get(PENDING_CLEANUP_KEY)!);
    expect(journal.trackArchiveId).toBeNull();
    expect(journal.trackOwnerVerified).toBe(true);

    mocks.deleteTrackFileStrict.mockClear();
    await resumePendingCleanup({
      handle,
      preferences: prefs,
      stopService: vi.fn(async () => undefined),
      isOnline: () => false,
      now: () => 1_700_000_000_000,
    });

    const deletedOnResume = mocks.deleteTrackFileStrict.mock.calls.map((call) => call[0]);
    expect(deletedOnResume).toEqual(['tracks/t1.ndjson', 'tracks/t2.ndjson', 'tracks/last-stop.json']);
    expect(mocks.archiveStoppedTrackDirectory).not.toHaveBeenCalled();
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(false);
  });

  it('quarantines verified owned directory if post-stop enumeration reveals unpublished residue', async () => {
    const prefs = memoryPreferences();
    await prefs.set({
      key: TRACK_DIRECTORY_OWNER_KEY,
      value: trackDirectoryOwner({ runId: 55, serverInstanceId: 'srv-a' }),
    });
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) { return prefs.data.get(name) ?? null; },
        async setItem(name: string, value: string) { prefs.data.set(name, value); },
        async removeItem(name: string) { prefs.data.delete(name); },
      },
      storageKey: 'orienteering.race.v1',
    });
    await handle.ready;
    let listedAfterStop = false;
    const listTracks = vi.fn(async () =>
      listedAfterStop ? ['tracks/t1.ndjson', 'tracks/orphan.ndjson.active'] : ['tracks/t1.ndjson'],
    );
    const stopService = vi.fn(async () => { listedAfterStop = true; });
    const playerSession = {
      ruleVersion: 'RETAKE_V2' as const,
      eventId: 7,
      eventName: '校园赛',
      playerName: '李四',
      bib: '002',
      runId: 55,
      runToken: 'tok',
      n: 1,
      started: true,
      joinedAt: 1_700_000_000_000,
      entryMode: 'MEMBER' as const,
      athleteId: 2,
      serverInstanceId: 'srv-a',
    };

    await exitCurrentRun({
      handle,
      preferences: prefs,
      scope: 'RACE_LEAVE',
      intent: 'ABANDON',
      notifyServer: false,
      playerSession,
      memberSession: null,
      stopService,
      listTracks,
      listPhotos: async () => [],
      navigate: vi.fn(),
      isOnline: () => false,
    });

    expect(mocks.deleteTrackFileStrict).not.toHaveBeenCalled();
    expect(mocks.archiveStoppedTrackDirectory).toHaveBeenCalledTimes(1);
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(false);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
  });

  it('aligns exit warning copy with actual delete vs quarantine behavior', () => {
    const baseState = {
      startSnapshot: { bootId: 'b', elapsedMs: 0, wallClockMs: 1 },
      localStopped: true,
      receipt: {
        finishReceivedAt: 10,
        uploadState: 'READY' as const,
        missing: [],
        receivedAtDevice: 10,
      },
      upload: {
        status: 'complete' as const,
        failures: 0,
        lastError: null,
        nextRetryAt: null,
        lastSyncedAt: 10,
      },
      attempts: [],
      pendingCapture: null,
      pendingTrackFiles: ['tracks/t1.ndjson'],
      trackUploadComplete: false,
    };
    const normalCopy = buildExitConfirmCopy(baseState, 'upload', { online: true });
    expect(normalCopy.title).toBe('警告：轨迹尚未传完');
    expect(normalCopy.warning).toContain('丢弃未传轨迹');

    const residueCopy = buildExitConfirmCopy(
      { ...baseState, trackSealPending: true, trackSealError: 'TRACK_UNPUBLISHED_PENDING: tracks/a.ndjson.active' },
      'upload',
      { online: true },
    );
    expect(residueCopy.title).toBe('警告：检测到未发布轨迹残留');
    expect(residueCopy.warning).toContain('隔离保留在本机');
    expect(residueCopy.confirmLabel).toBe('离开并保留异常残留');
  });

  it('retains unpublished .ndjson.active residues on ordinary exit and resumePendingCleanup', async () => {
    mocks.listAllTrackFiles.mockResolvedValue([
      'tracks/published.ndjson',
      'tracks/orphan.ndjson.active',
      'tracks/last-stop.json',
    ]);
    const prefs = memoryPreferences();
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) {
          return prefs.data.get(name) ?? null;
        },
        async setItem(name: string, value: string) {
          prefs.data.set(name, value);
        },
        async removeItem(name: string) {
          prefs.data.delete(name);
        },
      },
      storageKey: 'orienteering.race.v1',
      now: () => 1_700_000_000_000,
    });
    await handle.ready;

    let capturedRecord: Record<string, unknown> | null = null;
    const prefsSet = prefs.set.bind(prefs);
    prefs.set = async (options: { key: string; value: string }) => {
      if (options.key === PENDING_CLEANUP_KEY) {
        capturedRecord = JSON.parse(options.value);
      }
      await prefsSet(options);
    };

    await exitCurrentRun({
      handle,
      preferences: prefs,
      scope: 'RACE_LEAVE',
      intent: 'ABANDON',
      notifyServer: false,
      playerSession: null,
      memberSession: null,
      listPhotos: async () => [],
      navigate: vi.fn(),
      isOnline: () => true,
      now: () => 1_700_000_000_000,
    });

    expect(capturedRecord).toMatchObject({
      trackFiles: ['tracks/published.ndjson', 'tracks/orphan.ndjson.active', 'tracks/last-stop.json'],
    });
    const deletedOnExit = mocks.deletePersistedPhotoStrict.mock.calls.map((call) => call[0]);
    expect(deletedOnExit).not.toContain('tracks/orphan.ndjson.active');

    // Simulate a legacy pending_cleanup journal containing an .ndjson.active path.
    mocks.deletePersistedPhotoStrict.mockClear();
    await prefs.set({
      key: PENDING_CLEANUP_KEY,
      value: JSON.stringify({
        scope: 'RACE_LEAVE',
        runId: 1,
        photoFiles: [],
        trackFiles: ['tracks/published.ndjson', 'tracks/legacy-orphan.ndjson.active'],
        needStopService: false,
        pendingNotify: null,
      }),
    });
    await resumePendingCleanup({
      handle,
      preferences: prefs,
      isOnline: () => false,
      now: () => 1_700_000_000_000,
    });
    const deletedOnResume = mocks.deletePersistedPhotoStrict.mock.calls.map((call) => call[0]);
    expect(deletedOnResume).toEqual([]);
    expect(mocks.archiveStoppedTrackDirectory).toHaveBeenCalledTimes(2);
  });
  it('retries the same archive after interruption before clearing credentials', async () => {
    const prefs = memoryPreferences();
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) { return prefs.data.get(name) ?? null; },
        async setItem(name: string, value: string) { prefs.data.set(name, value); },
        async removeItem(name: string) { prefs.data.delete(name); },
      },
      storageKey: 'orienteering.race.v1',
    });
    await handle.ready;
    const moved = new Map<string, string[]>();
    let liveFiles = ['tracks/interrupted.ndjson.active'];
    const stopService = vi.fn(async () => {
      if (liveFiles.length) liveFiles.push('tracks/final.ndjson');
    });
    const archiveTracks = vi.fn(async (id: string) => {
      if (moved.has(id)) return;
      moved.set(id, liveFiles);
      liveFiles = [];
      throw new Error('interrupted after rename');
    });
    const deps = {
      handle, preferences: prefs, stopService, archiveTracks,
      listTracks: async () => [...liveFiles],
      listPhotos: async () => [],
      isOnline: () => false,
    };
    await expect(exitCurrentRun({
      ...deps, scope: 'RACE_LEAVE', intent: 'ABANDON', notifyServer: false,
      needStopService: true, playerSession: null, memberSession: null,
      navigate: vi.fn(),
    })).rejects.toThrow();
    const journal = JSON.parse(prefs.data.get(PENDING_CLEANUP_KEY)!);
    expect(moved.get(journal.trackArchiveId)).toEqual([
      'tracks/interrupted.ndjson.active', 'tracks/final.ndjson',
    ]);
    await resumePendingCleanup(deps);
    expect(archiveTracks.mock.calls).toEqual([[journal.trackArchiveId], [journal.trackArchiveId]]);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(liveFiles).toEqual([]);
  });

  it('does not block idle startup on a pending or failing retained track GC', async () => {
    const prefs = memoryPreferences();
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) { return prefs.data.get(name) ?? null; },
        async setItem(name: string, value: string) { prefs.data.set(name, value); },
        async removeItem(name: string) { prefs.data.delete(name); },
      },
      storageKey: 'orienteering.race.v1',
    });
    await handle.ready;
    const gcRetainedTracks = vi.fn(() => new Promise<never>(() => undefined));

    const result = await resumePendingCleanup({
      handle,
      preferences: prefs,
      gcRetainedTracks,
    });
    expect(result).toBeNull();
    await Promise.resolve();
    expect(gcRetainedTracks).toHaveBeenCalledTimes(1);

    const failingGc = vi.fn(async () => {
      throw new Error('storage temporarily unavailable');
    });
    expect(await resumePendingCleanup({ handle, preferences: prefs, gcRetainedTracks: failingGc })).toBeNull();
    await Promise.resolve();
    expect(failingGc).toHaveBeenCalledTimes(1);
  });

  it('does not block recovery completion on a pending retained track GC and triggers it after cleanup barrier', async () => {
    const prefs = memoryPreferences();
    await prefs.set({
      key: PENDING_CLEANUP_KEY,
      value: JSON.stringify({
        scope: 'RACE_LEAVE',
        runId: 99,
        photoFiles: [],
        trackFiles: [],
        trackArchiveId: null,
        trackOwnerVerified: false,
        needStopService: false,
        pendingNotify: null,
      }),
    });
    const handle = createRaceStore({
      storage: {
        async getItem(name: string) { return prefs.data.get(name) ?? null; },
        async setItem(name: string, value: string) { prefs.data.set(name, value); },
        async removeItem(name: string) { prefs.data.delete(name); },
      },
      storageKey: 'orienteering.race.v1',
    });
    await handle.ready;
    let sawKeyRemovedWhenGcStarted = false;
    const gcRetainedTracks = vi.fn(() => {
      sawKeyRemovedWhenGcStarted = !prefs.data.has(PENDING_CLEANUP_KEY);
      return new Promise<never>(() => undefined);
    });

    const result = await resumePendingCleanup({
      handle,
      preferences: prefs,
      gcRetainedTracks,
    });
    expect(result).toEqual({ resumed: true, runId: 99, deleted: 0 });
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    await Promise.resolve();
    expect(gcRetainedTracks).toHaveBeenCalledTimes(1);
    expect(sawKeyRemovedWhenGcStarted).toBe(true);
  });

});
