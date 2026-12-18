import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type MockPermissionState = 'prompt' | 'prompt-with-rationale' | 'granted' | 'denied';

interface MockPermissionStatus {
  location?: MockPermissionState;
  notifications?: MockPermissionState;
}

interface MockTrackProbeStartResult {
  started: boolean;
  alreadyRunning?: boolean;
}

interface MockTrackProbeStopResult {
  stopped: boolean;
  state: string;
  reason: string;
  bootId: string | null;
  segmentFile: string | null;
  pointCount: number;
  stopRecordFile: string | null;
}

interface MockTrackProbeStatus {
  state: string;
  recording: boolean;
  bootId: string | null;
  segmentFile: string | null;
  pointCount: number;
  stopReason: string | null;
  stopRecordFile: string | null;
}

const mocks = vi.hoisted(() => {
  let activeLocationCallback: ((fix: unknown) => void) | null = null;
  const listenerRemove = vi.fn(async () => {
    activeLocationCallback = null;
  });

  return {
    isNativePlatform: vi.fn(() => true),
    convertFileSrc: vi.fn((uri: string) => `http://localhost/_capacitor_file_${uri}`),
    nativeGps: {
      addListener: vi.fn(async (_event: string, cb: (fix: unknown) => void) => {
        activeLocationCallback = cb;
        return { remove: listenerRemove };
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
        hasNotificationPermission: true,
        gpsEnabled: true,
        networkEnabled: true,
        watching: false,
      })),
      checkPermissions: vi.fn(async (): Promise<MockPermissionStatus> => ({ location: 'granted' })),
      requestPermissions: vi.fn(
        async (_options?: { permissions?: string[] }): Promise<MockPermissionStatus> => ({
          location: 'granted',
        }),
      ),
      startTrackProbe: vi.fn(
        async (): Promise<MockTrackProbeStartResult> => ({
          started: true,
          alreadyRunning: false,
        }),
      ),
      stopTrackProbe: vi.fn(async (options?: { reason?: string }): Promise<MockTrackProbeStopResult> => ({
        stopped: true,
        state: 'STOPPED',
        reason: options?.reason ?? 'USER_STOP',
        bootId: 'bc-7',
        segmentFile: 'tracks/track-bc-7.ndjson',
        pointCount: 2,
        stopRecordFile: 'tracks/last-stop.json',
      })),
      getTrackProbeStatus: vi.fn(async (): Promise<MockTrackProbeStatus> => ({
        state: 'IDLE',
        recording: false,
        bootId: null,
        segmentFile: null,
        pointCount: 0,
        stopReason: null,
        stopRecordFile: null,
      })),
    },
    listenerRemove,
    emitNativeFix: (fix: unknown) => {
      activeLocationCallback?.(fix);
    },
    preferences: {
      get: vi.fn(async () => ({ value: null as string | null })),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    },
    filesystem: {
      mkdir: vi.fn(async () => undefined),
      copy: vi.fn(async () => ({ uri: 'file:///data/photos/copied.jpg' })),
      writeFile: vi.fn(async () => ({ uri: 'file:///data/photos/written.jpg' })),
      readFile: vi.fn(async () => ({ data: '' })),
      getUri: vi.fn(async () => ({ uri: 'file:///data/photos/a.jpg' })),
      deleteFile: vi.fn(async () => undefined),
      readdir: vi.fn(async () => ({ files: [] as { name: string; type: string }[] })),
    },
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: mocks.isNativePlatform,
    convertFileSrc: mocks.convertFileSrc,
  },
  registerPlugin: () => mocks.nativeGps,
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: mocks.preferences,
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: mocks.filesystem,
}));

