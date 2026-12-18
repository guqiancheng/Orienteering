import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAllTrackFiles: vi.fn(async () => [] as string[]),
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

import { MOBILE_ROUTES } from '../../../src/mobile/paths';
import { exitCurrentRun } from '../../../src/mobile/race/exitRun';
import { createRaceStore } from '../../../src/mobile/race/raceStore';
import {
  TRACK_DIRECTORY_OWNER_KEY,
  trainingTrackDirectoryOwner,
} from '../../../src/mobile/race/trackRecorder';
import {
  TRAINING_PREPARE_DRAFT_KEY,
  TRAINING_STATE_KEY,
  createTrainingStateFromPrepare,
  saveTrainingPrepareDraft,
  saveTrainingState,
  type TrainingState,
} from '../../../src/mobile/training';

const T0 = 1_700_000_000_000;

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

function trainingState(): TrainingState {
  return createTrainingStateFromPrepare({
    prepared: {
      training_run_id: 101,
      event_id: 7,
      event_name: '秋季校园赛',
      athlete_id: 12,
      status: 'IN_PROGRESS',
      rule_version: 'RETAKE_V2',
      control_count: 2,
      total_distance_m: 1200,
      group_name_snapshot: 'A组',
      prepared_at: T0,
      expires_at: T0 + 72 * 3600 * 1000,
      training_upload_token: 'upload-token-101',
      replayed: false,
    },
    identity: {
      serverInstanceId: 'srv-a',
      serverBaseUrl: 'http://10.0.0.2:18339',
      athleteId: 12,
    },
    clientTrainingId: 'client-1',
    deviceId: 'dev-1',
    nowMs: T0,
  });
}

async function makePrefsWithTraining() {
  const prefs = memoryPreferences();
  const state = trainingState();
  await saveTrainingState(state, prefs);
  await saveTrainingPrepareDraft(
    {
      version: 1,
      serverInstanceId: 'srv-a',
      serverBaseUrl: 'http://10.0.0.2:18339',
      athleteId: 12,
      eventId: 7,
      clientTrainingId: 'client-1',
      createdAt: T0,
    },
    prefs,
  );
  await prefs.set({
    key: TRACK_DIRECTORY_OWNER_KEY,
    value: trainingTrackDirectoryOwner(state),
  });
  return { prefs, state };
}

function makeRaceHandle(prefs: ReturnType<typeof memoryPreferences>) {
  return createRaceStore({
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
    now: () => T0,
  });
}

describe('training exit cleanup compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listAllTrackFiles.mockResolvedValue([]);
  });

  it('TRAINING_LEAVE stops the probe, owner-verified deletes tracks and clears state/draft', async () => {
    const { prefs } = await makePrefsWithTraining();
    mocks.listAllTrackFiles.mockResolvedValue(['tracks/a.ndjson', 'tracks/last-stop.json']);
    const handle = makeRaceHandle(prefs);
    await handle.ready;
    const navigate = vi.fn();
    const stopService = vi.fn(async () => undefined);

    await exitCurrentRun({
      handle,
      preferences: prefs,
      scope: 'TRAINING_LEAVE',
      intent: 'ABANDON',
      notifyServer: false,
      playerSession: null,
      memberSession: null,
      navigate,
      stopService,
      listPhotos: async () => [],
      listTracks: mocks.listAllTrackFiles,
      deleteTrack: mocks.deleteTrackFileStrict,
      isOnline: () => false,
      redirectTo: MOBILE_ROUTES.HUB,
    });

    expect(stopService).toHaveBeenCalledTimes(1);
    expect(mocks.deleteTrackFileStrict).toHaveBeenCalledWith('tracks/a.ndjson');
    expect(mocks.deleteTrackFileStrict).toHaveBeenCalledWith('tracks/last-stop.json');
    expect(mocks.archiveStoppedTrackDirectory).not.toHaveBeenCalled();
    expect(prefs.data.has(TRAINING_STATE_KEY)).toBe(false);
    expect(prefs.data.has(TRAINING_PREPARE_DRAFT_KEY)).toBe(false);
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(false);
    expect(navigate).toHaveBeenCalledWith(MOBILE_ROUTES.HUB, { replace: true });
  });

  it('MEMBER_LOGOUT stops the training probe and clears persisted training state even with no files', async () => {
    const { prefs } = await makePrefsWithTraining();
    const handle = makeRaceHandle(prefs);
    await handle.ready;
    const stopService = vi.fn(async () => undefined);
    const memberSession = {
      token: 'athlete-token',
      expiresAt: T0 + 24 * 3600 * 1000,
      serverInstanceId: 'srv-a',
      serverBaseUrl: 'http://10.0.0.2:18339',
      athlete: {
        id: 12,
        member_code: 'A012',
        name: '李四',
        group_name: 'A组',
        is_active: true,
        created_at: 1,
        updated_at: 2,
      },
      savedAt: T0,
    };

    await exitCurrentRun({
      handle,
      preferences: prefs,
      scope: 'MEMBER_LOGOUT',
      intent: 'ABANDON',
      notifyServer: false,
      playerSession: null,
      memberSession,
      navigate: vi.fn(),
      stopService,
      listPhotos: async () => [],
      listTracks: mocks.listAllTrackFiles,
      deleteTrack: mocks.deleteTrackFileStrict,
      isOnline: () => false,
      redirectTo: MOBILE_ROUTES.JOIN,
    });

    expect(stopService).toHaveBeenCalledTimes(1);
    expect(prefs.data.has(TRAINING_STATE_KEY)).toBe(false);
    expect(prefs.data.has(TRAINING_PREPARE_DRAFT_KEY)).toBe(false);
  });
});
