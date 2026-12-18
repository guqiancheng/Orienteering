import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async () => ({ value: null }),
    set: async () => undefined,
    remove: async () => undefined,
  },
}));

import { MOBILE_ROUTES } from '../../../src/mobile/paths';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';
import type { PreferencesLike } from '../../../src/mobile/race/types';
import {
  PENDING_CLEANUP_KEY,
  readPendingCleanup,
  resumePendingCleanup,
} from '../../../src/mobile/race/exitRun';
import type { RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import {
  TRACK_DIRECTORY_OWNER_KEY,
  trainingTrackDirectoryOwner,
} from '../../../src/mobile/race/trackRecorder';
import {
  ATHLETE_SESSION_KEY,
  type AthleteSession,
} from '../../../src/mobile/session/athleteSession';
import {
  applyTrainingFinishResponse,
  applyTrainingSeal,
  applyTrainingTrackUploadResponse,
  buildTrainingFinishRequest,
  canonicalJson,
  cleanupTrainingLocal,
  clearTrainingPrepareDraft,
  completeTrainingTrackCleanup,
  createTrainingStateFromPrepare,
  ensureTrainingFinishRequest,
  finishTrainingLocally,
  loadActiveTrainingResumeTarget,
  loadActiveTrainingState,
  loadResumableTrainingResumeTarget,
  loadResumableTrainingState,
  loadTrainingPrepareDraft,
  loadTrainingState,
  markTrainingUploadTerminal,
  recordTrainingPunch,
  resolveTrainingPrepareDraft,
  saveTrainingPrepareDraft,
  saveTrainingState,
  setTrainingCurrentSeq,
  sha256Hex,
  startTrainingRun,
  trainingResumeRoute,
  type TrainingIdentity,
  type TrainingPrepareResponse,
  type TrainingState,
} from '../../../src/mobile/training';

const T0 = 1_700_000_000_000;

function memoryPreferences(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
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
  } satisfies PreferencesLike & { data: Map<string, string> };
}

const IDENTITY: TrainingIdentity = {
  serverInstanceId: 'srv-a',
  serverBaseUrl: 'http://10.0.0.2:18339/',
  athleteId: 12,
};

const SESSION: AthleteSession = {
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

function prepared(overrides: Partial<TrainingPrepareResponse> = {}): TrainingPrepareResponse {
  return {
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
    ...overrides,
  };
}

function makeState(overrides: Partial<TrainingState> = {}): TrainingState {
  return {
    ...createTrainingStateFromPrepare({
      prepared: prepared(),
      identity: IDENTITY,
      clientTrainingId: 'client-1',
      deviceId: 'dev-1',
      nowMs: T0,
    }),
    ...overrides,
  };
}

const START: ClockSnapshot = { bootId: 'boot-a', elapsedMs: 1_000, wallClockMs: T0 + 1_000 };
const PUNCH: ClockSnapshot = { bootId: 'boot-a', elapsedMs: 12_000, wallClockMs: T0 + 12_000 };
const FINISH: ClockSnapshot = { bootId: 'boot-a', elapsedMs: 61_000, wallClockMs: T0 + 61_000 };

describe('training canonical finish payload', () => {
  it('hashes UTF-8 text and canonical JSON deterministically', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, undefined] } })).toBe(
      '{"a":{"c":[3,null],"d":2},"b":1}',
    );
  });

  it('matches the server canonical SHA-256 contract', () => {
    const request = buildTrainingFinishRequest({
      started: START,
      finished: FINISH,
      expectedSegmentKeys: ['dev-1:boot-a:0'],
      sealPending: false,
      attempts: [
        {
          seq: 1,
          attemptSeq: 1,
          capturedAtDevice: T0 + 12_000,
          capturedBootId: 'boot-a',
          capturedElapsedMs: 12_000,
          lngWgs84: 116.3,
          latWgs84: 39.9,
          accuracyM: 8,
          gpsFixAgeMs: 800,
          gpsProvider: 'gps',
          isMockLocation: false,
        },
        {
          seq: 1,
          attemptSeq: 2,
          capturedAtDevice: T0 + 14_500,
          capturedBootId: 'boot-a',
          capturedElapsedMs: 14_500,
          lngWgs84: null,
          latWgs84: null,
          accuracyM: null,
          gpsFixAgeMs: null,
          gpsProvider: null,
          isMockLocation: false,
        },
      ],
    });
    expect(request.payload_sha256).toBe(
      '00b214d51a551efd0c8bdf8602546a7b829e2237c1d7b72027179c63c7ff2de5',
    );
    expect(request.expected_segment_keys).toEqual(['dev-1:boot-a:0']);
  });

  it('defers the sealed manifest to track upload while sealing is pending', () => {
    const request = buildTrainingFinishRequest({
      started: START,
      finished: FINISH,
      expectedSegmentKeys: [],
      sealPending: true,
      attempts: [],
    });
    expect(request.expected_segment_keys).toEqual([]);
    expect(request.punches).toEqual([]);
    expect(request.payload_sha256).toHaveLength(64);
  });
});

