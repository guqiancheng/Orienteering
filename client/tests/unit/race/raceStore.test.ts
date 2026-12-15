import { describe, expect, it } from 'vitest';
import { createMemoryStorage } from '../../../src/mobile/race/persistence';
import {
  RaceStoreError,
  attemptsForSeq,
  canFinishRun,
  createRaceStore,
  latestAttempt,
  normalizeRaceData,
  pendingUploadAttempts,
  type RaceStoreHandle,
} from '../../../src/mobile/race/raceStore';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number, bootId = 'boot-a'): ClockSnapshot {
  return { bootId, elapsedMs, wallClockMs: T0 + elapsedMs };
}

function expectStoreError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error instanceof RaceStoreError).toBe(true);
    expect((error as RaceStoreError).code).toBe(code);
    return;
  }
  throw new Error(`expected RaceStoreError(${code}) to be thrown`);
}

function newIdFactory(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `attempt-${counter}`;
  };
}

async function createStore(
  storage = createMemoryStorage(),
  idFactory: () => string = newIdFactory(),
): Promise<RaceStoreHandle & { storage: ReturnType<typeof createMemoryStorage> }> {
  const handle = createRaceStore({
    storage,
    now: () => T0,
    idFactory,
  });
  await handle.ready;
  return { ...handle, storage };
}

function joinRun(handle: RaceStoreHandle, n = 3): void {
  const store = handle.store;
  store.getState().ensureDeviceId();
  store.getState().applyJoinResult({
    event: { eventId: 1, name: 'Campus Sprint', controlCount: n },
    run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n },
    joinRequestId: 'join-req-1',
  });
}

function capture(handle: RaceStoreHandle, seq: number, elapsedMs: number): void {
  const store = handle.store;
  const pending = store.getState().reserveCapture(seq, clock(elapsedMs));
  store.getState().completeCapture({
    attemptId: pending.attemptId,
    photoFile: `photos/${pending.attemptId}.jpg`,
    mimeType: 'image/jpeg',
    gps: null,
    snapshot: clock(elapsedMs + 200),
  });
}

describe('raceStore capture lifecycle', () => {
  it('persists pendingCapture before the photo and only unlocks the next point after commit', async () => {
    const handle = await createStore();
    joinRun(handle, 3);
    handle.store.getState().startRun(clock(0));

    expectStoreError(() => handle.store.getState().navigate(2), 'SEQ_LOCKED');

    const pending = handle.store.getState().reserveCapture(1, clock(100));
    expect(pending.seq).toBe(1);
    expect(pending.attemptSeq).toBe(1);
    expect(handle.store.getState().view).toBe('confirm');
    expect(handle.store.getState().currentSeq).toBe(1);
    expect(handle.store.getState().unlockedThrough).toBe(1);

    await handle.flush();
    const persisted = handle.storage.dump();
    expect(Object.values(persisted).join('')).toContain(pending.attemptId);

    const attempt = handle.store.getState().completeCapture({
      attemptId: pending.attemptId,
      photoFile: 'photos/attempt-1.jpg',
      mimeType: 'image/jpeg',
      gps: { lng: 116.4, lat: 39.9, accuracy: 8.5, fixAgeMs: 1500, provider: 'gps' },
      snapshot: clock(5000),
    });

    expect(attempt.uploadState).toBe('pending');
    expect(attempt.gps?.provider).toBe('gps');
    const state = handle.store.getState();
    expect(state.pendingCapture).toBeNull();
    expect(state.attempts).toHaveLength(1);
    expect(state.unlockedThrough).toBe(2);
    expect(state.currentSeq).toBe(2);
    expect(state.view).toBe('race');
  });

  it('rejects captures before start and outside the unlocked frontier', async () => {
    const handle = await createStore();
    joinRun(handle, 3);

    expectStoreError(() => handle.store.getState().reserveCapture(1, clock(0)), 'RUN_NOT_STARTED');
    handle.store.getState().startRun(clock(0));
    expectStoreError(
      () => handle.store.getState().reserveCapture(3, clock(10)),
      'SEQ_LOCKED',
    );
    expectStoreError(
      () => handle.store.getState().reserveCapture(4, clock(10)),
      'SEQ_OUT_OF_RANGE',
    );
  });

  it('appends re-shoots instead of replacing the earlier attempt and advances to the next point', async () => {
    const handle = await createStore();
    joinRun(handle, 3);
    handle.store.getState().startRun(clock(0));
    capture(handle, 1, 1_000);
    capture(handle, 2, 2_000);
    capture(handle, 3, 3_000);

    const originalFirst = latestAttempt(handle.store.getState(), 1);
    expect(originalFirst).not.toBeNull();

    handle.store.getState().navigate(1);
    capture(handle, 1, 9_000);

    const state = handle.store.getState();
    expect(attemptsForSeq(state, 1)).toHaveLength(2);
    const latest = latestAttempt(state, 1);
    expect(latest?.attemptSeq).toBe(4);
    expect(latest?.id).not.toBe(originalFirst?.id);
    expect(state.currentSeq).toBe(2);
    expect(state.unlockedThrough).toBe(3);
  });

  it('keeps attempt_seq monotonic even when a capture is discarded', async () => {
    const handle = await createStore();
    joinRun(handle, 3);
    handle.store.getState().startRun(clock(0));

    const discarded = handle.store.getState().reserveCapture(1, clock(100));
    handle.store.getState().discardPendingCapture(discarded.attemptId, 'cancelled');
    expect(handle.store.getState().pendingCapture).toBeNull();
    expect(handle.store.getState().attempts).toHaveLength(0);

    const pending = handle.store.getState().reserveCapture(1, clock(200));
    expect(pending.attemptSeq).toBe(2);
    expect(handle.store.getState().nextAttemptSeq).toBe(3);
  });
});

