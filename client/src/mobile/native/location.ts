import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

type GpsProvider = 'gps' | 'network' | 'mock' | 'unknown';

export interface GeoFix {
  lat: number;
  lng: number;
  accuracy: number;
  timestamp: number;
  receivedAt?: number;
  provider: GpsProvider;
}

interface ProviderStatus {
  hasFinePermission: boolean;
  hasCoarsePermission: boolean;
  hasPermission: boolean;
  hasNotificationPermission?: boolean;
  gpsEnabled: boolean;
  networkEnabled: boolean;
  watching: boolean;
}

type NativeGpsPermissionState = 'prompt' | 'prompt-with-rationale' | 'granted' | 'denied';

interface NativeGpsPermissionStatus {
  location: NativeGpsPermissionState;
  notifications?: NativeGpsPermissionState;
}

export type TrackProbeState = 'IDLE' | 'RUNNING' | 'STOPPING' | 'STOPPED' | 'UNAVAILABLE';

export type FineLocationTrackingStatus = NativeGpsPermissionState | 'coarse-only' | 'unavailable';

export interface FineLocationForTrackingOutcome {
  granted: boolean;
  hasFinePermission: boolean;
  status: FineLocationTrackingStatus;
}

export interface NotificationPermissionOutcome {
  granted: boolean;
  status: 'granted' | 'denied' | 'unavailable';
}

export type TrackProbeBlockReason =
  | 'FINE_LOCATION_REQUIRED'
  | 'COARSE_ONLY_REJECTED'
  | 'NOTIFICATION_PERMISSION_REQUIRED'
  | 'UNAVAILABLE';

export interface TrackProbePermissionOutcome {
  ready: boolean;
  fineLocation: FineLocationForTrackingOutcome;
  notifications: NotificationPermissionOutcome;
  reason?: TrackProbeBlockReason;
}

export interface TrackProbeStartOptions {
  minTimeMs?: number;
  minDistanceM?: number;
}

export interface TrackProbeStartResult {
  started: boolean;
  alreadyRunning?: boolean;
  reason?: TrackProbeBlockReason;
}

export interface TrackProbeStopResult {
  stopped: boolean;
  state: TrackProbeState;
  reason: string;
  bootId: string | null;
  segmentFile: string | null;
  pointCount: number;
  stopRecordFile: string | null;
}

export interface TrackProbeStatus {
  state: TrackProbeState;
  recording: boolean;
  bootId: string | null;
  segmentFile: string | null;
  pointCount: number;
  stopReason: string | null;
  stopRecordFile: string | null;
}

interface NativeGpsPlugin {
  checkPermissions(): Promise<NativeGpsPermissionStatus>;
  requestPermissions(options?: {
    permissions?: ('location' | 'notifications')[];
  }): Promise<NativeGpsPermissionStatus>;
  getProviderStatus(): Promise<ProviderStatus>;
  startWatch(options?: { minTimeMs?: number; minDistanceM?: number }): Promise<{
    watching: boolean;
    gpsRegistered: boolean;
    networkRegistered: boolean;
    gpsEnabled: boolean;
    networkEnabled: boolean;
  }>;
  stopWatch(): Promise<{ watching: boolean }>;
  getLastPosition(options?: { maxAgeMs?: number }): Promise<{
    fix: GeoFix | null;
    reason?: string;
  }>;
  getCurrentPosition(options?: { timeoutMs?: number; maxAgeMs?: number }): Promise<{
    fix: GeoFix | null;
    reason?: string;
  }>;
  startTrackProbe(options?: TrackProbeStartOptions): Promise<TrackProbeStartResult>;
  stopTrackProbe(options?: { reason?: string }): Promise<TrackProbeStopResult>;
  getTrackProbeStatus(): Promise<TrackProbeStatus>;
  addListener(
    eventName: 'locationUpdate',
    listenerFunc: (fix: GeoFix) => void,
  ): Promise<PluginListenerHandle>;
}

export interface MockGpsConfig {
  enabled: boolean;
  lat: number;
  lng: number;
  accuracy?: number;
}

export interface LocationWatchHandle {
  stop: () => Promise<void>;
}

const DEFAULT_FIX_MAX_AGE_MS = 10_000;
const FUTURE_SKEW_TOLERANCE_MS = 5_000;
const MOCK_GPS_PREF_KEY = 'orienteering.mock_gps';

const NativeGps = registerPlugin<NativeGpsPlugin>('NativeGps');

