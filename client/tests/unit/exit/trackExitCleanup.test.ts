import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAllTrackFiles: vi.fn(async () => [
    'tracks/t2.ndjson',
    'tracks/last-stop.json',
  ]),
  deletePersistedPhotoStrict: vi.fn(async (_file: string) => undefined),
  listPersistedPhotos: vi.fn(async () => [] as string[]),
}));

vi.mock('../../../src/mobile/native/files', () => ({
  LAST_STOP_RECORD_FILE: 'tracks/last-stop.json',
  TRACK_ACTIVE_SUFFIX: '.ndjson.active',
  TRACK_PUBLISHED_SUFFIX: '.ndjson',
  deletePersistedPhotoStrict: mocks.deletePersistedPhotoStrict,
  deleteTrackFileStrict: vi.fn(async () => undefined),
  listAllTrackFiles: mocks.listAllTrackFiles,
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

  it('lists and deletes Directory.Data/tracks files by default on exit', async () => {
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
    expect(deleted).toEqual(
      expect.arrayContaining(['tracks/t1.ndjson', 'tracks/t2.ndjson', 'tracks/last-stop.json']),
    );
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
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
      trackFiles: ['tracks/published.ndjson', 'tracks/last-stop.json'],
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
    expect(deletedOnResume).toEqual(['tracks/published.ndjson']);
  });
});
