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
export type CompassInvalidationReason =
  | 'STOPPED'
  | 'PAUSED'
  | 'STALE'
  | 'NO_SAMPLE'
  | 'START_FAILED';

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

/**
 * The one push rate for every page. The native side always samples at
 * `SENSOR_DELAY_GAME`; the rate only sets the bridge throttle, so a single fixed
 * value keeps the inline card and the fullscreen dial identical and removes the
 * generation churn a rate switch used to cause.
 */
export const COMPASS_RATE_HZ = 20;
/**
 * A frame older than this is never a live direction. The JS side owns the only
 * watchdog: the native side keeps just the degraded dual-stream guard.
 */
export const COMPASS_STALE_TIMEOUT_MS = 1_500;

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
  return timestamp > 0 && timestamp <= nowMs && nowMs - timestamp <= COMPASS_STALE_TIMEOUT_MS;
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
  /** Idempotent: starts the shared stream or joins the one that is already running. */
  start(): Promise<boolean>;
  /** Idempotent: safe while a start is still in flight. */
  stop(): Promise<void>;
  applyLocation(fix: CompassLocationInput | null | undefined): Promise<boolean>;
  setKeepScreenOn(enabled: boolean): Promise<boolean>;
  isRunning(): boolean;
  dispose(): Promise<void>;
}

/**
 * Shared ownership of the one native sensor stream.
 *
 * A route change mounts the next page before the previous one unmounts, so a
 * session that disposes must not switch the sensors off while another page still
 * reads them: every live session holds a claim and only the last release stops
 * the plugin. The stream itself is a single fixed-rate source, so no page can
 * force a restart and there is no rate arbitration left.
 *
 * Three sets describe the whole state:
 * - `liveSessions`: created and not disposed. Every `lifecycle` edge is
 *   dispatched to all of them, so a resume cannot be lost when `pause` cleared
 *   the active set.
 * - `activeSessions`: currently asking for sensor frames.
 * - `awakeSessions`: currently asking for the window keep-screen-on flag.
 *
 * `nativeGeneration` is the only ownership token left: it is `null` while no
 * stream exists, so "reuse the stream" is `nativeGeneration !== null` and a
 * failed start can never let a queued page join a stream that does not exist.
 */
interface BridgeContext {
  plugin: NativeCompassPlugin;
  isNative: () => boolean;
  now: () => number;
  setInterval: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}

interface SessionHandle {
  disposed: boolean;
  running: boolean;
  /** Bumped by every start / stop / dispose / pause so a queued start can tell it is stale. */
  epoch: number;
  /** Last reading handed to the page, live or retracted. */
  lastReading: CompassReading | null;
  readonly onReading: (reading: CompassReading) => void;
  readonly onLifecycle: ((state: 'pause' | 'resume') => void) | undefined;
  readonly plugin: NativeCompassPlugin;
  readonly isNative: () => boolean;
  readonly now: () => number;
  locationChain: Promise<unknown>;
  appliedLocationKey: string | null;
  appliedLocationExpiresAtMs: number;
}

const liveSessions = new Set<SessionHandle>();
const activeSessions = new Set<SessionHandle>();
const awakeSessions = new Set<SessionHandle>();

/**
 * Options of the shared stream. Taken from the first live session and dropped
 * with the last one, so every page of a run shares the same bridge handle.
 */
let bridge: BridgeContext | null = null;
let nativeGeneration: number | null = null;
/** Bumped whenever the native side drops the stream (background pause). */
let lifecycleEpoch = 0;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;
/** Timestamp of the last accepted live frame; the watchdog counts from here. */
let lastFrameAtMs = 0;
let headingListener: PluginListenerHandle | null = null;
let lifecycleListener: PluginListenerHandle | null = null;
/** Serializes start / stop / keep-screen-on so two pages cannot race the bridge. */
let opChain: Promise<unknown> = Promise.resolve();