describe('raceStore navigation and finish rules', () => {
  it('gates navigation to unlocked points and blocks it while a camera capture is pending', async () => {
    const handle = await createStore();
    joinRun(handle, 3);
    handle.store.getState().startRun(clock(0));
    capture(handle, 1, 1_000);

    handle.store.getState().navigate(2);
    expect(handle.store.getState().currentSeq).toBe(2);
    expectStoreError(() => handle.store.getState().navigate(3), 'SEQ_LOCKED');

    handle.store.getState().reserveCapture(2, clock(2_000));
    expectStoreError(() => handle.store.getState().navigate(1), 'PENDING_CAPTURE_ACTIVE');
  });

  it('requires every control before FINISHED but allows abandoning at any time', async () => {
    const handle = await createStore();
    joinRun(handle, 3);
    handle.store.getState().startRun(clock(0));
    capture(handle, 1, 1_000);

    expect(canFinishRun(handle.store.getState())).toBe(false);
    expectStoreError(
      () => handle.store.getState().markFinished('FINISHED', clock(2_000)),
      'FINISHED_REQUIRES_ALL_CONTROLS',
    );

    capture(handle, 2, 3_000);
    capture(handle, 3, 4_000);
    expect(canFinishRun(handle.store.getState())).toBe(true);

    handle.store.getState().markFinished('FINISHED', clock(5_000));
    const finished = handle.store.getState();
    expect(finished.localStopped).toBe(true);
    expect(finished.finishType).toBe('FINISHED');
    expect(finished.view).toBe('upload');
    expect(finished.expectedAttemptIds).toHaveLength(3);
    expect(canFinishRun(finished)).toBe(false);
  });

  it('freezes every attempt id (including re-shoots) into the finish manifest', async () => {
    const handle = await createStore();
    joinRun(handle, 2);
    handle.store.getState().startRun(clock(0));
    capture(handle, 1, 1_000);
    capture(handle, 2, 2_000);
    capture(handle, 1, 3_000);

    handle.store.getState().markFinished('FINISHED', clock(4_000));
    const ids = handle.store.getState().expectedAttemptIds ?? [];
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(handle.store.getState().attempts.map((attempt) => attempt.id)).toEqual(ids);
  });

  it('allows an empty ABANDONED receipt and blocks further progress', async () => {
    const handle = await createStore();
    joinRun(handle, 3);
    handle.store.getState().startRun(clock(0));

    handle.store.getState().markFinished('ABANDONED', clock(1_000));
    const state = handle.store.getState();
    expect(state.localStopped).toBe(true);
    expect(state.expectedAttemptIds).toEqual([]);
    expectStoreError(
      () => handle.store.getState().reserveCapture(1, clock(2_000)),
      'ALREADY_FINISHED',
    );
  });

  it('keeps the run token and local attempts when the event is ended (410)', async () => {
    const handle = await createStore();
    joinRun(handle, 2);
    handle.store.getState().startRun(clock(0));
    capture(handle, 1, 1_000);
    handle.store.getState().markFinished('ABANDONED', clock(2_000));

    handle.store.getState().markEventEnded();
    const state = handle.store.getState();
    expect(state.upload.status).toBe('event_ended');
    expect(state.run?.runToken).toBe('run-token-1');
    expect(state.attempts).toHaveLength(1);
  });
});

