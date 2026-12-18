import { describe, expect, it, vi } from 'vitest';
import {
  ExitCleanupError,
  JOIN_REQUEST_KEY,
  PENDING_CLEANUP_KEY,
  PLAYER_SESSION_KEY,
  exitCurrentRun,
  readPendingCleanup,
  resumePendingCleanup,
} from '../../../src/mobile/race/exitRun';
import {
  PENDING_EXIT_NOTIFIES_KEY,
  enqueuePendingExitNotify,
  readPendingExitNotifies,
} from '../../../src/mobile/race/exitNotifyQueue';
import { RACE_STORAGE_KEY } from '../../../src/mobile/race/persistence';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import {
  ATHLETE_SESSION_KEY,
  activeRunCredentialsKey,
  athleteHistoryCacheKey,
  loadActiveRunCredentials,
  saveActiveRunCredentials,
  type AthleteSession,
} from '../../../src/mobile/session/athleteSession';
import type { PlayerSession } from '../../../src/mobile/session/playerSession';
import type { PreferencesLike } from '../../../src/mobile/race/types';
import {
  buildExitConfirmCopy,
  exitCurrentRunFromPage,
  isRacePayloadComplete,
  logoutMemberMode,
  returnToMemberHub,
  shouldNotifyServerForExit,
} from '../../../src/mobile/pages/exitFlow';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';
import { apiClient } from '../../../src/shared/api';

const T0 = 1_700_000_000_000;
const SERVER_URL_KEY = 'orienteering.server_url.v1';
const DEVICE_ID_KEY = 'orienteering.player.device_id.v1';

function clock(elapsedMs: number): ClockSnapshot {
  return { bootId: 'boot-a', elapsedMs, wallClockMs: T0 + elapsedMs };
}

function memoryPreferences(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const log: string[] = [];
  const failSetKeys = new Set<string>();
  const failRemoveKeys = new Set<string>();
  return {
    data,
    log,
    failSetKeys,
    failRemoveKeys,
    async get({ key }: { key: string }) {
      return { value: data.get(key) ?? null };
    },
    async set({ key, value }: { key: string; value: string }) {
      if (failSetKeys.has(key)) throw new Error(`set failed: ${key}`);
      log.push(`set:${key}`);
      data.set(key, value);
    },
    async remove({ key }: { key: string }) {
      if (failRemoveKeys.has(key)) throw new Error(`remove failed: ${key}`);
      log.push(`remove:${key}`);
      data.delete(key);
    },
    async keys() {
      return { keys: [...data.keys()] };
    },
  } satisfies PreferencesLike & {
    data: Map<string, string>;
    log: string[];
    failSetKeys: Set<string>;
    failRemoveKeys: Set<string>;
  };
}

type TestPrefs = ReturnType<typeof memoryPreferences>;

function memberSessionFixture(overrides: Partial<AthleteSession> = {}): AthleteSession {
  return {
    token: 'athlete-token-1',
    expiresAt: T0 + 7 * 24 * 3600 * 1000,
    serverInstanceId: 'srv-a',
    serverBaseUrl: '',
    athlete: {
      id: 1,
      member_code: 'M001',
      name: '张三',
      group_name: 'A组',
      is_active: true,
      created_at: 1,
      updated_at: 2,
    },
    savedAt: T0,
    ...overrides,
  };
}

function memberPlayerSession(overrides: Partial<PlayerSession> = {}): PlayerSession {
  return {
    ruleVersion: 'RETAKE_V2',
    eventId: 7,
    eventName: '校园定向正式赛',
    playerName: '张三',
    bib: '001',
    runId: 42,
    runToken: 'run-token-1',
    n: 1,
    started: true,
    joinedAt: T0,
    entryMode: 'MEMBER',
    athleteId: 1,
    serverInstanceId: 'srv-a',
    ...overrides,
  };
}

function baseInitialPreferences(): Record<string, string> {
  const member = memberSessionFixture();
  return {
    [ATHLETE_SESSION_KEY]: JSON.stringify(member),
    [athleteHistoryCacheKey('srv-a', 1)]: JSON.stringify({
      serverInstanceId: 'srv-a',
      athleteId: 1,
      syncedAt: T0,
      items: [],
    }),
    [PLAYER_SESSION_KEY]: JSON.stringify(memberPlayerSession()),
    [JOIN_REQUEST_KEY]: JSON.stringify({ id: 'join-req-1', name: '张三' }),
    [SERVER_URL_KEY]: 'http://192.168.1.9:8000',
    [DEVICE_ID_KEY]: 'device-1',
  };
}

function storageFromPreferences(prefs: TestPrefs) {
  return {
    async getItem(name: string) {
      return prefs.data.get(name) ?? null;
    },
    async setItem(name: string, value: string) {
      prefs.data.set(name, value);
    },
    async removeItem(name: string) {
      prefs.data.delete(name);
    },
  };
}

async function createStoreHandle(prefs: TestPrefs): Promise<RaceStoreHandle> {
  const handle = createRaceStore({
    storage: storageFromPreferences(prefs),
    storageKey: RACE_STORAGE_KEY,
    now: () => T0,
    idFactory: () => 'att-1',
  });
  await handle.ready;
  return handle;
}