import {
  FixBuffer,
  buildMockFix,
  clearFixBuffer,
  createLocationWatchSession,
  ensureFineLocationForTracking,
  ensureLocationPermission,
  ensureNotificationPermissionForTracking,
  ensureTrackProbePermissions,
  getBestRecentFix,
  getCurrentFix,
  getTrackProbeStatus,
  isMockGpsAllowed,
  resetLocationPermissionPromptState,
  selectBestFix,
  setMockGpsConfig,
  startTrackProbe,
  startLocationWatch,
  stopTrackProbe,
  type GeoFix,
} from './location';
import {
  buildPhotoStoragePath,
  deletePersistedPhotoStrict,
  listPersistedPhotos,
  persistPhotoToDataDir,
} from './files';
import { parseJoinQrPayload } from './scanner';
import { normalizeServerBaseUrl, probeServerConnectivity } from './connectivity';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isNativePlatform.mockReturnValue(true);
  mocks.preferences.get.mockResolvedValue({ value: null });
  clearFixBuffer();
  resetLocationPermissionPromptState();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('selectBestFix & FixBuffer', () => {
  const NOW = 1_700_000_010_000;

  it('ignores stale, invalid, negative-accuracy, and far-future fixes', () => {
    const fixes: GeoFix[] = [
      { lat: 39.9, lng: 116.4, accuracy: 5, timestamp: NOW - 10_001, provider: 'gps' }, // stale
      { lat: 95, lng: 116.4, accuracy: 3, timestamp: NOW - 500, provider: 'gps' }, // invalid lat
      { lat: 39.9, lng: 181, accuracy: 3, timestamp: NOW - 500, provider: 'gps' }, // invalid lng
      { lat: 39.9, lng: 116.4, accuracy: -1, timestamp: NOW - 500, provider: 'gps' }, // negative accuracy
      { lat: Number.NaN, lng: 116.4, accuracy: 3, timestamp: NOW - 500, provider: 'gps' }, // NaN
      { lat: 39.9, lng: 116.4, accuracy: 3, timestamp: NOW + 10_000, provider: 'gps' }, // far future
    ];
    expect(selectBestFix(fixes, NOW, 10_000)).toBeNull();
  });

  it('picks the best-accuracy fix within 10s even if an inferior fix is newer', () => {
    const accurateOlder: GeoFix = {
      lat: 39.9087,
      lng: 116.3975,
      accuracy: 6,
      timestamp: NOW - 7_000,
      provider: 'gps',
    };
    const coarseNewer: GeoFix = {
      lat: 39.909,
      lng: 116.398,
      accuracy: 28,
      timestamp: NOW - 500,
      provider: 'network',
    };
    expect(selectBestFix([coarseNewer, accurateOlder], NOW, 10_000)).toEqual(accurateOlder);
  });

  it('breaks accuracy ties by provider priority (gps > mock > network) then recency', () => {
    const netFix: GeoFix = {
      lat: 39.9,
      lng: 116.4,
      accuracy: 10,
      timestamp: NOW - 100,
      provider: 'network',
    };
    const gpsOlder: GeoFix = {
      lat: 39.91,
      lng: 116.41,
      accuracy: 10,
      timestamp: NOW - 3_000,
      provider: 'gps',
    };
    const gpsNewer: GeoFix = {
      lat: 39.92,
      lng: 116.42,
      accuracy: 10,
      timestamp: NOW - 1_000,
      provider: 'gps',
    };
    expect(selectBestFix([netFix, gpsOlder, gpsNewer], NOW, 10_000)).toEqual(gpsNewer);
  });

  it('uses receivedAt for freshness when GPS clock slightly lags device clock', () => {
    const laggingGps: GeoFix = {
      lat: 39.9087,
      lng: 116.3975,
      accuracy: 8,
      timestamp: NOW - 15_000,
      receivedAt: NOW - 2_000,
      provider: 'gps',
    };
    expect(selectBestFix([laggingGps], NOW, 10_000)).toEqual(laggingGps);
  });

  it('FixBuffer evicts expired fixes and enforces max capacity', () => {
    const buf = new FixBuffer(3, 5_000);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 20, timestamp: NOW - 6_000, provider: 'gps' }, NOW);
    expect(buf.size()).toBe(0);

    buf.push({ lat: 39.9, lng: 116.4, accuracy: 15, timestamp: NOW - 3_000, provider: 'gps' }, NOW);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 5, timestamp: NOW - 2_000, provider: 'gps' }, NOW);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 12, timestamp: NOW - 1_000, provider: 'gps' }, NOW);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 18, timestamp: NOW - 500, provider: 'gps' }, NOW);
    expect(buf.size()).toBe(3);
    expect(buf.getBest(NOW, 10_000)?.accuracy).toBe(5);
  });
});