/** Wall-clock instant a fix is counted from: arrival time when known, else the provider timestamp. */
export function effectiveFixTimeMs(fix: { timestamp: number; receivedAt?: number }): number {
  return typeof fix.receivedAt === 'number' && fix.receivedAt > 0 ? fix.receivedAt : fix.timestamp;
}

function isValidGeoFix(fix: GeoFix | null | undefined): fix is GeoFix {
  if (!fix) return false;
  if (!Number.isFinite(fix.lat) || fix.lat < -90 || fix.lat > 90) return false;
  if (!Number.isFinite(fix.lng) || fix.lng < -180 || fix.lng > 180) return false;
  if (!Number.isFinite(fix.accuracy) || fix.accuracy < 0) return false;
  const ts = effectiveFixTimeMs(fix);
  return Number.isFinite(ts) && ts > 0;
}

function providerRank(provider: GpsProvider | string): number {
  if (provider === 'gps') return 3;
  if (provider === 'mock') return 2;
  if (provider === 'network') return 1;
  return 0;
}

/**
 * Selects the best valid fix within maxAgeMs:
 * 1. Lower accuracy (meters) wins.
 * 2. On equal accuracy, gps > mock > network > unknown.
 * 3. On further tie, newer effective timestamp wins.
 */
export function selectBestFix(
  fixes: readonly (GeoFix | null | undefined)[],
  nowMs: number = Date.now(),
  maxAgeMs: number = DEFAULT_FIX_MAX_AGE_MS,
  filter?: (fix: GeoFix) => boolean,
): GeoFix | null {
  if (maxAgeMs < 0) return null;
  let best: GeoFix | null = null;

  for (const candidate of fixes) {
    if (!isValidGeoFix(candidate)) continue;
    if (filter && !filter(candidate)) continue;
    const ageMs = nowMs - effectiveFixTimeMs(candidate);
    if (ageMs < -FUTURE_SKEW_TOLERANCE_MS || ageMs > maxAgeMs) continue;

    if (!best) {
      best = candidate;
      continue;
    }

    if (candidate.accuracy !== best.accuracy) {
      if (candidate.accuracy < best.accuracy) best = candidate;
      continue;
    }

    const candRank = providerRank(candidate.provider);
    const bestRank = providerRank(best.provider);
    if (candRank !== bestRank) {
      if (candRank > bestRank) best = candidate;
      continue;
    }

    if (effectiveFixTimeMs(candidate) > effectiveFixTimeMs(best)) {
      best = candidate;
    }
  }

  return best;
}

export class FixBuffer {
  private readonly items: GeoFix[] = [];

  constructor(
    private readonly maxSize: number = 50,
    private readonly retentionMs: number = 60_000,
  ) {}

  push(fix: GeoFix, nowMs: number = Date.now()): void {
    if (!isValidGeoFix(fix)) return;
    this.items.push(fix);
    this.prune(nowMs);
  }

  prune(nowMs: number = Date.now()): void {
    while (this.items.length > this.maxSize) {
      this.items.shift();
    }
    while (
      this.items.length > 0 &&
      nowMs - effectiveFixTimeMs(this.items[0]) > this.retentionMs
    ) {
      this.items.shift();
    }
  }

  getBest(
    nowMs: number = Date.now(),
    maxAgeMs: number = DEFAULT_FIX_MAX_AGE_MS,
    filter?: (fix: GeoFix) => boolean,
  ): GeoFix | null {
    this.prune(nowMs);
    return selectBestFix(this.items, nowMs, maxAgeMs, filter);
  }

  clear(): void {
    this.items.length = 0;
  }

  size(): number {
    return this.items.length;
  }
}

const sharedFixBuffer = new FixBuffer();

/**
 * Compass-only cache window. Declination drifts very slowly, so the compass may
 * reuse a cached position far longer than the 10s check-in window; the check-in
 * default {@link DEFAULT_FIX_MAX_AGE_MS} is untouched.
 */
export const COMPASS_FIX_MAX_AGE_MS = 60_000;

/**
 * Cached position for the offline true-north correction. Only real providers are
 * returned: a simulated (`mock`) fix is never used to correct a heading, no
 * permission is requested and no extra listener is started.
 */
export function getCachedNonMockFix(
  nowMs: number = Date.now(),
  maxAgeMs: number = COMPASS_FIX_MAX_AGE_MS,
): GeoFix | null {
  return sharedFixBuffer.getBest(nowMs, maxAgeMs, (fix) => fix.provider !== 'mock');
}