function attempt(photoFile: string, id = 'att-1') {
  return {
    id,
    seq: 1,
    attemptSeq: 1,
    capturedAtDevice: T0,
    capturedBootId: 'boot-a',
    capturedElapsedMs: 1000,
    photoFile,
    mimeType: 'image/jpeg',
    gps: null,
    uploadState: 'pending' as const,
  };
}

async function joinedHandle(
  prefs: TestPrefs,
  state: 'racing' | 'payload-complete' | 'waiting',
): Promise<RaceStoreHandle> {
  const handle = await createStoreHandle(prefs);
  const store = handle.store.getState();
  store.applyJoinResult({
    event: { ruleVersion: 'RETAKE_V2', eventId: 7, name: '校园定向正式赛', controlCount: 1 },
    run: {
      runId: 42,
      runToken: 'run-token-1',
      playerName: '张三',
      bib: '001',
      n: 1,
    },
    joinRequestId: 'session-42',
  });
  if (state === 'waiting') {
    handle.store.setState({ view: 'join' });
    return handle;
  }
  store.startRun(clock(0));
  handle.store.setState({
    view: state === 'payload-complete' ? 'result' : 'race',
    attempts: [attempt('photos/a1.jpg')],
    pendingCapture: {
      runId: 42,
      seq: 1,
      attemptId: 'att-2',
      attemptSeq: 2,
      requestedAtDevice: T0,
      requestedBootId: 'boot-a',
      requestedElapsedMs: 1000,
      photoFile: 'photos/pending.jpg',
      mimeType: 'image/jpeg',
    },
  });
  if (state === 'payload-complete') {
    handle.store.setState({
      localStopped: true,
      finishSnapshot: clock(8000),
      finishType: 'FINISHED',
      receipt: {
        finishReceivedAt: T0 + 8000,
        uploadState: 'VERIFYING',
        missing: [],
        receivedAtDevice: T0 + 8000,
      },
      upload: {
        status: 'complete',
        failures: 0,
        lastError: null,
        nextRetryAt: null,
        lastSyncedAt: T0 + 9000,
      },
      pendingCapture: null,
    });
  }
  return handle;
}

