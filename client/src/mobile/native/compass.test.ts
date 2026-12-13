import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const headingListeners: ((raw: unknown) => void)[] = [];
  const lifecycleListeners: ((event: { state: string }) => void)[] = [];
  const locationListeners: ((fix: unknown) => void)[] = [];

  const makeHandle = (bucket: ((value: never) => void)[], cb: unknown) => ({
    remove: vi.fn(async () => {
      const index = bucket.indexOf(cb as (value: never) => void);
      if (index >= 0) bucket.splice(index, 1);
    }),
  });

  const nativeCompass = {
    getAvailability: vi.fn(async () => ({
      available: true,
      mode: 'rotation-vector',
      hasRotationVector: true,
      hasAccelerometer: true,
      hasMagnetometer: true,
    })),
    start: vi.fn(async () => ({
      started: true,
      alreadyRunning: false,
      mode: 'rotation-vector',
      rateHz: 12,
      staleTimeoutMs: 1500,
      generation: 1,
    })),
    stop: vi.fn(async () => ({ stopped: true, generation: 2 })),
    setLocation: vi.fn(async () => ({ applied: true, declinationDeg: -5.2, northMode: 'true' })),
    setKeepScreenOn: vi.fn(async () => ({ enabled: true })),
    getState: vi.fn(async () => ({
      running: true,
      mode: 'rotation-vector',
      generation: 1,
      rateHz: 12,
      staleTimeoutMs: 1500,
      keepScreenOn: false,
      accuracy: 'high',
      tiltTooSteep: false,
      tiltDeg: 5,
      northMode: 'magnetic',
      declinationDeg: null,
      stale: false,
      screenRotation: 0,
    })),
    addListener: vi.fn(async (event: string, cb: (value: never) => void) => {
      if (event === 'heading') {
        headingListeners.push(cb as (raw: unknown) => void);
        return makeHandle(headingListeners, cb);
      }
      lifecycleListeners.push(cb as (event: { state: string }) => void);
      return makeHandle(lifecycleListeners, cb);
    }),
  };

  const nativeGps = {
    addListener: vi.fn(async (_event: string, cb: (fix: unknown) => void) => {
      locationListeners.push(cb);
      return makeHandle(locationListeners, cb);
    }),
    startWatch: vi.fn(async () => ({
      watching: true,
      gpsRegistered: true,
      networkRegistered: true,
      gpsEnabled: true,
      networkEnabled: true,
    })),
    stopWatch: vi.fn(async () => ({ watching: false })),
    getLastPosition: vi.fn(async () => ({ fix: null })),
    getCurrentPosition: vi.fn(async () => ({ fix: null })),
    getProviderStatus: vi.fn(async () => ({
      hasFinePermission: true,
      hasCoarsePermission: true,
      hasPermission: true,
      gpsEnabled: true,
      networkEnabled: true,
      watching: false,
    })),
    checkPermissions: vi.fn(async () => ({ location: 'granted' })),
    requestPermissions: vi.fn(async () => ({ location: 'granted' })),
  };

  return {
    nativeCompass,
    nativeGps,
    headingListeners,
    lifecycleListeners,
    locationListeners,
    emitHeading: (raw: unknown) => headingListeners.forEach((cb) => cb(raw)),
    emitLifecycle: (state: string) => lifecycleListeners.forEach((cb) => cb({ state })),
    emitLocation: (fix: unknown) => locationListeners.forEach((cb) => cb(fix)),
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: (name: string) => (name === 'NativeGps' ? mocks.nativeGps : mocks.nativeCompass),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async () => ({ value: null })),
    set: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  },
}));

import {
  COMPASS_JS_STALE_MS,
  createCompassSession,
  isReliableCompassReading,
  normalizeCompassReading,
  toCompassLocation,
} from './compass';
import { clearFixBuffer, getCachedNonMockFix, startLocationWatch } from './location';

const NOW = 1_700_000_010_000;

function liveReading(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: NOW,
    generation: 1,
    mode: 'rotation-vector',
    screenRotation: 0,
    accuracy: 'high',
    reliable: true,
    headingValid: true,
    stale: false,
    tiltTooSteep: false,
    tiltDeg: 4,
    magneticHeading: 38,
    trueHeading: null,
    northMode: 'magnetic',
    declinationDeg: null,
    error: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.headingListeners.length = 0;
  mocks.lifecycleListeners.length = 0;
  mocks.locationListeners.length = 0;
  clearFixBuffer();
});