describe('startLocationWatch lifecycle & ref-counting', () => {
  it('reuses a single native listener across concurrent watches and prevents stale stop() from killing active watch', async () => {
    const fixes1: GeoFix[] = [];
    const fixes2: GeoFix[] = [];

    const [h1, h2] = await Promise.all([
      startLocationWatch((f) => fixes1.push(f)),
      startLocationWatch((f) => fixes2.push(f)),
    ]);

    expect(mocks.nativeGps.addListener).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.startWatch).toHaveBeenCalledTimes(1);

    const fixA: GeoFix = {
      lat: 39.9087,
      lng: 116.3975,
      accuracy: 6,
      timestamp: Date.now(),
      provider: 'gps',
    };
    mocks.emitNativeFix(fixA);
    expect(fixes1).toHaveLength(1);
    expect(fixes2).toHaveLength(1);

    // Stopping the older handle (even twice) must NOT stop the native watch for h2.
    await h1.stop();
    await h1.stop();
    expect(mocks.nativeGps.stopWatch).not.toHaveBeenCalled();
    expect(mocks.listenerRemove).not.toHaveBeenCalled();

    const fixB: GeoFix = {
      lat: 39.909,
      lng: 116.398,
      accuracy: 5,
      timestamp: Date.now(),
      provider: 'gps',
    };
    mocks.emitNativeFix(fixB);
    expect(fixes1).toHaveLength(1);
    expect(fixes2).toHaveLength(2);

    // Stopping the last active handle tears down listener and calls NativeGps.stopWatch once.
    await h2.stop();
    expect(mocks.listenerRemove).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.stopWatch).toHaveBeenCalledTimes(1);
  });

  it('rolls back listener on native startWatch failure and allows subsequent retry', async () => {
    mocks.nativeGps.startWatch.mockRejectedValueOnce(new Error('PERMISSION_DENIED'));
    await expect(startLocationWatch()).rejects.toThrow('PERMISSION_DENIED');
    expect(mocks.listenerRemove).toHaveBeenCalledTimes(1);

    const handle = await startLocationWatch();
    expect(mocks.nativeGps.startWatch).toHaveBeenCalledTimes(2);
    await handle.stop();
    expect(mocks.nativeGps.stopWatch).toHaveBeenCalledTimes(1);
  });
});

function providerStatus(hasPermission: boolean, overrides: Record<string, unknown> = {}) {
  return {
    hasFinePermission: hasPermission,
    hasCoarsePermission: hasPermission,
    hasPermission,
    hasNotificationPermission: true,
    gpsEnabled: hasPermission,
    networkEnabled: hasPermission,
    watching: false,
    ...overrides,
  };
}

describe('check-in location permission', () => {
  it('opens the system prompt on first use and reuses the grant afterwards', async () => {
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'prompt' });
    mocks.nativeGps.getProviderStatus.mockResolvedValueOnce(providerStatus(false));
    mocks.nativeGps.requestPermissions.mockResolvedValueOnce({ location: 'granted' });

    await expect(ensureLocationPermission()).resolves.toEqual({ granted: true, status: 'granted' });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledWith({
      permissions: ['location'],
    });
  });

  it('uses an existing grant without prompting again', async () => {
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'granted' });

    await expect(ensureLocationPermission()).resolves.toEqual({ granted: true, status: 'granted' });
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('shares one prompt across concurrent callers so a remount cannot double-ask', async () => {
    let resolveRequest!: (value: { location: 'granted' }) => void;
    mocks.nativeGps.checkPermissions.mockResolvedValue({ location: 'prompt' });
    mocks.nativeGps.getProviderStatus.mockResolvedValue(providerStatus(false));
    mocks.nativeGps.requestPermissions.mockImplementationOnce(
      () =>
        new Promise<{ location: 'granted' }>((resolve) => {
          resolveRequest = resolve;
        }),
    );

    const first = ensureLocationPermission();
    const second = ensureLocationPermission();
    await vi.waitFor(() => expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledTimes(1));
    resolveRequest({ location: 'granted' });

    await expect(first).resolves.toEqual({ granted: true, status: 'granted' });
    await expect(second).resolves.toEqual({ granted: true, status: 'granted' });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledTimes(1);
  });

  it('accepts a COARSE-only grant without opening the dialog', async () => {
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'prompt' });
    mocks.nativeGps.getProviderStatus.mockResolvedValueOnce(
      providerStatus(false, { hasCoarsePermission: true, hasPermission: true }),
    );

    await expect(ensureLocationPermission()).resolves.toEqual({ granted: true, status: 'granted' });
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('keeps reporting denied without a second prompt after the runner declines', async () => {
    mocks.nativeGps.checkPermissions.mockResolvedValue({ location: 'prompt' });
    mocks.nativeGps.getProviderStatus.mockResolvedValue(providerStatus(false));
    mocks.nativeGps.requestPermissions.mockResolvedValue({ location: 'denied' });

    await expect(ensureLocationPermission()).resolves.toEqual({ granted: false, status: 'denied' });
    await expect(ensureLocationPermission()).resolves.toEqual({ granted: false, status: 'denied' });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledTimes(1);
  });
});