describe('single-atomic exit cleanup (G08)', () => {
  it('persists pending_cleanup first, then notifies, stops service, clears state, deletes and navigates', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const handle = await joinedHandle(prefs, 'racing');
    const order: string[] = [];
    const origSet = prefs.set.bind(prefs);
    prefs.set = async (options) => {
      order.push(`set:${options.key}`);
      await origSet(options);
    };
    const origRemove = prefs.remove.bind(prefs);
    prefs.remove = async (options) => {
      order.push(`remove:${options.key}`);
      await origRemove(options);
    };
    const origClear = handle.clearPersisted.bind(handle);
    handle.clearPersisted = async () => {
      order.push('clear:state');
      await origClear();
    };
    let capturedCleanup: Record<string, unknown> | null = null;
    const origSetNoType = prefs.set;
    prefs.set = async (options) => {
      if (options.key === PENDING_CLEANUP_KEY) capturedCleanup = JSON.parse(options.value);
      await origSetNoType(options);
    };

    const notifyExit = vi.fn(async () => {
      order.push('notify');
    });
    const stopService = vi.fn(async () => {
      order.push('stopService');
    });
    const deletePhoto = vi.fn(async (file: string) => {
      order.push(`deletePhoto:${file}`);
    });
    const deleteTrack = vi.fn(async (file: string) => {
      order.push(`deleteTrack:${file}`);
    });
    const navigate = vi.fn(() => order.push('navigate'));

    const result = await exitCurrentRun({
      handle,
      preferences: prefs,
      scope: 'RACE_LEAVE',
      intent: 'ABANDON',
      playerSession: memberPlayerSession(),
      memberSession: memberSessionFixture(),
      serverInstanceId: 'srv-a',
      needStopService: true,
      listPhotos: async () => [],
      listTracks: async () => ['tracks/t1.ndjson'],
      deletePhoto,
      deleteTrack,
      stopService,
      notifyExit,
      navigate,
      isOnline: () => true,
      now: () => T0,
      timeoutMs: 2500,
    });

    expect(result.notifyAttempted).toBe(true);
    expect(capturedCleanup).toMatchObject({
      scope: 'RACE_LEAVE',
      runId: 42,
      photoFiles: ['photos/a1.jpg', 'photos/pending.jpg'],
      trackFiles: ['tracks/t1.ndjson'],
      needStopService: true,
      pendingNotify: {
        serverInstanceId: 'srv-a',
        runId: 42,
        runToken: 'run-token-1',
        intent: 'ABANDON',
        createdAt: T0,
      },
    });
    const pendingSet = order.indexOf(`set:${PENDING_CLEANUP_KEY}`);
    const queueSet = order.indexOf(`set:${PENDING_EXIT_NOTIFIES_KEY}`);
    const notifyIndex = order.indexOf('notify');
    const stopIndex = order.indexOf('stopService');
    const clearIndex = order.indexOf('clear:state');
    const deleteIndex = order.indexOf('deletePhoto:photos/a1.jpg');
    const trackDeleteIndex = order.indexOf('deleteTrack:tracks/t1.ndjson');
    const dropIndex = order.indexOf(`remove:${PENDING_CLEANUP_KEY}`);
    expect(pendingSet).toBeGreaterThanOrEqual(0);
    expect(queueSet).toBeGreaterThan(pendingSet);
    expect(notifyIndex).toBeGreaterThan(queueSet);
    expect(stopIndex).toBeGreaterThan(notifyIndex);
    expect(clearIndex).toBeGreaterThan(stopIndex);
    expect(deleteIndex).toBeGreaterThan(clearIndex);
    expect(trackDeleteIndex).toBeGreaterThan(deleteIndex);
    expect(dropIndex).toBeGreaterThan(trackDeleteIndex);
    expect(order[order.length - 1]).toBe('navigate');
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });

    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(prefs.data.has(PENDING_EXIT_NOTIFIES_KEY)).toBe(false);
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(JOIN_REQUEST_KEY)).toBe(false);
    expect(prefs.data.has(RACE_STORAGE_KEY)).toBe(false);
    // RACE_LEAVE keeps the member session and history cache.
    expect(prefs.data.has(ATHLETE_SESSION_KEY)).toBe(true);
    expect(prefs.data.has(athleteHistoryCacheKey('srv-a', 1))).toBe(true);
    expect(prefs.data.get(SERVER_URL_KEY)).toBe('http://192.168.1.9:8000');
    expect(prefs.data.get(DEVICE_ID_KEY)).toBe('device-1');
    expect(handle.store.getState().run).toBeNull();
  });

  it('keeps pending_cleanup when clearing state fails and resume finishes the cleanup', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const handle = await joinedHandle(prefs, 'racing');
    const baseClear = handle.clearPersisted.bind(handle);
    let failClear = true;
    handle.clearPersisted = async () => {
      if (failClear) throw new Error('storage busy');
      await baseClear();
    };
    const deletePhoto = vi.fn(async () => undefined);
    await expect(
      exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        playerSession: memberPlayerSession(),
        memberSession: memberSessionFixture(),
        listPhotos: async () => [],
        deletePhoto,
        stopService: vi.fn(async () => undefined),
        notifyExit: vi.fn(async () => undefined),
        navigate: vi.fn(),
        isOnline: () => false,
        now: () => T0,
      }),
    ).rejects.toBeInstanceOf(ExitCleanupError);
    expect(await readPendingCleanup(prefs)).not.toBeNull();
    expect(deletePhoto).not.toHaveBeenCalled();

    failClear = false;
    const resumed = await resumePendingCleanup({
      handle,
      preferences: prefs,
      deletePhoto,
      notifyExit: vi.fn(async () => undefined),
      isOnline: () => true,
      now: () => T0,
    });
    expect(resumed).toEqual({ resumed: true, runId: 42, deleted: 2 });
    expect(await readPendingCleanup(prefs)).toBeNull();
    expect(handle.store.getState().run).toBeNull();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(prefs.data.get(SERVER_URL_KEY)).toBe('http://192.168.1.9:8000');
  });

  it('keeps pending_cleanup when writing it fails and performs no destructive work', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    prefs.failSetKeys.add(PENDING_CLEANUP_KEY);
    const handle = await joinedHandle(prefs, 'racing');
    const stopService = vi.fn(async () => undefined);
    const deletePhoto = vi.fn(async () => undefined);
    const navigate = vi.fn();
    await expect(
      exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        playerSession: memberPlayerSession(),
        memberSession: memberSessionFixture(),
        needStopService: true,
        listPhotos: async () => [],
        deletePhoto,
        stopService,
        notifyExit: vi.fn(async () => undefined),
        navigate,
        isOnline: () => true,
      }),
    ).rejects.toBeInstanceOf(ExitCleanupError);
    expect(stopService).not.toHaveBeenCalled();
    expect(deletePhoto).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(true);
  });

  it('keeps pending_cleanup when enqueueing pending_exit_notifies fails', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    prefs.failSetKeys.add(PENDING_EXIT_NOTIFIES_KEY);
    const handle = await joinedHandle(prefs, 'racing');
    const stopService = vi.fn(async () => undefined);
    const deletePhoto = vi.fn(async () => undefined);
    await expect(
      exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        playerSession: memberPlayerSession(),
        memberSession: memberSessionFixture(),
        listPhotos: async () => [],
        deletePhoto,
        stopService,
        notifyExit: vi.fn(async () => undefined),
        navigate: vi.fn(),
        isOnline: () => false,
      }),
    ).rejects.toBeInstanceOf(ExitCleanupError);
    expect(await readPendingCleanup(prefs)).not.toBeNull();
    expect(stopService).not.toHaveBeenCalled();
    expect(deletePhoto).not.toHaveBeenCalled();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(true);
  });

  it('keeps pending_cleanup when stopping the native service fails', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const handle = await joinedHandle(prefs, 'racing');
    const stopService = vi.fn(async () => {
      throw new Error('native stop failed');
    });
    const deletePhoto = vi.fn(async () => undefined);
    await expect(
      exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        playerSession: memberPlayerSession(),
        memberSession: memberSessionFixture(),
        needStopService: true,
        listPhotos: async () => [],
        deletePhoto,
        stopService,
        notifyExit: vi.fn(async () => undefined),
        navigate: vi.fn(),
        isOnline: () => false,
      }),
    ).rejects.toBeInstanceOf(ExitCleanupError);
    expect(stopService).toHaveBeenCalledWith('USER_EXIT');
    expect(await readPendingCleanup(prefs)).toMatchObject({ needStopService: true });
    expect(await readPendingExitNotifies(prefs, T0)).toHaveLength(1);
    expect(deletePhoto).not.toHaveBeenCalled();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(true);
  });

  it('retains pending_cleanup when deletion fails and resume re-sends the queued notify before cleanup', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const handle = await joinedHandle(prefs, 'racing');
    const deletePhoto = vi
      .fn<(file: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('disk failure'))
      .mockResolvedValue(undefined);
    const stopService = vi.fn(async () => undefined);
    await expect(
      exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        playerSession: memberPlayerSession(),
        memberSession: memberSessionFixture(),
        needStopService: true,
        listPhotos: async () => [],
        deletePhoto,
        stopService,
        notifyExit: vi.fn(async () => undefined),
        navigate: vi.fn(),
        isOnline: () => false,
        now: () => T0,
      }),
    ).rejects.toBeInstanceOf(ExitCleanupError);
    expect(await readPendingCleanup(prefs)).not.toBeNull();
    expect(handle.store.getState().run).toBeNull();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(await readPendingExitNotifies(prefs, T0)).toHaveLength(1);

    const resumeOrder: string[] = [];
    const resumed = await resumePendingCleanup({
      handle,
      preferences: prefs,
      deletePhoto: async (file) => {
        resumeOrder.push(`delete:${file}`);
      },
      listPhotos: async () => [],
      notifyExit: async (runId, token, intent) => {
        resumeOrder.push(`notify:${runId}:${token}:${intent}`);
      },
      isOnline: () => true,
      now: () => T0,
    });
    expect(resumed).toEqual({ resumed: true, runId: 42, deleted: 2 });
    expect(resumeOrder[0]).toBe('notify:42:run-token-1:ABANDON');
    expect(resumeOrder.slice(1)).toEqual([
      'delete:photos/a1.jpg',
      'delete:photos/pending.jpg',
    ]);
    expect(await readPendingCleanup(prefs)).toBeNull();
    expect(await readPendingExitNotifies(prefs, T0)).toEqual([]);
    expect(handle.store.getState().run).toBeNull();
    expect(prefs.data.has(ATHLETE_SESSION_KEY)).toBe(true);
    expect(prefs.data.has(athleteHistoryCacheKey('srv-a', 1))).toBe(true);
  });

  it('resume fails closed when stopService fails again and keeps pending_cleanup', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    await prefs.set({
      key: PENDING_CLEANUP_KEY,
      value: JSON.stringify({
        scope: 'RACE_LEAVE',
        runId: 42,
        photoFiles: ['photos/a1.jpg'],
        trackFiles: [],
        needStopService: true,
        pendingNotify: {
          serverInstanceId: 'srv-a',
          runId: 42,
          runToken: 'run-token-1',
          intent: 'ABANDON',
          createdAt: T0,
        },
      }),
    });
    const handle = await createStoreHandle(prefs);
    const deletePhoto = vi.fn(async () => undefined);
    await expect(
      resumePendingCleanup({
        handle,
        preferences: prefs,
        deletePhoto,
        stopService: async () => {
          throw new Error('service stuck');
        },
        isOnline: () => false,
      }),
    ).rejects.toBeInstanceOf(ExitCleanupError);
    expect(await readPendingCleanup(prefs)).not.toBeNull();
    expect(deletePhoto).not.toHaveBeenCalled();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(true);
  });

  it('replays the cleanup notification idempotently without replacing another server', async () => {
    const a = { serverInstanceId: 'local', serverBaseUrl: 'https://a.example/', runId: 42,
      runToken: 'token-a', intent: 'ABANDON' as const, createdAt: T0 };
    const b = { ...a, serverBaseUrl: 'https://b.example', runToken: 'token-b' };
    const prefs = memoryPreferences({ [PENDING_CLEANUP_KEY]: JSON.stringify({
      scope: 'RACE_LEAVE', runId: 42, photoFiles: [], trackFiles: [], needStopService: true,
      pendingNotify: a,
    }) });
    await enqueuePendingExitNotify(prefs, b, T0);
    await enqueuePendingExitNotify(prefs, { ...a, serverBaseUrl: 'https://a.example' }, T0);
    const handle = await createStoreHandle(prefs);
    const options = { handle, preferences: prefs, isOnline: () => false, now: () => T0 };
    await expect(resumePendingCleanup({ ...options, stopService: async () => { throw new Error('retry'); } }))
      .rejects.toBeInstanceOf(ExitCleanupError);
    await resumePendingCleanup({ ...options, stopService: async () => undefined });
    expect((await readPendingExitNotifies(prefs, T0)).map((item) => item.runToken).sort())
      .toEqual(['token-a', 'token-b']);
    expect(await readPendingCleanup(prefs)).toBeNull();
  });

  it('resume with MEMBER_LOGOUT clears member session and credentials but preserves history', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const member = memberSessionFixture();
    await saveActiveRunCredentials('srv-a', 1, memberPlayerSession(), T0, prefs);
    await enqueuePendingExitNotify(
      prefs,
      {
        serverInstanceId: 'srv-a',
        runId: 42,
        runToken: 'run-token-1',
        intent: 'ABANDON',
        createdAt: T0,
      },
      T0,
    );
    await prefs.set({
      key: PENDING_CLEANUP_KEY,
      value: JSON.stringify({
        scope: 'MEMBER_LOGOUT',
        runId: 42,
        photoFiles: [],
        trackFiles: [],
        needStopService: false,
        pendingNotify: null,
      }),
    });
    const handle = await createStoreHandle(prefs);
    const result = await resumePendingCleanup({
      handle,
      preferences: prefs,
      deletePhoto: async () => undefined,
      now: () => T0,
    });
    expect(result).toEqual({ resumed: true, runId: 42, deleted: 0 });
    expect(prefs.data.has(ATHLETE_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(activeRunCredentialsKey('srv-a', 1))).toBe(false);
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(athleteHistoryCacheKey('srv-a', 1))).toBe(true);
    expect(prefs.data.has(PENDING_EXIT_NOTIFIES_KEY)).toBe(true);
    // The pre-existing queue item (same run key) survived logout resume.
    expect(await readPendingExitNotifies(prefs, T0)).toHaveLength(1);
    expect(member.athlete.id).toBe(1);
  });
});

