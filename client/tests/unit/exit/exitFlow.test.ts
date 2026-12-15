import { describe, expect, it, vi } from 'vitest';
import {
  buildExitConfirmCopy,
  ensureSessionRunInStore,
  exitCurrentRunFromPage,
  getExitIntent,
  getExitWarningLevel,
  hasLocalPhotos,
  isExitUploadComplete,
  shouldNotifyServerForExit,
} from '../../../src/mobile/pages/exitFlow';
import {
  EXIT_LOCAL_CLEANUP_ERROR_MESSAGE,
  ExitCleanupError,
  JOIN_REQUEST_KEY,
  PENDING_CLEANUP_KEY,
  PLAYER_SESSION_KEY,
} from '../../../src/mobile/race/exitRun';
import { RACE_STORAGE_KEY } from '../../../src/mobile/race/persistence';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import { resetSessionGenerationForTests } from '../../../src/mobile/race/session';
import type { PlayerSession } from '../../../src/mobile/pages/JoinPage';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number): ClockSnapshot {
  return { bootId: 'boot-a', elapsedMs, wallClockMs: T0 + elapsedMs };
}

function createMemoryPreferences(initial: Record<string, string> = {}) {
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
  };
}

function storageFromPreferences(prefs: ReturnType<typeof createMemoryPreferences>) {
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

async function createHandle(
  prefs: ReturnType<typeof createMemoryPreferences>,
): Promise<RaceStoreHandle> {
  const handle = createRaceStore({
    storage: storageFromPreferences(prefs),
    storageKey: RACE_STORAGE_KEY,
    now: () => T0,
    idFactory: () => 'attempt-1',
  });
  await handle.ready;
  return handle;
}

function lobbySession(overrides: Partial<PlayerSession> = {}): PlayerSession {
  return {
    ruleVersion: 'RETAKE_V2',
    eventId: 1,
    eventName: '校园短距离赛',
    playerName: '李明',
    bib: '007',
    runId: 42,
    runToken: 'run-token-1',
    n: 2,
    started: false,
    joinedAt: T0,
    ...overrides,
  };
}

function cleanFacts() {
  return {
    startSnapshot: null,
    localStopped: false,
    receipt: null,
    upload: {
      status: 'idle' as const,
      failures: 0,
      lastError: null,
      nextRetryAt: null,
      lastSyncedAt: null,
    },
    attempts: [],
    pendingCapture: null,
  };
}

describe('exit warning and intent helpers (design §4.2)', () => {
  it('uses regular confirmation for a never-started device with no local photos', () => {
    const facts = cleanFacts();
    expect(hasLocalPhotos(facts)).toBe(false);
    expect(getExitWarningLevel(facts)).toBe('normal');
    expect(getExitIntent(facts)).toBe('CANCEL_REGISTRATION');
    expect(shouldNotifyServerForExit(facts)).toBe(true);
  });

  it('requires strong warning while racing or holding unsynced photos', () => {
    const racing = {
      ...cleanFacts(),
      startSnapshot: clock(0),
      attempts: [
        {
          id: 'a1',
          seq: 1,
          attemptSeq: 1,
          capturedAtDevice: T0,
          capturedBootId: 'boot-a',
          capturedElapsedMs: 0,
          photoFile: 'photos/a1.jpg',
          mimeType: 'image/jpeg',
          gps: null,
          uploadState: 'pending' as const,
        },
      ],
    };
    expect(hasLocalPhotos(racing)).toBe(true);
    expect(getExitWarningLevel(racing)).toBe('strong');
    expect(getExitIntent(racing)).toBe('ABANDON');
    expect(shouldNotifyServerForExit(racing)).toBe(true);

    const stoppedWithoutReceipt = {
      ...cleanFacts(),
      startSnapshot: clock(0),
      localStopped: true,
    };
    expect(getExitWarningLevel(stoppedWithoutReceipt)).toBe('strong');
    expect(getExitIntent(stoppedWithoutReceipt)).toBe('ABANDON');
  });

  it('uses regular confirmation only after receipt and complete upload, keeping server result', () => {
    const facts = {
      ...cleanFacts(),
      startSnapshot: clock(0),
      localStopped: true,
      receipt: {
        finishReceivedAt: T0 + 5000,
        uploadState: 'VERIFYING' as const,
        missing: [],
        receivedAtDevice: T0 + 5000,
      },
      upload: { ...cleanFacts().upload, status: 'complete' as const },
    };
    expect(isExitUploadComplete(facts)).toBe(true);
    expect(getExitWarningLevel(facts)).toBe('normal');
    expect(getExitIntent(facts)).toBe('ABANDON');
    // Server already received everything: clear local only, do not close as ABANDONED.
    expect(shouldNotifyServerForExit(facts)).toBe(false);

    const eventEndedIncomplete = { ...facts, upload: { ...facts.upload, status: 'event_ended' as const } };
    expect(getExitWarningLevel(eventEndedIncomplete)).toBe('strong');
    expect(shouldNotifyServerForExit(eventEndedIncomplete)).toBe(true);
  });

  it('builds neutral regular and strong dialog copy per scene', () => {
    const regular = buildExitConfirmCopy(cleanFacts(), 'lobby', {
      identity: { playerName: '李明', bib: '007' },
      online: false,
    });
    expect(regular.level).toBe('normal');
    expect(regular.title).toBe('确认退出候赛？');
    expect(regular.openButtonLabel).toBe('退出候赛 / 更换选手');
    expect(regular.warning).toBeNull();
    expect(regular.offlineNotice).toBe('当前无网络，退出后仅清空本机记录，不阻塞退出。');
    expect(regular.aftermath).toContain('无法再查看本次结果或发起新申诉');
    expect(regular.privacy).toBe('本机当前无其他选手的个人参赛记录与照片。');

    const uploadRegular = buildExitConfirmCopy(cleanFacts(), 'upload');
    expect(uploadRegular.openButtonLabel).toBe('重跑或退出比赛');

    const strongFacts = {
      ...cleanFacts(),
      startSnapshot: clock(0),
      attempts: [
        {
          id: 'a1',
          seq: 1,
          attemptSeq: 1,
          capturedAtDevice: T0,
          capturedBootId: 'boot-a',
          capturedElapsedMs: 0,
          photoFile: 'photos/a1.jpg',
          mimeType: 'image/jpeg',
          gps: null,
          uploadState: 'pending' as const,
        },
      ],
    };
    const strong = buildExitConfirmCopy(strongFacts, 'upload');
    expect(strong.level).toBe('strong');
    expect(strong.title).toBe('警告：当前记录尚未上传完成');
    expect(strong.warning).toContain('本机仍有未上传的比赛记录或照片');
    expect(strong.warning).toContain('服务器已收到的记录将按实际状态保留');
    expect(strong.openButtonLabel).toBe('放弃上传并退出');
    expect(strong.confirmLabel).toBe('放弃上传并退出');
  });
});

describe('exitCurrentRunFromPage', () => {
  it('applies PlayerSession to raceStore and sends CANCEL_REGISTRATION for lobby exit', async () => {
    resetSessionGenerationForTests();
    const prefs = createMemoryPreferences({
      [PLAYER_SESSION_KEY]: JSON.stringify(lobbySession()),
      [JOIN_REQUEST_KEY]: JSON.stringify({ id: 'join-1', name: '李明' }),
    });
    const handle = await createHandle(prefs);
    const session = lobbySession();
    ensureSessionRunInStore(handle, session);
    expect(handle.store.getState().run?.runId).toBe(42);

    // Reset to simulate a fresh store that only has PlayerSession (pre-start lobby).
    await handle.clearPersisted();
    handle.store.setState({ run: null, event: null });
    const notifyExit = vi.fn().mockResolvedValue(undefined);
    const navigate = vi.fn();

    const result = await exitCurrentRunFromPage({
      session,
      handle,
      preferences: prefs,
      deletePhoto: async () => undefined,
      listPhotos: async () => [],
      releaseObjectUrls: () => undefined,
      notifyExit,
      isOnline: () => true,
      navigate,
    });

    expect(notifyExit).toHaveBeenCalledWith(42, 'run-token-1', 'CANCEL_REGISTRATION', 2500);
    expect(result.notifyAttempted).toBe(true);
    expect(handle.store.getState().run).toBeNull();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(JOIN_REQUEST_KEY)).toBe(false);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
  });

  it('sends ABANDON and deletes local photos for a started run', async () => {
    resetSessionGenerationForTests();
    const prefs = createMemoryPreferences({ [PLAYER_SESSION_KEY]: JSON.stringify(lobbySession()) });
    const handle = await createHandle(prefs);
    handle.store.getState().applyJoinResult({
      event: { eventId: 1, name: '校园短距离赛', controlCount: 2 },
      run: { runId: 42, runToken: 'run-token-1', playerName: '李明', bib: '007', n: 2 },
      joinRequestId: 'join-1',
    });
    handle.store.getState().startRun(clock(0));
    const pending = handle.store.getState().reserveCapture(1, clock(1000));
    handle.store.getState().completeCapture({
      attemptId: pending.attemptId,
      photoFile: 'photos/a1.jpg',
      mimeType: 'image/jpeg',
      gps: null,
      snapshot: clock(1100),
    });
    const notifyExit = vi.fn().mockResolvedValue(undefined);
    const deletePhoto = vi.fn().mockResolvedValue(undefined);
    const navigate = vi.fn();

    await exitCurrentRunFromPage({
      handle,
      preferences: prefs,
      deletePhoto,
      listPhotos: async () => [],
      releaseObjectUrls: () => undefined,
      notifyExit,
      isOnline: () => true,
      navigate,
    });

    expect(notifyExit).toHaveBeenCalledWith(42, 'run-token-1', 'ABANDON', 2500);
    expect(deletePhoto).toHaveBeenCalledWith('photos/a1.jpg');
    expect(handle.store.getState().attempts).toEqual([]);
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
  });

  it('clears local only without notifying server when upload is complete and receipt exists', async () => {
    resetSessionGenerationForTests();
    const prefs = createMemoryPreferences({ [PLAYER_SESSION_KEY]: JSON.stringify(lobbySession()) });
    const handle = await createHandle(prefs);
    handle.store.getState().applyJoinResult({
      event: { eventId: 1, name: '校园短距离赛', controlCount: 2 },
      run: { runId: 42, runToken: 'run-token-1', playerName: '李明', bib: '007', n: 2 },
      joinRequestId: 'join-1',
    });
    handle.store.getState().startRun(clock(0));
    handle.store.setState({
      localStopped: true,
      finishType: 'FINISHED',
      finishSnapshot: clock(5000),
      receipt: {
        finishReceivedAt: T0 + 5000,
        uploadState: 'VERIFYING',
        missing: [],
        receivedAtDevice: T0 + 5000,
      },
      upload: {
        status: 'complete',
        failures: 0,
        lastError: null,
        nextRetryAt: null,
        lastSyncedAt: T0 + 5000,
      },
    });
    const notifyExit = vi.fn().mockResolvedValue(undefined);
    const navigate = vi.fn();

    const result = await exitCurrentRunFromPage({
      session: lobbySession(),
      handle,
      preferences: prefs,
      deletePhoto: async () => undefined,
      listPhotos: async () => [],
      releaseObjectUrls: () => undefined,
      notifyExit,
      isOnline: () => true,
      navigate,
    });

    expect(notifyExit).not.toHaveBeenCalled();
    expect(result.notifyAttempted).toBe(false);
    expect(handle.store.getState().run).toBeNull();
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
  });

  it('surfaces cleanup failure message and succeeds on retry with pending cleanup', async () => {
    resetSessionGenerationForTests();
    const prefs = createMemoryPreferences({});
    const handle = await createHandle(prefs);
    handle.store.getState().applyJoinResult({
      event: { eventId: 1, name: '校园短距离赛', controlCount: 2 },
      run: { runId: 42, runToken: 'run-token-1', playerName: '李明', bib: '007', n: 2 },
      joinRequestId: 'join-1',
    });
    handle.store.getState().startRun(clock(0));
    const pending = handle.store.getState().reserveCapture(1, clock(1000));
    handle.store.getState().completeCapture({
      attemptId: pending.attemptId,
      photoFile: 'photos/a1.jpg',
      mimeType: 'image/jpeg',
      gps: null,
      snapshot: clock(1100),
    });

    let failedOnce = false;
    const deletePhoto = vi.fn(async () => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('disk busy');
      }
    });
    const navigate = vi.fn();

    await expect(
      exitCurrentRunFromPage({
        handle,
        preferences: prefs,
        deletePhoto,
        listPhotos: async () => [],
        releaseObjectUrls: () => undefined,
        notifyExit: async () => undefined,
        isOnline: () => false,
        navigate,
      }),
    ).rejects.toMatchObject({
      name: 'ExitCleanupError',
      message: EXIT_LOCAL_CLEANUP_ERROR_MESSAGE,
    });
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(true);
    expect(navigate).not.toHaveBeenCalled();

    const retried = await exitCurrentRunFromPage({
      handle,
      preferences: prefs,
      deletePhoto,
      listPhotos: async () => [],
      releaseObjectUrls: () => undefined,
      notifyExit: async () => undefined,
      isOnline: () => false,
      navigate,
    });
    expect(retried.runId).toBe(42);
    expect(deletePhoto).toHaveBeenCalledTimes(2);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
  });

  it('exports the cleanup error type used by pages', () => {
    expect(new ExitCleanupError(new Error('boom')).message).toBe(EXIT_LOCAL_CLEANUP_ERROR_MESSAGE);
  });
});