describe('fine location permission for track probe', () => {
  const coarseOnly = providerStatus(false, {
    hasCoarsePermission: true,
    hasPermission: true,
    hasNotificationPermission: false,
  });

  it('accepts an existing fine grant without prompting', async () => {
    mocks.nativeGps.getProviderStatus.mockResolvedValueOnce(providerStatus(true));

    await expect(ensureFineLocationForTracking()).resolves.toEqual({
      granted: true,
      hasFinePermission: true,
      status: 'granted',
    });
    expect(mocks.nativeGps.checkPermissions).not.toHaveBeenCalled();
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('requests only the location alias and re-validates raw hasFinePermission after the prompt', async () => {
    mocks.nativeGps.getProviderStatus
      .mockResolvedValueOnce(providerStatus(false, { hasPermission: false }))
      .mockResolvedValueOnce(providerStatus(true));
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'prompt' });
    mocks.nativeGps.requestPermissions.mockResolvedValueOnce({ location: 'granted' });

    await expect(ensureFineLocationForTracking()).resolves.toEqual({
      granted: true,
      hasFinePermission: true,
      status: 'granted',
    });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledWith({
      permissions: ['location'],
    });
  });

  it('rejects COARSE-only even when Capacitor reports the location alias as granted', async () => {
    mocks.nativeGps.getProviderStatus
      .mockResolvedValueOnce(coarseOnly)
      .mockResolvedValueOnce(coarseOnly);
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'granted' });

    await expect(ensureFineLocationForTracking()).resolves.toEqual({
      granted: false,
      hasFinePermission: false,
      status: 'coarse-only',
    });
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('rejects when a granted prompt result still leaves hasFinePermission false', async () => {
    mocks.nativeGps.getProviderStatus
      .mockResolvedValueOnce(coarseOnly)
      .mockResolvedValueOnce(coarseOnly);
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({
      location: 'prompt-with-rationale',
    });
    mocks.nativeGps.requestPermissions.mockResolvedValueOnce({ location: 'granted' });

    await expect(ensureFineLocationForTracking()).resolves.toEqual({
      granted: false,
      hasFinePermission: false,
      status: 'coarse-only',
    });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledWith({
      permissions: ['location'],
    });
  });

  it('does not re-prompt a denied location permission', async () => {
    mocks.nativeGps.getProviderStatus
      .mockResolvedValueOnce(providerStatus(false, { hasPermission: false }))
      .mockResolvedValueOnce(providerStatus(false, { hasPermission: false }));
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'denied' });

    await expect(ensureFineLocationForTracking()).resolves.toEqual({
      granted: false,
      hasFinePermission: false,
      status: 'denied',
    });
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('returns unavailable on non-native platforms without touching native permissions', async () => {
    mocks.isNativePlatform.mockReturnValue(false);

    await expect(ensureFineLocationForTracking()).resolves.toEqual({
      granted: false,
      hasFinePermission: false,
      status: 'unavailable',
    });
    expect(mocks.nativeGps.getProviderStatus).not.toHaveBeenCalled();
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });
});