describe('race payload completeness vs mid-race exit (G07)', () => {
  it('treats payload-complete as no-notify even when tracks are still pending', () => {
    const base = {
      startSnapshot: clock(0),
      localStopped: true,
      receipt: {
        finishReceivedAt: T0 + 8000,
        uploadState: 'VERIFYING' as const,
        missing: [],
        receivedAtDevice: T0 + 8000,
      },
      upload: {
        status: 'complete' as const,
        failures: 0,
        lastError: null,
        nextRetryAt: null,
        lastSyncedAt: T0,
      },
      attempts: [],
      pendingCapture: null,
    };
    expect(isRacePayloadComplete(base)).toBe(true);
    expect(shouldNotifyServerForExit(base)).toBe(false);
    expect(shouldNotifyServerForExit({ ...base, pendingTrackFiles: ['tracks/t1.ndjson'] })).toBe(
      false,
    );

    const copy = buildExitConfirmCopy(
      { ...base, pendingTrackFiles: ['tracks/t1.ndjson'] },
      'result',
    );
    expect(copy.level).toBe('strong');
    expect(copy.title).toBe('警告：轨迹尚未传完');
    expect(copy.warning).toBe('轨迹尚未传完，继续离开将丢弃未传轨迹但不影响已上传成绩。');
    expect(copy.confirmLabel).toBe('放弃轨迹并离开');

    expect(buildExitConfirmCopy(base, 'result').level).toBe('normal');
    expect(
      shouldNotifyServerForExit({ ...base, upload: { ...base.upload, status: 'idle' } }),
    ).toBe(true);
  });
});