describe('raceStore persistence', () => {
  it('rehydrates run, start snapshot, attempts and pendingCapture after a process restart', async () => {
    const storage = createMemoryStorage();
    const first = await createStore(storage);
    joinRun(first, 3);
    first.store.getState().startRun(clock(0));
    capture(first, 1, 1_000);
    const capturedPhotoFile = first.store.getState().attempts[0].photoFile;
    const pending = first.store.getState().reserveCapture(2, clock(2_000));
    await first.flush();

    const second = await createStore(storage);
    const state = second.store.getState();
    expect(state.run?.runToken).toBe('run-token-1');
    expect(state.startSnapshot?.bootId).toBe('boot-a');
    expect(state.attempts).toHaveLength(1);
    expect(state.attempts[0].photoFile).toBe(capturedPhotoFile);
    expect(state.pendingCapture?.attemptId).toBe(pending.attemptId);
    expect(state.nextAttemptSeq).toBe(3);
    expect(second.store.getState().deviceId).toBe(first.store.getState().deviceId);
  });

  it('normalizes an interrupted upload status back to idle on rehydration', async () => {
    const storage = createMemoryStorage();
    const first = await createStore(storage);
    joinRun(first, 2);
    first.store.getState().startRun(clock(0));
    first.store.getState().setUploadStatus({ status: 'running', failures: 3 });
    await first.flush();

    const second = await createStore(storage);
    expect(second.store.getState().upload.status).toBe('idle');
    expect(second.store.getState().upload.failures).toBe(0);
  });

  it('only uploads attempts frozen in the finish manifest and honors receipt.missing', async () => {
    const handle = await createStore();
    joinRun(handle, 2);
    handle.store.getState().startRun(clock(0));
    capture(handle, 1, 1_000);
    capture(handle, 2, 2_000);
    const [firstId, secondId] = handle.store.getState().attempts.map((a) => a.id);

    expect(pendingUploadAttempts(handle.store.getState())).toEqual([]);

    handle.store.getState().markFinished('FINISHED', clock(3_000));
    expect(pendingUploadAttempts(handle.store.getState())).toHaveLength(2);

    // Even if local state marked secondId uploaded, server receipt.missing stays authoritative.
    handle.store.getState().markAttemptUploaded(secondId, T0);
    handle.store.getState().applyReceipt({
      finishReceivedAt: T0 + 100,
      uploadState: 'FINISHING',
      missing: [secondId],
      receivedAtDevice: T0 + 100,
    });
    expect(pendingUploadAttempts(handle.store.getState()).map((a) => a.id)).toEqual([secondId]);
    expect(firstId).not.toBe(secondId);
  });

  it('rejects ready and records hydration error when storage read or JSON parse fails', async () => {
    const failingStorage = createMemoryStorage();
    failingStorage.failNextGet(new Error('preferences read failed'));
    const failedHandle = createRaceStore({ storage: failingStorage, now: () => T0 });
    await expect(failedHandle.ready).rejects.toThrow('preferences read failed');
    expect(failedHandle.getHydrationError()).toBeInstanceOf(Error);

    const corruptStorage = createMemoryStorage({
      'orienteering.race.state': '{not-valid-json',
    });
    const corruptHandle = createRaceStore({ storage: corruptStorage, now: () => T0 });
    await expect(corruptHandle.ready).rejects.toThrow();
    expect(corruptHandle.getHydrationError()).not.toBeNull();
  });

  it('re-arms auth_failed uploads when applyJoinResult rotates the run token', async () => {
    const handle = await createStore();
    joinRun(handle, 2);
    handle.store.getState().setUploadStatus({ status: 'auth_failed', lastError: '401' });

    handle.store.getState().applyJoinResult({
      event: { eventId: 1, name: 'Campus Sprint', controlCount: 2 },
      run: { runId: 42, runToken: 'run-token-rotated', playerName: 'Li Lei', bib: '007', n: 2 },
      joinRequestId: 'join-req-2',
    });

    expect(handle.store.getState().run?.runToken).toBe('run-token-rotated');
    expect(handle.store.getState().upload.status).toBe('idle');
    expect(handle.store.getState().upload.lastError).toBeNull();
  });

  it('converges invalid enums and orphaned confirm/stopped states during normalization', () => {
    const normalized = normalizeRaceData(
      {
        run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n: 3 },
        view: 'confirm',
        pendingCapture: null,
        localStopped: true,
        finishType: 'BOGUS',
        finishSnapshot: null,
        unlockedThrough: 99,
        currentSeq: 99,
        upload: { status: 'BOGUS_STATUS', failures: 4 },
      },
      T0,
    );

    expect(normalized.localStopped).toBe(false);
    expect(normalized.finishType).toBeNull();
    expect(normalized.view).toBe('race');
    expect(normalized.unlockedThrough).toBe(3);
    expect(normalized.currentSeq).toBe(3);
    expect(normalized.upload.status).toBe('idle');
    expect(normalized.upload.failures).toBe(0);

    const noRun = normalizeRaceData({ run: { runId: 0 }, view: 'upload', localStopped: true }, T0);
    expect(noRun.run).toBeNull();
    expect(noRun.view).toBe('join');
    expect(noRun.localStopped).toBe(false);
  });

  it('resetAll clears the run but keeps the install device id', async () => {
    const handle = await createStore();
    joinRun(handle, 2);
    const deviceId = handle.store.getState().deviceId;

    handle.store.getState().resetAll();
    const state = handle.store.getState();
    expect(state.run).toBeNull();
    expect(state.attempts).toHaveLength(0);
    expect(state.deviceId).toBe(deviceId);
  });
});


