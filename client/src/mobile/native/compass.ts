import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { applyDeclination, normalizeDeg } from '../compass/math';
import { COMPASS_FIX_MAX_AGE_MS, effectiveFixTimeMs } from './location';

/**
 * Offline orientation compass bridge (`NativeCompassPlugin`).
 *
 * The plugin prefers `TYPE_ROTATION_VECTOR`, falls back to
 * `TYPE_ACCELEROMETER + TYPE_MAGNETIC_FIELD` and never uses
 * `TYPE_GAME_ROTATION_VECTOR`. Readings arrive through the `heading` event;
 * `lifecycle` tells the page that the native side force-stopped the sensors
 * (background) so it can re-check its own collapsed / page state.
 */
export type CompassMode = 'rotation-vector' | 'accel-magnetic' | 'unavailable';
export type CompassAccuracy = 'high' | 'medium' | 'low' | 'unreliable';
export type CompassNorthMode = 'true' | 'magnetic';

export interface CompassAvailability {
  available: boolean;
  mode: CompassMode;
  hasRotationVector: boolean;
  hasAccelerometer: boolean;
  hasMagnetometer: boolean;
}

export interface CompassReading {
  timestamp: number;
  generation: number;
  mode: CompassMode;
  screenRotation: number;
  accuracy: CompassAccuracy;
  /** Recomputed on the JS side: valid, fresh, accurate enough and not over-tilted. */
  reliable: boolean;
  headingValid: boolean;
  stale: boolean;
  tiltTooSteep: boolean;
  tiltDeg: number | null;
  /** Always the magnetic-north heading; the physical reference for bearing locks. */
  magneticHeading: number | null;
  /** Present only when a valid position supplied a declination. */
  trueHeading: number | null;
  northMode: CompassNorthMode;
  declinationDeg: number | null;
  error: string | null;
}

export interface CompassStartResult {
  started: boolean;
  alreadyRunning: boolean;
  mode: CompassMode;
  rateHz: number;
  staleTimeoutMs: number;
  generation: number;
}

export interface CompassLocationInput {
  lat: number;
  lng: number;
  altitude?: number | null;
  /** Provider time of the fix; `receivedAt` wins when present. */
  timestamp: number;
  receivedAt?: number;
  /** `mock` is rejected: the formal compass must never correct true north from simulated GPS. */
  provider?: string | null;
}

export interface CompassLocationRequest {
  lat: number;
  lng: number;
  altitude: number | null;
  /** Wall-clock instant after which the correction must fall back to magnetic north. */
  expiresAtMs: number;
}

/** Why the last reading no longer counts as a live direction. */
export type CompassInvalidationReason = 'STOPPED' | 'PAUSED' | 'JS_STALE' | 'START_FAILED';

