import { describe, expect, it, vi } from 'vitest';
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

import {
  extractRestoredPhoto,
  handleAppRestoredResult,
  installCameraRecovery,
  isCameraRestoreEvent,
  type CameraRestoreEvent,
  type PendingCaptureLike,
} from '../../../src/mobile/native/cameraRecovery';

const PENDING: PendingCaptureLike = {
  runId: 42,
  seq: 2,
  attemptId: 'attempt-7',
  attemptSeq: 3,
};

function cameraEvent(overrides: Partial<CameraRestoreEvent> = {}): CameraRestoreEvent {
  return {
    pluginId: 'Camera',
    methodName: 'getPhoto',
    success: true,
    data: {
      path: 'file:///cache/cap_123.jpg',
      webPath: 'http://localhost/_capacitor_file_/cache/cap_123.jpg',
      format: 'jpeg',
    },
    ...overrides,
  };
}

describe('appRestoredResult classification', () => {
  it('only accepts Camera.getPhoto restores', () => {
    expect(isCameraRestoreEvent({ pluginId: 'Camera', methodName: 'getPhoto' })).toBe(true);
    expect(isCameraRestoreEvent({ pluginId: 'Camera', methodName: 'pickImages' })).toBe(false);
    expect(isCameraRestoreEvent({ pluginId: 'App', methodName: 'getPhoto' })).toBe(false);
    expect(isCameraRestoreEvent(null)).toBe(false);
  });

  it('requires a real file path or web path', () => {
    expect(extractRestoredPhoto(cameraEvent())?.path).toBe('file:///cache/cap_123.jpg');
    expect(
      extractRestoredPhoto({ data: { path: '', webPath: 'http://localhost/x.jpg' } })?.webPath,
    ).toBe('http://localhost/x.jpg');
    expect(extractRestoredPhoto({ data: { format: 'jpeg' } })).toBeNull();
    expect(extractRestoredPhoto({ data: null })).toBeNull();
  });
});