function withOpChain<T>(op: () => Promise<T>): Promise<T> {
  const next = opChain.then(op, op);
  opChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function stopWatchdog(context: BridgeContext | null): void {
  if (watchdogTimer === null) return;
  (context ?? bridge)?.clearInterval(watchdogTimer);
  watchdogTimer = null;
}

/**
 * Arms the only stale watchdog. It counts from the newest accepted live frame,
 * so low-accuracy calibration frames keep resetting it and the "请校准" hint
 * never flickers against "读数已过期". Firing retracts every active session,
 * including one that never received a first frame.
 */
function armWatchdog(context: BridgeContext, fromMs: number): void {
  stopWatchdog(context);
  const delay = Math.max(1, fromMs + COMPASS_STALE_TIMEOUT_MS - context.now());
  watchdogTimer = context.setInterval(() => {
    // One shot: a further frame re-arms it.
    stopWatchdog(context);
    if (bridge !== context) return;
    const nowMs = context.now();
    for (const handle of activeSessions) {
      if (!handle.running) continue;
      if (handle.lastReading === null) {
        retract(handle, 'NO_SAMPLE', nowMs, true);
      } else if (!isFresh(handle.lastReading.timestamp, nowMs)) {
        retract(handle, 'STALE', nowMs, true);
      }
    }
  }, delay);
}

/** True once the last live direction has already been replaced by an invalidated reading. */
function readingRetracted(handle: SessionHandle): boolean {
  return handle.lastReading !== null && handle.lastReading.stale && !handle.lastReading.headingValid;
}

/**
 * Retracts the last direction immediately: no alignment, no new lock, until a
 * frame of the current stream arrives. `always` reports the retraction even when
 * nothing was ever shown, which is what a failed start and an expired stream
 * need: the page must never sit silently on "传感器未启动".
 */
function retract(
  handle: SessionHandle,
  reason: CompassInvalidationReason,
  nowMs: number,
  always = false,
): void {
  if (!always && (handle.lastReading === null || readingRetracted(handle))) return;
  const previous = handle.lastReading;
  // The north mode of the previous reading is kept so a locked target's label
  // does not jump while the judgement is paused.
  const reading: CompassReading = {
    timestamp: nowMs,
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
  handle.lastReading = reading;
  handle.onReading(reading);
}

/** Publishes one validated frame to a session, keeping the direction monotonic. */
function publish(handle: SessionHandle, reading: CompassReading): void {
  // A retraction blocks queued pre-outage frames. At equal timestamps only
  // allow downgrades, e.g. a tilt warning with the same fallback sample.
  if (handle.lastReading) {
    if (reading.timestamp < handle.lastReading.timestamp) return;
    if (reading.timestamp === handle.lastReading.timestamp && reading.reliable) return;
  }
  handle.lastReading = reading;
  handle.onReading(reading);
}

/**
 * The native side force-stopped every sensor: drop the stream, reset every
 * session to stopped (so a resume can start again) and retract the directions.
 */
function markStreamStopped(context: BridgeContext | null, reason: CompassInvalidationReason): void {
  const nowMs = context?.now() ?? Date.now();
  stopWatchdog(context);
  activeSessions.clear();
  awakeSessions.clear();
  nativeGeneration = null;
  lifecycleEpoch++;
  for (const handle of liveSessions) {
    // Every queued or in-flight start belongs to the stream that just died.
    handle.epoch++;
    handle.running = false;
    retract(handle, reason, nowMs);
  }
}

function handleHeading(raw: unknown): void {
  const context = bridge;
  if (context === null || nativeGeneration === null) return;
  const reading = normalizeCompassReading(raw);
  if (!reading || reading.generation !== nativeGeneration) return;
  const nowMs = context.now();
  if (!isFresh(reading.timestamp, nowMs)) {
    // A queued frame from before an outage must not revive a live direction.
    for (const handle of activeSessions) {
      if (handle.running) retract(handle, 'STALE', nowMs);
    }
    return;
  }
  if (reading.stale) {
    // The native side already judged this frame dead (one leg of the degraded
    // pair went quiet). It is a one-shot retraction: publishing it must not
    // re-arm the watchdog, otherwise the same outage would be re-reported.
    for (const handle of activeSessions) {
      if (handle.running) publish(handle, reading);
    }
    return;
  }
  lastFrameAtMs = reading.timestamp;
  armWatchdog(context, lastFrameAtMs);
  for (const handle of activeSessions) {
    if (handle.running) publish(handle, reading);
  }
}

function handleLifecycle(event: { state?: string } | null | undefined): void {
  const state = event?.state === 'pause' ? 'pause' : event?.state === 'resume' ? 'resume' : null;
  if (!state || bridge === null) return;
  if (state === 'pause') {
    markStreamStopped(bridge, 'PAUSED');
  }
  // Every live session learns about the edge, whether or not it was reading:
  // the page itself decides whether it still wants live readings.
  for (const handle of liveSessions) {
    handle.onLifecycle?.(state);
  }
}

async function ensureListeners(context: BridgeContext): Promise<boolean> {
  if (headingListener !== null) return true;
  try {
    headingListener = await context.plugin.addListener('heading', handleHeading);
    if (lifecycleListener === null) {
      lifecycleListener = await context.plugin.addListener('lifecycle', handleLifecycle);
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

/** Drops this session's keep-screen-on request; the flag clears with the last one. */
async function releaseKeepAwake(handle: SessionHandle, context: BridgeContext): Promise<void> {
  if (!awakeSessions.delete(handle)) return;
  if (awakeSessions.size > 0) return;
  try {
    await context.plugin.setKeepScreenOn({ enabled: false });
  } catch {
    // The native side already cleared the flag when the app went to the background.
  }
}

/** Drops this session's stream claim; the last release stops the sensors. */
async function releaseStream(handle: SessionHandle, context: BridgeContext): Promise<void> {
  if (!activeSessions.delete(handle)) return;
  if (activeSessions.size > 0) return;
  nativeGeneration = null;
  stopWatchdog(context);
  try {
    await context.plugin.stop();
  } catch {
    // The native side is already unregistered on pause.
  }
}

function startSession(handle: SessionHandle): Promise<boolean> {
  const context = bridge;
  if (handle.disposed || context === null) return Promise.resolve(false);
  handle.epoch++;
  const myEpoch = handle.epoch;
  // Join the wanted set before queueing: the stream decision of a page that is
  // still waiting in the chain must already see this claim.
  activeSessions.add(handle);
  return withOpChain(async () => {
    if (!context.isNative() || handle.disposed || handle.epoch !== myEpoch) {
      activeSessions.delete(handle);
      return false;
    }
    if (nativeGeneration !== null) {
      // Somebody already owns the stream: adopt it, never restart it.
      handle.running = true;
      return true;
    }
    const pauseEpoch = lifecycleEpoch;
    if (!(await ensureListeners(context))) {
      if (handle.epoch === myEpoch) {
        activeSessions.delete(handle);
        retract(handle, 'START_FAILED', context.now(), true);
      }
      return false;
    }
    if (handle.disposed || handle.epoch !== myEpoch || !activeSessions.has(handle)) {
      activeSessions.delete(handle);
      return false;
    }
    let result: CompassStartResult | null = null;
    try {
      result = await context.plugin.start({
        rateHz: COMPASS_RATE_HZ,
        staleTimeoutMs: COMPASS_STALE_TIMEOUT_MS,
      });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'APP_BACKGROUND') {
        // The native side refused because the app is in the background: the whole
        // stream state is gone, exactly as if the pause event had arrived first.
        markStreamStopped(context, 'PAUSED');
        return false;
      }
      activeSessions.delete(handle);
      retract(handle, 'START_FAILED', context.now(), true);
      return false;
    }
    const startedGeneration = finiteOrNull(result?.generation);
    if (result?.started !== true || startedGeneration === null) {
      // A failed start must not leave a claim behind: the queued pages would join
      // a stream that does not exist.
      activeSessions.delete(handle);
      retract(handle, 'START_FAILED', context.now(), true);
      return false;
    }
    if (handle.disposed || handle.epoch !== myEpoch) {
      // The page left while the bridge call was in flight. Roll the stream back
      // only when no pause already unregistered it and no other page owns it.
      if (pauseEpoch === lifecycleEpoch && activeSessions.size === 0) {
        nativeGeneration = null;
        stopWatchdog(context);
        try {
          await context.plugin.stop();
        } catch {
          // The native side is already unregistered.
        }
      }
      return false;
    }
    nativeGeneration = startedGeneration;
    handle.running = true;
    lastFrameAtMs = context.now();
    armWatchdog(context, lastFrameAtMs);
    return true;
  });
}

function stopSession(handle: SessionHandle): Promise<void> {
  const context = bridge;
  handle.epoch++;
  handle.running = false;
  if (context) retract(handle, 'STOPPED', context.now());
  return withOpChain(async () => {
    if (!context) return;
    // Both the window flag and the sensors may still be shared with another page.
    await releaseKeepAwake(handle, context);
    await releaseStream(handle, context);
  });
}

/**
 * One compass session per mounted page. All sessions share exactly one native
 * stream through {@link liveSessions} / {@link activeSessions} /
 * {@link awakeSessions}: the first start claims it, the last release stops it,
 * and a disposed session can never bring it back. A start that a stop, a
 * dispose or a background pause superseded is rolled back instead of leaving a
 * sensor listener behind. Every stop, pause or failed start retracts the last
 * reading (never the page's locked target), and only frames of the current
 * native generation are accepted.
 */
export function createCompassSession(options: CompassSessionOptions): CompassSession {
  const handle: SessionHandle = {
    disposed: false,
    running: false,
    epoch: 0,
    lastReading: null,
    onReading: options.onReading,
    onLifecycle: options.onLifecycle,
    plugin: options.plugin ?? NativeCompass,
    isNative: options.isNative ?? (() => Capacitor.isNativePlatform()),
    now: options.now ?? (() => Date.now()),
    locationChain: Promise.resolve(),
    appliedLocationKey: null,
    appliedLocationExpiresAtMs: 0,
  };

  liveSessions.add(handle);
  if (bridge === null) {
    bridge = {
      plugin: options.plugin ?? NativeCompass,
      isNative: options.isNative ?? (() => Capacitor.isNativePlatform()),
      now: options.now ?? (() => Date.now()),
      setInterval: options.setInterval ?? ((handler, ms) => setInterval(handler, ms)),
      clearInterval: options.clearInterval ?? ((timer) => clearInterval(timer)),
    };
  }

  function withLocationChain<T>(op: () => Promise<T>): Promise<T> {
    const next = handle.locationChain.then(op, op);
    handle.locationChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    async getAvailability(): Promise<CompassAvailability> {
      if (!handle.isNative()) return UNAVAILABLE;
      try {
        const result = await handle.plugin.getAvailability();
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

    start(): Promise<boolean> {
      return startSession(handle);
    },

    stop(): Promise<void> {
      return stopSession(handle);
    },

    applyLocation(fix: CompassLocationInput | null | undefined): Promise<boolean> {
      return withLocationChain(async () => {
        if (!handle.isNative()) return false;
        const location = toCompassLocation(fix);
        // The correction never outlives its position.
        if (!location || location.expiresAtMs <= handle.now()) return false;
        const key = `${location.lat.toFixed(5)},${location.lng.toFixed(5)},${location.altitude ?? ''}`;
        // The same coordinates only skip the bridge while the applied correction is
        // at least as new; a fresh fix there renews the expiry.
        if (key === handle.appliedLocationKey && location.expiresAtMs <= handle.appliedLocationExpiresAtMs) {
          return true;
        }
        try {
          const result = await handle.plugin.setLocation(location);
          if (result?.applied === true) {
            handle.appliedLocationKey = key;
            handle.appliedLocationExpiresAtMs = location.expiresAtMs;
            return true;
          }
          return false;
        } catch {
          return false;
        }
      });
    },

    setKeepScreenOn(enabled: boolean): Promise<boolean> {
      const context = bridge;
      if (!handle.isNative()) return Promise.resolve(false);
      if (!enabled) {
        if (!context) return Promise.resolve(true);
        return withOpChain(async () => {
          // Dropping the request is enough: the flag clears once nobody asks for it.
          await releaseKeepAwake(handle, context);
          return true;
        });
      }
      if (handle.disposed || !context) return Promise.resolve(false);
      return withOpChain(async () => {
        if (handle.disposed) return false;
        try {
          const result = await context.plugin.setKeepScreenOn({ enabled: true });
          if (result?.enabled !== true) return false;
          awakeSessions.add(handle);
          if (handle.disposed) {
            // The page went away while the bridge call was in flight.
            await releaseKeepAwake(handle, context);
            return false;
          }
          return true;
        } catch {
          return false;
        }
      });
    },

    isRunning(): boolean {
      return handle.running;
    },

    dispose(): Promise<void> {
      const context = bridge;
      // Set before the queued teardown so a later (or still queued) start can never revive it.
      handle.disposed = true;
      handle.epoch++;
      handle.running = false;
      handle.lastReading = null;
      liveSessions.delete(handle);
      const lastLiveSession = liveSessions.size === 0;
      if (lastLiveSession && bridge === context) {
        bridge = null;
      }
      return withOpChain(async () => {
        if (!context) return;
        // Leaving the page must not leave the window pinned on for the next page.
        await releaseKeepAwake(handle, context);
        await releaseStream(handle, context);
        if (liveSessions.size === 0) {
          await removeListeners();
        }
      });
    },
  };
}
