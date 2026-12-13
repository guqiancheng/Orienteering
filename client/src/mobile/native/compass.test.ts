import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  type CompassSession,
  type CompassSessionOptions,
} from './compass';
import { COMPASS_FIX_MAX_AGE_MS, clearFixBuffer, getCachedNonMockFix, startLocationWatch } from './location';

const NOW = 1_700_000_010_000;

function liveReading(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: Date.now(),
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

function startResult(generation: number, started = true) {
  return {
    started,
    alreadyRunning: false,
    mode: 'rotation-vector',
    rateHz: 12,
    staleTimeoutMs: 1500,
    generation,
  };
}

/**
 * Sessions share the native sensor claim set, so every session created by a
 * test is disposed afterwards: a claim left behind would keep the sensors
 * "owned" and silently change the bridge calls of the next test.
 */
const openSessions: CompassSession[] = [];

function newSession(options: CompassSessionOptions): CompassSession {
  const session = createCompassSession(options);
  openSessions.push(session);
  return session;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.headingListeners.length = 0;
  mocks.lifecycleListeners.length = 0;
  mocks.locationListeners.length = 0;
  clearFixBuffer();
});

afterEach(async () => {
  await Promise.all(openSessions.map((session) => session.dispose()));
  openSessions.length = 0;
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
    expect(
      toCompassLocation({ lat: 39.9, lng: 116.4, provider: 'mock', timestamp: NOW }),
    ).toBeNull();
    expect(toCompassLocation({ lat: 95, lng: 116.4, timestamp: NOW })).toBeNull();
    expect(toCompassLocation({ lat: 39.9, lng: -181, timestamp: NOW })).toBeNull();
    expect(toCompassLocation(null)).toBeNull();
  });

  it('expires the correction with the position, counted from arrival time when known', () => {
    expect(
      toCompassLocation({ lat: 39.9, lng: 116.4, provider: 'gps', timestamp: NOW }),
    ).toEqual({ lat: 39.9, lng: 116.4, altitude: null, expiresAtMs: NOW + COMPASS_FIX_MAX_AGE_MS });

    expect(toCompassLocation({ lat: 39.9, lng: 116.4, timestamp: NOW + 0.75 })?.expiresAtMs)
      .toBe(NOW + COMPASS_FIX_MAX_AGE_MS);
    // receivedAt wins over the provider timestamp, exactly like the location cache.
    expect(
      toCompassLocation({
        lat: 39.9,
        lng: 116.4,
        provider: 'network',
        timestamp: NOW - 5_000,
        receivedAt: NOW,
      })?.expiresAtMs,
    ).toBe(NOW + COMPASS_FIX_MAX_AGE_MS);

    // Without a usable time the validity window cannot be established: nothing is applied.
    expect(toCompassLocation({ lat: 39.9, lng: 116.4, provider: 'gps' } as never)).toBeNull();
    expect(
      toCompassLocation({ lat: 39.9, lng: 116.4, provider: 'gps', timestamp: Number.NaN }),
    ).toBeNull();
  });
});