describe('normalizeCompassReading', () => {
  it('drops malformed payloads instead of coercing them', () => {
    expect(normalizeCompassReading(null)).toBeNull();
    expect(normalizeCompassReading('38')).toBeNull();
    expect(normalizeCompassReading({ ...liveReading(), timestamp: 'now' })).toBeNull();
    expect(normalizeCompassReading({ ...liveReading(), timestamp: 0 })).toBeNull();
  });

  it('recomputes reliability so a stale, tilted or inaccurate sample is never live', () => {
    expect(normalizeCompassReading(liveReading())?.reliable).toBe(true);
    expect(normalizeCompassReading(liveReading({ stale: true }))?.reliable).toBe(false);
    expect(normalizeCompassReading(liveReading({ tiltTooSteep: true }))?.reliable).toBe(false);
    expect(normalizeCompassReading(liveReading({ accuracy: 'low' }))?.reliable).toBe(false);
    expect(normalizeCompassReading(liveReading({ accuracy: 'unreliable' }))?.reliable).toBe(false);
    expect(normalizeCompassReading(liveReading({ magneticHeading: null }))?.headingValid).toBe(
      false,
    );
    expect(isReliableCompassReading(normalizeCompassReading(liveReading({ stale: true })))).toBe(
      false,
    );
  });

  it('derives true north from the magnetic heading and the reported declination', () => {
    const reading = normalizeCompassReading(
      liveReading({ northMode: 'true', declinationDeg: -5, magneticHeading: 2 }),
    );
    expect(reading?.trueHeading).toBe(357);
    expect(reading?.northMode).toBe('true');

    // A north mode without a usable declination stays on magnetic north.
    const magnetic = normalizeCompassReading(
      liveReading({ northMode: 'true', declinationDeg: null }),
    );
    expect(magnetic?.northMode).toBe('magnetic');
    expect(magnetic?.trueHeading).toBeNull();
  });
});

describe('toCompassLocation', () => {
  it('never accepts a simulated position or out-of-range coordinates', () => {
    expect(toCompassLocation({ lat: 39.9, lng: 116.4, provider: 'mock' })).toBeNull();
    expect(toCompassLocation({ lat: 95, lng: 116.4 })).toBeNull();
    expect(toCompassLocation({ lat: 39.9, lng: -181 })).toBeNull();
    expect(toCompassLocation(null)).toBeNull();
    expect(toCompassLocation({ lat: 39.9, lng: 116.4, provider: 'gps' })).toEqual({
      lat: 39.9,
      lng: 116.4,
      altitude: null,
    });
  });
});