describe('track probe notification permission and combined precheck', () => {
  it('reuses hasNotificationPermission from the native provider status without prompting', async () => {
    mocks.nativeGps.getProviderStatus.mockResolvedValueOnce(providerStatus(true));

    await expect(ensureNotificationPermissionForTracking()).resolves.toEqual({
      granted: true,
      status: 'granted',
    });
    expect(mocks.nativeGps.checkPermissions).not.toHaveBeenCalled();
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('requests only the notifications alias when prompt and grants after approval', async () => {
    mocks.nativeGps.getProviderStatus.mockResolvedValueOnce(
      providerStatus(true, { hasNotificationPermission: false }),
    );
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({
      location: 'granted',
      notifications: 'prompt',
    });
    mocks.nativeGps.requestPermissions.mockResolvedValueOnce({ notifications: 'granted' });

    await expect(ensureNotificationPermissionForTracking()).resolves.toEqual({
      granted: true,
      status: 'granted',
    });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledWith({
      permissions: ['notifications'],
    });
  });

  it('does not prompt when notification permission is denied', async () => {
    mocks.nativeGps.getProviderStatus.mockResolvedValueOnce(
      providerStatus(true, { hasNotificationPermission: false }),
    );
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({
      location: 'granted',
      notifications: 'denied',
    });

    await expect(ensureNotificationPermissionForTracking()).resolves.toEqual({
      granted: false,
      status: 'denied',
    });
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('reports COARSE_ONLY_REJECTED and never asks for notifications or native start', async () => {
    const coarseOnly = providerStatus(false, {
      hasCoarsePermission: true,
      hasPermission: true,
      hasNotificationPermission: false,
    });
    mocks.nativeGps.getProviderStatus
      .mockResolvedValueOnce(coarseOnly)
      .mockResolvedValueOnce(coarseOnly);
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'prompt' });
    mocks.nativeGps.requestPermissions.mockResolvedValueOnce({ location: 'granted' });

    await expect(startTrackProbe()).resolves.toEqual({
      started: false,
      reason: 'COARSE_ONLY_REJECTED',
    });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledWith({
      permissions: ['location'],
    });
    expect(mocks.nativeGps.startTrackProbe).not.toHaveBeenCalled();
  });

  it('blocks starting when notification permission is denied', async () => {
    mocks.nativeGps.getProviderStatus
      .mockResolvedValueOnce(providerStatus(true))
      .mockResolvedValueOnce(providerStatus(true, { hasNotificationPermission: false }));
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({
      location: 'granted',
      notifications: 'prompt',
    });
    mocks.nativeGps.requestPermissions.mockResolvedValueOnce({ notifications: 'denied' });

    await expect(startTrackProbe()).resolves.toEqual({
      started: false,
      reason: 'NOTIFICATION_PERMISSION_REQUIRED',
    });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledWith({
      permissions: ['notifications'],
    });
    expect(mocks.nativeGps.startTrackProbe).not.toHaveBeenCalled();
  });

  it('checks fine location before notifications and returns ready only when both succeed', async () => {
    mocks.nativeGps.getProviderStatus
      .mockResolvedValueOnce(providerStatus(true))
      .mockResolvedValueOnce(providerStatus(true));

    await expect(ensureTrackProbePermissions()).resolves.toEqual({
      ready: true,
      fineLocation: { granted: true, hasFinePermission: true, status: 'granted' },
      notifications: { granted: true, status: 'granted' },
    });
    expect(mocks.nativeGps.checkPermissions).not.toHaveBeenCalled();
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });
});

describe('track probe start/stop/status bridge', () => {
  it('starts only after both prechecks pass and forwards probe options', async () => {
    await expect(
      startTrackProbe({ minTimeMs: 1_500, minDistanceM: 2 }),
    ).resolves.toEqual({ started: true, alreadyRunning: false });

    expect(mocks.nativeGps.startTrackProbe).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.startTrackProbe).toHaveBeenCalledWith({
      minTimeMs: 1_500,
      minDistanceM: 2,
    });
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
  });

  it('maps alreadyRunning and not-started native results', async () => {
    mocks.nativeGps.startTrackProbe.mockResolvedValueOnce({ started: true, alreadyRunning: true });
    await expect(startTrackProbe()).resolves.toEqual({ started: true, alreadyRunning: true });

    mocks.nativeGps.startTrackProbe.mockResolvedValueOnce({ started: false });
    await expect(startTrackProbe()).resolves.toEqual({ started: false, alreadyRunning: false });
  });

  it('propagates a native foreground/activity rejection instead of claiming started', async () => {
    mocks.nativeGps.startTrackProbe.mockRejectedValueOnce(
      Object.assign(new Error('Track probe start blocked: ACTIVITY_NOT_VISIBLE'), {
        code: 'ACTIVITY_NOT_VISIBLE',
      }),
    );

    await expect(startTrackProbe()).rejects.toThrow('ACTIVITY_NOT_VISIBLE');
  });

  it('resolves stopTrackProbe only after the native stop promise settles', async () => {
    type StopResultShape = Awaited<ReturnType<typeof mocks.nativeGps.stopTrackProbe>>;
    let resolveStop!: (value: StopResultShape) => void;
    mocks.nativeGps.stopTrackProbe.mockImplementationOnce(
      () =>
        new Promise<StopResultShape>((resolve) => {
          resolveStop = resolve;
        }),
    );
    let settled = false;
    const promise = stopTrackProbe('AUTO_STOP_6H').finally(() => {
      settled = true;
    });
    await vi.waitFor(() =>
      expect(mocks.nativeGps.stopTrackProbe).toHaveBeenCalledWith({ reason: 'AUTO_STOP_6H' }),
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveStop({
      stopped: true,
      state: 'STOPPED',
      reason: 'AUTO_STOP_6H',
      bootId: 'bc-7',
      segmentFile: 'tracks/track-bc-7.ndjson',
      pointCount: 2,
      stopRecordFile: 'tracks/last-stop.json',
    });
    await expect(promise).resolves.toMatchObject({
      stopped: true,
      state: 'STOPPED',
      reason: 'AUTO_STOP_6H',
    });
  });

  it('defaults the stop reason to USER_STOP and rejects STOP_FAILED', async () => {
    await stopTrackProbe();
    expect(mocks.nativeGps.stopTrackProbe).toHaveBeenCalledWith({ reason: 'USER_STOP' });

    mocks.nativeGps.stopTrackProbe.mockRejectedValueOnce(
      Object.assign(new Error('Track probe stop failed: flush failed'), {
        code: 'STOP_FAILED',
      }),
    );
    await expect(stopTrackProbe()).rejects.toThrow('flush failed');
  });

  it('forwards getTrackProbeStatus and reports UNAVAILABLE consistently on non-native', async () => {
    const status = {
      state: 'STOPPED',
      recording: false,
      bootId: 'bc-7',
      segmentFile: 'tracks/track-bc-7.ndjson',
      pointCount: 2,
      stopReason: 'AUTO_STOP_6H',
      stopRecordFile: 'tracks/last-stop.json',
    };
    mocks.nativeGps.getTrackProbeStatus.mockResolvedValueOnce(status);
    await expect(getTrackProbeStatus()).resolves.toEqual(status);

    mocks.isNativePlatform.mockReturnValue(false);
    await expect(startTrackProbe()).resolves.toEqual({
      started: false,
      reason: 'UNAVAILABLE',
    });
    await expect(stopTrackProbe()).resolves.toMatchObject({
      stopped: false,
      state: 'UNAVAILABLE',
    });
    await expect(getTrackProbeStatus()).resolves.toMatchObject({
      state: 'UNAVAILABLE',
      recording: false,
    });
    expect(mocks.nativeGps.startTrackProbe).not.toHaveBeenCalled();
    expect(mocks.nativeGps.stopTrackProbe).not.toHaveBeenCalled();
    expect(mocks.nativeGps.getTrackProbeStatus).toHaveBeenCalledTimes(1);
  });
});

describe('lightweight check-in path isolation (G04 precondition)', () => {
  it('never calls track probe APIs or requests notification permission during check-in flows', async () => {
    mocks.nativeGps.checkPermissions.mockResolvedValueOnce({ location: 'prompt' });
    mocks.nativeGps.getProviderStatus.mockResolvedValueOnce(
      providerStatus(false, { hasPermission: false }),
    );
    mocks.nativeGps.requestPermissions.mockResolvedValueOnce({ location: 'granted' });

    await expect(ensureLocationPermission()).resolves.toEqual({ granted: true, status: 'granted' });
    expect(mocks.nativeGps.requestPermissions).toHaveBeenCalledWith({
      permissions: ['location'],
    });

    const watch = await startLocationWatch();
    const current = await getCurrentFix();
    const recent = await getBestRecentFix();
    await watch.stop();
    expect(current).toBeNull();
    expect(recent).toBeNull();

    expect(mocks.nativeGps.startTrackProbe).not.toHaveBeenCalled();
    expect(mocks.nativeGps.stopTrackProbe).not.toHaveBeenCalled();
    expect(mocks.nativeGps.getTrackProbeStatus).not.toHaveBeenCalled();
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalledWith({
      permissions: ['notifications'],
    });
  });
});

describe('createLocationWatchSession (active check-in flow)', () => {
  type StartWatchResult = {
    watching: boolean;
    gpsRegistered: boolean;
    networkRegistered: boolean;
    gpsEnabled: boolean;
    networkEnabled: boolean;
  };

  it('starts once and releases the listener exactly once on stop', async () => {
    const session = createLocationWatchSession();

    await expect(session.start()).resolves.toBe(true);
    expect(mocks.nativeGps.addListener).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.startWatch).toHaveBeenCalledTimes(1);

    await session.stop();
    await session.stop();
    expect(mocks.listenerRemove).toHaveBeenCalledTimes(1);
    expect(mocks.nativeGps.stopWatch).toHaveBeenCalledTimes(1);
  });

  it('tears down a watch that finishes starting after the flow already stopped', async () => {
    let resolveStart!: (value: StartWatchResult) => void;
    mocks.nativeGps.startWatch.mockImplementationOnce(
      () =>
        new Promise<StartWatchResult>((resolve) => {
          resolveStart = resolve;
        }),
    );

    const session = createLocationWatchSession();
    const startPromise = session.start();
    await vi.waitFor(() => expect(mocks.nativeGps.startWatch).toHaveBeenCalledTimes(1));

    await session.stop();
    resolveStart({
      watching: true,
      gpsRegistered: true,
      networkRegistered: true,
      gpsEnabled: true,
      networkEnabled: true,
    });

    await expect(startPromise).resolves.toBe(false);
    await vi.waitFor(() => expect(mocks.listenerRemove).toHaveBeenCalledTimes(1));
    expect(mocks.nativeGps.stopWatch).toHaveBeenCalledTimes(1);
  });

  it('keeps the OCR fallback when permission is denied', async () => {
    mocks.nativeGps.checkPermissions.mockResolvedValue({ location: 'denied' });
    mocks.nativeGps.getProviderStatus.mockResolvedValue(providerStatus(false));

    const session = createLocationWatchSession();
    await expect(session.start()).resolves.toBe(false);
    expect(mocks.nativeGps.startWatch).not.toHaveBeenCalled();
    await session.stop();
  });

  it('starts in mock mode without requesting permission', async () => {
    vi.stubEnv('VITE_ENABLE_MOCK_GPS', 'true');
    mocks.preferences.get.mockResolvedValue({
      value: JSON.stringify({ enabled: true, lat: 39.9, lng: 116.4, accuracy: 5 }),
    });
    mocks.nativeGps.checkPermissions.mockResolvedValue({ location: 'denied' });
    mocks.nativeGps.getProviderStatus.mockResolvedValue(providerStatus(false));

    const session = createLocationWatchSession();
    await expect(session.start()).resolves.toBe(true);
    expect(mocks.nativeGps.requestPermissions).not.toHaveBeenCalled();
    expect(mocks.nativeGps.startWatch).not.toHaveBeenCalled();
    await session.stop();
  });
});

describe('Mock GPS gating', () => {
  it('disables mock GPS in production builds unless explicitly enabled', async () => {
    expect(isMockGpsAllowed({ DEV: false })).toBe(false);
    expect(isMockGpsAllowed({ DEV: false, VITE_ENABLE_MOCK_GPS: 'false' })).toBe(false);
    expect(isMockGpsAllowed({ DEV: true })).toBe(true);
    expect(isMockGpsAllowed({ DEV: false, VITE_ENABLE_MOCK_GPS: 'true' })).toBe(true);

    const wroteInProd = await setMockGpsConfig(
      { enabled: true, lat: 39.9, lng: 116.4 },
      { DEV: false },
    );
    expect(wroteInProd).toBe(false);
    expect(mocks.preferences.set).not.toHaveBeenCalled();
  });

  it('rejects out-of-range mock coordinates', () => {
    expect(buildMockFix({ enabled: true, lat: 99, lng: 116.4 })).toBeNull();
    expect(buildMockFix({ enabled: true, lat: 39.9, lng: 116.4, accuracy: 4 })?.provider).toBe(
      'mock',
    );
  });
});

describe('parseJoinQrPayload', () => {
  it('parses LAN HTTP and HTTPS join QR URLs using the confusion-free alphabet', () => {
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join?code=a73k4c')).toEqual({
      serverUrl: 'http://192.168.1.23:8000',
      joinCode: 'A73K4C',
    });
    expect(parseJoinQrPayload('https://race.school.edu/app/join/?code=3K7A4D')).toEqual({
      serverUrl: 'https://race.school.edu/app',
      joinCode: '3K7A4D',
    });
  });

  it('rejects excluded ambiguous characters (0/O/1/I/L/2/Z/5/S/6/9/8/B/Q/W/M) and unsafe schemes', () => {
    expect(parseJoinQrPayload('  a73k4c  ')).toEqual({ serverUrl: null, joinCode: 'A73K4C' });
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join?code=A0O1IL')).toBeNull();
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join?code=A73KW9')).toBeNull();
    expect(parseJoinQrPayload('A73K4M')).toBeNull();
    expect(parseJoinQrPayload('javascript:alert(1)?code=A73K4C')).toBeNull();
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join?code=SHORT')).toBeNull();
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join')).toBeNull();
  });
});