describe('createCompassSession', () => {
  it('starts and stops idempotently and ignores readings after stop', async () => {
    const readings: unknown[] = [];
    const session = newSession({ onReading: (reading) => readings.push(reading) });

    await expect(session.start(12)).resolves.toBe(true);
    await expect(session.start(12)).resolves.toBe(true);
    expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(2);
    expect(mocks.nativeCompass.addListener).toHaveBeenCalledTimes(1);

    mocks.emitHeading(liveReading());
    expect(readings).toHaveLength(1);

    await session.stop();
    await session.stop();
    // The second stop has no claim left to release, so it does not hit the bridge again.
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
    expect(session.isRunning()).toBe(false);
    // Stopping retracts the shown direction once; the second stop repeats nothing.
    expect(readings).toHaveLength(2);
    expect(readings[1]).toMatchObject({ error: 'STOPPED', reliable: false, headingValid: false });

    mocks.emitHeading(liveReading({ magneticHeading: 120 }));
    expect(readings).toHaveLength(2);
  });

  it('keeps the shared sensors running until the last page releases them', async () => {
    let currentNow = NOW;
    const firstReadings: unknown[] = [];
    const secondReadings: unknown[] = [];
    const first = newSession({ now: () => currentNow, onReading: (reading) => firstReadings.push(reading) });
    const second = newSession({ now: () => currentNow, onReading: (reading) => secondReadings.push(reading) });

    await first.start(12);
    // The next page adopts the running stream: starting again would bump the
    // native generation and silence the page that is still mounted.
    await second.start(24);
    expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(1);

    mocks.emitHeading(liveReading({ generation: 1, timestamp: currentNow, magneticHeading: 71 }));
    expect(firstReadings).toHaveLength(1);
    expect(secondReadings).toHaveLength(1);

    // The previous page unmounts during the route change: the sensors must stay on.
    await first.dispose();
    expect(mocks.nativeCompass.stop).not.toHaveBeenCalled();
    currentNow += 100;
    mocks.emitHeading(liveReading({ generation: 1, timestamp: currentNow, magneticHeading: 72 }));
    expect(secondReadings).toHaveLength(2);
    expect(firstReadings).toHaveLength(1);

    // Only the last release stops the plugin, and a repeated dispose stops it once.
    await second.dispose();
    await second.dispose();
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
  });

  it('never revives the shared sensors for a disposed session', async () => {
    const session = newSession({ onReading: () => undefined });
    await session.start(12);
    await session.dispose();
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);

    mocks.nativeCompass.start.mockClear();
    // A stale effect or resume callback after unmount must not start anything.
    await expect(session.start(24)).resolves.toBe(false);
    expect(mocks.nativeCompass.start).not.toHaveBeenCalled();
    expect(session.isRunning()).toBe(false);
  });

  it('drops a start that was queued before the session was disposed', async () => {
    const session = newSession({ onReading: () => undefined });
    await session.start(12);

    // Both calls are queued in order; the dispose wins before the restart runs.
    const restart = session.start(24);
    const disposed = session.dispose();
    await expect(restart).resolves.toBe(false);
    await disposed;
    expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(1);
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
  });

  it('does not leak a listener when stop is called while start is still in flight', async () => {
    const deferred: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    mocks.nativeCompass.start.mockImplementationOnce(
      () =>
        new Promise<never>((resolve) => {
          deferred.resolve = resolve as unknown as (value: unknown) => void;
        }),
    );

    const session = newSession({ onReading: () => undefined });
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

    const session = newSession({ onReading: () => undefined });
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

  it('rejects same-generation late and out-of-order readings before publication', async () => {
    const onReading = vi.fn();
    const session = newSession({ now: () => NOW, onReading });
    await session.start();
    mocks.emitHeading(liveReading({ timestamp: NOW - 5000, stale: false }));
    expect(onReading).not.toHaveBeenCalled();
    mocks.emitHeading(liveReading({ timestamp: NOW - 100, magneticHeading: 12 }));
    mocks.emitHeading(liveReading({ timestamp: NOW - 200, magneticHeading: 90 }));
    expect(onReading).toHaveBeenCalledTimes(1);
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ magneticHeading: 12 }));
    mocks.emitHeading(liveReading({ timestamp: NOW - 50, stale: true }));
    mocks.emitHeading(liveReading({ timestamp: NOW - 80 }));
    expect(onReading).toHaveBeenCalledTimes(2);
    mocks.emitHeading(liveReading({ timestamp: NOW }));
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ reliable: true }));
    await session.dispose();
  });

  it('accepts the first fresh sample even when expiry processing was delayed', async () => {
    let current = NOW;
    const onReading = vi.fn();
    const session = newSession({ now: () => current, onReading });
    await session.start();
    mocks.emitHeading(liveReading({ timestamp: current }));
    current += 5000;
    mocks.emitHeading(liveReading({ timestamp: current, magneticHeading: 87 }));
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ reliable: true, magneticHeading: 87 }));
    await session.dispose();
  });

  it('marks the last reading stale when the native side goes quiet', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const watchdog: { tick: (() => void) | null } = { tick: null };
    let currentNow = NOW;
    const session = newSession({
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
    mocks.emitHeading(liveReading({ timestamp: NOW }));
    mocks.emitHeading(liveReading({ timestamp: currentNow - 1 }));
    expect(readings.at(-1)).toBe(last);
    currentNow++;
    mocks.emitHeading(liveReading({ timestamp: currentNow }));
    expect(readings.at(-1)?.reliable).toBe(true);
    await session.dispose();
  });

  it('surfaces a native background pause as a stale reading and stops the session', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const lifecycle: string[] = [];
    const session = newSession({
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

  it('applies a real position and never a simulated one', async () => {
    const session = newSession({ onReading: () => undefined });
    const stamped = { timestamp: Date.now(), provider: 'gps' as const };

    await expect(session.applyLocation({ lat: 39.9, lng: 116.4, provider: 'mock', timestamp: Date.now() })).resolves.toBe(
      false,
    );
    expect(mocks.nativeCompass.setLocation).not.toHaveBeenCalled();

    await expect(session.applyLocation({ lat: 39.9, lng: 116.4, ...stamped })).resolves.toBe(true);
    // The same position again is a no-op instead of a second bridge round-trip.
    await expect(session.applyLocation({ lat: 39.9, lng: 116.4, ...stamped })).resolves.toBe(
      true,
    );
    expect(mocks.nativeCompass.setLocation).toHaveBeenCalledTimes(1);
  });

  it('lets the correction expire with its position and renews it for the same coordinates', async () => {
    const session = newSession({ onReading: () => undefined });
    const nowMs = Date.now();
    const first = { lat: 39.9, lng: 116.4, provider: 'gps', timestamp: nowMs };

    await expect(session.applyLocation(first)).resolves.toBe(true);
    expect(mocks.nativeCompass.setLocation).toHaveBeenLastCalledWith({
      lat: 39.9,
      lng: 116.4,
      altitude: null,
      expiresAtMs: nowMs + COMPASS_FIX_MAX_AGE_MS,
    });

    // A fresh fix at the same coordinates must renew the expiry instead of being
    // skipped as a duplicate; otherwise true north would drop out early.
    const renewed = { ...first, timestamp: nowMs + 20_000 };
    await expect(session.applyLocation(renewed)).resolves.toBe(true);
    expect(mocks.nativeCompass.setLocation).toHaveBeenCalledTimes(2);
    expect(mocks.nativeCompass.setLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ expiresAtMs: nowMs + 20_000 + COMPASS_FIX_MAX_AGE_MS }),
    );

    // An older fix for the same place does not shorten the applied window.
    await expect(session.applyLocation(first)).resolves.toBe(true);
    expect(mocks.nativeCompass.setLocation).toHaveBeenCalledTimes(2);

    // Already outside the 60 s window, or without a time: never handed to the plugin.
    await expect(
      session.applyLocation({ ...first, timestamp: nowMs - COMPASS_FIX_MAX_AGE_MS - 1 }),
    ).resolves.toBe(false);
    await expect(
      session.applyLocation({ lat: 39.9, lng: 116.4, provider: 'gps' } as never),
    ).resolves.toBe(false);
    expect(mocks.nativeCompass.setLocation).toHaveBeenCalledTimes(2);
  });

  it('retracts the last direction on stop so an old reading cannot stay live', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const session = newSession({ onReading: (reading) => readings.push(reading) });

    await session.start(12);
    mocks.emitHeading(liveReading());
    expect(readings.at(-1)).toMatchObject({ reliable: true, headingValid: true });
    expect(session.isRunning()).toBe(true);

    await session.stop();
    expect(readings).toHaveLength(2);
    expect(readings.at(-1)).toMatchObject({
      reliable: false,
      headingValid: false,
      stale: true,
      magneticHeading: null,
      error: 'STOPPED',
    });
    // A frame that was already queued before the stop cannot revive the direction.
    mocks.emitHeading(liveReading({ magneticHeading: 120 }));
    expect(readings).toHaveLength(2);
    // Stopping again does not repeat the retraction.
    await session.stop();
    expect(readings).toHaveLength(2);
  });

  it('reports a failed start and only a fresh frame of the new session recovers', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const session = newSession({ onReading: (reading) => readings.push(reading) });

    // Failure before any frame: still reported instead of leaving the page silent.
    mocks.nativeCompass.start.mockRejectedValueOnce(new Error('SENSOR_REGISTER_FAILED'));
    await expect(session.start(12)).resolves.toBe(false);
    expect(readings).toHaveLength(1);
    expect(readings[0]).toMatchObject({
      reliable: false,
      headingValid: false,
      stale: true,
      error: 'START_FAILED',
    });

    // Live session, then a stop followed by a failed restart: the old green light
    // must not come back.
    await expect(session.start(12)).resolves.toBe(true);
    mocks.emitHeading(liveReading());
    await session.stop();
    mocks.nativeCompass.start.mockResolvedValueOnce(startResult(3, false));
    await expect(session.start(12)).resolves.toBe(false);
    expect(readings.at(-1)).toMatchObject({ error: 'START_FAILED', reliable: false });
    expect(session.isRunning()).toBe(false);
    mocks.emitHeading(liveReading());
    expect(readings.at(-1)?.error).toBe('START_FAILED');

    await expect(session.start(12)).resolves.toBe(true);
    mocks.emitHeading(liveReading());
    expect(readings.at(-1)).toMatchObject({ reliable: true, headingValid: true, error: null });
  });

  it('stays stopped when a background pause arrives while a start is in flight', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const lifecycle: string[] = [];
    const deferred: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    const session = newSession({
      onReading: (reading) => readings.push(reading),
      onLifecycle: (state) => lifecycle.push(state),
    });

    await session.start(12);
    mocks.emitHeading(liveReading());

    // Rate switch still in flight when the app goes to the background.
    mocks.nativeCompass.start.mockImplementationOnce(
      () =>
        new Promise<never>((resolve) => {
          deferred.resolve = resolve as unknown as (value: unknown) => void;
        }),
    );
    const startPromise = session.start(24);
    await vi.waitFor(() => expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(2));
    mocks.emitLifecycle('pause');

    expect(session.isRunning()).toBe(false);
    expect(readings.at(-1)).toMatchObject({
      error: 'PAUSED',
      reliable: false,
      headingValid: false,
      stale: true,
    });

    deferred.resolve?.(startResult(5));
    await expect(startPromise).resolves.toBe(false);
    expect(session.isRunning()).toBe(false);
    // The sensors the late start may have switched on are rolled back.
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);

    mocks.emitHeading(liveReading({ generation: 5 }));
    expect(readings.at(-1)?.error).toBe('PAUSED');

    // Coming back only hands control to the page: the session itself stays stopped.
    mocks.emitLifecycle('resume');
    expect(lifecycle).toEqual(['pause', 'resume']);
    expect(session.isRunning()).toBe(false);
    await expect(session.start(12)).resolves.toBe(true);
    mocks.emitHeading(liveReading());
    expect(readings.at(-1)).toMatchObject({ reliable: true, error: null });
  });

  it('treats a start rejected because the app is in the background as a pause', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const session = newSession({ onReading: (reading) => readings.push(reading) });

    await session.start(12);
    mocks.emitHeading(liveReading());
    mocks.nativeCompass.start.mockRejectedValueOnce(
      Object.assign(new Error('background'), { code: 'APP_BACKGROUND' }),
    );
    await expect(session.start(24)).resolves.toBe(false);

    expect(session.isRunning()).toBe(false);
    expect(readings.at(-1)).toMatchObject({ error: 'PAUSED', reliable: false });
  });

  it('only accepts frames of the native generation reported by the latest start', async () => {
    const readings: ReturnType<typeof normalizeCompassReading>[] = [];
    const session = newSession({ onReading: (reading) => readings.push(reading) });

    await session.start(12);
    await session.stop();
    mocks.nativeCompass.start.mockResolvedValueOnce(startResult(3));
    await expect(session.start(12)).resolves.toBe(true);

    // A late reliable frame of the first session is dropped, not shown.
    mocks.emitHeading(liveReading({ generation: 1 }));
    expect(readings).toHaveLength(0);
    mocks.emitHeading(liveReading({ generation: 3, magneticHeading: 51 }));
    expect(readings).toHaveLength(1);
    expect(readings[0]).toMatchObject({ generation: 3, magneticHeading: 51 });
  });

  it('reports an unavailable compass instead of throwing', async () => {
    mocks.nativeCompass.getAvailability.mockRejectedValueOnce(new Error('bridge down'));
    const session = newSession({ onReading: () => undefined });
    await expect(session.getAvailability()).resolves.toEqual({
      available: false,
      mode: 'unavailable',
      hasRotationVector: false,
      hasAccelerometer: false,
      hasMagnetometer: false,
    });
  });

  it('keeps screen-on explicit and releases it on dispose', async () => {
    const session = newSession({ onReading: () => undefined });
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