describe('member return-home, logout and lightweight isolation (G04/G05/G10)', () => {
  it('payload-complete return to hub skips /exit and keeps activeRunCredentials', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const handle = await joinedHandle(prefs, 'payload-complete');
    const notifyExit = vi.fn(async () => undefined);
    const deletePhoto = vi.fn(async () => undefined);
    const navigate = vi.fn();
    const result = await returnToMemberHub({
      session: memberPlayerSession(),
      memberSession: memberSessionFixture(),
      handle,
      preferences: prefs,
      listPhotos: async () => [],
      listTracks: async () => [],
      deletePhoto,
      stopService: vi.fn(async () => undefined),
      notifyExit,
      navigate,
      isOnline: () => true,
      now: () => T0,
    });
    expect(result.notifyAttempted).toBe(false);
    expect(notifyExit).not.toHaveBeenCalled();
    expect(deletePhoto).toHaveBeenCalledTimes(1);
    expect(deletePhoto).toHaveBeenCalledWith('photos/a1.jpg');
    expect(navigate).toHaveBeenCalledWith('/hub', { replace: true });
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(prefs.data.has(PENDING_EXIT_NOTIFIES_KEY)).toBe(false);
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(RACE_STORAGE_KEY)).toBe(false);
    expect(prefs.data.has(ATHLETE_SESSION_KEY)).toBe(true);
    expect(prefs.data.has(athleteHistoryCacheKey('srv-a', 1))).toBe(true);
    const creds = await loadActiveRunCredentials('srv-a', 1, prefs);
    expect(creds?.session.runId).toBe(42);
    expect(creds?.session.runToken).toBe('run-token-1');
    expect(creds?.session.entryMode).toBe('MEMBER');
    expect(creds?.athleteId).toBe(1);
  });

  it('recovers return-home credentials after a storage failure immediately after journal persistence', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const handle = await joinedHandle(prefs, 'payload-complete');
    const key = activeRunCredentialsKey('srv-a', 1);
    prefs.failSetKeys.add(key);
    await expect(returnToMemberHub({
      session: memberPlayerSession(), memberSession: memberSessionFixture(), handle, preferences: prefs,
      listPhotos: async () => [], listTracks: async () => [], deletePhoto: async () => undefined,
      stopService: async () => undefined, isOnline: () => false, now: () => T0,
    })).rejects.toThrow();
    expect(JSON.parse(prefs.data.get(PENDING_CLEANUP_KEY) ?? '{}').preservedCredentials.session.runToken).toBe('run-token-1');
    prefs.failSetKeys.delete(key);
    await resumePendingCleanup({ preferences: prefs, handle, deletePhoto: async () => undefined });
    expect((await loadActiveRunCredentials('srv-a', 1, prefs))?.session.runToken).toBe('run-token-1');
  });

  it('mid-run return to hub notifies ABANDON and does not keep active credentials', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    const handle = await joinedHandle(prefs, 'racing');
    const notifyExit = vi.fn(async () => undefined);
    const navigate = vi.fn();
    await returnToMemberHub({
      session: memberPlayerSession(),
      memberSession: memberSessionFixture(),
      handle,
      preferences: prefs,
      listPhotos: async () => [],
      listTracks: async () => [],
      deletePhoto: async () => undefined,
      deleteTrack: async () => undefined,
      stopService: async () => undefined,
      notifyExit,
      navigate,
      isOnline: () => true,
      now: () => T0,
      timeoutMs: 2500,
    });
    expect(notifyExit).toHaveBeenCalledWith(42, 'run-token-1', 'ABANDON', 2500);
    expect(navigate).toHaveBeenCalledWith('/hub', { replace: true });
    expect(prefs.data.has(activeRunCredentialsKey('srv-a', 1))).toBe(false);
    expect(prefs.data.has(ATHLETE_SESSION_KEY)).toBe(true);
  });

  it('manual member logout clears session and credentials immediately, preserving history and notify queue', async () => {
    const prefs = memoryPreferences(baseInitialPreferences());
    await saveActiveRunCredentials('srv-a', 1, memberPlayerSession(), T0, prefs);
    await enqueuePendingExitNotify(
      prefs,
      {
        serverInstanceId: 'srv-other',
        runId: 99,
        runToken: 'other-token',
        intent: 'ABANDON',
        createdAt: T0,
      },
      T0,
    );
    await prefs.set({
      key: ATHLETE_SESSION_KEY,
      value: JSON.stringify(memberSessionFixture()),
    });
    const handle = await createStoreHandle(prefs);
    const navigate = vi.fn();
    const result = await logoutMemberMode({
      memberSession: memberSessionFixture(),
      handle,
      preferences: prefs,
      listPhotos: async () => [],
      listTracks: async () => [],
      deletePhoto: async () => undefined,
      stopService: vi.fn(async () => undefined),
      navigate,
      isOnline: () => false,
      now: () => T0,
    });
    expect(result.runId).toBeNull();
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
    expect(prefs.data.has(ATHLETE_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(activeRunCredentialsKey('srv-a', 1))).toBe(false);
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(athleteHistoryCacheKey('srv-a', 1))).toBe(true);
    expect(prefs.data.has(PENDING_EXIT_NOTIFIES_KEY)).toBe(true);
    expect(await readPendingExitNotifies(prefs, T0)).toHaveLength(1);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);

    // Re-login does not revive the cleared active credentials.
    expect(await loadActiveRunCredentials('srv-a', 1, prefs)).toBeNull();
  });

  it('lightweight exit never touches the native tracking service or member history', async () => {
    const prefs = memoryPreferences({
      [PLAYER_SESSION_KEY]: JSON.stringify({
        ruleVersion: 'RETAKE_V2',
        eventId: 7,
        eventName: '校园定向正式赛',
        playerName: '轻量选手',
        bib: '002',
        runId: 44,
        runToken: 'light-token',
        n: 1,
        started: false,
        joinedAt: T0,
      }),
    });
    const handle = await createStoreHandle(prefs);
    handle.store.getState().applyJoinResult({
      event: { ruleVersion: 'RETAKE_V2', eventId: 7, name: '校园定向正式赛', controlCount: 1 },
      run: {
        runId: 44,
        runToken: 'light-token',
        playerName: '轻量选手',
        bib: '002',
        n: 1,
      },
      joinRequestId: 'session-44',
    });
    handle.store.getState().startRun(clock(0));
    const stopService = vi.fn(async () => undefined);
    const navigate = vi.fn();
    await exitCurrentRunFromPage({
      session: {
        ruleVersion: 'RETAKE_V2',
        eventId: 7,
        eventName: '校园定向正式赛',
        playerName: '轻量选手',
        bib: '002',
        runId: 44,
        runToken: 'light-token',
        n: 1,
        started: true,
        joinedAt: T0,
        entryMode: 'LIGHTWEIGHT',
        athleteId: null,
      },
      handle,
      preferences: prefs,
      listPhotos: async () => [],
      listTracks: async () => [],
      deletePhoto: async () => undefined,
      stopService,
      notifyExit: vi.fn(async () => undefined),
      navigate,
      isOnline: () => false,
      now: () => T0,
    });
    expect(stopService).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect([...prefs.data.keys()].some((key) => key.startsWith('activeRunCredentials_'))).toBe(false);
    expect([...prefs.data.keys()].some((key) => key.startsWith('athlete_history_'))).toBe(false);
    expect(prefs.data.has(ATHLETE_SESSION_KEY)).toBe(false);
  });
});