describe('photo storage path & copy-to-webPath fallback', () => {
  it('sanitizes traversal attempts and rejects empty identifiers', () => {
    expect(buildPhotoStoragePath('../../attempt-01_a', 'JPEG')).toBe('photos/attempt-01_a.jpeg');
    expect(() => buildPhotoStoragePath('../../../')).toThrow();
  });

  it('falls back to webPath writeFile when Filesystem.copy fails on an absolute cache path', async () => {
    mocks.filesystem.copy.mockRejectedValueOnce(new Error('Invalid source path'));
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200 }));

    const result = await persistPhotoToDataDir(
      {
        path: 'file:///cache/cap_123.jpg',
        webPath: 'http://localhost/_capacitor_file_/cache/cap_123.jpg',
        format: 'jpg',
      },
      'attempt-fallback',
    );

    expect(mocks.filesystem.copy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mocks.filesystem.writeFile).toHaveBeenCalledTimes(1);
    expect(result.photoFile).toBe('photos/attempt-fallback.jpg');
    expect(result.uri).toBe('file:///data/photos/written.jpg');
  });
});

describe('LAN cleartext HTTP connectivity helpers', () => {
  it('normalizes bare LAN IP:port to http:// and rejects unsafe schemes', () => {
    expect(normalizeServerBaseUrl('192.168.1.23:8000/')).toBe('http://192.168.1.23:8000');
    expect(normalizeServerBaseUrl('http://192.168.1.23:8000/api///')).toBe(
      'http://192.168.1.23:8000/api',
    );
    expect(() => normalizeServerBaseUrl('file:///etc/passwd')).toThrow();
    expect(() => normalizeServerBaseUrl('   ')).toThrow();
  });

  it('distinguishes reachable HTTP responses (200 / 404 / 503) from network timeout', async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    const okRes = await probeServerConnectivity('192.168.1.23:8000', { fetchImpl: okFetch });
    expect(okRes.ok).toBe(true);
    expect(okRes.reachable).toBe(true);
    expect(okRes.url).toBe('http://192.168.1.23:8000/');
    expect(okRes.status).toBe(200);
    expect(okRes.bodySnippet).toContain('ok');

    const notFoundFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('not found', { status: 404 }));
    const notFoundRes = await probeServerConnectivity('http://192.168.1.23:8000', {
      path: '/api/v1/events/by-code/AAAAAA',
      fetchImpl: notFoundFetch,
    });
    expect(notFoundRes.ok).toBe(false);
    expect(notFoundRes.reachable).toBe(true);
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.error).toBe('HTTP 404');

    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    const timeoutFetch = vi.fn<typeof fetch>().mockRejectedValue(abortErr);
    const timeoutRes = await probeServerConnectivity('http://192.168.1.23:8000', {
      timeoutMs: 1200,
      fetchImpl: timeoutFetch,
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.reachable).toBe(false);
    expect(timeoutRes.status).toBeNull();
    expect(timeoutRes.error).toContain('1200ms');
  });
});

