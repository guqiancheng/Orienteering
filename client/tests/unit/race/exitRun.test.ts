import { describe, expect, it, vi } from 'vitest';
import {
  EXIT_LOCAL_CLEANUP_ERROR_MESSAGE,
  ExitCleanupError,
  JOIN_REQUEST_KEY,
  PENDING_CLEANUP_KEY,
  PLAYER_SESSION_KEY,
  exitCurrentRun,
  notifyServerExit,
  readPendingCleanup,
  resumePendingCleanup,
  setExitNavigator,
} from '../../../src/mobile/race/exitRun';
import { RACE_STORAGE_KEY } from '../../../src/mobile/race/persistence';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import { activePreviewObjectUrlCount, trackPreviewObjectUrl } from '../../../src/mobile/race/previewUrls';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';
import { resetSessionGenerationForTests } from '../../../src/mobile/race/session';

const T0 = 1_700_000_000_000;
const SERVER_URL_KEY = 'orienteering.server_url.v1';
const DEVICE_ID_KEY = 'orienteering.player.device_id.v1';
const SURVEY_KEY = 'orienteering.survey.collections.v1';

function clock(elapsedMs: number): ClockSnapshot {
  return { bootId: 'boot-a', elapsedMs, wallClockMs: T0 + elapsedMs };
}

interface MemoryPreferences {
  data: Map<string, string>;
  events: string[];
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
  dump(): Record<string, string>;
  failNextRemoveKey?: string;
}

function createMemoryPreferences(initial: Record<string, string> = {}): MemoryPreferences {
  const data = new Map(Object.entries(initial));
  const events: string[] = [];
  const prefs: MemoryPreferences = {
    data,
    events,
    async get({ key }) {
      return { value: data.get(key) ?? null };
    },
    async set({ key, value }) {
      events.push(`set:${key}`);
      data.set(key, value);
    },
    async remove({ key }) {
      if (prefs.failNextRemoveKey === key) {
        prefs.failNextRemoveKey = undefined;
        throw new Error(`remove failed: ${key}`);
      }
      events.push(`remove:${key}`);
      data.delete(key);
    },
    dump() {
      return Object.fromEntries(data.entries());
    },
  };
  return prefs;
}

function storageFromPreferences(prefs: MemoryPreferences) {
  return {
    async getItem(name: string) {
      return prefs.data.get(name) ?? null;
    },
    async setItem(name: string, value: string) {
      prefs.data.set(name, value);
    },
    async removeItem(name: string) {
      if (prefs.failNextRemoveKey === name) {
        prefs.failNextRemoveKey = undefined;
        throw new Error(`remove failed: ${name}`);
      }
      prefs.data.delete(name);
    },
  };
}

