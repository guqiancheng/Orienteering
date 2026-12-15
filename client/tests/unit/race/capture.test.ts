import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppRestoredResult } from '@capacitor/app';

const appMock = vi.hoisted(() => {
  const listeners: ((event: AppRestoredResult) => void)[] = [];
  // Events fired natively before any listener exists; Capacitor retains them
  // and replays after addListener is processed, delivered as a later macrotask.
  const retained: AppRestoredResult[] = [];
  return {
    listeners,
    retained,
    addListener: vi.fn(async (_eventName: string, cb: (event: AppRestoredResult) => void) => {
      listeners.push(cb);
      const replay = retained.splice(0);
      if (replay.length > 0) {
        setTimeout(() => replay.forEach((event) => cb(event)), 0);
      }
      return { remove: vi.fn(async () => undefined) };
    }),
    getState: vi.fn(
      () => new Promise<{ isActive: boolean }>((resolve) => setTimeout(() => resolve({ isActive: true }), 0)),
    ),
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: appMock.addListener,
    getState: appMock.getState,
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

describe('cold-start restore ordering (G302 regression)', () => {
  beforeEach(() => {
    appMock.listeners.length = 0;
    appMock.retained.length = 0;
  });

  async function restartedWithDanglingPending(): Promise<RaceStoreHandle> {
    const first = await startedRun();
    first.store.getState().reserveCapture(1, clock(1_000));
    await first.flush();
    let counter = 0;
    const restarted = createRaceStore({
      storage: first.storage,
      now: () => T0,
      idFactory: () => `attempt-r${(counter += 1)}`,
    });
    await restarted.ready;
    return restarted;
  }

  function retainCameraEvent(overrides: Partial<AppRestoredResult> = {}): void {
    appMock.retained.push({
      pluginId: 'Camera',
      methodName: 'getPhoto',
      success: true,
      data: { path: 'file:///cache/cap.jpg', format: 'jpeg' },
      ...overrides,
    } as AppRestoredResult);
  }

  function mockPersistedPhoto() {
    return vi.spyOn(cameraModule, 'persistCheckpointPhoto').mockResolvedValue({
      photoFile: 'photos/attempt-2.jpg',
      uri: 'file:///data/photos/attempt-2.jpg',
      webPath: 'http://localhost/_capacitor_file_/data/photos/attempt-2.jpg',
      mimeType: 'image/jpeg',
    });
  }

  const retakeDeps = (handle: RaceStoreHandle) => ({
    store: handle.store,
    readClock: async () => clock(1_500),
    capturePhoto: async (attemptId: string) => ({
      photoFile: `photos/${attemptId}.jpg`,
      mimeType: 'image/jpeg',
    }),
    flush: handle.flush,
  });

  it('recovers a retained photo before reconcileDangling can clear the pending capture', async () => {
    const restarted = await restartedWithDanglingPending();
    retainCameraEvent();
    const persistSpy = mockPersistedPhoto();
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      const reconciled = await recovery.reconcileDangling();
      await recovery.whenSettled();

      expect(reconciled).toEqual({ cleared: false, discardedAttemptId: null, seq: null });
      expect(persistSpy).toHaveBeenCalledTimes(1);
      const state = restarted.store.getState();
      expect(state.pendingCapture?.attemptId).toBe('attempt-2');
      expect(state.pendingCapture?.photoFile).toBe('photos/attempt-2.jpg');
      expect(state.view).toBe('confirm');
      expect(state.attempts).toHaveLength(0);
      expect(state.unlockedThrough).toBe(1);

      const attempt = await confirmPendingCapture({
        store: restarted.store,
        readClock: async () => clock(1_800),
        readGps: async () => null,
        flush: restarted.flush,
      });
      expect(attempt.photoFile).toBe('photos/attempt-2.jpg');
      expect(restarted.store.getState().unlockedThrough).toBe(2);
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  it('discards a cancelled restore and keeps the point available for a new capture', async () => {
    const restarted = await restartedWithDanglingPending();
    retainCameraEvent({ success: false, data: null, error: { message: 'User cancelled' } });
    const persistSpy = vi.spyOn(cameraModule, 'persistCheckpointPhoto');
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      await recovery.reconcileDangling();
      await recovery.whenSettled();

      expect(persistSpy).not.toHaveBeenCalled();
      expect(restarted.store.getState().pendingCapture).toBeNull();
      expect(restarted.store.getState().view).toBe('race');

      const staged = await beginCapture(1, retakeDeps(restarted));
      expect(staged.attemptId).toBe('attempt-r1');
      expect(restarted.store.getState().view).toBe('confirm');
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  it('processes duplicate retained replays once without re-persisting the photo', async () => {
    const restarted = await restartedWithDanglingPending();
    retainCameraEvent();
    retainCameraEvent();
    const persistSpy = mockPersistedPhoto();
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      await recovery.reconcileDangling();
      await recovery.whenSettled();

      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(restarted.store.getState().pendingCapture?.photoFile).toBe('photos/attempt-2.jpg');
      expect(restarted.store.getState().view).toBe('confirm');
      expect(restarted.store.getState().attempts).toHaveLength(0);
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  it('ignores a late restore after reconcile cleared the dangling capture and does not block new captures', async () => {
    const restarted = await restartedWithDanglingPending();
    const persistSpy = vi.spyOn(cameraModule, 'persistCheckpointPhoto');
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      const reconciled = await recovery.reconcileDangling();
      expect(reconciled).toEqual({ cleared: true, discardedAttemptId: 'attempt-2', seq: 1 });

      for (const listener of appMock.listeners) {
        listener({
          pluginId: 'Camera',
          methodName: 'getPhoto',
          success: true,
          data: { path: 'file:///cache/late.jpg', format: 'jpeg' },
        } as AppRestoredResult);
      }
      await recovery.whenSettled();

      expect(persistSpy).not.toHaveBeenCalled();
      expect(restarted.store.getState().pendingCapture).toBeNull();
      expect(restarted.store.getState().view).toBe('race');

      const staged = await beginCapture(1, retakeDeps(restarted));
      expect(staged.photoFile).toBe('photos/attempt-r1.jpg');
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  it('discards the pending capture when the restored photo cannot be persisted and allows a retake', async () => {
    const restarted = await restartedWithDanglingPending();
    retainCameraEvent();
    const persistSpy = vi
      .spyOn(cameraModule, 'persistCheckpointPhoto')
      .mockRejectedValue(new Error('ENOSPC'));
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      const reconciled = await recovery.reconcileDangling();
      await recovery.whenSettled();

      expect(reconciled).toEqual({ cleared: false, discardedAttemptId: null, seq: null });
      expect(restarted.store.getState().pendingCapture).toBeNull();
      expect(restarted.store.getState().view).toBe('race');

      const staged = await beginCapture(1, retakeDeps(restarted));
      expect(staged.attemptId).toBe('attempt-r1');
      expect(restarted.store.getState().view).toBe('confirm');
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  async function freshCaptureInFlight(handle: RaceStoreHandle) {
    let releaseCamera!: (photo: { photoFile: string; mimeType: string }) => void;
    const cameraResult = new Promise<{ photoFile: string; mimeType: string }>((resolve) => {
      releaseCamera = resolve;
    });
    const capturing = beginCapture(1, {
      store: handle.store,
      readClock: async () => clock(1_500),
      capturePhoto: () => cameraResult,
      flush: handle.flush,
    });
    // beginCapture reserves only after the async clock read; wait for the camera await.
    await vi.waitFor(() => {
      if (!handle.store.getState().pendingCapture) {
        throw new Error('pending not reserved yet');
      }
    });
    const pending = handle.store.getState().pendingCapture;
    if (!pending) {
      throw new Error('expected a fresh pending capture');
    }
    return { capturing, pending, releaseCamera };
  }

  function fireRestoredEvent(overrides: Partial<AppRestoredResult> = {}): void {
    for (const listener of appMock.listeners) {
      listener({
        pluginId: 'Camera',
        methodName: 'getPhoto',
        success: true,
        data: { path: 'file:///cache/old.jpg', format: 'jpeg' },
        ...overrides,
      } as AppRestoredResult);
    }
  }

  it('does not bind a stale success restore to a new capture reserved after reconcile', async () => {
    const restarted = await restartedWithDanglingPending();
    const persistSpy = mockPersistedPhoto();
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      await recovery.reconcileDangling();
      const fresh = await freshCaptureInFlight(restarted);

      fireRestoredEvent();
      await recovery.whenSettled();

      expect(persistSpy).not.toHaveBeenCalled();
      expect(restarted.store.getState().pendingCapture?.attemptId).toBe(fresh.pending.attemptId);
      expect(restarted.store.getState().pendingCapture?.photoFile).toBeNull();

      fresh.releaseCamera({ photoFile: 'photos/new.jpg', mimeType: 'image/jpeg' });
      const staged = await fresh.capturing;
      expect(staged.photoFile).toBe('photos/new.jpg');
      expect(restarted.store.getState().view).toBe('confirm');
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  it('does not let a stale cancel restore discard a new capture reserved after reconcile', async () => {
    const restarted = await restartedWithDanglingPending();
    const recovery = await installRaceCameraRecovery({
      store: restarted.store,
      flush: restarted.flush,
      ready: restarted.ready,
    });
    await recovery.reconcileDangling();
    const fresh = await freshCaptureInFlight(restarted);

    fireRestoredEvent({ success: false, data: null, error: { message: 'User cancelled' } });
    await recovery.whenSettled();

    expect(restarted.store.getState().pendingCapture?.attemptId).toBe(fresh.pending.attemptId);
    expect(restarted.store.getState().view).toBe('confirm');

    fresh.releaseCamera({ photoFile: 'photos/new.jpg', mimeType: 'image/jpeg' });
    const staged = await fresh.capturing;
    expect(staged.photoFile).toBe('photos/new.jpg');
    await recovery();
  });

  it('ignores a duplicate restore after the original was confirmed and a new capture started', async () => {
    const restarted = await restartedWithDanglingPending();
    retainCameraEvent();
    const persistSpy = mockPersistedPhoto();
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      await recovery.reconcileDangling();
      await recovery.whenSettled();
      expect(persistSpy).toHaveBeenCalledTimes(1);

      await confirmPendingCapture({
        store: restarted.store,
        readClock: async () => clock(1_800),
        readGps: async () => null,
        flush: restarted.flush,
      });
      const fresh = await freshCaptureInFlight(restarted);

      fireRestoredEvent();
      await recovery.whenSettled();

      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(restarted.store.getState().pendingCapture?.attemptId).toBe(fresh.pending.attemptId);
      expect(restarted.store.getState().pendingCapture?.photoFile).toBeNull();

      fresh.releaseCamera({ photoFile: 'photos/new.jpg', mimeType: 'image/jpeg' });
      const staged = await fresh.capturing;
      expect(staged.photoFile).toBe('photos/new.jpg');
      expect(restarted.store.getState().attempts).toHaveLength(1);
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  it('ignores restored events when no pending capture existed at startup', async () => {
    const handle = await startedRun();
    const persistSpy = vi.spyOn(cameraModule, 'persistCheckpointPhoto');
    try {
      const recovery = await installRaceCameraRecovery({
        store: handle.store,
        flush: handle.flush,
        ready: handle.ready,
      });
      await recovery.reconcileDangling();

      fireRestoredEvent();
      await recovery.whenSettled();

      expect(persistSpy).not.toHaveBeenCalled();
      expect(handle.store.getState().pendingCapture).toBeNull();
      expect(handle.store.getState().view).toBe('race');

      const staged = await beginCapture(1, retakeDeps(handle));
      expect(staged.photoFile).toBe('photos/attempt-2.jpg');
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });

  it('closes the recovery window after the first terminal event even before reconcile', async () => {
    const restarted = await restartedWithDanglingPending();
    retainCameraEvent();
    const persistSpy = mockPersistedPhoto();
    try {
      const recovery = await installRaceCameraRecovery({
        store: restarted.store,
        flush: restarted.flush,
        ready: restarted.ready,
      });
      await recovery.whenSettled();
      expect(persistSpy).toHaveBeenCalledTimes(1);

      fireRestoredEvent();
      await recovery.whenSettled();
      expect(persistSpy).toHaveBeenCalledTimes(1);

      const reconciled = await recovery.reconcileDangling();
      expect(reconciled).toEqual({ cleared: false, discardedAttemptId: null, seq: null });
      expect(restarted.store.getState().pendingCapture?.photoFile).toBe('photos/attempt-2.jpg');
      await recovery();
    } finally {
      persistSpy.mockRestore();
    }
  });
});


it('recovers a V2 retake photo and original progress, allowing a missing GPS fix', async () => {
  const h = await startedRun();
  h.store.setState({ event: { ...h.store.getState().event!, ruleVersion: 'RETAKE_V2' } });
  const first = h.store.getState().reserveCapture(1, clock(100));
  h.store.getState().completeCapture({ attemptId: first.attemptId, photoFile: 'first.jpg', snapshot: clock(200) });
  h.store.getState().navigate(1);
  const pending = h.store.getState().reserveCapture(1, clock(300));
  await h.flush();
  const recovered = createRaceStore({ storage: h.storage });
  await recovered.ready;
  await stageRecoveredCapture({ store: recovered.store, pending,
    photo: { photoFile: 'recovered.jpg', mimeType: 'image/jpeg' }, flush: recovered.flush });
  await confirmPendingCapture({ store: recovered.store, readClock: async () => clock(500),
    readGps: async () => { throw new Error('location unavailable'); }, flush: recovered.flush });
  expect(recovered.store.getState().currentSeq).toBe(2);
  expect(recovered.store.getState().attempts).toHaveLength(2);
  expect(recovered.store.getState().attempts[1].gps).toBeNull();
  expect(recovered.store.getState().startSnapshot).toEqual(clock(0));
});