export interface MockEnvLike {
  DEV?: boolean;
  VITE_ENABLE_MOCK_GPS?: string;
}

export function isMockGpsAllowed(env?: MockEnvLike): boolean {
  const source: MockEnvLike =
    env ?? ((import.meta as unknown as { env?: MockEnvLike }).env ?? {});
  return source.DEV === true || source.VITE_ENABLE_MOCK_GPS === 'true';
}

export function buildMockFix(config: MockGpsConfig, nowMs: number = Date.now()): GeoFix | null {
  const candidate: GeoFix = {
    lat: config.lat,
    lng: config.lng,
    accuracy: config.accuracy ?? 5,
    timestamp: nowMs,
    receivedAt: nowMs,
    provider: 'mock',
  };
  return isValidGeoFix(candidate) ? candidate : null;
}

async function getMockGpsConfig(env?: MockEnvLike): Promise<MockGpsConfig | null> {
  if (!isMockGpsAllowed(env)) return null;
  try {
    const { value } = await Preferences.get({ key: MOCK_GPS_PREF_KEY });
    if (!value) return null;
    const parsed = JSON.parse(value) as Partial<MockGpsConfig>;
    if (
      typeof parsed.enabled !== 'boolean' ||
      typeof parsed.lat !== 'number' ||
      typeof parsed.lng !== 'number'
    ) {
      return null;
    }
    return {
      enabled: parsed.enabled,
      lat: parsed.lat,
      lng: parsed.lng,
      accuracy: typeof parsed.accuracy === 'number' ? parsed.accuracy : 5,
    };
  } catch {
    return null;
  }
}

export async function setMockGpsConfig(
  config: MockGpsConfig | null,
  env?: MockEnvLike,
): Promise<boolean> {
  if (!isMockGpsAllowed(env)) return false;
  if (!config) {
    await Preferences.remove({ key: MOCK_GPS_PREF_KEY });
    return true;
  }
  const normalized = buildMockFix(config);
  if (!normalized) {
    throw new Error('Invalid mock GPS coordinates or accuracy');
  }
  await Preferences.set({
    key: MOCK_GPS_PREF_KEY,
    value: JSON.stringify({
      enabled: config.enabled,
      lat: normalized.lat,
      lng: normalized.lng,
      accuracy: normalized.accuracy,
    }),
  });
  return true;
}

type LocationPermissionStatus = NativeGpsPermissionStatus['location'] | 'unavailable';

export interface LocationPermissionOutcome {
  granted: boolean;
  status: LocationPermissionStatus;
}

let permissionRequestedThisSession = false;
let permissionRequestInFlight: Promise<LocationPermissionOutcome> | null = null;

/** Clears the one-prompt-per-session guard (tests and a fresh app session). */
export function resetLocationPermissionPromptState(): void {
  permissionRequestedThisSession = false;
  permissionRequestInFlight = null;
}

/**
 * Foreground location permission for the check-in flow.
 * - Already granted (including COARSE-only) → reuse it without prompting.
 * - First use and never asked → open the system dialog once per app session.
 * - Denied / already asked → return without prompting again so the runner can keep
 *   taking photos and confirming controls on the OCR fallback.
 * Concurrent callers share one request so a remount cannot open a second dialog.
 */
export function ensureLocationPermission(): Promise<LocationPermissionOutcome> {
  if (permissionRequestInFlight) {
    return permissionRequestInFlight;
  }
  const attempt = readLocationPermission();
  permissionRequestInFlight = attempt;
  void attempt.finally(() => {
    if (permissionRequestInFlight === attempt) {
      permissionRequestInFlight = null;
    }
  });
  return attempt;
}

async function readLocationPermission(): Promise<LocationPermissionOutcome> {
  if (!Capacitor.isNativePlatform()) {
    return { granted: false, status: 'unavailable' };
  }
  try {
    const current = await NativeGps.checkPermissions();
    if (current.location === 'granted') {
      return { granted: true, status: 'granted' };
    }

    // Android 12+ may only grant COARSE while FINE is denied; Capacitor can still
    // report a prompt state even though a usable provider permission exists.
    const providerStatus = await NativeGps.getProviderStatus();
    if (providerStatus.hasPermission) {
      return { granted: true, status: 'granted' };
    }

    if (current.location !== 'prompt') {
      return { granted: false, status: current.location };
    }
    if (permissionRequestedThisSession) {
      return { granted: false, status: 'denied' };
    }

    permissionRequestedThisSession = true;
    // Explicitly request only the location alias: the plugin also declares
    // POST_NOTIFICATIONS for the track probe, which must not prompt during
    // ordinary check-in flows.
    const requested = await NativeGps.requestPermissions({ permissions: ['location'] });
    if (requested.location === 'granted') {
      return { granted: true, status: 'granted' };
    }
    const afterRequest = await NativeGps.getProviderStatus();
    return {
      granted: afterRequest.hasPermission,
      status: afterRequest.hasPermission ? 'granted' : requested.location,
    };
  } catch {
    return { granted: false, status: 'denied' };
  }
}