async function createJoinedRun(prefs: MemoryPreferences): Promise<RaceStoreHandle> {
  let counter = 0;
  const handle = createRaceStore({
    storage: storageFromPreferences(prefs),
    storageKey: RACE_STORAGE_KEY,
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  const store = handle.store;
  store.getState().ensureDeviceId();
  store.getState().applyJoinResult({
    event: { eventId: 1, name: 'Campus Sprint', controlCount: 2 },
    run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n: 2 },
    joinRequestId: 'join-req-1',
  });
  store.getState().startRun(clock(0));
  for (const seq of [1, 1]) {
    const pending = store.getState().reserveCapture(seq, clock(seq * 1000));
    store.getState().completeCapture({
      attemptId: pending.attemptId,
      photoFile: `photos/${pending.attemptId}.jpg`,
      mimeType: 'image/jpeg',
      gps: null,
      snapshot: clock(seq * 1000 + 100),
    });
  }
  const staged = store.getState().reserveCapture(2, clock(2500));
  store.getState().stagePendingPhoto({
    attemptId: staged.attemptId,
    photoFile: `photos/${staged.attemptId}.jpg`,
    mimeType: 'image/jpeg',
  });
  await handle.flush();
  return handle;
}

function basePreferences(): MemoryPreferences {
  return createMemoryPreferences({
    [SERVER_URL_KEY]: 'http://192.168.1.9:8000',
    [DEVICE_ID_KEY]: 'device-1',
    [SURVEY_KEY]: JSON.stringify([{ id: 'batch-1', points: [{ seq: 1, lat: 39.9 }] }]),
    [PLAYER_SESSION_KEY]: JSON.stringify({ runId: 42, runToken: 'run-token-1' }),
    [JOIN_REQUEST_KEY]: JSON.stringify({ id: 'join-req-1', name: 'Li Lei', bib: '007' }),
  });
}

function expectPreservedKeys(prefs: MemoryPreferences): void {
  const dump = prefs.dump();
  expect(dump[SERVER_URL_KEY]).toBe('http://192.168.1.9:8000');
  expect(dump[DEVICE_ID_KEY]).toBe('device-1');
  expect(JSON.parse(dump[SURVEY_KEY])).toEqual([{ id: 'batch-1', points: [{ seq: 1, lat: 39.9 }] }]);
}

const ORPHAN_PHOTO = 'photos/orphan-recovered.jpg';

describe('exitCurrentRun', () => {
  it('runs the strict order: notify → pending_cleanup with every photo → clear session → delete → /join', async () => {
    resetSessionGenerationForTests();
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const state = handle.store.getState();
    const statePhotos = state.attempts.map((attempt) => attempt.photoFile);
    expect(statePhotos).toHaveLength(2); // includes both attempts (retake history)
    const pendingPhoto = state.pendingCapture?.photoFile;
    expect(pendingPhoto).toBeTruthy();

    const order: string[] = [];
    const deleted: string[] = [];
    const navigate = vi.fn(() => order.push('navigate'));
    const notifyExit = vi.fn(async () => {
      order.push('notify');
    });
    const setSpy = vi.spyOn(prefs, 'set');
    setSpy.mockImplementation(async ({ key, value }) => {
      order.push(`set:${key}`);
      prefs.data.set(key, value);
    });
    const originalRemove = prefs.remove.bind(prefs);
    prefs.remove = async (options) => {
      order.push(`remove:${options.key}`);
      await originalRemove(options);
    };
    const deletePhoto = vi.fn(async (file: string) => {
      order.push(`delete:${file}`);
      deleted.push(file);
    });
    trackPreviewObjectUrl('blob:preview-1');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const result = await exitCurrentRun({
      handle,
      intent: 'CANCEL_REGISTRATION',
      preferences: prefs,
      deletePhoto,
      listPhotos: async () => [...statePhotos, pendingPhoto as string, ORPHAN_PHOTO],
      notifyExit,
      navigate,
      isOnline: () => true,
    });

    const expectedFiles = [...statePhotos, pendingPhoto as string, ORPHAN_PHOTO];
    expect(notifyExit).toHaveBeenCalledWith(42, 'run-token-1', 'CANCEL_REGISTRATION', 2500);
    expect(result.notifyAttempted).toBe(true);
    expect(result.runId).toBe(42);
    expect(result.photoFiles).toEqual(expectedFiles);
    expect(deleted).toEqual(expectedFiles);
    expect(revoke).toHaveBeenCalledWith('blob:preview-1');
    expect(activePreviewObjectUrlCount()).toBe(0);

    // pending_cleanup was written before any clear and before deleting files.
    expect(order[0]).toBe('notify');
    expect(order[1]).toBe(`set:${PENDING_CLEANUP_KEY}`);
    const pendingIndex = order.indexOf(`set:${PENDING_CLEANUP_KEY}`);
    const clearIndex = order.indexOf(`remove:${PLAYER_SESSION_KEY}`);
    const firstDelete = order.indexOf(`delete:${expectedFiles[0]}`);
    expect(pendingIndex).toBeGreaterThan(0);
    expect(clearIndex).toBeGreaterThan(pendingIndex);
    expect(firstDelete).toBeGreaterThan(clearIndex);
    expect(order[order.length - 1]).toBe('navigate');
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });

    // Persisted lookup dry-run: record written before removal.
    // (The stored value was captured by setSpy; verify its shape via a fresh read.)
    expect(await readPendingCleanup(prefs)).toBeNull();
    const dump = prefs.dump();
    expect(dump[PENDING_CLEANUP_KEY]).toBeUndefined();
    expect(dump[PLAYER_SESSION_KEY]).toBeUndefined();
    expect(dump[JOIN_REQUEST_KEY]).toBeUndefined();
    expect(dump[RACE_STORAGE_KEY]).toBeUndefined();
    expectPreservedKeys(prefs);

    const after = handle.store.getState();
    expect(after.run).toBeNull();
    expect(after.attempts).toEqual([]);
    expect(after.pendingCapture).toBeNull();
    expect(after.view).toBe('join');
    expect(after.localStopped).toBe(false);
    revoke.mockRestore();
  });

  it('writes the pending_cleanup payload with runId and all photo files before clearing', async () => {
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const state = handle.store.getState();
    const expectedFiles = [
      ...state.attempts.map((attempt) => attempt.photoFile),
      state.pendingCapture?.photoFile as string,
    ];
    let capturedPayload: unknown = null;
    const originalSet = prefs.set.bind(prefs);
    prefs.set = async (options) => {
      if (options.key === PENDING_CLEANUP_KEY) {
        capturedPayload = JSON.parse(options.value);
      }
      await originalSet(options);
    };
    await exitCurrentRun({
      handle,
      intent: 'ABANDON',
      preferences: prefs,
      deletePhoto: async () => undefined,
      listPhotos: async () => [],
      notifyExit: async () => undefined,
      navigate: () => undefined,
      isOnline: () => false,
    });
    expect(capturedPayload).toEqual({
      runId: 42,
      photoFiles: expectedFiles,
    });
  });

  it('does not notify when offline but still completes local exit', async () => {
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const notifyExit = vi.fn(async () => undefined);
    const navigate = vi.fn();
    const result = await exitCurrentRun({
      handle,
      intent: 'CANCEL_REGISTRATION',
      preferences: prefs,
      deletePhoto: async () => undefined,
      listPhotos: async () => [],
      notifyExit,
      navigate,
      isOnline: () => false,
    });
    expect(notifyExit).not.toHaveBeenCalled();
    expect(result.notifyAttempted).toBe(false);
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
    expect(handle.store.getState().run).toBeNull();
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
  });

  it('does not block local exit when notification fails or times out', async () => {
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const navigate = vi.fn();
    const result = await exitCurrentRun({
      handle,
      intent: 'ABANDON',
      preferences: prefs,
      deletePhoto: async () => undefined,
      listPhotos: async () => [],
      notifyExit: async () => {
        throw Object.assign(new Error('timeout'), { name: 'AbortError' });
      },
      navigate,
      isOnline: () => true,
    });
    expect(result.notifyAttempted).toBe(true);
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
    expect(handle.store.getState().run).toBeNull();
  });

  it('surfaces a deletion failure with retry message, keeps pending_cleanup, then succeeds on retry', async () => {
    resetSessionGenerationForTests();
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const state = handle.store.getState();
    const files = [
      ...state.attempts.map((attempt) => attempt.photoFile),
      state.pendingCapture?.photoFile as string,
    ];
    const navigate = vi.fn();
    const attemptDeletes: string[] = [];
    let shouldFail = true;
    const deletePhoto = vi.fn(async (file: string) => {
      attemptDeletes.push(file);
      if (shouldFail && file === files[1]) {
        throw new Error('EIO: disk failure');
      }
    });

    await expect(
      exitCurrentRun({
        handle,
        intent: 'ABANDON',
        preferences: prefs,
        deletePhoto,
        listPhotos: async () => [],
        notifyExit: async () => undefined,
        navigate,
        isOnline: () => false,
      }),
    ).rejects.toMatchObject({
      name: ExitCleanupError.name,
      code: 'LOCAL_CLEANUP_FAILED',
      message: EXIT_LOCAL_CLEANUP_ERROR_MESSAGE,
    });

    // Session already cleared, navigate not performed, pending_cleanup retained with the full list.
    expect(navigate).not.toHaveBeenCalled();
    const pending = await readPendingCleanup(prefs);
    expect(pending?.runId).toBe(42);
    expect(pending?.photoFiles).toEqual(files);
    expect(handle.store.getState().run).toBeNull();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expectPreservedKeys(prefs);

    // Retry after transient error: deletes remaining files and finally removes pending_cleanup.
    shouldFail = false;
    await exitCurrentRun({
      handle,
      intent: 'ABANDON',
      preferences: prefs,
      deletePhoto,
      listPhotos: async () => [],
      notifyExit: async () => undefined,
      navigate,
      isOnline: () => false,
    });
    expect(await readPendingCleanup(prefs)).toBeNull();
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
    expect(new Set(attemptDeletes)).toEqual(new Set(files));
    expectPreservedKeys(prefs);
  });

  it('surfaces a persistence clear failure without swallowing it and recovers on retry', async () => {
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    prefs.failNextRemoveKey = RACE_STORAGE_KEY;
    const navigate = vi.fn();
    await expect(
      exitCurrentRun({
        handle,
        intent: 'ABANDON',
        preferences: prefs,
        deletePhoto: async () => undefined,
        listPhotos: async () => [],
        notifyExit: async () => undefined,
        navigate,
        isOnline: () => false,
      }),
    ).rejects.toThrow(EXIT_LOCAL_CLEANUP_ERROR_MESSAGE);
    expect(navigate).not.toHaveBeenCalled();
    expect(await readPendingCleanup(prefs)).not.toBeNull();
    expectPreservedKeys(prefs);

    // Retry completes clearing even though the previous attempt threw during remove.
    await exitCurrentRun({
      handle,
      intent: 'ABANDON',
      preferences: prefs,
      deletePhoto: async () => undefined,
      listPhotos: async () => [],
      notifyExit: async () => undefined,
      navigate,
      isOnline: () => false,
    });
    expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
    expect(prefs.data.has(RACE_STORAGE_KEY)).toBe(false);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expectPreservedKeys(prefs);
  });
});