describe('createCompassSession', () => {
  it('starts and stops idempotently and ignores readings after stop', async () => {
    const readings: unknown[] = [];
    const session = createCompassSession({ onReading: (reading) => readings.push(reading) });

    await expect(session.start(12)).resolves.toBe(true);
    await expect(session.start(12)).resolves.toBe(true);
    expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(2);
    expect(mocks.nativeCompass.addListener).toHaveBeenCalledTimes(1);

    mocks.emitHeading(liveReading());
    expect(readings).toHaveLength(1);

    await session.stop();
    await session.stop();
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(2);
    expect(session.isRunning()).toBe(false);

    mocks.emitHeading(liveReading({ magneticHeading: 120 }));
    expect(readings).toHaveLength(1);
  });

  it('does not leak a listener when stop is called while start is still in flight', async () => {
    const deferred: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    mocks.nativeCompass.start.mockImplementationOnce(
      () =>
        new Promise<never>((resolve) => {
          deferred.resolve = resolve as unknown as (value: unknown) => void;
        }),
    );

    const session = createCompassSession({ onReading: () => undefined });
    const startPromise = session.start(12);
    await vi.waitFor(() => expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(1));
    const stopPromise = session.stop();
    deferred.resolve?.({
      started: true,
      alreadyRunning: false,
      mode: 'rotation-vector',
      rateHz: 12,
      staleTimeoutMs: 1500,
      generation: 1,
    });

    await expect(startPromise).resolves.toBe(true);
    await stopPromise;

    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
    expect(session.isRunning()).toBe(false);
  });

  it('rolls back a start whose bridge call resolves after a newer stop', async () => {
    const deferred: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    mocks.nativeCompass.start.mockImplementationOnce(
      () =>
        new Promise<never>((resolve) => {
          deferred.resolve = resolve as unknown as (value: unknown) => void;
        }),
    );

    const session = createCompassSession({ onReading: () => undefined });
    const startPromise = session.start(12);
    await vi.waitFor(() => expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(1));
    const stopPromise = session.stop();
    deferred.resolve?.({
      started: true,
      alreadyRunning: false,
      mode: 'rotation-vector',
      rateHz: 12,
      staleTimeoutMs: 1500,
      generation: 1,
    });
    await startPromise;
    await stopPromise;

    expect(session.isRunning()).toBe(false);
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
  });

  it('marks the last reading stale when the native side goes quiet', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const watchdog: { tick: (() => void) | null } = { tick: null };
    let currentNow = NOW;
    const session = createCompassSession({
      onReading: (reading) => readings.push(reading),
      now: () => currentNow,
      setInterval: (handler) => {
        watchdog.tick = handler;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: () => undefined,
    });

    await session.start(12);
    mocks.emitHeading(liveReading({ timestamp: NOW }));
    expect(readings).toHaveLength(1);

    currentNow = NOW + COMPASS_JS_STALE_MS + 1;
    watchdog.tick?.();

    const last = readings[readings.length - 1];
    expect(last?.stale).toBe(true);
    expect(last?.reliable).toBe(false);
    expect(last?.headingValid).toBe(false);
  });

  it('surfaces a native background pause as a stale reading and stops the session', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const lifecycle: string[] = [];
    const session = createCompassSession({
      onReading: (reading) => readings.push(reading),
      onLifecycle: (state) => lifecycle.push(state),
    });

    await session.start(12);
    mocks.emitHeading(liveReading());
    mocks.emitLifecycle('pause');

    expect(lifecycle).toEqual(['pause']);
    expect(session.isRunning()).toBe(false);
    const last = readings[readings.length - 1];
    expect(last?.stale).toBe(true);
    expect(last?.reliable).toBe(false);
  });

  it('applies a real position once and never a simulated one', async () => {
    const session = createCompassSession({ onReading: () => undefined });

    await expect(session.applyLocation({ lat: 39.9, lng: 116.4, provider: 'mock' })).resolves.toBe(
      false,
    );
    expect(mocks.nativeCompass.setLocation).not.toHaveBeenCalled();

    await expect(session.applyLocation({ lat: 39.9, lng: 116.4, provider: 'gps' })).resolves.toBe(
      true,
    );
    // The same position again is a no-op instead of a second bridge round-trip.
    await expect(session.applyLocation({ lat: 39.9, lng: 116.4, provider: 'gps' })).resolves.toBe(
      true,
    );
    expect(mocks.nativeCompass.setLocation).toHaveBeenCalledTimes(1);
  });

  it('reports an unavailable compass instead of throwing', async () => {
    mocks.nativeCompass.getAvailability.mockRejectedValueOnce(new Error('bridge down'));
    const session = createCompassSession({ onReading: () => undefined });
    await expect(session.getAvailability()).resolves.toEqual({
      available: false,
      mode: 'unavailable',
      hasRotationVector: false,
      hasAccelerometer: false,
      hasMagnetometer: false,
    });
  });

  it('keeps screen-on explicit and releases it on dispose', async () => {
    const session = createCompassSession({ onReading: () => undefined });
    await session.start(12);
    await expect(session.setKeepScreenOn(true)).resolves.toBe(true);
    expect(mocks.nativeCompass.setKeepScreenOn).toHaveBeenCalledWith({ enabled: true });

    await session.dispose();
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
    expect(mocks.headingListeners).toHaveLength(0);
    expect(mocks.lifecycleListeners).toHaveLength(0);
  });
});

describe('compass location cache', () => {
  it('only hands out real provider fixes, never a simulated one', async () => {
    const handle = await startLocationWatch();
    mocks.emitLocation({
      lat: 39.9,
      lng: 116.4,
      accuracy: 5,
      timestamp: Date.now(),
      provider: 'mock',
    });
    expect(getCachedNonMockFix()).toBeNull();

    mocks.emitLocation({
      lat: 39.91,
      lng: 116.41,
      accuracy: 6,
      timestamp: Date.now(),
      provider: 'gps',
    });
    expect(getCachedNonMockFix()?.provider).toBe('gps');
    await handle.stop();
  });
});