export interface NativeCompassPlugin {
  getAvailability(): Promise<CompassAvailability>;
  start(options?: { rateHz?: number; staleTimeoutMs?: number }): Promise<CompassStartResult>;
  stop(): Promise<{ stopped: boolean; generation: number }>;
  setLocation(options: CompassLocationRequest): Promise<{
    applied: boolean;
    declinationDeg: number;
    northMode: CompassNorthMode;
    expiresAtMs: number;
  }>;
  setKeepScreenOn(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
  getState(): Promise<{
    running: boolean;
    mode: CompassMode;
    generation: number;
    rateHz: number;
    staleTimeoutMs: number;
    keepScreenOn: boolean;
    accuracy: CompassAccuracy;
    tiltTooSteep: boolean;
    tiltDeg: number | null;
    northMode: CompassNorthMode;
    declinationDeg: number | null;
    stale: boolean;
    screenRotation: number;
  }>;
  addListener(
    eventName: 'heading',
    listenerFunc: (reading: CompassReading) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'lifecycle',
    listenerFunc: (event: { state: 'pause' | 'resume' }) => void,
  ): Promise<PluginListenerHandle>;
}

export const NativeCompass = registerPlugin<NativeCompassPlugin>('NativeCompass');

/** Compact inline card: 10-15 Hz. */
export const COMPASS_INLINE_RATE_HZ = 12;
/** Fullscreen dial: 20-25 Hz. */
export const COMPASS_FULLSCREEN_RATE_HZ = 24;
export const COMPASS_STALE_TIMEOUT_MS = 1_500;
/** JS-side guard in case the native watchdog never reports a stale state. */
export const COMPASS_JS_STALE_MS = 2_500;

/**
 * Shared ownership of the one native sensor stream. A route change mounts the
 * next page before the previous one unmounts, so a session that disposes must
 * not switch the sensors off while another page still reads them: every live
 * session holds a claim, only the release of the last claim stops the plugin.
 *
 * The claims also arbitrate the sampling rate. The stream runs at the highest
 * rate any live page asked for, otherwise the fullscreen dial would stay at the
 * inline card's rate as soon as the two pages overlap. Changing the rate
 * restarts the native stream, which bumps its generation, so every remaining
 * claim is handed the new generation instead of silently filtering every frame.
 */
interface NativeClaim {
  /** Sampling rate this page needs; the stream runs at the highest claim. */
  rateHz: number;
  /** Takes over a generation produced by another page's rate change. */
  adopt: (generation: number) => void;
}

const nativeClaims = new Map<symbol, NativeClaim>();
let sharedNativeGeneration: number | null = null;
let sharedNativeRateHz: number | null = null;
/**
 * Bumped whenever the native side force-stops every sensor (background pause).
 * A start receipt from before that point describes a stream that no longer
 * exists, so it must never re-create the shared ownership.
 */
let sharedEpoch = 0;
/** Sessions that asked for the window keep-screen-on flag; it stays on while any remains. */
const keepAwakeClaims = new Set<symbol>();
/** Serializes claim / start / release so two pages cannot race the same stream. */
let ownershipChain: Promise<unknown> = Promise.resolve();

function withOwnership<T>(op: () => Promise<T>): Promise<T> {
  const next = ownershipChain.then(op, op);
  ownershipChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Highest rate among the given claims, or 0 while nobody needs the stream. */
function effectiveRateHz(exclude?: symbol): number {
  let effective = 0;
  for (const [key, entry] of nativeClaims) {
    if (key === exclude) continue;
    effective = Math.max(effective, entry.rateHz);
  }
  return effective;
}

/** Hands a restarted stream's generation to every session that still reads it. */
function broadcastGeneration(generation: number): void {
  for (const entry of nativeClaims.values()) {
    entry.adopt(generation);
  }
}

/** The native side force-stopped every sensor, so all claims are already dead. */
function clearSharedOwnership(): void {
  nativeClaims.clear();
  sharedNativeGeneration = null;
  sharedNativeRateHz = null;
  sharedEpoch++;
}

const MODES: readonly CompassMode[] = ['rotation-vector', 'accel-magnetic', 'unavailable'];
const ACCURACIES: readonly CompassAccuracy[] = ['high', 'medium', 'low', 'unreliable'];

const UNAVAILABLE: CompassAvailability = {
  available: false,
  mode: 'unavailable',
  hasRotationVector: false,
  hasAccelerometer: false,
  hasMagnetometer: false,
};

function isMode(value: unknown): value is CompassMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

function isAccuracy(value: unknown): value is CompassAccuracy {
  return typeof value === 'string' && (ACCURACIES as readonly string[]).includes(value);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function headingOrNull(value: unknown): number | null {
  const num = finiteOrNull(value);
  if (num === null) return null;
  const normalized = normalizeDeg(num);
  return Number.isFinite(normalized) ? normalized : null;
}

/**
 * Validates one native payload. Anything malformed is dropped instead of being
 * coerced, and `reliable` / `trueHeading` are recomputed so a stale or
 * over-tilted sample can never reach the UI as a live direction.
 */
export function normalizeCompassReading(raw: unknown): CompassReading | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<CompassReading>;
  const timestamp = finiteOrNull(candidate.timestamp);
  if (timestamp === null || timestamp <= 0) return null;

  const accuracy: CompassAccuracy = isAccuracy(candidate.accuracy) ? candidate.accuracy : 'unreliable';
  const mode: CompassMode = isMode(candidate.mode) ? candidate.mode : 'unavailable';
  const stale = candidate.stale === true;
  const tiltTooSteep = candidate.tiltTooSteep === true;
  const magneticHeading = candidate.headingValid === false ? null : headingOrNull(candidate.magneticHeading);
  const headingValid = magneticHeading !== null;
  const declinationDeg = finiteOrNull(candidate.declinationDeg);
  const northMode: CompassNorthMode = candidate.northMode === 'true' && declinationDeg !== null ? 'true' : 'magnetic';
  const reliable =
    headingValid &&
    !stale &&
    !tiltTooSteep &&
    (accuracy === 'high' || accuracy === 'medium');

  return {
    timestamp,
    generation: finiteOrNull(candidate.generation) ?? 0,
    mode,
    screenRotation: finiteOrNull(candidate.screenRotation) ?? 0,
    accuracy,
    reliable,
    headingValid,
    stale,
    tiltTooSteep,
    tiltDeg: finiteOrNull(candidate.tiltDeg),
    magneticHeading,
    trueHeading:
      northMode === 'true' && magneticHeading !== null
        ? applyDeclination(magneticHeading, declinationDeg)
        : null,
    northMode,
    declinationDeg: northMode === 'true' ? declinationDeg : null,
    error: typeof candidate.error === 'string' ? candidate.error : null,
  };
}

function isFresh(timestamp: number, nowMs: number): boolean {
  return timestamp > 0 && timestamp <= nowMs && nowMs - timestamp <= COMPASS_JS_STALE_MS;
}

export function isReliableCompassReading(
  reading: CompassReading | null | undefined,
  nowMs = Date.now(),
): boolean {
  return Boolean(
    reading && reading.reliable && reading.headingValid && !reading.stale && isFresh(reading.timestamp, nowMs),
  );
}

/**
 * Converts a GPS fix into a declination request. Simulated (`mock`) positions,
 * out-of-range coordinates and fixes without a usable time are rejected so the
 * compass silently stays on magnetic north instead of applying a bogus
 * correction. The correction expires with the position: {@link COMPASS_FIX_MAX_AGE_MS}
 * after the fix, counted the same way as the location cache.
 */
export function toCompassLocation(
  fix: CompassLocationInput | null | undefined,
): CompassLocationRequest | null {
  if (!fix) return null;
  if (fix.provider === 'mock') return null;
  if (!Number.isFinite(fix.lat) || fix.lat < -90 || fix.lat > 90) return null;
  if (!Number.isFinite(fix.lng) || fix.lng < -180 || fix.lng > 180) return null;
  const fixTimeMs = effectiveFixTimeMs(fix);
  if (!Number.isFinite(fixTimeMs) || fixTimeMs <= 0) return null;
  const altitude =
    typeof fix.altitude === 'number' && Number.isFinite(fix.altitude) ? fix.altitude : null;
  return {
    lat: fix.lat,
    lng: fix.lng,
    altitude,
    expiresAtMs: Math.trunc(fixTimeMs) + COMPASS_FIX_MAX_AGE_MS,
  };
}

export interface CompassSessionOptions {
  onReading: (reading: CompassReading) => void;
  onLifecycle?: (state: 'pause' | 'resume') => void;
  isNative?: () => boolean;
  plugin?: NativeCompassPlugin;
  now?: () => number;
  setInterval?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (handle: ReturnType<typeof setInterval>) => void;
}

export interface CompassSession {
  getAvailability(): Promise<CompassAvailability>;
  /** Idempotent: calling it again only updates the sampling rate. */
  start(rateHz?: number): Promise<boolean>;
  /** Idempotent: safe while a start is still in flight. */
  stop(): Promise<void>;
  applyLocation(fix: CompassLocationInput | null | undefined): Promise<boolean>;
  setKeepScreenOn(enabled: boolean): Promise<boolean>;
  isRunning(): boolean;
  dispose(): Promise<void>;
}

/**
 * One compass session per mounted page. Operations are serialized and carry a
 * generation token, so a `start` that resolves after a background pause is
 * rolled back instead of leaving a sensor listener behind. Every stop, pause
 * or failed start retracts the last reading (never the page's locked target),
 * and only frames of the current native generation are accepted.
 * Sessions share the native sensors at the highest rate any live page needs:
 * the last release (or a dispose) stops them, and a rate change hands the new
 * generation to every remaining page. The window keep-screen-on flag is shared
 * the same way. A disposed session can never start the sensors again.
 */
export function createCompassSession(options: CompassSessionOptions): CompassSession {
  const plugin = options.plugin ?? NativeCompass;
  const isNative = options.isNative ?? (() => Capacitor.isNativePlatform());
  const now = options.now ?? (() => Date.now());
  const setIntervalImpl = options.setInterval ?? ((handler, ms) => setInterval(handler, ms));
  const clearIntervalImpl = options.clearInterval ?? ((handle) => clearInterval(handle));

  const claim = Symbol('compass-session');
  /** A disposed page must never bring the shared sensors back. */
  let disposed = false;
  let generation = 0;
  /**
   * Generation reported by the native side for the running start. Frames with
   * any other generation belong to an older session; null while no start owns
   * the sensors (before the first frame-generating start, after stop / pause).
   */
  let nativeGeneration: number | null = null;
  let running = false;
  let headingListener: PluginListenerHandle | null = null;
  let lifecycleListener: PluginListenerHandle | null = null;
  let staleTimer: ReturnType<typeof setInterval> | null = null;
  let lastReading: CompassReading | null = null;
  let staleNotified = false;
  let appliedLocationKey: string | null = null;
  let appliedLocationExpiresAtMs = 0;
  let opChain: Promise<unknown> = Promise.resolve();

  function enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = opChain.then(op, op);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function stopStaleWatchdog(): void {
    if (staleTimer !== null) {
      clearIntervalImpl(staleTimer);
      staleTimer = null;
    }
  }

  /** Takes over a generation when another page restarts the stream at a new rate. */
  const adoptGeneration = (generationFromNative: number): void => {
    // A page that already stopped, or is in the middle of its own start, is not
    // reading the stream: its start receipt carries the generation it must use.
    if (disposed || !running || nativeGeneration === null) return;
    nativeGeneration = generationFromNative;
  };

  /**
   * Drops this session's keep-screen-on request. The window flag is a single
   * native flag, so it is only cleared when no other live page still asks for it.
   */
  function releaseKeepAwake(): Promise<void> {
    return withOwnership(async () => {
      if (!keepAwakeClaims.delete(claim)) return;
      if (keepAwakeClaims.size > 0) return;
      try {
        await plugin.setKeepScreenOn({ enabled: false });
      } catch {
        // The native side already cleared the flag when the app went to the background.
      }
    });
  }

  /**
   * Drops this session's claim. The sensors are stopped only when no other page
   * still reads them; when the page that asked for the highest rate leaves, the
   * stream is restarted at the rate the remaining pages need and every claim
   * adopts the new generation.
   */
  function releaseClaim(): Promise<void> {
    return withOwnership(async () => {
      if (!nativeClaims.delete(claim)) return;
      if (nativeClaims.size === 0) {
        sharedNativeGeneration = null;
        sharedNativeRateHz = null;
        try {
          await plugin.stop();
        } catch {
          // The native side is already unregistered on pause.
        }
        return;
      }
      const remainingRate = effectiveRateHz();
      if (
        sharedNativeGeneration === null ||
        sharedNativeRateHz === null ||
        remainingRate === sharedNativeRateHz
      ) {
        return;
      }
      // The highest-rate page left: bring the shared stream down to what the
      // remaining pages still need, and let them take over the new generation.
      const epoch = sharedEpoch;
      try {
        const result = await plugin.start({
          rateHz: remainingRate,
          staleTimeoutMs: COMPASS_STALE_TIMEOUT_MS,
        });
        const startedGeneration = finiteOrNull(result?.generation);
        // A pause cleared every claim while the restart was in flight.
        if (epoch !== sharedEpoch) return;
        if (result?.started !== true || startedGeneration === null) {
          // The stream is gone: the remaining pages fall back to their stale watchdog.
          sharedNativeGeneration = null;
          sharedNativeRateHz = null;
          return;
        }
        sharedNativeGeneration = startedGeneration;
        sharedNativeRateHz = remainingRate;
        broadcastGeneration(startedGeneration);
      } catch {
        sharedNativeGeneration = null;
        sharedNativeRateHz = null;
      }
    });
  }

  /**
   * Claims the shared sensor stream at the rate this page needs. The stream runs
   * at the highest requested rate: a page that needs more restarts it (which
   * bumps the native generation) and every other claim adopts that generation,
   * while a page that needs no more simply adopts the running stream.
   */
  function claimSharedStream(
    rateHz: number,
    isStillWanted: () => boolean,
  ): Promise<number | null> {
    return withOwnership(async () => {
      // A disposed page, or a start a pause / newer start has superseded, must never
      // reach the bridge or touch the shared claims.
      if (!isStillWanted()) return null;
      const epoch = sharedEpoch;
      const desiredRate = Math.max(rateHz, effectiveRateHz(claim));
      if (sharedNativeGeneration !== null && sharedNativeRateHz === desiredRate) {
        nativeClaims.set(claim, { rateHz, adopt: adoptGeneration });
        return sharedNativeGeneration;
      }
      const result = await plugin.start({
        rateHz: desiredRate,
        staleTimeoutMs: COMPASS_STALE_TIMEOUT_MS,
      });
      const startedGeneration = finiteOrNull(result?.generation);
      if (!isStillWanted() || epoch !== sharedEpoch) {
        // The receipt belongs to a cancelled start. Rolling the sensors back is only
        // right while no pause already unregistered them and no other page owns them.
        if (epoch === sharedEpoch && nativeClaims.size === 0) {
          try {
            await plugin.stop();
          } catch {
            // The native side is already unregistered.
          }
        }
        return null;
      }
      if (result?.started !== true || startedGeneration === null) return null;
      nativeClaims.set(claim, { rateHz, adopt: adoptGeneration });
      sharedNativeGeneration = startedGeneration;
      sharedNativeRateHz = desiredRate;
      broadcastGeneration(startedGeneration);
      return startedGeneration;
    });
  }

  /** True once the last live direction has already been replaced by an invalidated reading. */
  function readingRetracted(): boolean {
    return lastReading !== null && lastReading.stale && !lastReading.headingValid;
  }

  /**
   * Retracts the last direction immediately: no alignment, no new lock, until a
   * valid frame of the current session arrives. A failed start is always
   * reported, even when the previous reading was already retracted.
   */
  function retractReading(reason: CompassInvalidationReason): void {
    // Nothing live has been shown yet: only a failed start is worth reporting.
    if (reason !== 'START_FAILED' && (lastReading === null || readingRetracted())) {
      staleNotified = true;
      return;
    }
    staleNotified = true;
    const previous = lastReading;
    // The north mode of the previous reading is kept so a locked target's label
    // does not jump while the judgement is paused.
    lastReading = {
      timestamp: now(),
      generation: nativeGeneration ?? previous?.generation ?? 0,
      mode: previous?.mode ?? 'unavailable',
      screenRotation: previous?.screenRotation ?? 0,
      accuracy: previous?.accuracy ?? 'unreliable',
      reliable: false,
      headingValid: false,
      stale: true,
      tiltTooSteep: false,
      tiltDeg: previous?.tiltDeg ?? null,
      magneticHeading: null,
      trueHeading: null,
      northMode: previous?.northMode ?? 'magnetic',
      declinationDeg: previous?.northMode === 'true' ? previous.declinationDeg : null,
      error: reason,
    };
    options.onReading(lastReading);
  }

  function startStaleWatchdog(): void {
    stopStaleWatchdog();
    if (!running || !lastReading || staleNotified) return;
    // Wake at expiry instead of leaving a live alignment until the next polling tick.
    const delay = Math.max(1, lastReading.timestamp + COMPASS_JS_STALE_MS + 1 - now());
    staleTimer = setIntervalImpl(() => {
      stopStaleWatchdog();
      if (!running || !lastReading || staleNotified) return;
      if (isFresh(lastReading.timestamp, now())) startStaleWatchdog();
      else retractReading('JS_STALE');
    }, delay);
  }

  function handleReading(raw: unknown): void {
    // Only a frame of the native generation this session started may update the direction.
    if (disposed || !running || nativeGeneration === null) return;
    const reading = normalizeCompassReading(raw);
    if (!reading || reading.generation !== nativeGeneration) return;
    const nowMs = now();
    if (!isFresh(reading.timestamp, nowMs)) {
      if (lastReading && !staleNotified && !isFresh(lastReading.timestamp, nowMs)) {
        retractReading('JS_STALE');
      }
      return;
    }
    // A retraction blocks queued pre-outage frames. At equal timestamps only
    // allow downgrades, e.g. a tilt warning with the same fallback sample.
    if (lastReading && reading.timestamp < lastReading.timestamp) return;
    if (lastReading && reading.timestamp === lastReading.timestamp && reading.reliable) return;
    lastReading = reading;
    staleNotified = reading.stale;
    if (staleTimer === null) startStaleWatchdog();
    options.onReading(reading);
  }

  /** The native side already unregistered the sensors and cleared keep-screen-on. */
  function handlePause(): void {
    // Also invalidates a start that is still in flight and rolls back its sensors.
    generation++;
    nativeGeneration = null;
    running = false;
    stopStaleWatchdog();
    // The native side cleared the window flag and dropped every listener.
    keepAwakeClaims.delete(claim);
    clearSharedOwnership();
    retractReading('PAUSED');
  }

  function handleLifecycle(event: { state?: string } | null | undefined): void {
    if (disposed) return;
    const state = event?.state === 'pause' ? 'pause' : event?.state === 'resume' ? 'resume' : null;
    if (!state) return;
    if (state === 'pause') {
      handlePause();
    }
    options.onLifecycle?.(state);
  }

  async function ensureListeners(): Promise<boolean> {
    if (headingListener) return true;
    try {
      headingListener = await plugin.addListener('heading', handleReading);
      if (options.onLifecycle && !lifecycleListener) {
        lifecycleListener = await plugin.addListener('lifecycle', handleLifecycle);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function removeListeners(): Promise<void> {
    const heading = headingListener;
    const lifecycle = lifecycleListener;
    headingListener = null;
    lifecycleListener = null;
    if (heading) {
      try {
        await heading.remove();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (lifecycle) {
      try {
        await lifecycle.remove();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  return {
    async getAvailability(): Promise<CompassAvailability> {
      if (!isNative()) return UNAVAILABLE;
      try {
        const result = await plugin.getAvailability();
        if (!result || !isMode(result.mode)) return UNAVAILABLE;
        return {
          available: result.available === true && result.mode !== 'unavailable',
          mode: result.mode,
          hasRotationVector: result.hasRotationVector === true,
          hasAccelerometer: result.hasAccelerometer === true,
          hasMagnetometer: result.hasMagnetometer === true,
        };
      } catch {
        return UNAVAILABLE;
      }
    },

    start(rateHz: number = COMPASS_INLINE_RATE_HZ): Promise<boolean> {
      // A disposed page must never bring the shared sensors back.
      if (disposed) return Promise.resolve(false);
      return enqueue(async () => {
        if (!isNative() || disposed) return false;
        const myGeneration = ++generation;
        const resumed = running;
        // Frames are not trusted until the native side reports this start's generation.
        nativeGeneration = null;
        const attached = await ensureListeners();
        // A disposed page, or a start a pause / newer start superseded, is dropped here
        // and again inside the shared ownership op, before it can reach the bridge.
        const isStillWanted = () => !disposed && myGeneration === generation;
        if (!attached || !isStillWanted()) {
          if (isStillWanted()) retractReading('START_FAILED');
          return false;
        }
        let startedGeneration: number | null;
        try {
          startedGeneration = await claimSharedStream(rateHz, isStillWanted);
        } catch (error) {
          if (!isStillWanted()) {
            return false;
          }
          // A start queued before a background pause is dropped by the native side.
          if ((error as { code?: unknown } | null)?.code === 'APP_BACKGROUND') {
            handlePause();
          } else {
            retractReading('START_FAILED');
          }
          return false;
        }
        if (!isStillWanted()) {
          // A pause or dispose happened while the bridge call was in flight: hand the
          // claim back and stop the sensors only when no other page still owns them.
          await releaseClaim();
          return false;
        }
        if (startedGeneration === null) {
          retractReading('START_FAILED');
          return false;
        }
        nativeGeneration = startedGeneration;
        running = true;
        if (!resumed) {
          // A new session: the previous reading (live or retracted) is not its first frame.
          lastReading = null;
        }
        staleNotified = false;
        startStaleWatchdog();
        return true;
      });
    },

    stop(): Promise<void> {
      return enqueue(async () => {
        generation++;
        nativeGeneration = null;
        running = false;
        stopStaleWatchdog();
        // The old direction is retracted at once; the page keeps its locked target.
        retractReading('STOPPED');
        // Both the window flag and the sensors may still be shared with another page.
        await releaseKeepAwake();
        await releaseClaim();
      });
    },

    applyLocation(fix: CompassLocationInput | null | undefined): Promise<boolean> {
      return enqueue(async () => {
        if (!isNative()) return false;
        const location = toCompassLocation(fix);
        // The correction never outlives its position.
        if (!location || location.expiresAtMs <= now()) return false;
        const key = `${location.lat.toFixed(5)},${location.lng.toFixed(5)},${location.altitude ?? ''}`;
        // The same coordinates only skip the bridge while the applied correction is
        // at least as new; a fresh fix there renews the expiry.
        if (key === appliedLocationKey && location.expiresAtMs <= appliedLocationExpiresAtMs) {
          return true;
        }
        try {
          const result = await plugin.setLocation(location);
          if (result?.applied === true) {
            appliedLocationKey = key;
            appliedLocationExpiresAtMs = location.expiresAtMs;
            return true;
          }
          return false;
        } catch {
          return false;
        }
      });
    },

    setKeepScreenOn(enabled: boolean): Promise<boolean> {
      return enqueue(async () => {
        if (!isNative() || disposed) return false;
        if (!enabled) {
          // Dropping the request is enough: the flag clears once nobody asks for it.
          await releaseKeepAwake();
          return true;
        }
        try {
          const result = await plugin.setKeepScreenOn({ enabled: true });
          if (result?.enabled !== true) return false;
          keepAwakeClaims.add(claim);
          if (disposed) {
            // The page went away while the bridge call was in flight.
            await releaseKeepAwake();
            return false;
          }
          return true;
        } catch {
          return false;
        }
      });
    },

    isRunning(): boolean {
      return running;
    },

    dispose(): Promise<void> {
      // Set before the queued teardown so a later (or still queued) start can never revive it.
      disposed = true;
      return enqueue(async () => {
        generation++;
        nativeGeneration = null;
        running = false;
        staleNotified = false;
        lastReading = null;
        stopStaleWatchdog();
        // Leaving the page must not leave the window pinned on for the next page.
        await releaseKeepAwake();
        await releaseClaim();
        await removeListeners();
      });
    },
  };
}