describe('RETAKE_V2 progress recovery', () => {
  it('restores the original frontier after retake confirmation across cold start', async () => {
    const h = await createStore();
    joinRun(h, 5);
    h.store.setState({ event: { ...h.store.getState().event!, ruleVersion: 'RETAKE_V2' } });
    h.store.getState().startRun(clock(0));
    expectStoreError(() => h.store.getState().reserveCapture(3, clock(100)), 'SEQ_LOCKED');
    for (let seq = 1; seq <= 4; seq++) capture(h, seq, seq * 1000);
    const original = [...h.store.getState().attempts];
    h.store.getState().navigate(3);
    const p = h.store.getState().reserveCapture(3, clock(6000));
    h.store.getState().stagePendingPhoto({ attemptId: p.attemptId, photoFile: 'retake.jpg' });
    await h.flush();
    const restored = await createStore(h.storage);
    expect(restored.store.getState().view).toBe('confirm');
    expect(restored.store.getState().retakeReturnSeq).toBe(5);
    restored.store.getState().completeCapture({ attemptId: p.attemptId, gps: null, snapshot: clock(7000) });
    expect(restored.store.getState().currentSeq).toBe(5);
    expect(restored.store.getState().unlockedThrough).toBe(5);
    expect(restored.store.getState().attempts.slice(0, 4)).toEqual(original);
    expect(restored.store.getState().startSnapshot).toEqual(clock(0));
    capture(restored, 5, 8000);
    restored.store.getState().markFinished('FINISHED', clock(9000));
    expectStoreError(() => restored.store.getState().reserveCapture(3, clock(10000)), 'ALREADY_FINISHED');
    expectStoreError(() => restored.store.getState().navigate(3), 'ALREADY_FINISHED');
  });

  it('returns to the pre-retake current point and preserves cancellation recovery', async () => {
    const h = await createStore();
    joinRun(h, 5);
    h.store.setState({ event: { ...h.store.getState().event!, ruleVersion: 'RETAKE_V2' } });
    h.store.getState().startRun(clock(0));
    for (let seq = 1; seq <= 4; seq++) capture(h, seq, seq * 1000);
    h.store.getState().navigate(3);
    h.store.getState().navigate(5);
    h.store.getState().navigate(4);
    h.store.getState().navigate(2);
    const p = h.store.getState().reserveCapture(2, clock(6000));
    h.store.getState().discardPendingCapture(p.attemptId);
    capture(h, 2, 7000);
    expect(h.store.getState().currentSeq).toBe(5);
  });

  it('old persisted events keep legacy navigation without a rule marker', async () => {
    const h = await createStore();
    joinRun(h, 5);
    h.store.getState().startRun(clock(0));
    for (let seq = 1; seq <= 4; seq++) capture(h, seq, seq * 1000);
    h.store.getState().navigate(3);
    capture(h, 3, 6000);
    expect(h.store.getState().currentSeq).toBe(4);
    const data = normalizeRaceData({ ...h.store.getState(), retakeReturnSeq: undefined });
    expect(data.retakeReturnSeq).toBeNull();
    expect(data.attempts).toHaveLength(5);
  });
});