describe('resumePendingCleanup (startup crash recovery)', () => {
  it('finishes an interrupted cleanup: deletes leftover photos, clears old session, keeps device keys', async () => {
    resetSessionGenerationForTests();
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const state = handle.store.getState();
    const files = [
      ...state.attempts.map((attempt) => attempt.photoFile),
      state.pendingCapture?.photoFile as string,
    ];
    // Simulate a crash right after pending_cleanup was written and before any deletion.
    prefs.data.set(
      PENDING_CLEANUP_KEY,
      JSON.stringify({ runId: 42, photoFiles: files }),
    );
    const deleted: string[] = [];
    const result = await resumePendingCleanup({
      handle,
      preferences: prefs,
      listPhotos: async () => [],
      deletePhoto: async (file) => {
        deleted.push(file);
      },
    });
    expect(result).toEqual({ resumed: true, runId: 42, deleted: files.length });
    expect(deleted).toEqual(files);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
    expect(prefs.data.has(RACE_STORAGE_KEY)).toBe(false);
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expect(prefs.data.has(JOIN_REQUEST_KEY)).toBe(false);
    const after = handle.store.getState();
    expect(after.run).toBeNull();
    expect(after.attempts).toEqual([]);
    expect(after.pendingCapture).toBeNull();
    expect(after.view).toBe('join');
    expectPreservedKeys(prefs);
  });

  it('does nothing and touches no state when there is no pending_cleanup record', async () => {
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const deletePhoto = vi.fn(async () => undefined);
    const result = await resumePendingCleanup({
      handle,
      preferences: prefs,
      deletePhoto,
      listPhotos: async () => [],
    });
    expect(result).toBeNull();
    expect(deletePhoto).not.toHaveBeenCalled();
    expect(handle.store.getState().run?.runId).toBe(42);
    expect(prefs.data.has(RACE_STORAGE_KEY)).toBe(true);
  });

  it('keeps pending_cleanup when a delete fails on boot and succeeds on the next boot', async () => {
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const files = handle.store.getState().attempts.map((attempt) => attempt.photoFile);
    prefs.data.set(
      PENDING_CLEANUP_KEY,
      JSON.stringify({ runId: 42, photoFiles: files }),
    );
    let fail = true;
    const deletePhoto = async (file: string) => {
      if (fail && file === files[1]) {
        throw new Error('EIO');
      }
    };
    await expect(
      resumePendingCleanup({ handle, preferences: prefs, deletePhoto, listPhotos: async () => [] }),
    ).rejects.toThrow(EXIT_LOCAL_CLEANUP_ERROR_MESSAGE);
    expect(await readPendingCleanup(prefs)).not.toBeNull();
    // Store/session are already clean, so the app opens on a blank join page.
    expect(handle.store.getState().run).toBeNull();
    expect(prefs.data.has(PLAYER_SESSION_KEY)).toBe(false);
    expectPreservedKeys(prefs);

    fail = false;
    const result = await resumePendingCleanup({
      handle,
      preferences: prefs,
      deletePhoto,
      listPhotos: async () => [],
    });
    expect(result?.resumed).toBe(true);
    expect(prefs.data.has(PENDING_CLEANUP_KEY)).toBe(false);
  });
});

