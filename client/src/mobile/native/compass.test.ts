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
      rateHz: 20,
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
      rateHz: 20,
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
  COMPASS_RATE_HZ,
  COMPASS_STALE_TIMEOUT_MS,
  createCompassSession,
  isReliableCompassReading,
  normalizeCompassReading,
  toCompassLocation,
  type CompassReading,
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
    mode: 'rotation-vector' as const,
    rateHz: COMPASS_RATE_HZ,
    staleTimeoutMs: COMPASS_STALE_TIMEOUT_MS,
    generation,
  };
}

/**
 * The stale watchdog is the only one left, so tests drive its timer by hand:
 * `delayMs` is what the singleton asked for and `fire()` runs the pending tick.
 */
function manualTimer() {
  const state: { handler: (() => void) | null; delayMs: number | null } = {
    handler: null,
    delayMs: null,
  };
  return {
    state,
    setInterval: (handler: () => void, ms: number) => {
      state.handler = handler;
      state.delayMs = ms;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: () => undefined,
    fire: () => {
      const handler = state.handler;
      state.handler = null;
      handler?.();
    },
  };
}

function liveOnly(readings: readonly CompassReading[]): CompassReading[] {
  return readings.filter((reading) => reading.reliable === true);
}

/** Every session shares the module-level stream singleton, so all of them are disposed. */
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

  it('counts one fixed 1500 ms window as the only freshness boundary', () => {
    const reading = normalizeCompassReading(liveReading({ timestamp: NOW }));
    expect(isReliableCompassReading(reading, NOW + 1_500)).toBe(true);
    expect(isReliableCompassReading(reading, NOW + 1_501)).toBe(false);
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

describe('shared compass stream', () => {
  it('runs one native stream at a fixed 20 Hz and stops it with the last release', async () => {
    let currentNow = NOW;
    const first: CompassReading[] = [];
    const second: CompassReading[] = [];
    const leaving = newSession({ now: () => currentNow, onReading: (r) => first.push(r) });
    await leaving.start();
    expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(1);
    expect(mocks.nativeCompass.start).toHaveBeenLastCalledWith({
      rateHz: COMPASS_RATE_HZ,
      staleTimeoutMs: COMPASS_STALE_TIMEOUT_MS,
    });
    // One pair of listeners for the whole app, owned by the singleton.
    expect(mocks.headingListeners).toHaveLength(1);
    expect(mocks.lifecycleListeners).toHaveLength(1);

    mocks.emitHeading(liveReading({ timestamp: currentNow, generation: 1, magneticHeading: 71 }));
    expect(liveOnly(first)).toHaveLength(1);

    // The next page mounts before the previous unmounts: it joins the stream.
    const arriving = newSession({ now: () => currentNow, onReading: (r) => second.push(r) });
    await arriving.start();
    expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(1);

    currentNow += 50;
    mocks.emitHeading(liveReading({ timestamp: currentNow, generation: 1 }));
    expect(liveOnly(first)).toHaveLength(2);
    expect(liveOnly(second)).toHaveLength(1);

    // The leaving page drops its claim, the sensors stay on for the remaining page.
    await leaving.stop();
    expect(mocks.nativeCompass.stop).not.toHaveBeenCalled();
    currentNow += 50;
    mocks.emitHeading(liveReading({ timestamp: currentNow, generation: 1 }));
    expect(liveOnly(second)).toHaveLength(2);
    expect(liveOnly(first)).toHaveLength(2);

    // Only the last release stops the plugin, and a repeated stop stops it once.
    await arriving.stop();
    await arriving.stop();
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
  });

  it('retracts the shown direction on stop so a queued frame cannot stay live', async () => {
    let currentNow = NOW;
    const readings: CompassReading[] = [];
    const session = newSession({ now: () => currentNow, onReading: (r) => readings.push(r) });

    await session.start();
    mocks.emitHeading(liveReading({ timestamp: currentNow }));
    expect(readings.at(-1)).toMatchObject({ reliable: true, headingValid: true });
    expect(session.isRunning()).toBe(true);

    await session.stop();
    expect(readings.at(-1)).toMatchObject({
      reliable: false,
      headingValid: false,
      stale: true,
      magneticHeading: null,
      error: 'STOPPED',
    });
    const count = readings.length;
    // A frame that was already queued before the stop cannot revive the direction.
    mocks.emitHeading(liveReading({ timestamp: currentNow + 10, magneticHeading: 120 }));
    expect(readings).toHaveLength(count);
    // Stopping again does not repeat the retraction.
    await session.stop();
    expect(readings).toHaveLength(count);
  });

  it('never revives the shared stream for a disposed page', async () => {
    const session = newSession({ onReading: () => undefined });
    await session.start();
    await session.dispose();
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
    expect(mocks.headingListeners).toHaveLength(0);
    expect(mocks.lifecycleListeners).toHaveLength(0);

    mocks.nativeCompass.start.mockClear();
    // A stale effect or resume callback after unmount must not start anything.
    await expect(session.start()).resolves.toBe(false);
    expect(mocks.nativeCompass.start).not.toHaveBeenCalled();
    expect(session.isRunning()).toBe(false);
  });

  it('reports a failed start and never lets the next page join the missing stream', async () => {
    const readings: CompassReading[] = [];
    mocks.nativeCompass.start.mockRejectedValueOnce(new Error('SENSOR_REGISTER_FAILED'));
    const failed = newSession({ onReading: (r) => readings.push(r) });

    // Failure before any frame: still reported instead of leaving the page silent.
    await expect(failed.start()).resolves.toBe(false);
    expect(readings).toHaveLength(1);
    expect(readings[0]).toMatchObject({
      reliable: false,
      headingValid: false,
      stale: true,
      error: 'START_FAILED',
    });
    expect(failed.isRunning()).toBe(false);

    // The next page retries the bridge instead of adopting a stream that does not exist.
    const next = newSession({ onReading: () => undefined });
    mocks.nativeCompass.start.mockResolvedValueOnce(startResult(5));
    await expect(next.start()).resolves.toBe(true);
    expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(2);
    mocks.emitHeading(liveReading({ generation: 5, timestamp: Date.now() }));
    expect(next.isRunning()).toBe(true);
  });

  it('rolls back a start that a stop superseded while the bridge call was in flight', async () => {
    const deferred: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    mocks.nativeCompass.start.mockImplementationOnce(
      () =>
        new Promise<never>((resolve) => {
          deferred.resolve = resolve as unknown as (value: unknown) => void;
        }),
    );

    const session = newSession({ onReading: () => undefined });
    const startPromise = session.start();
    await vi.waitFor(() => expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(1));
    const stopPromise = session.stop();
    deferred.resolve?.(startResult(1));

    await expect(startPromise).resolves.toBe(false);
    await stopPromise;

    expect(session.isRunning()).toBe(false);
    // The stream nobody wants is handed back exactly once.
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
  });

  it('rejects late and out-of-order frames before publication', async () => {
    let currentNow = NOW;
    const onReading = vi.fn();
    const session = newSession({ now: () => currentNow, onReading });
    await session.start();

    // Older than the 1500 ms window: never a candidate for a live direction.
    mocks.emitHeading(liveReading({ timestamp: NOW - 5_000 }));
    expect(onReading).not.toHaveBeenCalled();

    mocks.emitHeading(liveReading({ timestamp: NOW - 100, magneticHeading: 12 }));
    mocks.emitHeading(liveReading({ timestamp: NOW - 200, magneticHeading: 90 }));
    expect(onReading).toHaveBeenCalledTimes(1);
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ magneticHeading: 12 }));

    // A downgrade at a newer timestamp is shown, an older frame after it is not.
    mocks.emitHeading(liveReading({ timestamp: NOW - 50, stale: true }));
    mocks.emitHeading(liveReading({ timestamp: NOW - 80 }));
    expect(onReading).toHaveBeenCalledTimes(2);

    currentNow += 1;
    mocks.emitHeading(liveReading({ timestamp: currentNow }));
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ reliable: true }));
  });

  it('accepts the first fresh sample even when expiry processing was delayed', async () => {
    let current = NOW;
    const onReading = vi.fn();
    const session = newSession({ now: () => current, onReading });
    await session.start();
    mocks.emitHeading(liveReading({ timestamp: current }));
    current += 5000;
    mocks.emitHeading(liveReading({ timestamp: current, magneticHeading: 87 }));
    expect(onReading).toHaveBeenLastCalledWith(
      expect.objectContaining({ reliable: true, magneticHeading: 87 }),
    );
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
});

