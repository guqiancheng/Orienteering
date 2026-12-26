/**
 * ADB + WebView CDP plumbing for SIM-DEVICE.
 *
 * The driver only connects to the isolated com.orienteering.app.sim package
 * (simDebug build) through its PID-scoped WebView devtools socket; the formal
 * package is never launched, cleared or modified.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';

export const SIM_PACKAGE = 'com.orienteering.app.sim';
export const LOCATION_PACKAGE = 'com.orienteering.sim.location';
export const FORMAL_PACKAGE = 'com.orienteering.app';
export const SIM_COMPONENT = 'com.orienteering.app.sim/com.orienteering.app.sim.SimInputInstaller';

export const SIM_PERMISSIONS = [
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.CAMERA',
];
export const LOCATION_PERMISSIONS = [
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.POST_NOTIFICATIONS',
];

export interface AdbResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface DeviceHandle {
  role: 'A' | 'B';
  serial: string;
  pid: number;
  port: number;
  socket: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

export function resolveAdb(): string {
  const candidates = [
    process.env.SIM_ADB,
    process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe') : null,
    process.env.ANDROID_SDK_ROOT ? path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb.exe') : null,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : null,
  ].filter((item): item is string => Boolean(item));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('adb not found: set SIM_ADB or ANDROID_HOME');
}

export function adbArgs(serial: string, args: string[], timeoutMs = 120_000): AdbResult {
  const result = spawnSync(resolveAdb(), ['-s', serial, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    status: result.status ?? -1,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? result.error?.message ?? ''),
  };
}

export function adbBuffer(serial: string, args: string[], timeoutMs = 120_000): Buffer {
  const result = spawnSync(resolveAdb(), ['-s', serial, ...args], {
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout) {
    throw new Error(`adb ${args.join(' ')} failed: ${String(result.stderr ?? '').trim()}`);
  }
  return result.stdout as Buffer;
}

export function shellResult(serial: string, command: string, timeoutMs = 60_000): AdbResult {
  return adbArgs(serial, ['shell', command], timeoutMs);
}

export function shell(serial: string, command: string, timeoutMs = 60_000): string {
  const result = shellResult(serial, command, timeoutMs);
  if (result.status !== 0) {
    throw new Error(`adb shell failed (${result.status}): ${command}\n${result.stdout}${result.stderr}`.trim());
  }
  return result.stdout.trim();
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex').toUpperCase();
}

export function deviceDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

export function getPid(serial: string, pkg: string): number {
  const out = shellResult(serial, `pidof ${pkg}`).stdout.trim();
  const match = out.match(/\d+/);
  return match ? Number(match[0]) : 0;
}

function checkedShell(serial: string, command: string, timeoutMs = 10_000): string {
  const result = shellResult(serial, command, timeoutMs);
  if (result.status !== 0 || result.stderr.trim()) {
    throw new Error(`${command} failed (${result.status}): ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

// Only a completed device-side pidof may report absence. ADB itself can also exit 1.
export function checkedPid(serial: string, pkg: string, timeoutMs = 5000): number | null {
  const out = checkedShell(serial, `pidof ${pkg}; echo "pidof-status=$?"`, timeoutMs);
  if (out === 'pidof-status=1') return null;
  const match = out.match(/^([1-9]\d*)\r?\npidof-status=0$/);
  if (!match) throw new Error('Ambiguous pidof result: ' + out);
  return Number(match[1]);
}

const locationPermissions = ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION'];

export function verifyLocationRevoked(serial: string): void {
  const out = checkedShell(serial, `dumpsys package ${SIM_PACKAGE}`);
  for (const permission of locationPermissions) {
    const rows = out.split('\n').filter(line => line.trimStart().startsWith(permission + ':'));
    if (rows.length !== 1 || !/^granted=false(?:,|$)/.test(rows[0].split(':')[1].trim())) {
      throw new Error('Cannot confirm revocation of ' + permission);
    }
  }
}

export function revokeSimLocation(serial: string): void {
  for (const permission of locationPermissions) {
    const output = checkedShell(serial, `pm revoke ${SIM_PACKAGE} ${permission}`);
    if (output) throw new Error('Unexpected revoke response: ' + output);
  }
  verifyLocationRevoked(serial);
}

function permissionStates(serial: string, pkg: string): Map<string, boolean> {
  const out = shellResult(serial, `dumpsys package ${pkg}`).stdout;
  const states = new Map<string, boolean>();
  for (const line of out.split('\n')) {
    const match = line.match(/^\s+(android\.permission\.[A-Z0-9_]+): granted=(true|false)/);
    if (match) states.set(match[1], match[2] === 'true');
  }
  return states;
}

export function appOpMode(serial: string, pkg: string, op: string): string {
  const result = shellResult(serial, `appops get ${pkg} ${op}`);
  const text = `${result.stdout}${result.stderr}`;
  for (const line of text.split('\n')) {
    const match = line.trim().match(/^[A-Z0-9_]+:\s*(allow|deny|ignore|foreground|default|errored)/);
    if (match) return match[1];
    const def = line.match(/Default mode:\s*(\w+)/);
    if (def) return `default:${def[1]}`;
  }
  if (text.includes('No operations')) return 'default:default';
  return 'unknown';
}

export function grantRuntimePermissions(serial: string, pkg: string, perms: string[]): void {
  // Require two consecutive clean reads: MIUI may briefly show stale granted state right after pm clear/install.
  let cleanReads = 0;
  for (let pass = 1; pass <= 8; pass += 1) {
    const states = permissionStates(serial, pkg);
    const missing = perms.filter((perm) => states.get(perm) !== true);
    cleanReads = missing.length ? 0 : cleanReads + 1;
    if (cleanReads === 2) return;
    for (const perm of missing) {
      shellResult(serial, `pm grant ${pkg} ${perm}`);
    }
    sleepSync(500);
  }
  throw new Error(`Permission grant did not stabilize for ${pkg}`);
}

/** Reset the two isolated test packages and restore the standard test authorizations. */
export function resetTestApps(serial: string): void {
  shellResult(serial, `am force-stop ${LOCATION_PACKAGE}; am force-stop ${SIM_PACKAGE}`);
  shellResult(serial, `pm clear ${SIM_PACKAGE}; pm clear ${LOCATION_PACKAGE}`);
  sleepSync(300);
  // Grant coarse before fine on Android 12+ and verify the real granted state.
  grantRuntimePermissions(serial, SIM_PACKAGE, SIM_PERMISSIONS);
  grantRuntimePermissions(serial, LOCATION_PACKAGE, LOCATION_PERMISSIONS);
  shellResult(serial, `appops set ${LOCATION_PACKAGE} android:mock_location allow`);
  shellResult(serial, `appops set ${SIM_PACKAGE} SCHEDULE_EXACT_ALARM allow`);
  shellResult(serial, `appops set ${SIM_PACKAGE} android:mock_location default`);
  sleepSync(250);
  if (appOpMode(serial, LOCATION_PACKAGE, 'android:mock_location') !== 'allow') {
    throw new Error('Location feed app mock_location app-op is not allow');
  }
  if (appOpMode(serial, SIM_PACKAGE, 'SCHEDULE_EXACT_ALARM') !== 'allow') {
    throw new Error('SIM app SCHEDULE_EXACT_ALARM app-op is not allow');
  }
}

