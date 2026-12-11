import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../../../src/shared/api/client';
import { createMemoryStorage, RACE_STORAGE_KEY } from '../../../src/mobile/race/persistence';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import {
  buildAttemptFormData,
  buildFinishIntentBody,
  computeBackoffMs,
  createUploadQueue,
  type FinishIntentRequest,
  type FinishIntentResponse,
  type RaceApi,
} from '../../../src/mobile/race/uploadQueue';
import type { RaceAttempt, RaceData } from '../../../src/mobile/race/types';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number): ClockSnapshot {
  return { bootId: 'boot-a', elapsedMs, wallClockMs: T0 + elapsedMs };
}

async function createFinishedRun(
  n = 2,
): Promise<{ handle: RaceStoreHandle; storage: ReturnType<typeof createMemoryStorage> }> {
  const storage = createMemoryStorage();
  let counter = 0;
  const handle = createRaceStore({
    storage,
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  const store = handle.store;
  store.getState().ensureDeviceId();
  store.getState().applyJoinResult({
    event: { eventId: 1, name: 'Campus Sprint', controlCount: n },
    run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n },
    joinRequestId: 'join-req-1',
  });
  store.getState().startRun(clock(0));
  for (let seq = 1; seq <= n; seq += 1) {
    const pending = store.getState().reserveCapture(seq, clock(seq * 1_000));
    store.getState().completeCapture({
      attemptId: pending.attemptId,
      photoFile: `photos/${pending.attemptId}.jpg`,
      mimeType: 'image/jpeg',
      gps: { lng: 116.4, lat: 39.9, accuracy: 7, fixAgeMs: 900, provider: 'gps' },
      snapshot: clock(seq * 1_000 + 200),
    });
  }
  store.getState().markFinished('FINISHED', clock(n * 1_000 + 500));
  await handle.flush();
  return { handle, storage };
}

function receiptFor(
  body: FinishIntentRequest,
  uploaded: Set<string>,
): FinishIntentResponse {
  const missing = body.expected_attempt_ids.filter((id) => !uploaded.has(id));
  return {
    run_id: 42,
    phase: 'FINISHING',
    finish_type: body.type,
    finish_received_at: T0 + 60_000,
    upload_state: missing.length === 0 ? 'VERIFYING' : 'FINISHING',
    missing,
    outcome: body.type === 'ABANDONED' ? 'ABANDONED' : null,
  };
}

interface FakeApi {
  api: RaceApi;
  calls: {
    start: number;
    finishIntent: FinishIntentRequest[];
    upload: { attemptId: string; form: FormData }[];
  };
}

function createFakeApi(options?: {
  uploaded?: Set<string>;
  startError?: () => Error | null;
  uploadError?: (attemptId: string) => Error | null;
}): FakeApi {
  const uploaded = options?.uploaded ?? new Set<string>();
  const calls: FakeApi['calls'] = { start: 0, finishIntent: [], upload: [] };

  const api: RaceApi = {
    async start() {
      calls.start += 1;
      const error = options?.startError?.();
      if (error) {
        throw error;
      }
      return { run_id: 42, phase: 'RUNNING', server_started_at: T0 };
    },
    async finishIntent(_runId, _token, body) {
      calls.finishIntent.push(body);
      return receiptFor(body, uploaded);
    },
    async uploadAttempt(_runId, _token, attemptId, form) {
      calls.upload.push({ attemptId, form });
      const error = options?.uploadError?.(attemptId);
      if (error) {
        throw error;
      }
      uploaded.add(attemptId);
      return {
        upload_state: 'FINISHING',
        missing: [],
      };
    },
  };

  return { api, calls };
}

function fakePhoto(): Blob {
  return new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' });
}

function expectAttemptIds(state: RaceData): string[] {
  return state.attempts.map((attempt: RaceAttempt) => attempt.id);
}

describe('uploadQueue receipt and missing-list uploads', () => {
  it('uploads only the attempts the server still reports as missing', async () => {
    const { handle } = await createFinishedRun(2);
    const [firstId, secondId] = expectAttemptIds(handle.store.getState());
    handle.store.getState().markAttemptUploaded(firstId, T0);
    handle.store.getState().applyReceipt({
      finishReceivedAt: T0 + 100,
      uploadState: 'FINISHING',
      missing: [secondId],
      receivedAtDevice: T0 + 100,
    });
    await handle.flush();

    const { api, calls } = createFakeApi({ uploaded: new Set([firstId]) });
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('complete');
    expect(calls.upload).toHaveLength(1);
    expect(calls.upload[0].attemptId).toBe(secondId);
    expect(handle.store.getState().upload.status).toBe('complete');
    expect(handle.store.getState().receipt?.missing).toEqual([]);
  });

  it('re-uploads an attempt still listed in receipt.missing even if local uploadState is uploaded', async () => {
    const { handle } = await createFinishedRun(2);
    const [firstId, secondId] = expectAttemptIds(handle.store.getState());
    handle.store.getState().markAttemptUploaded(firstId, T0);
    handle.store.getState().markAttemptUploaded(secondId, T0);
    handle.store.getState().applyReceipt({
      finishReceivedAt: T0 + 100,
      uploadState: 'FINISHING',
      missing: [secondId],
      receivedAtDevice: T0 + 100,
    });
    await handle.flush();

    const { api, calls } = createFakeApi({ uploaded: new Set([firstId]) });
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('complete');
    expect(calls.upload.map((call) => call.attemptId)).toEqual([secondId]);
    expect(handle.store.getState().receipt?.missing).toEqual([]);
  });

  it('submits an unstarted empty ABANDONED receipt using finishSnapshot for zero duration without calling start', async () => {
    const storage = createMemoryStorage();
    const handle = createRaceStore({
      storage,
      now: () => T0,
      idFactory: () => 'unused',
    });
    await handle.ready;
    handle.store.getState().applyJoinResult({
      event: { eventId: 1, name: 'Campus Sprint', controlCount: 3 },
      run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n: 3 },
      joinRequestId: 'join-req-1',
    });
    handle.store.getState().markFinished('ABANDONED', clock(1_250));
    await handle.flush();

    const { api, calls } = createFakeApi();
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('complete');
    expect(calls.start).toBe(0);
    expect(calls.upload).toHaveLength(0);
    expect(calls.finishIntent).toEqual([
      {
        type: 'ABANDONED',
        started_at_device: T0 + 1_250,
        started_boot_id: 'boot-a',
        started_elapsed_ms: 1_250,
        finished_at_device: T0 + 1_250,
        finished_boot_id: 'boot-a',
        finished_elapsed_ms: 1_250,
        expected_attempt_ids: [],
      },
    ]);
    expect(handle.store.getState().receipt?.outcome).toBe('ABANDONED');
    expect(handle.store.getState().upload.status).toBe('complete');
  });

  it('waits for delayed store hydration when ready gate is provided before uploading', async () => {
    const { handle: first, storage } = await createFinishedRun(1);
    const [attemptId] = expectAttemptIds(first.store.getState());
    await first.flush();

    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const delayedStorage = {
      async getItem(name: string) {
        await gate;
        return storage.getItem(name);
      },
      setItem: storage.setItem,
      removeItem: storage.removeItem,
    };

    const second = createRaceStore({
      storage: delayedStorage,
      now: () => T0,
      idFactory: () => 'unused',
    });
    const { api, calls } = createFakeApi();
    const queue = createUploadQueue({
      store: second.store,
      api,
      ready: second.ready,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    // Start immediately before hydration finishes; queue must wait rather than exiting idle.
    const runPromise = queue.start();
    await Promise.resolve();
    expect(calls.finishIntent).toHaveLength(0);

    releaseGet();
    await runPromise;

    expect(calls.finishIntent.length).toBeGreaterThanOrEqual(1);
    expect(calls.upload.map((call) => call.attemptId)).toEqual([attemptId]);
    expect(second.store.getState().upload.status).toBe('complete');
  });

  it('keeps hydration failures completely read-only with zero storage writes on both syncOnce() and start()', async () => {
    const { handle: first, storage } = await createFinishedRun(1);
    await first.flush();
    const rawBefore = storage.dump()[RACE_STORAGE_KEY];
    expect(rawBefore).toContain('run-token-1');

    let setCalls = 0;
    const countedStorage = {
      getItem: storage.getItem,
      async setItem(name: string, value: string) {
        setCalls += 1;
        return storage.setItem(name, value);
      },
      removeItem: storage.removeItem,
    };

    // Entry 1: direct syncOnce()
    storage.failNextGet(new Error('transient preferences read failure'));
    const storeA = createRaceStore({ storage: countedStorage, now: () => T0 });
    const { api: apiA } = createFakeApi();
    const queueA = createUploadQueue({
      store: storeA.store,
      api: apiA,
      ready: storeA.ready,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });
    await expect(queueA.syncOnce()).rejects.toThrow('transient preferences read failure');
    await storeA.flush();
    expect(setCalls).toBe(0);
    expect(storage.dump()[RACE_STORAGE_KEY]).toBe(rawBefore);

    // Entry 2: start() loop
    storage.failNextGet(new Error('transient preferences read failure'));
    const storeB = createRaceStore({ storage: countedStorage, now: () => T0 });
    const { api: apiB } = createFakeApi();
    const queueB = createUploadQueue({
      store: storeB.store,
      api: apiB,
      ready: storeB.ready,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });
    await expect(queueB.start()).rejects.toThrow('transient preferences read failure');
    await storeB.flush();
    expect(setCalls).toBe(0);
    expect(storage.dump()[RACE_STORAGE_KEY]).toBe(rawBefore);
  });

  it('freezes the finish manifest with start/finish snapshots and every attempt id', async () => {
    const { handle } = await createFinishedRun(2);
    const body = buildFinishIntentBody(handle.store.getState());
    expect(body).not.toBeNull();
    expect(body?.type).toBe('FINISHED');
    expect(body?.started_boot_id).toBe('boot-a');
    expect(body?.started_elapsed_ms).toBe(0);
    expect(body?.finished_elapsed_ms).toBe(2_500);
    expect(body?.expected_attempt_ids).toEqual(expectAttemptIds(handle.store.getState()));
  });
});

describe('uploadQueue idempotent retries and backoff', () => {
  it('retries a failed upload with the same client_attempt_id and complete metadata', async () => {
    const { handle } = await createFinishedRun(1);
    let failures = 1;
    const { api, calls } = createFakeApi({
      uploadError: () => {
        if (failures > 0) {
          failures -= 1;
          return new TypeError('Failed to fetch');
        }
        return null;
      },
    });
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const first = await queue.syncOnce();
    expect(first.outcome).toBe('retry');
    expect(handle.store.getState().attempts[0].uploadState).toBe('pending');

    const second = await queue.syncOnce();
    expect(second.outcome).toBe('complete');
    expect(calls.upload).toHaveLength(2);
    expect(calls.upload[0].attemptId).toBe(calls.upload[1].attemptId);
    expect(calls.upload[0].form.get('seq')).toBe('1');
    expect(calls.upload[0].form.get('attempt_seq')).toBe('1');
    expect(calls.upload[0].form.get('captured_boot_id')).toBe('boot-a');
    expect(calls.upload[0].form.get('gps_provider')).toBe('gps');
    expect(handle.store.getState().attempts[0].uploadState).toBe('uploaded');
  });

  it('backs off exponentially and caps at 30 seconds', () => {
    expect(computeBackoffMs(1, { random: () => 0.5 })).toBe(1_000);
    expect(computeBackoffMs(2, { random: () => 0.5 })).toBe(2_000);
    expect(computeBackoffMs(3, { random: () => 0.5 })).toBe(4_000);
    expect(computeBackoffMs(5, { random: () => 0.5 })).toBe(16_000);
    expect(computeBackoffMs(6, { random: () => 0.5 })).toBe(30_000);
    expect(computeBackoffMs(50, { random: () => 0.5 })).toBe(30_000);

    expect(computeBackoffMs(1, { random: () => 0 })).toBe(800);
    expect(computeBackoffMs(1, { random: () => 1 })).toBe(1_200);
    expect(computeBackoffMs(1, { random: () => 1, jitterRatio: 0 })).toBe(1_000);
  });

  it('start() waits through retryable failures and finishes the queue', async () => {
    const { handle } = await createFinishedRun(1);
    let failures = 1;
    const { api, calls } = createFakeApi({
      uploadError: () => {
        if (failures > 0) {
          failures -= 1;
          return new TypeError('Failed to fetch');
        }
        return null;
      },
    });
    const sleeps: number[] = [];
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      backoff: { random: () => 0.5 },
    });

    await queue.start();
    expect(sleeps).toEqual([1_000]);
    expect(calls.upload).toHaveLength(2);
    expect(handle.store.getState().upload.status).toBe('complete');
  });

  it('keeps retrying the silent start report while the runner is still racing', async () => {
    const storage = createMemoryStorage();
    const handle = createRaceStore({
      storage,
      now: () => T0,
      idFactory: () => 'attempt-1',
    });
    await handle.ready;
    handle.store.getState().applyJoinResult({
      event: { eventId: 1, name: 'Campus Sprint', controlCount: 3 },
      run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n: 3 },
      joinRequestId: 'join-req-1',
    });
    handle.store.getState().startRun(clock(0));

    let startFailures = 1;
    const { api } = createFakeApi({
      startError: () => {
        if (startFailures > 0) {
          startFailures -= 1;
          return new TypeError('Failed to fetch');
        }
        return null;
      },
    });
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const first = await queue.syncOnce();
    expect(first.outcome).toBe('retry');
    expect(handle.store.getState().startReported).toBe(false);

    const second = await queue.syncOnce();
    expect(second.outcome).toBe('idle');
    expect(handle.store.getState().startReported).toBe(true);
  });
});