describe('background lifecycle', () => {
  it('clears the stream on pause and lets the resume edge restart from the page', async () => {
    let currentNow = NOW;
    const readings: CompassReading[] = [];
    const lifecycle: string[] = [];
    let session: CompassSession;
    session = newSession({
      now: () => currentNow,
      onReading: (r) => readings.push(r),
      onLifecycle: (state) => {
        lifecycle.push(state);
        // Exactly what the pages do: only a page that still wants readings restarts.
        if (state === 'resume') void session.start();
      },
    });

    await session.start();
    mocks.emitHeading(liveReading({ timestamp: currentNow }));
    expect(session.isRunning()).toBe(true);

    mocks.emitLifecycle('pause');
    expect(lifecycle).toEqual(['pause']);
    // The native side unregistered itself: the JS side must not stop it again.
    expect(mocks.nativeCompass.stop).not.toHaveBeenCalled();
    // Pause resets `running`, otherwise the resume start() would be skipped as a duplicate.
    expect(session.isRunning()).toBe(false);
    expect(readings.at(-1)).toMatchObject({ error: 'PAUSED', reliable: false, headingValid: false });

    // A frame from the dead generation cannot revive the direction.
    mocks.emitHeading(liveReading({ timestamp: currentNow + 10 }));
    expect(readings.at(-1)?.error).toBe('PAUSED');

    // Resume reaches the session even though pause emptied the active set.
    currentNow += 20;
    mocks.nativeCompass.start.mockResolvedValueOnce(startResult(2));
    mocks.emitLifecycle('resume');
    expect(lifecycle).toEqual(['pause', 'resume']);
    await vi.waitFor(() => expect(mocks.nativeCompass.start).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(session.isRunning()).toBe(true));

    mocks.emitHeading(liveReading({ generation: 2, timestamp: currentNow, magneticHeading: 65 }));
    expect(readings.at(-1)).toMatchObject({ reliable: true, magneticHeading: 65 });
  });

  it('treats a start rejected in the background as a dead stream and recovers later', async () => {
    const readings: CompassReading[] = [];
    const session = newSession({ onReading: (r) => readings.push(r) });

    mocks.nativeCompass.start.mockRejectedValueOnce(
      Object.assign(new Error('background'), { code: 'APP_BACKGROUND' }),
    );
    await expect(session.start()).resolves.toBe(false);
    expect(session.isRunning()).toBe(false);

    // The refused start left no claim behind: the next attempt really starts the stream.
    mocks.nativeCompass.start.mockResolvedValueOnce(startResult(4));
    await expect(session.start()).resolves.toBe(true);
    mocks.emitHeading(liveReading({ generation: 4, timestamp: Date.now() }));
    expect(readings.at(-1)).toMatchObject({ reliable: true, error: null });
  });
});