/**
 * Strict fine-location permission check for the team-mode track probe.
 *
 * Unlike the check-in flow, COARSE-only is never accepted: every success path
 * is gated on `getProviderStatus().hasFinePermission === true`. The system
 * prompt is only opened while the location alias is still in a prompt state.
 */
export async function ensureFineLocationForTracking(): Promise<FineLocationForTrackingOutcome> {
  if (!Capacitor.isNativePlatform()) {
    return { granted: false, hasFinePermission: false, status: 'unavailable' };
  }
  try {
    const initial = await NativeGps.getProviderStatus();
    if (initial.hasFinePermission === true) {
      return { granted: true, hasFinePermission: true, status: 'granted' };
    }

    let permission = await NativeGps.checkPermissions();
    if (permission.location === 'prompt' || permission.location === 'prompt-with-rationale') {
      permission = await NativeGps.requestPermissions({ permissions: ['location'] });
    }

    const after = await NativeGps.getProviderStatus();
    if (after.hasFinePermission === true) {
      return { granted: true, hasFinePermission: true, status: 'granted' };
    }
    if (after.hasCoarsePermission === true || permission.location === 'granted') {
      return { granted: false, hasFinePermission: false, status: 'coarse-only' };
    }
    return {
      granted: false,
      hasFinePermission: false,
      status: permission.location === 'denied' ? 'denied' : permission.location,
    };
  } catch {
    return { granted: false, hasFinePermission: false, status: 'denied' };
  }
}

/**
 * Requests POST_NOTIFICATIONS at runtime for the foreground track probe.
 * Older Android versions where the permission is install-time are reported as
 * granted by the native provider status and never open a prompt here.
 */
export async function ensureNotificationPermissionForTracking(): Promise<NotificationPermissionOutcome> {
  if (!Capacitor.isNativePlatform()) {
    return { granted: false, status: 'unavailable' };
  }
  try {
    const provider = await NativeGps.getProviderStatus();
    if (provider.hasNotificationPermission === true) {
      return { granted: true, status: 'granted' };
    }

    let status = (await NativeGps.checkPermissions()).notifications;
    if (status === 'granted') {
      return { granted: true, status: 'granted' };
    }
    if (status !== 'prompt' && status !== 'prompt-with-rationale') {
      return { granted: false, status: 'denied' };
    }

    const requested = await NativeGps.requestPermissions({ permissions: ['notifications'] });
    status = requested.notifications;
    return status === 'granted'
      ? { granted: true, status: 'granted' }
      : { granted: false, status: 'denied' };
  } catch {
    return { granted: false, status: 'denied' };
  }
}

export async function ensureTrackProbePermissions(): Promise<TrackProbePermissionOutcome> {
  const fineLocation = await ensureFineLocationForTracking();
  if (!fineLocation.granted) {
    let reason: TrackProbeBlockReason = 'FINE_LOCATION_REQUIRED';
    if (fineLocation.status === 'coarse-only') {
      reason = 'COARSE_ONLY_REJECTED';
    } else if (fineLocation.status === 'unavailable') {
      reason = 'UNAVAILABLE';
    }
    return {
      ready: false,
      fineLocation,
      notifications: { granted: false, status: 'unavailable' },
      reason,
    };
  }

  const notifications = await ensureNotificationPermissionForTracking();
  if (!notifications.granted) {
    return {
      ready: false,
      fineLocation,
      notifications,
      reason: 'NOTIFICATION_PERMISSION_REQUIRED',
    };
  }
  return { ready: true, fineLocation, notifications };
}

/**
 * Probe bridge: requests the strict fine-location + notification permissions
 * before asking the native plugin to start the foreground service from the
 * visible Activity. No business page calls this in the R1 spike.
 */
export async function startTrackProbe(
  options?: TrackProbeStartOptions,
): Promise<TrackProbeStartResult> {
  const permissions = await ensureTrackProbePermissions();
  if (!permissions.ready) {
    return { started: false, reason: permissions.reason ?? 'FINE_LOCATION_REQUIRED' };
  }
  const result = await NativeGps.startTrackProbe(options);
  return {
    started: result.started === true,
    alreadyRunning: result.alreadyRunning === true,
  };
}

