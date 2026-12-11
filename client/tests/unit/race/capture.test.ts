import { describe, expect, it } from 'vitest';
import { captureAttempt, completeRecoveredCapture } from '../../../src/mobile/race/capture';
import { createMemoryStorage } from '../../../src/mobile/race/persistence';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number, bootId = 'boot-a'): ClockSnapshot {
  return { bootId, elapsedMs, wallClockMs: T0 + elapsedMs };
}

async function startedRun(): Promise<RaceStoreHandle> {
  const handle = createRaceStore({
    storage: createMemoryStorage(),
    now: () => T0,
    idFactory: () => 'attempt-1',
  });
  await handle.ready;
  handle.store.getState().ensureDeviceId();
  handle.store.getState().applyJoinResult({
    event: { eventId: 1, name: 'Campus Sprint', controlCount: 2 },
    run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n: 2 },
    joinRequestId: 'join-req-1',
  });
  handle.store.getState().startRun(clock(0));
  return handle;
}

describe('captureAttempt', () => {
  it('persists pendingCapture, then commits the attempt with the confirmation clock', async () => {
    const handle = await startedRun();
    const clocks = [clock(1_000), clock(1_600)];
    let clockIndex = 0;
    let flushes = 0;

    const attempt = await captureAttempt(1, {
      store: handle.store,
      readClock: async () => clocks[clockIndex++],
      capturePhoto: async (attemptId) => ({
        photoFile: `photos/${attemptId}.jpg`,
        mimeType: 'image/jpeg',
      }),
      readGps: async () => null,
      flush: async () => {
        flushes += 1;
        await handle.flush();
      },
    });

    expect(attempt.id).toBe('attempt-1');
    expect(attempt.capturedElapsedMs).toBe(1_600);
    expect(attempt.photoFile).toBe('photos/attempt-1.jpg');
    expect(flushes).toBe(2);
    const state = handle.store.getState();
    expect(state.pendingCapture).toBeNull();
    expect(state.unlockedThrough).toBe(2);
    expect(state.attempts).toHaveLength(1);
  });

  it('discards the pending capture and keeps the runner on the point when the camera fails', async () => {
    const handle = await startedRun();

    await expect(
      captureAttempt(1, {
        store: handle.store,
        readClock: async () => clock(1_000),
        capturePhoto: async () => {
          throw new Error('CAMERA_PERMISSION_DENIED');
        },
        readGps: async () => null,
        flush: handle.flush,
      }),
    ).rejects.toThrow('CAMERA_PERMISSION_DENIED');

    const state = handle.store.getState();
    expect(state.pendingCapture).toBeNull();
    expect(state.attempts).toHaveLength(0);
    expect(state.unlockedThrough).toBe(1);
    expect(state.nextAttemptSeq).toBe(2);
  });
});

describe('completeRecoveredCapture', () => {
  it('completes the attempt restored by appRestoredResult', async () => {
    const handle = await startedRun();
    const pending = handle.store.getState().reserveCapture(1, clock(1_000));
    await handle.flush();

    const attempt = await completeRecoveredCapture({
      store: handle.store,
      pending,
      photo: { photoFile: `photos/${pending.attemptId}.jpeg`, mimeType: 'image/jpeg' },
      readClock: async () => clock(1_800),
      readGps: async () => null,
      flush: handle.flush,
    });

    expect(attempt.photoFile).toBe('photos/attempt-1.jpeg');
    expect(attempt.capturedElapsedMs).toBe(1_800);
    expect(handle.store.getState().pendingCapture).toBeNull();
    expect(handle.store.getState().attempts).toHaveLength(1);
  });

  it('refuses a recovered photo that no longer matches the pending capture', async () => {
    const handle = await startedRun();
    const pending = handle.store.getState().reserveCapture(1, clock(1_000));

    await expect(
      completeRecoveredCapture({
        store: handle.store,
        pending: { ...pending, attemptId: 'stale-attempt' },
        photo: { photoFile: 'photos/stale.jpg', mimeType: 'image/jpeg' },
        readClock: async () => clock(1_800),
        readGps: async () => null,
        flush: handle.flush,
      }),
    ).rejects.toThrow('NO_MATCHING_PENDING_CAPTURE');
    expect(handle.store.getState().attempts).toHaveLength(0);
  });
});
