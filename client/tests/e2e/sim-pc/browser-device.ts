import { chromium, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mobile } from './observations';

export type Role = 'W' | 'R' | 'A' | 'B' | 'C' | 'D' | 'E' | 'M';

export interface ApiFailure {
  url: string;
  status: number;
}

export interface Actor {
  role: Role;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  requests: string[];
  failures: ApiFailure[];
  close: () => Promise<void>;
}

export interface LaunchOptions {
  /** Y4M virtual-camera file generated from the real join QR. */
  videoFile?: string;
  /** Inject the test-side NativeGps sensor replay bridge (training simulation). */
  sensor?: boolean;
}

/**
 * Browser-side hardware input bridge: a virtual NativeGps provider for the
 * PC paper-map training flow. It only supplies sensor readings (lat/lng/accuracy)
 * and never touches tokens, business stores or submitted `is_mock_location`.
 */
const SENSOR_BRIDGE = `(() => {
  const sensor = { lat: null, lng: null, accuracy: 8, provider: 'gps' };
  window.__simSensor = sensor;
  const listeners = new Map();
  let callbackSeq = 1;
  let watchTimer = null;
  let probe = { running: false };
  let lastFix = null;

  const currentFix = () => {
    if (sensor.lat === null || sensor.lng === null) return null;
    const now = Date.now();
    return {
      lat: sensor.lat, lng: sensor.lng, accuracy: sensor.accuracy, provider: sensor.provider,
      timestamp: now, receivedAt: now,
    };
  };
  const emit = () => {
    const fix = currentFix();
    if (!fix) return;
    lastFix = fix;
    for (const cb of listeners.values()) {
      try { cb({ ...fix }); } catch (error) { /* listener failure must not break replay */ }
    }
  };
  const headers = [{
    name: 'NativeGps',
    methods: [
      { name: 'checkPermissions', rtype: 'promise' },
      { name: 'requestPermissions', rtype: 'promise' },
      { name: 'getProviderStatus', rtype: 'promise' },
      { name: 'startWatch', rtype: 'promise' },
      { name: 'stopWatch', rtype: 'promise' },
      { name: 'getLastPosition', rtype: 'promise' },
      { name: 'getCurrentPosition', rtype: 'promise' },
      { name: 'startTrackProbe', rtype: 'promise' },
      { name: 'stopTrackProbe', rtype: 'promise' },
      { name: 'getTrackProbeStatus', rtype: 'promise' },
      { name: 'addListener', rtype: 'callback' },
      { name: 'removeListener', rtype: 'promise' },
    ],
  }];
  const cap = (window.Capacitor = window.Capacitor || {});
  cap.PluginHeaders = headers;
  cap.nativePromise = async (pluginName, methodName) => {
    if (pluginName !== 'NativeGps') throw new Error('unexpected native plugin: ' + pluginName);
    if (methodName === 'checkPermissions' || methodName === 'requestPermissions') {
      return { location: 'granted', notifications: 'granted' };
    }
    if (methodName === 'getProviderStatus') {
      return {
        hasFinePermission: true, hasCoarsePermission: true, hasPermission: true,
        hasNotificationPermission: true, gpsEnabled: true, networkEnabled: true,
        watching: watchTimer !== null,
      };
    }
    if (methodName === 'startWatch') {
      if (watchTimer === null) {
        emit();
        watchTimer = setInterval(emit, 400);
      }
      return { watching: true, gpsRegistered: true, networkRegistered: true, gpsEnabled: true, networkEnabled: true };
    }
    if (methodName === 'stopWatch') {
      if (watchTimer !== null) { clearInterval(watchTimer); watchTimer = null; }
      return { watching: false };
    }
    if (methodName === 'getLastPosition' || methodName === 'getCurrentPosition') {
      const fix = currentFix();
      if (fix) lastFix = fix;
      return { fix: lastFix };
    }
    if (methodName === 'startTrackProbe') {
      probe.running = true;
      return { started: true, alreadyRunning: false };
    }
    if (methodName === 'stopTrackProbe') {
      probe.running = false;
      return { stopped: true, state: 'STOPPED', reason: 'USER_STOP', bootId: 'sim-boot-1',
        segmentFile: null, pointCount: 0, stopRecordFile: null };
    }
    if (methodName === 'getTrackProbeStatus') {
      return { state: probe.running ? 'RUNNING' : 'STOPPED', recording: probe.running,
        bootId: 'sim-boot-1', segmentFile: null, pointCount: 0, stopReason: null, stopRecordFile: null };
    }
    if (methodName === 'removeListener') return {};
    throw new Error('unexpected NativeGps method: ' + methodName);
  };
  cap.nativeCallback = (pluginName, methodName, options, callback) => {
    if (pluginName !== 'NativeGps' || methodName !== 'addListener') {
      throw new Error('unexpected native callback: ' + pluginName + '.' + methodName);
    }
    const id = 'sim-listener-' + callbackSeq++;
    listeners.set(id, callback);
    return Promise.resolve(id);
  };
  // route Capacitor.isNativePlatform() to true so the app reads this virtual sensor
  Object.defineProperty(cap, 'isNativePlatform', {
    configurable: true,
    get() { return () => true; },
    set() { /* core assignment is ignored: the sensor bridge is the native platform */ },
  });
})();`;