describe('exit notify target binding against stale member sessions', () => {
  function lightweightPlayerSession(overrides: Partial<PlayerSession> = {}): PlayerSession {
    return {
      ruleVersion: 'RETAKE_V2',
      eventId: 7,
      eventName: '校园定向正式赛',
      playerName: '轻量选手',
      bib: '002',
      runId: 44,
      runToken: 'light-token-B',
      n: 1,
      started: true,
      joinedAt: T0,
      entryMode: 'LIGHTWEIGHT',
      athleteId: null,
      ...overrides,
    };
  }

  function lightweightHandle(prefs: TestPrefs, runId: number, runToken: string): Promise<RaceStoreHandle> {
    return createStoreHandle(prefs).then((handle) => {
      handle.store.getState().applyJoinResult({
        event: { ruleVersion: 'RETAKE_V2', eventId: 7, name: '校园定向正式赛', controlCount: 1 },
        run: { runId, runToken, playerName: '轻量选手', bib: '002', n: 1 },
        joinRequestId: `session-${runId}`,
      });
      handle.store.getState().startRun(clock(0));
      return handle;
    });
  }

  it('binds a lightweight exit to the current server despite a stale other-server member session', async () => {
    const prefs = memoryPreferences({
      [ATHLETE_SESSION_KEY]: JSON.stringify(
        memberSessionFixture({
          serverInstanceId: 'srv-a',
          serverBaseUrl: 'http://server-a.example',
        }),
      ),
      [PLAYER_SESSION_KEY]: JSON.stringify(
        lightweightPlayerSession({ serverBaseUrl: 'http://server-b.example' }),
      ),
    });
    const handle = await lightweightHandle(prefs, 44, 'light-token-B');
    const previousBaseUrl = apiClient.getBaseUrl();
    apiClient.setBaseUrl('http://server-b.example');
    const requestUnchecked = vi
      .spyOn(apiClient, 'requestUnchecked')
      .mockResolvedValue(undefined as never);
    const capturedCleanup: { payload?: { pendingNotify?: Record<string, unknown> } } = {};
    const origSet = prefs.set.bind(prefs);
    prefs.set = async (options) => {
      if (options.key === PENDING_CLEANUP_KEY) capturedCleanup.payload = JSON.parse(options.value);
      await origSet(options);
    };
    try {
      const result = await exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        listPhotos: async () => [],
        listTracks: async () => [],
        deletePhoto: async () => undefined,
        deleteTrack: async () => undefined,
        stopService: vi.fn(async () => undefined),
        navigate: vi.fn(),
        isOnline: () => true,
        now: () => T0,
        timeoutMs: 2500,
      });
      expect(result.notifyAttempted).toBe(true);
      expect(requestUnchecked).toHaveBeenCalledTimes(1);
      expect(requestUnchecked).toHaveBeenCalledWith(
        'post',
        '/api/v1/runs/{id}/exit',
        expect.objectContaining({
          pathParams: { id: 44 },
          token: 'light-token-B',
          body: { intent: 'ABANDON' },
        }),
      );
      expect(capturedCleanup.payload?.pendingNotify).toMatchObject({
        serverInstanceId: 'local',
        serverBaseUrl: 'http://server-b.example',
        runId: 44,
        runToken: 'light-token-B',
        intent: 'ABANDON',
      });
      expect(await readPendingExitNotifies(prefs, T0)).toEqual([]);
    } finally {
      requestUnchecked.mockRestore();
      apiClient.setBaseUrl(previousBaseUrl);
    }
  });

  it('falls back to the active target when a legacy lightweight session has no serverBaseUrl', async () => {
    const prefs = memoryPreferences({
      [ATHLETE_SESSION_KEY]: JSON.stringify(
        memberSessionFixture({
          serverBaseUrl: 'http://server-a.example',
          expiresAt: T0 - 1,
        }),
      ),
      [PLAYER_SESSION_KEY]: JSON.stringify(lightweightPlayerSession({ runId: 45, runToken: 'light-token-C' })),
    });
    const handle = await lightweightHandle(prefs, 45, 'light-token-C');
    const previousBaseUrl = apiClient.getBaseUrl();
    apiClient.setBaseUrl('http://server-b.example');
    const requestUnchecked = vi
      .spyOn(apiClient, 'requestUnchecked')
      .mockResolvedValue(undefined as never);
    try {
      await exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        listPhotos: async () => [],
        listTracks: async () => [],
        deletePhoto: async () => undefined,
        deleteTrack: async () => undefined,
        stopService: vi.fn(async () => undefined),
        navigate: vi.fn(),
        isOnline: () => true,
        now: () => T0,
        timeoutMs: 2500,
      });
      expect(requestUnchecked).toHaveBeenCalledTimes(1);
      expect(requestUnchecked).toHaveBeenCalledWith(
        'post',
        '/api/v1/runs/{id}/exit',
        expect.objectContaining({
          pathParams: { id: 45 },
          token: 'light-token-C',
        }),
      );
      expect(await readPendingExitNotifies(prefs, T0)).toEqual([]);
    } finally {
      requestUnchecked.mockRestore();
      apiClient.setBaseUrl(previousBaseUrl);
    }
  });

  it('keeps a member run bound to its joined server instance and target', async () => {
    const prefs = memoryPreferences({
      [ATHLETE_SESSION_KEY]: JSON.stringify(
        memberSessionFixture({
          serverInstanceId: 'srv-b',
          serverBaseUrl: 'http://server-b.example',
        }),
      ),
      [PLAYER_SESSION_KEY]: JSON.stringify(
        memberPlayerSession({
          runId: 46,
          runToken: 'member-token-B',
          serverInstanceId: 'srv-b',
          serverBaseUrl: 'http://server-b.example',
        }),
      ),
    });
    const handle = await joinedHandle(prefs, 'racing');
    handle.store.getState().applyJoinResult({
      event: { ruleVersion: 'RETAKE_V2', eventId: 7, name: '校园定向正式赛', controlCount: 1 },
      run: { runId: 46, runToken: 'member-token-B', playerName: '张三', bib: '001', n: 1 },
      joinRequestId: 'session-46',
    });
    const previousBaseUrl = apiClient.getBaseUrl();
    apiClient.setBaseUrl('http://server-b.example');
    const requestUnchecked = vi
      .spyOn(apiClient, 'requestUnchecked')
      .mockResolvedValue(undefined as never);
    const capturedCleanup: { payload?: { pendingNotify?: Record<string, unknown> } } = {};
    const origSet = prefs.set.bind(prefs);
    prefs.set = async (options) => {
      if (options.key === PENDING_CLEANUP_KEY) capturedCleanup.payload = JSON.parse(options.value);
      await origSet(options);
    };
    try {
      await exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        memberSession: memberSessionFixture({
          serverInstanceId: 'srv-b',
          serverBaseUrl: 'http://server-b.example',
        }),
        playerSession: memberPlayerSession({
          runId: 46,
          runToken: 'member-token-B',
          serverInstanceId: 'srv-b',
          serverBaseUrl: 'http://server-b.example',
        }),
        listPhotos: async () => [],
        listTracks: async () => [],
        deletePhoto: async () => undefined,
        deleteTrack: async () => undefined,
        stopService: vi.fn(async () => undefined),
        navigate: vi.fn(),
        isOnline: () => true,
        now: () => T0,
        timeoutMs: 2500,
      });
      expect(requestUnchecked).toHaveBeenCalledTimes(1);
      expect(capturedCleanup.payload?.pendingNotify).toMatchObject({
        serverInstanceId: 'srv-b',
        serverBaseUrl: 'http://server-b.example',
        runId: 46,
        runToken: 'member-token-B',
      });
    } finally {
      requestUnchecked.mockRestore();
      apiClient.setBaseUrl(previousBaseUrl);
    }
  });
});