/**
 * Stops the probe. The promise resolves only when the native side has finished
 * unregistering, flushing, closing the segment handle, persisting the reason
 * and removing the foreground notification. `stopped` is false when no
 * recording was active (state IDLE/STOPPED, reason NOT_RUNNING), which keeps a
 * repeated stop idempotent without claiming it terminated a session.
 */
export async function stopTrackProbe(reason: string = 'USER_STOP'): Promise<TrackProbeStopResult> {
  if (!Capacitor.isNativePlatform()) {
    return {
      stopped: false,
      state: 'UNAVAILABLE',
      reason: 'UNAVAILABLE',
      bootId: null,
      segmentFile: null,
      pointCount: 0,
      stopRecordFile: null,
    };
  }
  return NativeGps.stopTrackProbe({ reason });
}

export async function getTrackProbeStatus(): Promise<TrackProbeStatus> {
  if (!Capacitor.isNativePlatform()) {
    return {
      state: 'UNAVAILABLE',
      recording: false,
      bootId: null,
      segmentFile: null,
      pointCount: 0,
      stopReason: null,
      stopRecordFile: null,
    };
  }
  return NativeGps.getTrackProbeStatus();
}

/** Returns the native writer's active segment relative path while recording. */
export async function getActiveTrackSegmentFile(): Promise<string | null> {
  const status = await getTrackProbeStatus();
  if (!status.recording || status.state !== 'RUNNING') {
    return null;
  }
  return status.segmentFile;
}

type WatchSubscriber = (fix: GeoFix) => void;

interface ActiveWatchSession {
  mode: 'native' | 'mock';
  listener?: PluginListenerHandle;
  timer?: ReturnType<typeof setInterval>;
  mockConfig?: MockGpsConfig;
}

const watchSubscribers = new Set<WatchSubscriber>();
let activeWatchSession: ActiveWatchSession | null = null;
let watchOpChain: Promise<unknown> = Promise.resolve();

function enqueueWatchOp<T>(op: () => Promise<T>): Promise<T> {
  const next = watchOpChain.then(op, op);
  watchOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function teardownActiveWatchSession(): Promise<void> {
  const session = activeWatchSession;
  activeWatchSession = null;
  if (!session) return;

  if (session.timer !== undefined) {
    clearInterval(session.timer);
  }
  if (session.listener) {
    try {
      await session.listener.remove();
    } catch {
      // Ignore cleanup errors during teardown.
    }
  }
  if (session.mode === 'native') {
    try {
      await NativeGps.stopWatch();
    } catch {
      // Ignore stop errors during teardown.
    }
  }
}

function broadcastFix(fix: GeoFix): void {
  sharedFixBuffer.push(fix);
  for (const subscriber of Array.from(watchSubscribers)) {
    subscriber(fix);
  }
}

export async function startLocationWatch(
  onFix?: (fix: GeoFix) => void,
  options?: { minTimeMs?: number; minDistanceM?: number },
): Promise<LocationWatchHandle> {
  const subscriber: WatchSubscriber = (fix) => {
    onFix?.(fix);
  };

  let attached = false;

  await enqueueWatchOp(async () => {
    const mock = await getMockGpsConfig();
    const desiredMode: 'mock' | 'native' | 'none' = mock?.enabled
      ? 'mock'
      : Capacitor.isNativePlatform()
        ? 'native'
        : 'none';

    if (desiredMode === 'none') {
      return;
    }

    if (activeWatchSession && activeWatchSession.mode !== desiredMode) {
      await teardownActiveWatchSession();
    }

    if (desiredMode === 'mock' && mock) {
      watchSubscribers.add(subscriber);
      attached = true;

      const immediate = buildMockFix(mock, Date.now());
      if (immediate) {
        sharedFixBuffer.push(immediate);
        subscriber(immediate);
      }

      if (!activeWatchSession) {
        const intervalMs = Math.max(500, options?.minTimeMs ?? 1_000);
        const session: ActiveWatchSession = {
          mode: 'mock',
          mockConfig: mock,
        };
        session.timer = setInterval(() => {
          const currentMock = session.mockConfig;
          if (!currentMock) return;
          const fix = buildMockFix(currentMock, Date.now());
          if (fix) {
            broadcastFix(fix);
          }
        }, intervalMs);
        activeWatchSession = session;
      } else {
        activeWatchSession.mockConfig = mock;
      }
      return;
    }

    // Native mode: share a single NativeGps listener + startWatch across all JS subscribers.
    watchSubscribers.add(subscriber);
    if (!activeWatchSession) {
      let listener: PluginListenerHandle | undefined;
      try {
        listener = await NativeGps.addListener('locationUpdate', (fix) => {
          const enriched: GeoFix = { ...fix, receivedAt: fix.receivedAt ?? Date.now() };
          broadcastFix(enriched);
        });
        await NativeGps.startWatch(options);
        activeWatchSession = { mode: 'native', listener };
      } catch (err) {
        watchSubscribers.delete(subscriber);
        if (listener) {
          try {
            await listener.remove();
          } catch {
            // Ignore cleanup errors during rollback.
          }
        }
        throw err;
      }
    }
    attached = true;
  });

  let stopped = false;
  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (!attached) return;

      await enqueueWatchOp(async () => {
        watchSubscribers.delete(subscriber);
        if (watchSubscribers.size === 0 && activeWatchSession) {
          await teardownActiveWatchSession();
        }
      });
    },
  };
}