describe('training local state persistence and prepare idempotency', () => {
  it('freezes server prepared_at/expires_at and restores only for matching session', async () => {
    const prefs = memoryPreferences();
    const state = makeState();
    await saveTrainingState(state, prefs);
    expect(state.expiresAt - state.preparedAt).toBe(72 * 3600 * 1000);

    const restored = await loadTrainingState(prefs);
    expect(restored?.trainingRunId).toBe(101);
    expect(restored?.expiresAt).toBe(state.expiresAt);
    expect(restored?.startSnapshot).toBeNull();
    expect(await loadActiveTrainingState(SESSION, T0 + 100, prefs)).not.toBeNull();
    expect(
      await loadActiveTrainingState(
        { ...SESSION, athlete: { ...SESSION.athlete, id: 99 } },
        T0 + 100,
        prefs,
      ),
    ).toBeNull();
    expect(
      await loadActiveTrainingState({ ...SESSION, serverInstanceId: 'srv-b' }, T0 + 100, prefs),
    ).toBeNull();
    expect(
      await loadActiveTrainingResumeTarget(SESSION, T0 + 100, prefs),
    ).toBe(MOBILE_ROUTES.TRAINING_RUN);

    await saveTrainingState({ ...state, phase: 'upload', localStopped: true }, prefs);
    expect(await loadActiveTrainingResumeTarget(SESSION, T0 + 100, prefs)).toBe(
      MOBILE_ROUTES.TRAINING_UPLOAD,
    );
    await saveTrainingState({ ...state, phase: 'result' }, prefs);
    expect(await loadActiveTrainingResumeTarget(SESSION, T0 + 100, prefs)).toBe(
      MOBILE_ROUTES.TRAINING_RESULT,
    );
  });

  it('recovers an in-flight training slot with expired or inactive athlete credentials while isolating identity', async () => {
    const prefs = memoryPreferences();
    const state = makeState({ phase: 'upload', localStopped: true });
    await saveTrainingState(state, prefs);
    const expired: AthleteSession = {
      ...SESSION,
      expiresAt: T0 + 12 * 3600 * 1000,
      athlete: { ...SESSION.athlete, is_active: false },
    };
    const now = T0 + 13 * 3600 * 1000;
    expect(now).toBeLessThan(state.expiresAt);
    expect(await loadActiveTrainingState(expired, now, prefs)).not.toBeNull();
    expect(await loadActiveTrainingResumeTarget(expired, now, prefs)).toBe(
      MOBILE_ROUTES.TRAINING_UPLOAD,
    );

    await prefs.set({ key: ATHLETE_SESSION_KEY, value: JSON.stringify(expired) });
    expect(
      await loadResumableTrainingState({
        preferences: prefs,
        currentBaseUrl: SESSION.serverBaseUrl,
      }),
    ).not.toBeNull();
    expect(
      await loadResumableTrainingResumeTarget({
        preferences: prefs,
        currentBaseUrl: SESSION.serverBaseUrl,
      }),
    ).toBe(MOBILE_ROUTES.TRAINING_UPLOAD);
    expect(
      await loadResumableTrainingState({
        preferences: prefs,
        currentBaseUrl: 'http://10.0.0.9:18339',
      }),
    ).toBeNull();

    await prefs.set({
      key: ATHLETE_SESSION_KEY,
      value: JSON.stringify({ ...expired, athlete: { ...expired.athlete, id: 99 } }),
    });
    expect(
      await loadResumableTrainingState({
        preferences: prefs,
        currentBaseUrl: SESSION.serverBaseUrl,
      }),
    ).toBeNull();
    await prefs.remove({ key: ATHLETE_SESSION_KEY });
    expect(
      await loadResumableTrainingState({
        preferences: prefs,
        currentBaseUrl: SESSION.serverBaseUrl,
      }),
    ).toBeNull();
  });

  it('does not recover a server-bound training slot when the effective target is the empty same-origin default', async () => {
    const prefs = memoryPreferences();
    await saveTrainingState(makeState(), prefs);
    await prefs.set({ key: ATHLETE_SESSION_KEY, value: JSON.stringify(SESSION) });

    expect(
      await loadResumableTrainingState({ preferences: prefs, currentBaseUrl: '' }),
    ).toBeNull();
    expect(
      await loadResumableTrainingResumeTarget({ preferences: prefs, currentBaseUrl: '' }),
    ).toBeNull();
    expect(await loadTrainingState(prefs)).not.toBeNull();

    await saveTrainingState(makeState({ serverBaseUrl: '' }), prefs);
    await prefs.set({
      key: ATHLETE_SESSION_KEY,
      value: JSON.stringify({ ...SESSION, serverBaseUrl: '' }),
    });
    expect(
      await loadResumableTrainingState({ preferences: prefs, currentBaseUrl: '' }),
    ).not.toBeNull();
  });

  it('reuses the prepare draft id for lost-response replay and rotates for another course', async () => {
    const prefs = memoryPreferences();
    const first = resolveTrainingPrepareDraft({
      existing: null,
      identity: IDENTITY,
      eventId: 7,
      nowMs: T0,
      idFactory: () => 'client-a',
    });
    expect(first.reused).toBe(false);
    await saveTrainingPrepareDraft(first.draft, prefs);
    const loaded = await loadTrainingPrepareDraft(prefs);
    expect(loaded?.clientTrainingId).toBe('client-a');

    const replay = resolveTrainingPrepareDraft({
      existing: loaded,
      identity: IDENTITY,
      eventId: 7,
      nowMs: T0 + 1000,
      idFactory: () => 'should-not-use',
    });
    expect(replay.reused).toBe(true);
    expect(replay.draft.clientTrainingId).toBe('client-a');
    expect(replay.draft.createdAt).toBe(T0);

    const otherCourse = resolveTrainingPrepareDraft({
      existing: loaded,
      identity: IDENTITY,
      eventId: 8,
      nowMs: T0 + 2000,
      idFactory: () => 'client-b',
    });
    expect(otherCourse.reused).toBe(false);
    expect(otherCourse.draft.clientTrainingId).toBe('client-b');
    await clearTrainingPrepareDraft(prefs);
    expect(await loadTrainingPrepareDraft(prefs)).toBeNull();
  });

  it('maps phases to exclusive resume routes', () => {
    const state = makeState();
    expect(trainingResumeRoute({ ...state, phase: 'run' })).toBe(MOBILE_ROUTES.TRAINING_RUN);
    expect(trainingResumeRoute({ ...state, phase: 'upload' })).toBe(
      MOBILE_ROUTES.TRAINING_UPLOAD,
    );
    expect(trainingResumeRoute({ ...state, phase: 'result' })).toBe(
      MOBILE_ROUTES.TRAINING_RESULT,
    );
  });
});