describe('pending cleanup failure boundaries', () => {
  it('wraps a damaged cleanup journal read error as ExitCleanupError before any destructive step', async () => {
    const prefs = memoryPreferences({ [PENDING_CLEANUP_KEY]: '{' });
    const handle = await createStoreHandle(prefs);
    const stopService = vi.fn(async () => undefined);
    const deletePhoto = vi.fn(async () => undefined);
    const navigate = vi.fn();
    await expect(
      exitCurrentRun({
        handle,
        preferences: prefs,
        scope: 'RACE_LEAVE',
        intent: 'ABANDON',
        listPhotos: async () => [],
        deletePhoto,
        stopService,
        notifyExit: vi.fn(async () => undefined),
        navigate,
        isOnline: () => false,
      }),
    ).rejects.toBeInstanceOf(ExitCleanupError);
    expect(stopService).not.toHaveBeenCalled();
    expect(deletePhoto).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });
  it('does not treat storage failures or damaged journals as absent cleanup', async () => {
    const prefs = memoryPreferences({ [PENDING_CLEANUP_KEY]: '{' });
    await expect(resumePendingCleanup({ preferences: prefs })).rejects.toThrow();
    await expect(readPendingCleanup({ get: async () => { throw new Error('read failed'); } })).rejects.toThrow('read failed');
  });
  it('restores journaled member credentials before clearing the old session', async () => {
    const session = memberPlayerSession();
    const prefs = memoryPreferences({ [PENDING_CLEANUP_KEY]: JSON.stringify({
      scope: 'RACE_LEAVE', runId: session.runId, photoFiles: [], trackFiles: [],
      needStopService: false, pendingNotify: null,
      preservedCredentials: { serverInstanceId: 'srv-a', athleteId: 1, session, savedAt: T0 },
    }) });
    const handle = await createStoreHandle(prefs);
    await resumePendingCleanup({ preferences: prefs, handle });
    expect((await loadActiveRunCredentials('srv-a', 1, prefs))?.session.runToken).toBe(session.runToken);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
  });

});
