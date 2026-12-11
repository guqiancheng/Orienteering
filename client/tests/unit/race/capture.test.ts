import { describe, expect, it, vi } from 'vitest';
import type { AppRestoredResult } from '@capacitor/app';

const appMock = vi.hoisted(() => {
  const listeners: ((event: AppRestoredResult) => void)[] = [];
  return {
    listeners,
    addListener: vi.fn(async (_eventName: string, cb: (event: AppRestoredResult) => void) => {
      listeners.push(cb);
      return { remove: vi.fn(async () => undefined) };
    }),
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: appMock.addListener,
  },
}));

import * as cameraModule from '../../../src/mobile/native/camera';
import {
  beginCapture,
  cancelPendingCapture,
  confirmPendingCapture,
  installRaceCameraRecovery,
  reconcileDanglingPendingCapture,
  stageRecoveredCapture,
} from '../../../src/mobile/race/capture';
import { createMemoryStorage } from '../../../src/mobile/race/persistence';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number, bootId = 'boot-a'): ClockSnapshot {
  return { bootId, elapsedMs, wallClockMs: T0 + elapsedMs };
}

async function startedRun(): Promise<
  RaceStoreHandle & { storage: ReturnType<typeof createMemoryStorage> }
> {
  const storage = createMemoryStorage();
  let counter = 0;
  const handle = createRaceStore({
    storage,
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  handle.store.getState().ensureDeviceId();
  handle.store.getState().applyJoinResult({
    event: { eventId: 1, name: 'Campus Sprint', controlCount: 2 },
    run: { runId: 42, runToken: 'run-token-1', playerName: 'Li Lei', bib: '007', n: 2 },
    joinRequestId: 'join-req-1',
  });
  handle.store.getState().startRun(clock(0));
  await handle.flush();
  return { ...handle, storage };
}

describe('two-phase capture flow', () => {
  it('stages the photo into confirm view first, then reads GPS and unlocks only after confirm flush succeeds', async () => {
    const handle = await startedRun();
    let gpsReads = 0;

    const staged = await beginCapture(1, {
      store: handle.store,
      readClock: async () => clock(1_000),
      capturePhoto: async (attemptId) => ({
        photoFile: `photos/${attemptId}.jpg`,
        mimeType: 'image/jpeg',
      }),
      flush: handle.flush,
    });

    expect(staged.attemptId).toBe('attempt-2');
    expect(staged.photoFile).toBe('photos/attempt-2.jpg');
    expect(gpsReads).toBe(0);
    expect(handle.store.getState().view).toBe('confirm');
    expect(handle.store.getState().unlockedThrough).toBe(1);
    expect(handle.store.getState().attempts).toHaveLength(0);

    const attempt = await confirmPendingCapture({
      store: handle.store,
      readClock: async () => clock(1_600),
      readGps: async () => {
        gpsReads += 1;
        return { lng: 116.4, lat: 39.9, accuracy: 6, fixAgeMs: 400, provider: 'gps' };
      },
      flush: handle.flush,
    });

    expect(gpsReads).toBe(1);
    expect(attempt.capturedElapsedMs).toBe(1_600);
    expect(attempt.gps?.provider).toBe('gps');
    const state = handle.store.getState();
    expect(state.pendingCapture).toBeNull();
    expect(state.unlockedThrough).toBe(2);
    expect(state.currentSeq).toBe(2);
    expect(state.view).toBe('race');
    expect(state.attempts).toHaveLength(1);
  });

  it('keeps pendingCapture and does not unlock when confirmation flush fails (disk full)', async () => {
    const handle = await startedRun();
    await beginCapture(1, {
      store: handle.store,
      readClock: async () => clock(1_000),
      capturePhoto: async (attemptId) => ({
        photoFile: `photos/${attemptId}.jpg`,
        mimeType: 'image/jpeg',
      }),
      flush: handle.flush,
    });

    handle.storage.failNextSet(new Error('ENOSPC'));
    await expect(
      confirmPendingCapture({
        store: handle.store,
        readClock: async () => clock(1_600),
        readGps: async () => null,
        flush: handle.flush,
      }),
    ).rejects.toThrow('ENOSPC');

    const state = handle.store.getState();
    expect(state.pendingCapture?.photoFile).toBe('photos/attempt-2.jpg');
    expect(state.view).toBe('confirm');
    expect(state.unlockedThrough).toBe(1);
    expect(state.attempts).toHaveLength(0);
  });

  it('discards the staged photo and stays on the point when the runner cancels or camera fails', async () => {
    const handle = await startedRun();
    const deleted: string[] = [];

    await beginCapture(1, {
      store: handle.store,
      readClock: async () => clock(1_000),
      capturePhoto: async (attemptId) => ({
        photoFile: `photos/${attemptId}.jpg`,
        mimeType: 'image/jpeg',
      }),
      flush: handle.flush,
    });

    await cancelPendingCapture({
      store: handle.store,
      flush: handle.flush,
      deletePhoto: async (path) => {
        deleted.push(path);
      },
      reason: 'retake',
    });

    expect(deleted).toEqual(['photos/attempt-2.jpg']);
    expect(handle.store.getState().pendingCapture).toBeNull();
    expect(handle.store.getState().view).toBe('race');
    expect(handle.store.getState().unlockedThrough).toBe(1);
    expect(handle.store.getState().nextAttemptSeq).toBe(2);

    await expect(
      beginCapture(1, {
        store: handle.store,
        readClock: async () => clock(1_200),
        capturePhoto: async () => {
          throw new Error('CAMERA_PERMISSION_DENIED');
        },
        flush: handle.flush,
      }),
    ).rejects.toThrow('CAMERA_PERMISSION_DENIED');

    expect(handle.store.getState().pendingCapture).toBeNull();
    expect(handle.store.getState().view).toBe('race');
    expect(handle.store.getState().unlockedThrough).toBe(1);
    expect(handle.store.getState().nextAttemptSeq).toBe(3);
  });

  it('rolls back pendingCapture if pre-camera flush fails', async () => {
    const handle = await startedRun();
    let cameraCalled = false;
    handle.storage.failNextSet(new Error('ENOSPC'));

    await expect(
      beginCapture(1, {
        store: handle.store,
        readClock: async () => clock(1_000),
        capturePhoto: async () => {
          cameraCalled = true;
          return { photoFile: 'photos/x.jpg', mimeType: 'image/jpeg' };
        },
        flush: handle.flush,
      }),
    ).rejects.toThrow('ENOSPC');

    expect(cameraCalled).toBe(false);
    expect(handle.store.getState().pendingCapture).toBeNull();
    expect(handle.store.getState().view).toBe('race');
  });
});

describe('stageRecoveredCapture', () => {
  it('restores the photo to the confirmation page without auto-unlocking until confirmed', async () => {
    const handle = await startedRun();
    const pending = handle.store.getState().reserveCapture(1, clock(1_000));
    await handle.flush();

    const staged = await stageRecoveredCapture({
      store: handle.store,
      pending,
      photo: { photoFile: `photos/${pending.attemptId}.jpeg`, mimeType: 'image/jpeg' },
      flush: handle.flush,
    });

    expect(staged.photoFile).toBe('photos/attempt-2.jpeg');
    expect(handle.store.getState().view).toBe('confirm');
    expect(handle.store.getState().unlockedThrough).toBe(1);
    expect(handle.store.getState().attempts).toHaveLength(0);

    const attempt = await confirmPendingCapture({
      store: handle.store,
      readClock: async () => clock(1_800),
      readGps: async () => null,
      flush: handle.flush,
    });

    expect(attempt.photoFile).toBe('photos/attempt-2.jpeg');
    expect(attempt.capturedElapsedMs).toBe(1_800);
    expect(handle.store.getState().pendingCapture).toBeNull();
    expect(handle.store.getState().unlockedThrough).toBe(2);
    expect(handle.store.getState().attempts).toHaveLength(1);
  });

  it('refuses a recovered photo that no longer matches the pending capture', async () => {
    const handle = await startedRun();
    const pending = handle.store.getState().reserveCapture(1, clock(1_000));

    await expect(
      stageRecoveredCapture({
        store: handle.store,
        pending: { ...pending, attemptId: 'stale-attempt' },
        photo: { photoFile: 'photos/stale.jpg', mimeType: 'image/jpeg' },
        flush: handle.flush,
      }),
    ).rejects.toThrow('NO_MATCHING_PENDING_CAPTURE');
    expect(handle.store.getState().attempts).toHaveLength(0);
  });
});

describe('reconcileDanglingPendingCapture', () => {
  it('clears a photo-less pendingCapture on startup while preserving one that already has a staged photo', async () => {
    const handle = await startedRun();
    handle.store.getState().reserveCapture(1, clock(1_000));
    await handle.flush();

    const cleared = await reconcileDanglingPendingCapture({
      store: handle.store,
      ready: handle.ready,
      flush: handle.flush,
      initialRecoverySettled: Promise.resolve(),
    });
    expect(cleared).toEqual({ cleared: true, discardedAttemptId: 'attempt-2', seq: 1 });
    expect(handle.store.getState().pendingCapture).toBeNull();
    expect(handle.store.getState().view).toBe('race');

    await beginCapture(1, {
      store: handle.store,
      readClock: async () => clock(1_500),
      capturePhoto: async (attemptId) => ({
        photoFile: `photos/${attemptId}.jpg`,
        mimeType: 'image/jpeg',
      }),
      flush: handle.flush,
    });

    const kept = await reconcileDanglingPendingCapture({
      store: handle.store,
      ready: handle.ready,
      flush: handle.flush,
      initialRecoverySettled: Promise.resolve(),
    });
    expect(kept).toEqual({ cleared: false, discardedAttemptId: null, seq: null });
    expect(handle.store.getState().view).toBe('confirm');
    expect(handle.store.getState().pendingCapture?.photoFile).toBe('photos/attempt-3.jpg');
  });

  it('serializes self-healing behind an in-flight appRestoredResult so real photos are never dropped', async () => {
    appMock.listeners.length = 0;
    const first = await startedRun();
    first.store.getState().reserveCapture(1, clock(1_000));
    await first.flush();

    const restarted = createRaceStore({
      storage: first.storage,
      now: () => T0,
      idFactory: () => 'unused',
    });

    let markPersistStarted!: () => void;
    const persistStarted = new Promise<void>((resolve) => {
      markPersistStarted = resolve;
    });
    let releasePersist!: (photo: cameraModule.CapturedCheckpointPhoto) => void;
    const persistSpy = vi
      .spyOn(cameraModule, 'persistCheckpointPhoto')
      .mockImplementation(() => {
        markPersistStarted();
        return new Promise<cameraModule.CapturedCheckpointPhoto>((resolve) => {
          releasePersist = resolve;
        });
      });

    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });

      // Capacitor replays appRestoredResult and starts copying the photo asynchronously.
      for (const listener of appMock.listeners) {
        listener({
          pluginId: 'Camera',
          methodName: 'getPhoto',
          success: true,
          data: { path: 'file:///cache/cap.jpg', format: 'jpeg' },
        } as AppRestoredResult);
      }

      // Wait until photo persistence is actively in-flight, then trigger self-heal.
      await persistStarted;
      const reconcilePromise = recovery.reconcileDangling();
      await Promise.resolve();
      expect(restarted.store.getState().pendingCapture?.attemptId).toBe('attempt-2');

      // Release the async photo persistence after ready has already resolved.
      releasePersist({
        photoFile: 'photos/attempt-2.jpg',
        uri: 'file:///data/photos/attempt-2.jpg',
        webPath: 'http://localhost/_capacitor_file_/data/photos/attempt-2.jpg',
        mimeType: 'image/jpeg',
      });

      const reconcileResult = await reconcilePromise;
      await recovery();

      expect(reconcileResult).toEqual({ cleared: false, discardedAttemptId: null, seq: null });
      expect(restarted.store.getState().view).toBe('confirm');
      expect(restarted.store.getState().pendingCapture?.attemptId).toBe('attempt-2');
      expect(restarted.store.getState().pendingCapture?.photoFile).toBe('photos/attempt-2.jpg');
      expect(restarted.store.getState().unlockedThrough).toBe(1);
    } finally {
      persistSpy.mockRestore();
    }
  });
});