describe('stale watchdog', () => {
  it('retracts the page when no first frame arrives within 1500 ms', async () => {
    let currentNow = NOW;
    const readings: CompassReading[] = [];
    const timer = manualTimer();
    const session = newSession({
      now: () => currentNow,
      onReading: (r) => readings.push(r),
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
    });

    await session.start();
    expect(timer.state.delayMs).toBe(COMPASS_STALE_TIMEOUT_MS);

    // No frame at all: the page must not sit silently on "传感器未启动".
    currentNow += COMPASS_STALE_TIMEOUT_MS + 1;
    timer.fire();
    expect(readings).toHaveLength(1);
    expect(readings[0]).toMatchObject({
      stale: true,
      reliable: false,
      headingValid: false,
      error: 'NO_SAMPLE',
    });

    // The first frame afterwards brings the direction back.
    currentNow += 1;
    mocks.emitHeading(liveReading({ timestamp: currentNow, magneticHeading: 52 }));
    expect(readings.at(-1)).toMatchObject({ reliable: true, magneticHeading: 52 });
  });

  it('keeps resetting the watchdog on low-accuracy calibration frames', async () => {
    let currentNow = NOW;
    const readings: CompassReading[] = [];
    const timer = manualTimer();
    const session = newSession({
      now: () => currentNow,
      onReading: (r) => readings.push(r),
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
    });

    await session.start();
    // Three seconds of 20 Hz calibration frames: every accepted frame re-arms the timer,
    // so the "请校准" hint never flickers against "读数已过期".
    for (let i = 1; i <= 60; i += 1) {
      currentNow = NOW + i * 50;
      mocks.emitHeading(liveReading({ timestamp: currentNow, accuracy: 'low' }));
      expect(timer.state.delayMs).toBe(COMPASS_STALE_TIMEOUT_MS);
    }
    expect(readings.filter((reading) => reading.stale)).toHaveLength(0);
    expect(readings.every((reading) => reading.accuracy === 'low')).toBe(true);

    // Once the frames really stop, the single watchdog retracts the direction.
    currentNow += COMPASS_STALE_TIMEOUT_MS + 1;
    timer.fire();
    expect(readings.at(-1)).toMatchObject({ error: 'STALE', reliable: false, headingValid: false });
  });

  it('publishes a single native INPUT_STALE frame without re-arming the watchdog', async () => {
    let currentNow = NOW;
    const readings: CompassReading[] = [];
    const timer = manualTimer();
    const session = newSession({
      now: () => currentNow,
      onReading: (r) => readings.push(r),
      setInterval: timer.setInterval,
      clearInterval: timer.clearInterval,
    });

    await session.start();
    mocks.emitHeading(liveReading({ timestamp: currentNow }));
    const armed = timer.state.handler;

    // One leg of the degraded pair went quiet: the native side emits this once and then
    // keeps quiet (`staleEmitted` de-dupe), so the JS side must not re-arm on it.
    currentNow += 50;
    mocks.emitHeading(
      liveReading({
        timestamp: currentNow,
        stale: true,
        headingValid: false,
        magneticHeading: null,
        reliable: false,
        error: 'INPUT_STALE',
      }),
    );
    expect(readings.at(-1)).toMatchObject({
      stale: true,
      headingValid: false,
      error: 'INPUT_STALE',
    });
    expect(timer.state.handler).toBe(armed);

    // The recovered pair brings the direction back on the next live frame.
    currentNow += 60;
    mocks.emitHeading(liveReading({ timestamp: currentNow, magneticHeading: 44 }));
    expect(readings.at(-1)).toMatchObject({ reliable: true, magneticHeading: 44 });
  });
});