describe('notifyServerExit', () => {
  it('posts the exit intent with the run token through requestUnchecked and ignores failures', async () => {
    const requestUnchecked = vi.fn(async () => ({
      run_id: 42,
      phase: 'CLOSED',
      outcome: 'ABANDONED',
      appeal_state: null,
    }));
    await notifyServerExit(42, 'run-token-1', 'ABANDON', 1000, { requestUnchecked } as never);
    expect(requestUnchecked).toHaveBeenCalledWith(
      'post',
      '/api/v1/runs/{id}/exit',
      expect.objectContaining({
        pathParams: { id: 42 },
        token: 'run-token-1',
        body: { intent: 'ABANDON' },
        signal: expect.anything(),
      }),
    );

    const failing = vi.fn(async () => {
      throw Object.assign(new Error('Event ended'), { status: 410 });
    });
    await expect(
      notifyServerExit(42, 'run-token-1', 'CANCEL_REGISTRATION', 1000, {
        requestUnchecked: failing,
      } as never),
    ).resolves.toBeUndefined();
  });
});

describe('exit navigator registration', () => {
  it('uses the router-registered navigator by default and resets when unset', async () => {
    const prefs = basePreferences();
    const handle = await createJoinedRun(prefs);
    const navigate = vi.fn();
    setExitNavigator((to, options) => navigate(to, options));
    try {
      await exitCurrentRun({
        handle,
        intent: 'ABANDON',
        preferences: prefs,
        deletePhoto: async () => undefined,
        listPhotos: async () => [],
        notifyExit: async () => undefined,
        isOnline: () => false,
      });
      expect(navigate).toHaveBeenCalledWith('/join', { replace: true });
    } finally {
      setExitNavigator(null);
    }
  });
});