describe('handleAppRestoredResult', () => {
  it('ignores unrelated events and events without a pending capture', async () => {
    let persisted = 0;
    const deps = {
      getPendingCapture: () => PENDING,
      persistPhoto: async () => {
        persisted += 1;
        return { photoFile: 'photos/attempt-7.jpg', mimeType: 'image/jpeg' };
      },
      onRecovered: () => undefined,
    };
    await expect(
      handleAppRestoredResult({ pluginId: 'App', methodName: 'getState' }, deps),
    ).resolves.toBe('ignored');
    expect(persisted).toBe(0);

    await expect(
      handleAppRestoredResult(cameraEvent(), { ...deps, getPendingCapture: () => null }),
    ).resolves.toBe('ignored');
    expect(persisted).toBe(0);
  });

  it('persists the restored photo under the pending attempt id and reports recovery', async () => {
    const persistedWith: string[] = [];
    const recovered: { attemptId: string; photoFile: string }[] = [];
    const result = await handleAppRestoredResult(cameraEvent(), {
      getPendingCapture: () => PENDING,
      persistPhoto: async (photo, attemptId) => {
        persistedWith.push(attemptId);
        expect(photo.path).toBe('file:///cache/cap_123.jpg');
        expect(photo.format).toBe('jpeg');
        return { photoFile: `photos/${attemptId}.jpeg`, mimeType: 'image/jpeg' };
      },
      onRecovered: async ({ pending, photo }) => {
        recovered.push({ attemptId: pending.attemptId, photoFile: photo.photoFile });
      },
    });

    expect(result).toBe('recovered');
    expect(persistedWith).toEqual(['attempt-7']);
    expect(recovered).toEqual([
      { attemptId: 'attempt-7', photoFile: 'photos/attempt-7.jpeg' },
    ]);
  });

  it('discards cancelled, malformed and unpersistable restores so the runner stays on the point', async () => {
    const reasons: string[] = [];
    const deps = {
      getPendingCapture: () => PENDING,
      persistPhoto: async () => ({ photoFile: 'photos/x.jpg', mimeType: 'image/jpeg' }),
      onRecovered: () => undefined,
      onDiscarded: (_pending: PendingCaptureLike, reason: string) => {
        reasons.push(reason);
      },
    };

    await expect(
      handleAppRestoredResult(cameraEvent({ success: false, error: { message: 'cancelled' } }), deps),
    ).resolves.toBe('discarded');
    await expect(
      handleAppRestoredResult(cameraEvent({ data: { format: 'jpeg' } }), deps),
    ).resolves.toBe('discarded');
    await expect(
      handleAppRestoredResult(cameraEvent(), {
        ...deps,
        persistPhoto: async () => {
          throw new Error('disk full');
        },
      }),
    ).resolves.toBe('discarded');
    await expect(
      handleAppRestoredResult(cameraEvent(), {
        ...deps,
        getPendingCapture: async () => PENDING,
        onRecovered: async () => {
          throw new Error('flush failed');
        },
      }),
    ).resolves.toBe('discarded');

    expect(reasons).toEqual(['cancelled', 'restore_failed', 'persist_failed', 'persist_failed']);
  });

  it('ignores duplicate or stale restores once a photo is already staged', async () => {
    let persisted = 0;
    const result = await handleAppRestoredResult(cameraEvent(), {
      getPendingCapture: () => ({ ...PENDING, photoFile: 'photos/attempt-7.jpg' }),
      persistPhoto: async () => {
        persisted += 1;
        return { photoFile: 'photos/attempt-7.jpg', mimeType: 'image/jpeg' };
      },
      onRecovered: () => {
        throw new Error('must not recover twice');
      },
    });
    expect(result).toBe('ignored');
    expect(persisted).toBe(0);
  });

  it('surfaces hydration errors from getPendingCapture via onError instead of swallowing them silently', async () => {
    appMock.listeners.length = 0;
    const errors: unknown[] = [];
    const uninstall = await installCameraRecovery({
      getPendingCapture: async () => {
        throw new Error('hydration failed');
      },
      persistPhoto: async () => ({ photoFile: 'photos/x.jpg', mimeType: 'image/jpeg' }),
      onRecovered: () => undefined,
      onError: (err) => {
        errors.push(err);
      },
    });
    for (const listener of appMock.listeners) {
      listener(cameraEvent() as AppRestoredResult);
    }
    await uninstall();

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('hydration failed');
  });

  it('serializes follow-up tasks via runSerialized after in-flight restore events', async () => {
    appMock.listeners.length = 0;
    const order: string[] = [];
    let markPersistStarted!: () => void;
    const persistStarted = new Promise<void>((resolve) => {
      markPersistStarted = resolve;
    });
    let releasePersist!: () => void;

    const recovery = await installCameraRecovery({
      getPendingCapture: () => PENDING,
      persistPhoto: () => {
        markPersistStarted();
        return new Promise((resolve) => {
          releasePersist = () => {
            order.push('persisted');
            resolve({ photoFile: 'photos/attempt-7.jpg', mimeType: 'image/jpeg' });
          };
        });
      },
      onRecovered: () => {
        order.push('recovered');
      },
    });

    for (const listener of appMock.listeners) {
      listener(cameraEvent() as AppRestoredResult);
    }

    const followUp = recovery.runSerialized(async () => {
      order.push('serialized');
    });
    await persistStarted;
    expect(order).toEqual([]);

    releasePersist();
    await followUp;
    await recovery();

    expect(order).toEqual(['persisted', 'recovered', 'serialized']);
  });

  it('resolves install only after a retained replay has been delivered to the listener', async () => {
    appMock.listeners.length = 0;
    appMock.retained.length = 0;
    appMock.retained.push(cameraEvent() as AppRestoredResult);

    const recovered: string[] = [];
    const recovery = await installCameraRecovery({
      getPendingCapture: () => PENDING,
      persistPhoto: async () => ({ photoFile: 'photos/attempt-7.jpg', mimeType: 'image/jpeg' }),
      onRecovered: ({ pending }) => {
        recovered.push(pending.attemptId);
      },
    });

    // Without the native round-trip barrier install resolves in microtasks,
    // before the retained replay macrotask, and whenSettled sees an empty chain.
    await recovery.whenSettled();
    expect(recovered).toEqual(['attempt-7']);
    await recovery();
  });
});