export interface LocationWatchSession {
  /** Starts the shared watch when permission (or mock GPS) is available. */
  start: () => Promise<boolean>;
  /** Releases this session's subscription; safe to call while start() is still in flight. */
  stop: () => Promise<void>;
}

/**
 * Orchestrates permission + watch for the active check-in flow.
 * One instance per mounted race page ensures:
 * - permission is requested once and only on first use (mock GPS bypasses it);
 * - the native listener is ref-counted, so re-entering the flow or coming back from
 *   the external camera never stacks duplicate subscriptions;
 * - stop() during an in-flight start() tears the just-created watch down again.
 */
export function createLocationWatchSession(
  onFix?: (fix: GeoFix) => void,
): LocationWatchSession {
  let stopped = false;
  let started = false;
  let handle: LocationWatchHandle | null = null;

  return {
    async start(): Promise<boolean> {
      if (started) {
        return handle !== null;
      }
      started = true;

      const mock = await getMockGpsConfig();
      if (!mock?.enabled) {
        const permission = await ensureLocationPermission();
        if (!permission.granted) {
          return false;
        }
      }
      if (stopped) {
        return false;
      }

      try {
        const next = await startLocationWatch(onFix);
        if (stopped) {
          await next.stop().catch(() => undefined);
          return false;
        }
        handle = next;
        return true;
      } catch {
        // Provider disabled or watch failure: keep the OCR fallback running.
        return false;
      }
    },
    async stop(): Promise<void> {
      stopped = true;
      const current = handle;
      handle = null;
      if (current) {
        await current.stop().catch(() => undefined);
      }
    },
  };
}

/**
 * Returns the best recent fix within maxAgeMs (default 10s).
 * Never throws on permission denial or missing signal: returns null so photo capture is never blocked.
 */
export async function getBestRecentFix(
  maxAgeMs: number = DEFAULT_FIX_MAX_AGE_MS,
): Promise<GeoFix | null> {
  const mock = await getMockGpsConfig();
  if (mock?.enabled) {
    return buildMockFix(mock, Date.now());
  }

  const nowMs = Date.now();
  const candidates: (GeoFix | null)[] = [sharedFixBuffer.getBest(nowMs, maxAgeMs)];

  if (Capacitor.isNativePlatform()) {
    try {
      const res = await NativeGps.getLastPosition({ maxAgeMs });
      if (res?.fix) {
        candidates.push(res.fix);
      }
    } catch {
      // Non-blocking per spec: leave coordinates null if native lookup fails.
    }
  }

  return selectBestFix(candidates, nowMs, maxAgeMs);
}

export async function getCurrentFix(options?: {
  timeoutMs?: number;
  maxAgeMs?: number;
}): Promise<GeoFix | null> {
  const mock = await getMockGpsConfig();
  if (mock?.enabled) {
    return buildMockFix(mock, Date.now());
  }
  if (!Capacitor.isNativePlatform()) {
    return null;
  }
  try {
    const res = await NativeGps.getCurrentPosition(options);
    if (res?.fix && isValidGeoFix(res.fix)) {
      const enriched: GeoFix = { ...res.fix, receivedAt: res.fix.receivedAt ?? Date.now() };
      sharedFixBuffer.push(enriched);
      return enriched;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearFixBuffer(): void {
  sharedFixBuffer.clear();
}