describe('compass location', () => {
  it('applies a real position and never a simulated one', async () => {
    const session = newSession({ onReading: () => undefined });
    const stamped = { timestamp: Date.now(), provider: 'gps' as const };

    await expect(
      session.applyLocation({ lat: 39.9, lng: 116.4, provider: 'mock', timestamp: Date.now() }),
    ).resolves.toBe(false);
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

describe('shared keep-screen-on flag', () => {
  it('keeps the window flag explicit and releases it on dispose', async () => {
    const session = newSession({ onReading: () => undefined });
    await session.start();
    await expect(session.setKeepScreenOn(true)).resolves.toBe(true);
    expect(mocks.nativeCompass.setKeepScreenOn).toHaveBeenCalledWith({ enabled: true });

    await session.dispose();
    expect(mocks.nativeCompass.stop).toHaveBeenCalledTimes(1);
    expect(mocks.nativeCompass.setKeepScreenOn).toHaveBeenLastCalledWith({ enabled: false });
    expect(mocks.headingListeners).toHaveLength(0);
    expect(mocks.lifecycleListeners).toHaveLength(0);
  });

  it('releases the window flag when the page that asked for it leaves a shared stream', async () => {
    let currentNow = NOW;
    const readings: CompassReading[] = [];
    const owner = newSession({ now: () => currentNow, onReading: () => undefined });
    const reader = newSession({ now: () => currentNow, onReading: (r) => readings.push(r) });
    await owner.start();
    await reader.start();
    await expect(owner.setKeepScreenOn(true)).resolves.toBe(true);

    // The stream stays with the remaining page, but the window flag was only
    // requested by the page that is leaving: it must be cleared anyway.
    await owner.dispose();
    expect(mocks.nativeCompass.stop).not.toHaveBeenCalled();
    expect(mocks.nativeCompass.setKeepScreenOn).toHaveBeenLastCalledWith({ enabled: false });

    currentNow += 10;
    mocks.emitHeading(liveReading({ timestamp: currentNow, magneticHeading: 68 }));
    expect(liveOnly(readings)).toHaveLength(1);
  });

  it('keeps the window flag while another page still asks for it', async () => {
    const first = newSession({ onReading: () => undefined });
    const second = newSession({ onReading: () => undefined });
    await first.start();
    await second.start();
    await expect(first.setKeepScreenOn(true)).resolves.toBe(true);
    await expect(second.setKeepScreenOn(true)).resolves.toBe(true);

    await first.dispose();
    expect(mocks.nativeCompass.setKeepScreenOn).not.toHaveBeenCalledWith({ enabled: false });
    await second.dispose();
    expect(mocks.nativeCompass.setKeepScreenOn).toHaveBeenLastCalledWith({ enabled: false });
  });
});