describe('training GPS punch state machine', () => {
  it('unlocks points in order while allowing same-point retake attempts', () => {
    let state = makeState();
    expect(() =>
      recordTrainingPunch(state, { seq: 1, snapshot: PUNCH, gps: null }),
    ).toThrowError(/尚未开始计时/);
    state = startTrainingRun(state, START, T0 + 1000);
    expect(state.startSnapshot).toEqual(START);

    expect(() =>
      recordTrainingPunch(state, { seq: 2, snapshot: PUNCH, gps: null }),
    ).toThrowError(/按顺序/);

    state = recordTrainingPunch(state, {
      seq: 1,
      snapshot: PUNCH,
      gps: {
        lngWgs84: 116.3,
        latWgs84: 39.9,
        accuracyM: 8,
        gpsFixAgeMs: 600,
        gpsProvider: 'gps',
        isMockLocation: false,
      },
      nowMs: T0 + 12_000,
    });
    expect(state.currentSeq).toBe(2);
    expect(state.unlockedThrough).toBe(2);
    expect(state.attempts).toHaveLength(1);
    expect(state.attempts[0]).toMatchObject({
      seq: 1,
      attemptSeq: 1,
      capturedAtDevice: T0 + 12_000,
      accuracyM: 8,
      isMockLocation: false,
    });

    state = recordTrainingPunch(state, {
      seq: 1,
      snapshot: { ...PUNCH, elapsedMs: 14_500, wallClockMs: T0 + 14_500 },
      gps: {
        lngWgs84: 116.3,
        latWgs84: 39.9,
        accuracyM: 90,
        gpsFixAgeMs: 500,
        gpsProvider: 'mock',
        isMockLocation: true,
      },
      nowMs: T0 + 14_500,
    });
    expect(state.attempts).toHaveLength(2);
    expect(state.attempts[1]).toMatchObject({
      seq: 1,
      attemptSeq: 2,
      accuracyM: 90,
      isMockLocation: true,
    });
    expect(state.unlockedThrough).toBe(2);

    state = setTrainingCurrentSeq(state, 2);
    state = recordTrainingPunch(state, {
      seq: 2,
      snapshot: { ...PUNCH, elapsedMs: 20_000, wallClockMs: T0 + 20_000 },
      gps: null,
      nowMs: T0 + 20_000,
    });
    expect(state.currentSeq).toBe(2);
    expect(state.attempts[2]).toMatchObject({
      seq: 2,
      attemptSeq: 3,
      lngWgs84: null,
      latWgs84: null,
      accuracyM: null,
      isMockLocation: false,
    });
    expect(() => setTrainingCurrentSeq(state, 3)).toThrowError(/无效/);
  });

  it('seals segments, persists a stable finish request, and completes after step 2', () => {
    let state = startTrainingRun(makeState(), START, T0 + 1000);
    state = recordTrainingPunch(state, {
      seq: 1,
      snapshot: PUNCH,
      gps: null,
    });
    state = finishTrainingLocally(state, FINISH, T0 + 61_000);
    expect(state.localStopped).toBe(true);
    expect(state.phase).toBe('upload');

    state = applyTrainingSeal(
      state,
      {
        files: ['tracks/a.ndjson'],
        keys: ['dev-1:boot-a:1000'],
        sealPending: false,
        sealError: null,
        unpublishedFiles: [],
      },
      T0 + 61_100,
    );
    state = ensureTrainingFinishRequest(state, T0 + 61_200);
    const firstHash = state.finishRequest?.payload_sha256;
    expect(firstHash).toHaveLength(64);
    expect(state.finishRequest?.expected_segment_keys).toEqual(['dev-1:boot-a:1000']);

    // Calling again never re-hashes or mutates an already built idempotent body.
    const again = ensureTrainingFinishRequest(state, T0 + 62_000);
    expect(again.finishRequest).toEqual(state.finishRequest);

    state = applyTrainingFinishResponse(
      state,
      {
        training_run_id: 101,
        event_id: 7,
        event_name: '秋季校园赛',
        control_count: 2,
        athlete_id: 12,
        client_training_id: 'client-1',
        status: 'SUBMITTED',
        rule_version: 'RETAKE_V2',
        payload_sha256: firstHash ?? null,
        duration_ms: 59_000,
        clock_anomaly: false,
        outcome: 'INVALID',
        track_status: 'NONE',
        expected_track_segments: ['dev-1:boot-a:1000'],
        prepared_at: T0,
        expires_at: T0 + 72 * 3600 * 1000,
        finished_received_at: T0 + 61_500,
        punch_detail: [],
        deduplicated: false,
      },
      T0 + 61_500,
    );
    expect(state.phase).toBe('upload');
    expect(state.finishResponse?.outcome).toBe('INVALID');
    expect(state.trackUploadComplete).toBe(false);

    state = applyTrainingTrackUploadResponse(
      state,
      'tracks/a.ndjson',
      'dev-1:boot-a:1000',
      {
        owner_type: 'TRAINING',
        owner_id: 101,
        event_id: 7,
        segment_id: 5,
        segment_key: 'dev-1:boot-a:1000',
        segment_seq: 1,
        content_sha256: 'abc',
        point_count: 10,
        cleaned_point_count: 10,
        total_distance_m: 50,
        track_status: 'UPLOADED',
        expected_track_segments: ['dev-1:boot-a:1000'],
        missing_segment_keys: [],
        uploaded_at: T0 + 62_000,
        deduplicated: false,
      },
      T0 + 62_000,
    );
    expect(state.pendingTrackFiles).toEqual([]);
    expect(state.pendingTrackCleanupFiles).toEqual(['tracks/a.ndjson']);
    expect(state.uploadedTrackKeys).toEqual(['dev-1:boot-a:1000']);
    expect(state.phase).toBe('upload');

    state = completeTrainingTrackCleanup(state, 'tracks/a.ndjson', T0 + 62_100);
    expect(state.phase).toBe('result');
    expect(state.trackUploadComplete).toBe(true);
    expect(state.trackUploadStatus).toBe('complete');
    expect(state.detail?.track_status).toBe('UPLOADED');
  });
});

