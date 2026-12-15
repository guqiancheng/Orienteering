import { describe, expect, it } from 'vitest';
import { createMemoryStorage } from '../../../src/mobile/race/persistence';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import { createUploadQueue, type FinishIntentResponse, type RaceApi } from '../../../src/mobile/race/uploadQueue';
import {
  captureSession,
  getSessionGeneration,
  isSessionCurrent,
  resetSessionGenerationForTests,
} from '../../../src/mobile/race/session';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number): ClockSnapshot {
  return { bootId: 'boot-a', elapsedMs, wallClockMs: T0 + elapsedMs };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function createFinishedRun(): Promise<{ handle: RaceStoreHandle; attemptIds: string[] }> {
  let counter = 0;
  const handle = createRaceStore({
    storage: createMemoryStorage(),
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  const store = handle.store;
  store.getState().ensureDeviceId();
  store.getState().applyJoinResult({
    event: { eventId: 1, name: 'Campus Sprint', controlCount: 1 },
    run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n: 1 },
    joinRequestId: 'join-req-1',
  });
  store.getState().startRun(clock(0));
  const pending = store.getState().reserveCapture(1, clock(500));
  store.getState().completeCapture({
    attemptId: pending.attemptId,
    photoFile: `photos/${pending.attemptId}.jpg`,
    mimeType: 'image/jpeg',
    gps: null,
    snapshot: clock(600),
  });
  store.getState().markFinished('FINISHED', clock(1000));
  await handle.flush();
  return { handle, attemptIds: [pending.attemptId] };
}

/** Switches the store to a brand-new run, as a new player session would. */
async function switchToNewSession(handle: RaceStoreHandle): Promise<void> {
  handle.store.getState().invalidateSession();
  await handle.clearPersisted();
  handle.store.getState().applyJoinResult({
    event: { eventId: 2, name: 'New Event', controlCount: 1 },
    run: { runId: 99, runToken: 'new-token', playerName: 'Han Mei', bib: '008', n: 1 },
    joinRequestId: 'join-req-2',
  });
}

function newSessionSnapshot(handle: RaceStoreHandle) {
  const state = handle.store.getState();
  return {
    runId: state.run?.runId,
    attempts: state.attempts,
    receipt: state.receipt,
    startSnapshot: state.startSnapshot,
    startReported: state.startReported,
    upload: state.upload,
    view: state.view,
  };
}

function receipt(): FinishIntentResponse {
  return {
    run_id: 42,
    phase: 'FINISHING',
    finish_type: 'FINISHED',
    finish_received_at: T0 + 5000,
    upload_state: 'VERIFYING',
    missing: [],
    outcome: null,
  };
}

function fakePhoto(): Blob {
  return new Blob(['jpeg'], { type: 'image/jpeg' });
}

describe('raceStore session generation', () => {
  it('bumps on exit, reset and switching to a different run, but not on an idempotent re-join', async () => {
    resetSessionGenerationForTests();
    const { handle } = await createFinishedRun();
    const initial = getSessionGeneration();

    // Same runId re-join (idempotent retry) keeps the session generation.
    handle.store.getState().applyJoinResult({
      event: { eventId: 1, name: 'Campus Sprint', controlCount: 1 },
      run: { runId: 42, runToken: 'rotated-token', playerName: 'Li Lei', bib: '007', n: 1 },
      joinRequestId: 'join-req-1',
    });
    expect(getSessionGeneration()).toBe(initial);

    const beforeExit = captureSession(handle.store);
    expect(isSessionCurrent(handle.store, beforeExit)).toBe(true);
    handle.store.getState().invalidateSession();
    expect(getSessionGeneration()).toBe(initial + 1);
    expect(isSessionCurrent(handle.store, beforeExit)).toBe(false);

    const beforeSwitch = captureSession(handle.store);
    handle.store.getState().applyJoinResult({
      event: { eventId: 2, name: 'New Event', controlCount: 1 },
      run: { runId: 100, runToken: 'token-100', playerName: 'Han Mei', bib: '008', n: 1 },
      joinRequestId: 'join-req-2',
    });
    expect(getSessionGeneration()).toBe(initial + 2);
    expect(isSessionCurrent(handle.store, beforeSwitch)).toBe(false);

    // runId mismatch alone (same generation) is also stale.
    const ticketForOtherRun = { runId: 42, generation: getSessionGeneration() };
    expect(isSessionCurrent(handle.store, ticketForOtherRun)).toBe(false);

    handle.store.getState().resetAll();
    expect(getSessionGeneration()).toBe(initial + 3);
  });
});

describe('uploadQueue late callbacks after exit', () => {
  it('drops a late finish-intent receipt instead of writing it to the new session', async () => {
    resetSessionGenerationForTests();
    const { handle } = await createFinishedRun();
    const finish = deferred<FinishIntentResponse>();
    const calls = { finishIntent: 0 };
    const api: RaceApi = {
      async start() {
        return {};
      },
      finishIntent() {
        calls.finishIntent += 1;
        return finish.promise;
      },
      async uploadAttempt() {
        return { upload_state: 'FINISHING', missing: [] };
      },
    };
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const sync = queue.syncOnce();
    await flushMicrotasks();
    expect(calls.finishIntent).toBe(1);

    await switchToNewSession(handle);
    const before = newSessionSnapshot(handle);

    finish.resolve(receipt());
    const result = await sync;

    expect(result.outcome).toBe('idle');
    expect(newSessionSnapshot(handle)).toEqual(before);
    expect(handle.store.getState().run?.runId).toBe(99);
    expect(handle.store.getState().receipt).toBeNull();
    expect(handle.store.getState().startReported).toBe(false);
  });

  it('drops a late finish-intent failure instead of marking the new session', async () => {
    resetSessionGenerationForTests();
    const { handle } = await createFinishedRun();
    const finish = deferred<FinishIntentResponse>();
    const api: RaceApi = {
      async start() {
        return {};
      },
      finishIntent() {
        return finish.promise;
      },
      async uploadAttempt() {
        return { upload_state: 'FINISHING', missing: [] };
      },
    };
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });
    const sync = queue.syncOnce();
    await flushMicrotasks();
    await switchToNewSession(handle);
    const before = newSessionSnapshot(handle);

    finish.reject(new TypeError('Failed to fetch'));
    const result = await sync;

    expect(result.outcome).toBe('idle');
    expect(newSessionSnapshot(handle)).toEqual(before);
    expect(handle.store.getState().upload.lastError).toBeNull();
  });

  it('drops a late upload result without marking the old attempt or touching the new run', async () => {
    resetSessionGenerationForTests();
    const { handle, attemptIds } = await createFinishedRun();
    const upload = deferred<Awaited<ReturnType<RaceApi['uploadAttempt']>>>();
    const calls = { upload: 0 };
    const api: RaceApi = {
      async start() {
        return {};
      },
      async finishIntent() {
        return {
          ...receipt(),
          missing: attemptIds,
        } as FinishIntentResponse;
      },
      uploadAttempt() {
        calls.upload += 1;
        return upload.promise;
      },
    };
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });
    const sync = queue.syncOnce();
    await flushMicrotasks();
    expect(calls.upload).toBe(1);

    await switchToNewSession(handle);
    const before = newSessionSnapshot(handle);
    upload.resolve({ upload_state: 'VERIFYING', missing: [] });
    const result = await sync;

    expect(result.outcome).toBe('idle');
    expect(newSessionSnapshot(handle)).toEqual(before);
    expect(handle.store.getState().attempts).toEqual([]);
  });

  it('drops a late photo read failure instead of recording a conflict on the new session', async () => {
    resetSessionGenerationForTests();
    const { handle, attemptIds } = await createFinishedRun();
    const photo = deferred<Blob>();
    const api: RaceApi = {
      async start() {
        return {};
      },
      async finishIntent() {
        return {
          ...receipt(),
          missing: attemptIds,
        } as FinishIntentResponse;
      },
      async uploadAttempt() {
        return { upload_state: 'FINISHING', missing: [] };
      },
    };
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: () => photo.promise,
      now: () => T0,
    });
    const sync = queue.syncOnce();
    await flushMicrotasks();
    await switchToNewSession(handle);
    const before = newSessionSnapshot(handle);
    photo.reject(new Error('read failed'));
    const result = await sync;

    expect(result.outcome).toBe('idle');
    expect(newSessionSnapshot(handle)).toEqual(before);
    expect(handle.store.getState().attempts).toEqual([]);
  });

  it('stops the loop after exit so a late response schedules no further requests or writes', async () => {
    resetSessionGenerationForTests();
    const { handle } = await createFinishedRun();
    const finish = deferred<FinishIntentResponse>();
    const calls = { finishIntent: 0, start: 0 };
    const api: RaceApi = {
      async start() {
        calls.start += 1;
        return {};
      },
      finishIntent() {
        calls.finishIntent += 1;
        return finish.promise;
      },
      async uploadAttempt() {
        return { upload_state: 'FINISHING', missing: [] };
      },
    };
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });
    const running = queue.start();
    await flushMicrotasks();
    expect(calls.finishIntent).toBe(1);

    await switchToNewSession(handle);
    queue.stop();
    const before = newSessionSnapshot(handle);
    finish.resolve(receipt());
    await running;
    await flushMicrotasks();

    expect(calls.finishIntent).toBe(1);
    // Only the initial silent start report happened; after exit no new start is scheduled.
    expect(calls.start).toBe(1);
    expect(newSessionSnapshot(handle)).toEqual(before);
  });

  it('re-arms a running loop for the next session while the old request is still in flight', async () => {
    resetSessionGenerationForTests();
    const { handle } = await createFinishedRun();
    const finish = deferred<FinishIntentResponse>();
    const startCalls: { runId: number; token: string }[] = [];
    const finishCalls: number[] = [];
    const api: RaceApi = {
      async start(runId, token) {
        startCalls.push({ runId, token });
        return {};
      },
      finishIntent(runId) {
        finishCalls.push(runId);
        return finish.promise;
      },
      async uploadAttempt() {
        return { upload_state: 'FINISHING', missing: [] };
      },
    };
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const running = queue.start();
    await flushMicrotasks();
    expect(finishCalls).toEqual([42]);

    // Exit freezes the old queue and invalidates the old session while finish-intent hangs.
    queue.stop();
    handle.store.getState().invalidateSession();
    await handle.clearPersisted();

    // The next player joins and starts a new run before the old request settles.
    handle.store.getState().applyJoinResult({
      event: { eventId: 2, name: 'New Event', controlCount: 1 },
      run: { runId: 99, runToken: 'new-token', playerName: 'Han Mei', bib: '008', n: 1 },
      joinRequestId: 'join-req-2',
    });
    handle.store.getState().startRun(clock(0));
    await handle.flush();

    const restarted = queue.start();
    expect(restarted).toBe(running);

    // Settling the old request must drop its receipt but still sync run 99 (start report included).
    finish.resolve(receipt());
    await restarted;
    await flushMicrotasks();

    expect(finishCalls).toEqual([42]);
    expect(startCalls).toEqual([
      { runId: 42, token: 'run-token-1' },
      { runId: 99, token: 'new-token' },
    ]);
    const state = handle.store.getState();
    expect(state.run?.runId).toBe(99);
    expect(state.startReported).toBe(true);
    expect(state.receipt).toBeNull();
    expect(state.attempts).toEqual([]);
    expect(state.upload.lastError).toBeNull();
  });
});