describe('photo cleanup helpers', () => {
  it('lists every file under photos/ and treats a missing directory as empty', async () => {
    mocks.filesystem.readdir.mockResolvedValueOnce({
      files: [
        { name: 'attempt-1.jpg', type: 'file' },
        { name: 'attempt-2.png', type: 'file' },
      ],
    });
    await expect(listPersistedPhotos()).resolves.toEqual([
      'photos/attempt-1.jpg',
      'photos/attempt-2.png',
    ]);
    expect(mocks.filesystem.readdir).toHaveBeenCalledWith({
      path: 'photos',
      directory: 'DATA',
    });

    mocks.filesystem.readdir.mockRejectedValueOnce(new Error('Directory does not exist'));
    await expect(listPersistedPhotos()).resolves.toEqual([]);
  });

  it('strict delete tolerates an already missing file but propagates other storage errors', async () => {
    mocks.filesystem.deleteFile.mockResolvedValueOnce(undefined);
    await expect(deletePersistedPhotoStrict('photos/a.jpg')).resolves.toBeUndefined();

    mocks.filesystem.deleteFile.mockRejectedValueOnce(new Error('File does not exist'));
    await expect(deletePersistedPhotoStrict('photos/a.jpg')).resolves.toBeUndefined();

    mocks.filesystem.deleteFile.mockRejectedValueOnce(new Error('EIO: disk failure'));
    await expect(deletePersistedPhotoStrict('photos/a.jpg')).rejects.toThrow('EIO: disk failure');
  });
});