describe('training local cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stops the probe, deletes owned tracks, and clears state/draft/owner marker', async () => {
    const prefs = memoryPreferences();
    const state = makeState();
    await saveTrainingState(state, prefs);
    await saveTrainingPrepareDraft(
      {
        version: 1,
        serverInstanceId: 'srv-a',
        serverBaseUrl: IDENTITY.serverBaseUrl,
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
    const stopTrack = vi.fn(async () => undefined);
    const deleteFile = vi.fn(async () => undefined);
    const archiveTracks = vi.fn(async () => undefined);

    const result = await cleanupTrainingLocal({
      preferences: prefs,
      stopTrack,
      listAllFiles: async () => ['tracks/a.ndjson', 'tracks/last-stop.json'],
      listUnpublishedFiles: async () => [],
      deleteFile,
      archiveTracks,
    });

    expect(result).toEqual({
      deletedFiles: ['tracks/a.ndjson', 'tracks/last-stop.json'],
      archived: false,
    });
    expect(stopTrack).toHaveBeenCalledWith('USER_EXIT');
    expect(deleteFile).toHaveBeenCalledTimes(2);
    expect(archiveTracks).not.toHaveBeenCalled();
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(false);
    expect(await loadTrainingState(prefs)).toBeNull();
    expect(await loadTrainingPrepareDraft(prefs)).toBeNull();
  });

  it('quarantines an unpublished active residue instead of deleting it', async () => {
    const prefs = memoryPreferences();
    const state = makeState();
    await saveTrainingState(state, prefs);
    await prefs.set({
      key: TRACK_DIRECTORY_OWNER_KEY,
      value: trainingTrackDirectoryOwner(state),
    });
    const deleteFile = vi.fn(async () => undefined);
    const archiveTracks = vi.fn(async () => undefined);

    const result = await cleanupTrainingLocal({
      preferences: prefs,
      stopTrack: async () => undefined,
      listAllFiles: async () => ['tracks/a.ndjson', 'tracks/b.ndjson.active'],
      listUnpublishedFiles: async () => ['tracks/b.ndjson.active'],
      deleteFile,
      archiveTracks,
      idFactory: () => 'archive-1',
    });

    expect(result).toEqual({ deletedFiles: [], archived: true });
    expect(deleteFile).not.toHaveBeenCalled();
    expect(archiveTracks).toHaveBeenCalledWith('archive-1');
    expect(await loadTrainingState(prefs)).toBeNull();
  });

  it('persists a TRAINING_LEAVE journal before stopping and recovers after an interrupted stop', async () => {
    const prefs = memoryPreferences();
    const state = makeState();
    await saveTrainingState(state, prefs);
    await saveTrainingPrepareDraft(
      {
        version: 1,
        serverInstanceId: 'srv-a',
        serverBaseUrl: IDENTITY.serverBaseUrl,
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
    const deleteFile = vi.fn(async () => undefined);
    const failStop = vi.fn(async () => {
      throw new Error('stop failed');
    });

    await expect(
      cleanupTrainingLocal({
        preferences: prefs,
        stopTrack: failStop,
        listAllFiles: async () => ['tracks/a.ndjson', 'tracks/last-stop.json'],
        listUnpublishedFiles: async () => [],
        deleteFile,
      }),
    ).rejects.toThrow('本机清理未完成');

    const journal = await readPendingCleanup(prefs);
    expect(journal?.scope).toBe('TRAINING_LEAVE');
    expect(journal?.runId).toBeNull();
    expect(journal?.needStopService).toBe(true);
    expect(journal?.trackOwnerVerified).toBe(true);
    expect(journal?.trackFiles).toEqual(['tracks/a.ndjson', 'tracks/last-stop.json']);
    expect(deleteFile).not.toHaveBeenCalled();
    expect(await loadTrainingState(prefs)).not.toBeNull();
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(true);

    const retried = await cleanupTrainingLocal({
      preferences: prefs,
      stopTrack: async () => undefined,
      listAllFiles: async () => ['tracks/a.ndjson', 'tracks/last-stop.json'],
      listUnpublishedFiles: async () => [],
      deleteFile,
    });
    expect(retried).toEqual({
      deletedFiles: ['tracks/a.ndjson', 'tracks/last-stop.json'],
      archived: false,
    });
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(await loadTrainingState(prefs)).toBeNull();
    expect(await loadTrainingPrepareDraft(prefs)).toBeNull();
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(false);
  });

  it('keeps the journal when mid-cleanup clearing fails so cold-start recovery completes it', async () => {
    const base = memoryPreferences();
    const state = makeState();
    await saveTrainingState(state, base);
    await saveTrainingPrepareDraft(
      {
        version: 1,
        serverInstanceId: 'srv-a',
        serverBaseUrl: IDENTITY.serverBaseUrl,
        athleteId: 12,
        eventId: 7,
        clientTrainingId: 'client-1',
        createdAt: T0,
      },
      base,
    );
    await base.set({
      key: TRACK_DIRECTORY_OWNER_KEY,
      value: trainingTrackDirectoryOwner(state),
    });
    let failTrainingClear = true;
    const flakyPrefs: PreferencesLike = {
      get: (args) => base.get(args),
      set: (args) => base.set(args),
      remove: async ({ key }) => {
        if (failTrainingClear && key === 'orienteering.training.state.v1') {
          throw new Error('disk busy');
        }
        await base.remove({ key });
      },
    };
    const deleteFile = vi.fn(async () => undefined);
    const stopTrack = vi.fn(async () => undefined);

    await expect(
      cleanupTrainingLocal({
        preferences: flakyPrefs,
        stopTrack,
        listAllFiles: async () => ['tracks/a.ndjson'],
        listUnpublishedFiles: async () => [],
        deleteFile,
      }),
    ).rejects.toThrow();

    expect(stopTrack).toHaveBeenCalledWith('USER_EXIT');
    expect(deleteFile).not.toHaveBeenCalled();
    expect((await readPendingCleanup(base))?.scope).toBe('TRAINING_LEAVE');
    expect(await loadTrainingState(base)).not.toBeNull();

    failTrainingClear = false;
    const handle: RaceStoreHandle = {
      store: {
        getState: () => ({ invalidateSession: () => undefined }),
      } as unknown as RaceStoreHandle['store'],
      ready: Promise.resolve(),
      getHydrationError: () => null,
      flush: async () => undefined,
      clearPersisted: async () => undefined,
    };
    const resumed = await resumePendingCleanup({
      preferences: base,
      handle,
      stopService: async () => undefined,
      listTracks: async () => ['tracks/a.ndjson'],
      deleteTrack: deleteFile,
      archiveTracks: async () => undefined,
      isOnline: () => false,
      gcRetainedTracks: async () => ({ total: 0, deleted: [], failed: [], remaining: [] }),
    });
    expect(resumed?.resumed).toBe(true);
    expect(await loadTrainingState(base)).toBeNull();
    expect(await loadTrainingPrepareDraft(base)).toBeNull();
    expect(base.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(base.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(false);
    expect(deleteFile).toHaveBeenCalledWith('tracks/a.ndjson');
  });

  it('journals 410 window-closed cleanup before stopping or deleting and clears through the protocol', async () => {
    const base = memoryPreferences();
    const state = markTrainingUploadTerminal(
      makeState({ phase: 'upload', localStopped: true }),
      'window_closed',
      '窗口已关闭',
      T0 + 100,
    );
    await saveTrainingState(state, base);
    await base.set({
      key: TRACK_DIRECTORY_OWNER_KEY,
      value: trainingTrackDirectoryOwner(state),
    });
    const events: string[] = [];
    const prefs: PreferencesLike = {
      get: (args) => base.get(args),
      set: async (args) => {
        if (args.key === PENDING_CLEANUP_KEY) events.push('journal');
        await base.set(args);
      },
      remove: async (args) => {
        events.push(`remove:${args.key}`);
        await base.remove(args);
      },
    };
    const stopTrack = vi.fn(async () => {
      events.push('stop');
    });
    const deleteFile = vi.fn(async (file: string) => {
      events.push(`delete:${file}`);
    });

    await cleanupTrainingLocal({
      preferences: prefs,
      stopTrack,
      listAllFiles: async () => ['tracks/a.ndjson'],
      listUnpublishedFiles: async () => [],
      deleteFile,
    });

    expect(events.indexOf('journal')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('journal')).toBeLessThan(events.indexOf('stop'));
    expect(events.indexOf('stop')).toBeLessThan(events.indexOf('delete:tracks/a.ndjson'));
    expect(events.lastIndexOf(`remove:${PENDING_CLEANUP_KEY}`)).toBeGreaterThan(
      events.indexOf('delete:tracks/a.ndjson'),
    );
    expect(await loadTrainingState(base)).toBeNull();
    expect(base.data.has(PENDING_CLEANUP_KEY)).toBe(false);
  });

  it('does not stop or delete unrelated tracks when the training slot owner is unverified', async () => {
    const prefs = memoryPreferences();
    await saveTrainingState(makeState(), prefs);
    await prefs.set({ key: TRACK_DIRECTORY_OWNER_KEY, value: 'race-owner' });
    const stopTrack = vi.fn(async () => undefined);
    const deleteFile = vi.fn(async () => undefined);
    const archiveTracks = vi.fn(async () => undefined);

    await cleanupTrainingLocal({
      preferences: prefs,
      stopTrack,
      listAllFiles: async () => ['tracks/race.ndjson'],
      listUnpublishedFiles: async () => [],
      deleteFile,
      archiveTracks,
    });

    expect(stopTrack).not.toHaveBeenCalled();
    expect(deleteFile).not.toHaveBeenCalled();
    expect(archiveTracks).not.toHaveBeenCalled();
    expect(prefs.data.get(TRACK_DIRECTORY_OWNER_KEY)).toBe('race-owner');
    expect(await loadTrainingState(prefs)).toBeNull();
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
  });

  it('resumes the existing journal on retry after state was cleared and deletion failed', async () => {
    const prefs = memoryPreferences();
    const state = makeState();
    await saveTrainingState(state, prefs);
    await prefs.set({
      key: TRACK_DIRECTORY_OWNER_KEY,
      value: trainingTrackDirectoryOwner(state),
    });
    const handle: RaceStoreHandle = {
      store: {
        getState: () => ({ invalidateSession: () => undefined }),
      } as unknown as RaceStoreHandle['store'],
      ready: Promise.resolve(),
      getHydrationError: () => null,
      flush: async () => undefined,
      clearPersisted: async () => undefined,
    };
    const failDelete = vi.fn(async () => {
      throw new Error('file busy');
    });

    await expect(
      cleanupTrainingLocal({
        preferences: prefs,
        handle,
        stopTrack: async () => undefined,
        listAllFiles: async () => ['tracks/a.ndjson'],
        listUnpublishedFiles: async () => [],
        deleteFile: failDelete,
      }),
    ).rejects.toThrow();

    // The state is already cleared, but the original journal evidence must survive.
    expect(await loadTrainingState(prefs)).toBeNull();
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(true);
    const journal = await readPendingCleanup(prefs);
    expect(journal?.scope).toBe('TRAINING_LEAVE');
    expect(journal?.trackFiles).toEqual(['tracks/a.ndjson']);
    expect(journal?.trackOwnerVerified).toBe(true);

    const deleteFile = vi.fn(async () => undefined);
    const retried = await cleanupTrainingLocal({
      preferences: prefs,
      handle,
      stopTrack: async () => undefined,
      listAllFiles: async () => ['tracks/a.ndjson'],
      listUnpublishedFiles: async () => [],
      deleteFile,
    });

    expect(deleteFile).toHaveBeenCalledWith('tracks/a.ndjson');
    expect(retried).toEqual({ deletedFiles: ['tracks/a.ndjson'], archived: false });
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(prefs.data.has(TRACK_DIRECTORY_OWNER_KEY)).toBe(false);
  });
});