export function recentSimTasks(dump: string): number[] {
  const headers = dump.split('\n').filter(line => /Recent #\d+:\s+Task\{/.test(line));
  if (!headers.length) throw new Error('Unrecognized recent task list');
  const owned = headers.filter(line => /\b(?:A|I)=(?:\d+:)?com\.orienteering\.app\.sim(?:\/| |\})/.test(line));
  return owned.map(line => {
    const id = line.match(/Task\{\S+ #(\d+)\b/)?.[1];
    if (!id || !line.includes('type=standard')) throw new Error('Ambiguous SIM task');
    return Number(id);
  });
}

export async function removeRecentTask(serial: string): Promise<number> {
  const list = () => shell(serial, 'dumpsys activity recents');
  const tasks = recentSimTasks(list());
  if (tasks.length !== 1) throw new Error('Expected exactly one SIM task');
  const id = tasks[0];
  // Android exposes root-task removal. Only remove a fullscreen, single-app root
  // whose id, child task and foreground component all match the isolated APK.
  const roots = shell(serial, 'am stack list').split(/(?=^RootTask id=)/m);
  const root = roots.find(block => block.startsWith(`RootTask id=${id} `));
  const children = root?.match(/taskId=\d+[^\n]*/g) ?? [];
  const fullscreen = shell(serial, 'dumpsys activity activities').split('\n').some(line =>
    line.includes(` #${id} type=standard `) && line.includes('mode=fullscreen') && line.includes(SIM_PACKAGE));
  if (!root || !fullscreen || children.length !== 1 ||
      !(children[0].startsWith(`taskId=${id}: ${SIM_PACKAGE}/`) || children[0].startsWith(`taskId=${id} ${SIM_PACKAGE}/`)) ||
      !root.includes('topActivity=ComponentInfo{' + SIM_PACKAGE + '/')) {
    throw new Error('Cannot prove isolated fullscreen SIM root task');
  }
  const result = shellResult(serial, `am stack remove ${id}`);
  if (result.status !== 0 || result.stderr.trim() || /error|exception|unknown/i.test(result.stdout)) {
    throw new Error('SIM task removal failed');
  }
  for (let n = 0; n < 20; n++) {
    const dump = list();
    if (!recentSimTasks(dump).length && !dump.includes(` #${id} `)) {
      const reopened = shell(serial, `am start -W -n ${SIM_COMPONENT}`);
      if (!reopened.includes('Status: ok') || recentSimTasks(list()).length !== 1) throw new Error('Task did not reopen');
      return id;
    }
    await deviceDelay(250);
  }
  throw new Error('SIM task still present');
}

export function launchSimApp(serial: string): number {
  shellResult(serial, `am force-stop ${SIM_PACKAGE}`);
  const result = shellResult(serial, `am start -W -n ${SIM_COMPONENT}`, 30_000);
  if (result.status !== 0 || !result.stdout.includes('Status: ok')) {
    throw new Error(`Failed to launch SIM app: ${result.stdout}${result.stderr}`);
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pid = getPid(serial, SIM_PACKAGE);
    if (pid > 0) return pid;
    sleepSync(250);
  }
  throw new Error('SIM app process did not appear');
}

export function findWebViewSocket(serial: string, pid: number): string {
  const out = shellResult(serial, "cat /proc/net/unix | grep webview_devtools_remote").stdout;
  const socketName = `webview_devtools_remote_${pid}`;
  if (out.includes(`@${socketName}`)) return socketName;
  throw new Error(`WebView devtools socket for PID ${pid} not found; sockets: ${out.trim()}`);
}

export async function pickSimServerSerial(role: 'A' | 'B'): Promise<string> {
  const key = role === 'A' ? 'SIM_SERIAL_A' : 'SIM_SERIAL_B';
  const serial = process.env[key];
  if (!serial) throw new Error(`${key} is required`);
  return serial;
}

export async function connectSimDevice(role: 'A' | 'B', expectedPid?: number): Promise<DeviceHandle> {
  const serial = await pickSimServerSerial(role);
  let pid = getPid(serial, SIM_PACKAGE);
  if (expectedPid !== undefined && pid !== expectedPid) throw new Error('WebView process changed');
  if (!pid) pid = launchSimApp(serial);
  const socket = findWebViewSocket(serial, pid);
  const port = await freePort();
  const forwarded = adbArgs(serial, ['forward', `tcp:${port}`, `localabstract:${socket}`]);
  if (forwarded.status !== 0) {
    throw new Error(`adb forward failed: ${forwarded.stdout}${forwarded.stderr}`);
  }
  let targets: Array<{ url?: string; webSocketDebuggerUrl?: string }> = [];
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        targets = (await response.json()) as Array<{ url?: string; webSocketDebuggerUrl?: string }>;
        if (targets.some((item) => (item.url ?? '').startsWith('http://localhost'))) break;
      }
    } catch {
      // WebView devtools endpoint is still starting.
    }
    await deviceDelay(250);
  }
  if (!targets.some((item) => (item.url ?? '').startsWith('http://localhost'))) {
    throw new Error(`No WebView page target on port ${port}: ${JSON.stringify(targets)}`);
  }
  // Android WebView does not implement every browser-level CDP override; noDefaults keeps
  // the existing default context untouched (including downloads/font overrides).
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
  const contexts = browser.contexts();
  let page: Page | undefined;
  for (const context of contexts) {
    page = context.pages().find((candidate) => candidate.url().startsWith('http://localhost'));
    if (page) break;
  }
  if (!page) {
    await browser.close();
    throw new Error('Connected CDP browser has no http://localhost page');
  }
  page.setDefaultTimeout(25_000);
  const context = page.context();
  const close = async () => {
    try { await browser.close(); } catch { /* ignore */ }
    adbArgs(serial, ['forward', '--remove', `tcp:${port}`]);
  };
  return { role, serial, pid, port, socket, browser, context, page, close };
}

export async function showSimOverKeyguard(serial: string): Promise<string> {
  return shellResult(serial, `am start -W -n ${SIM_COMPONENT} -f 0x00080000`, 30_000).stdout.trim();
}