export async function launchActor(role: Role, options: LaunchOptions = {}): Promise<Actor> {
  const args: string[] = [];
  if (options.videoFile) {
    args.push(
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${options.videoFile}`,
      '--autoplay-policy=no-user-gesture-required',
    );
  }
  const browser = await chromium.launch({ args });
  const context = await browser.newContext({
    viewport: role === 'W' ? { width: 1366, height: 900 } : { width: 390, height: 844 },
    locale: 'zh-CN',
  });
  if (options.videoFile) {
    await context.grantPermissions(['camera'], { origin: mobile });
  }
  if (options.sensor) {
    await context.addInitScript(SENSOR_BRIDGE);
  }
  const page = await context.newPage();
  const requests: string[] = [];
  const failures: ApiFailure[] = [];
  context.on('request', (request) => {
    const url = request.url();
    if (url.includes('/api/v1/')) requests.push(url);
  });
  context.on('response', (response) => {
    if (response.url().includes('/api/v1/') && response.status() >= 400) {
      failures.push({ url: response.url(), status: response.status() });
    }
  });
  return {
    role,
    browser,
    context,
    page,
    requests,
    failures,
    close: async () => {
      await context.close();
      await browser.close();
    },
  };
}

/** Launch an actor and register it so a scenario can close every session in finally. */
export function actorLauncher(actors: Actor[]) {
  return async (role: Role, options: LaunchOptions = {}): Promise<Actor> => {
    const actor = await launchActor(role, options);
    actors.push(actor);
    return actor;
  };
}

export async function setSensor(page: Page, patch: { lat?: number | null; lng?: number | null; accuracy?: number; provider?: string }) {
  await page.evaluate((next) => {
    Object.assign((window as unknown as { __simSensor: Record<string, unknown> }).__simSensor, next);
  }, patch);
}

/** Long-press a HoldButton for the full required duration. */
export async function hold(page: Page, name: string | RegExp, holdMs = 3_500) {
  const button = page.getByRole('button', { name });
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  if (!box) throw new Error(`hold target not visible: ${String(name)}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(holdMs);
  await page.mouse.up();
}

/** Choose a checkpoint photo through the real file-chooser camera fallback and confirm it. */
export async function punchControl(actor: Actor, photoPath: string) {
  const { page } = actor;
  const trigger = page.getByRole('button', { name: /^(拍照打卡|重拍本点)$/ });
  await expect(trigger).toBeVisible();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), trigger.click()]);
  await chooser.setFiles(photoPath);
  const confirm = page.getByRole('button', { name: '确认打卡' });
  await confirm.waitFor({ state: 'visible' });
  await confirm.click();
  await expect(confirm).toBeHidden({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: /^(拍照打卡|重拍本点)$/ })).toBeVisible({ timeout: 15_000 });
}

export async function finishRace(actor: Actor) {
  const { page } = actor;
  await hold(page, '完成打卡并停表（长按 3 秒）');
  await page.waitForURL('**/upload', { timeout: 15_000 });
  await expect(page.getByText('已收到停表回执').first()).toBeVisible({ timeout: 30_000 });
}