describe('uploadQueue contract errors', () => {
  it('marks a 409 upload as a contract conflict and stops the queue', async () => {
    const { handle } = await createFinishedRun(1);
    const { api, calls } = createFakeApi({
      uploadError: () => new ApiClientError(409, 'CONTENT_CONFLICT', 'upload content differs'),
    });
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('conflict');
    expect(calls.upload).toHaveLength(1);
    expect(handle.store.getState().attempts[0].uploadState).toBe('conflict');
    expect(handle.store.getState().upload.status).toBe('conflict');

    await queue.start();
    expect(calls.upload).toHaveLength(1);
  });

  it('stops on 410 EVENT_ENDED while keeping the run token and local photos', async () => {
    const { handle } = await createFinishedRun(1);
    const { api, calls } = createFakeApi({
      uploadError: () => new ApiClientError(410, 'EVENT_ENDED', 'event ended'),
    });
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const localPhotoFile = handle.store.getState().attempts[0].photoFile;
    const result = await queue.syncOnce();
    expect(result.outcome).toBe('event_ended');
    const state = handle.store.getState();
    expect(state.upload.status).toBe('event_ended');
    expect(state.run?.runToken).toBe('run-token-1');
    expect(state.attempts).toHaveLength(1);
    expect(state.attempts[0].photoFile).toBe(localPhotoFile);

    const before = calls.upload.length;
    const again = await queue.syncOnce();
    expect(again.outcome).toBe('event_ended');
    expect(calls.upload).toHaveLength(before);
  });

  it('treats a 401 on upload or receipt refresh as a terminal auth failure', async () => {
    const { handle } = await createFinishedRun(1);
    const { api } = createFakeApi({
      uploadError: () => new ApiClientError(401, 'UNAUTHORIZED', 'token invalid'),
    });
    const queue = createUploadQueue({
      store: handle.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('auth_failed');
    expect(handle.store.getState().upload.status).toBe('auth_failed');

    // Also verify receipt refresh (step 4) returning 401/403 after an upload classifies as auth_failed.
    const { handle: handle2 } = await createFinishedRun(1);
    let finishCalls = 0;
    const base = createFakeApi();
    const refreshAuthApi: RaceApi = {
      ...base.api,
      async finishIntent(runId, token, body) {
        finishCalls += 1;
        if (finishCalls >= 2) {
          throw new ApiClientError(403, 'FORBIDDEN', 'token rotated');
        }
        return base.api.finishIntent(runId, token, body);
      },
    };
    const queue2 = createUploadQueue({
      store: handle2.store,
      api: refreshAuthApi,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const refreshResult = await queue2.syncOnce();
    expect(refreshResult.outcome).toBe('auth_failed');
    expect(handle2.store.getState().upload.status).toBe('auth_failed');
  });
});

describe('uploadQueue resume after a restart', () => {
  it('rehydrates the persisted queue and uploads only the remaining attempts', async () => {
    const { handle: first, storage } = await createFinishedRun(2);
    const [firstId, secondId] = expectAttemptIds(first.store.getState());
    first.store.getState().markAttemptUploaded(firstId, T0);
    await first.flush();

    const second = createRaceStore({
      storage,
      now: () => T0,
      idFactory: () => 'unused',
    });
    await second.ready;
    expect(second.store.getState().attempts).toHaveLength(2);
    expect(second.store.getState().attempts[0].uploadState).toBe('uploaded');

    const { api, calls } = createFakeApi({ uploaded: new Set([firstId]) });
    const queue = createUploadQueue({
      store: second.store,
      api,
      readPhoto: async () => fakePhoto(),
      now: () => T0,
    });

    const result = await queue.syncOnce();
    expect(result.outcome).toBe('complete');
    expect(calls.upload.map((call) => call.attemptId)).toEqual([secondId]);
  });
});

describe('multipart body', () => {
  it('omits null GPS fields and sends the required captured_* fields', () => {
    const attempt: RaceAttempt = {
      id: 'attempt-9',
      seq: 2,
      attemptSeq: 5,
      capturedAtDevice: T0 + 3_000,
      capturedBootId: 'boot-a',
      capturedElapsedMs: 3_100,
      photoFile: 'photos/attempt-9.jpg',
      mimeType: 'image/jpeg',
      gps: null,
      uploadState: 'pending',
      uploadError: null,
      uploadedAt: null,
    };
    const form = buildAttemptFormData(attempt, fakePhoto());
    expect(form.get('seq')).toBe('2');
    expect(form.get('attempt_seq')).toBe('5');
    expect(form.get('captured_at_device')).toBe(String(T0 + 3_000));
    expect(form.get('captured_elapsed_ms')).toBe('3100');
    expect(form.get('lng')).toBeNull();
    expect(form.get('gps_provider')).toBeNull();
    expect(form.get('photo')).not.toBeNull();
  });
});
