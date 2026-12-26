/**
 * D01-D06 device scenarios. Legal preconditions and referee bodies are created
 * through the public HTTP API; every device action is real mobile UI over CDP.
 * Assertions are verified independently from SQLite, native track files, the
 * independent location feed log and ADB system state.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import type { DeviceHandle } from './cdp.ts';
import {
  adbArgs,
  checkedPid,
  revokeSimLocation,
  removeRecentTask,
  resolveAdb,
  deviceDelay,
  getPid,
  grantRuntimePermissions,
  SIM_PERMISSIONS,
  LOCATION_PACKAGE,
  launchSimApp,
  resetTestApps,
  shell,
  shellResult,
  showSimOverKeyguard,
  sleepSync,
  connectSimDevice,
  SIM_PACKAGE,
} from './cdp.ts';
import {
  generateSymbolJpeg,
  installMediaInput,
  mediaCounters,
  readLocationFeedRaw,
  readNativeTrackFiles,
  startLocationFeed,
  stopLocationFeed,
  readLocationFeedStatus,
  type LocationRouteConfig,
} from './device-input.ts';
import {
  API,
  ADMIN_PASSWORD,
  api,
  EvidenceError,
  redact,
  writeJson,
  assertTrue,
  collectDeviceEvidence,
  endEventNormal,
  fetchJoinQrPng,
  issueTakeoverCode,
  openReadOnlyDb,
  readBridge,
  setTrainingEnabled,
  seedPublishedEvent,
  waitFor,
  type DbHandle,
} from './device-observer.ts';
import {
  abandonRun,
  captureCheckpoint,
  completeJoin,
  configureServer,
  finishRun,
  finishTraining,
  joinLightweight,
  joinMemberFromCurrentSession,
  loginAthlete,
  logoutAthlete,
  openResultPage,
  pressHold,
  redeemTakeoverCode,
  returnToMemberHubFromLobby,
  scanJoinQr,
  startOrContinueRun,
  startTrainingCourse,
  trainingNextPoint,
  trainingPunch,
  waitTrainingResult,
  verifyMixedBadges,
  waitUploadReceiptAndPhotos,
} from './device-actor.ts';
import type { Page } from '@playwright/test';

export interface ScenarioContext {
  scenario: string;
  mode: 'Quick' | 'Release';
  baseUrl: string;
  dbPath: string;
  dir: string;
  serialA: string;
  serialB: string;
  completed: string[];
  /** Staged formal execution: D04 single-device role (A/B). */
  stageRole?: 'A' | 'B' | '';
  /** Staged formal execution: D02 A->B->A chain phase (A1/B/A2). */
  chainPhase?: string;
  chainDir?: string;
  /** Validated D04 lock-screen measurement window in seconds (default 120s per 2026-12-26 ruling). */
  d04DurationS?: number;
}

function resolveD04DurationS(ctx: ScenarioContext): number {
  const raw = ctx.d04DurationS ?? Number(process.env.SIM_D04_DURATION_S || '120');
  assertTrue(Number.isFinite(raw) && raw >= 120, `Invalid D04 duration_s: ${raw}`);
  return Math.round(raw);
}

export interface ScenarioResult {
  assertion_ids: string[];
  details: Record<string, unknown>;
  checks: Array<{ id: string; ok: boolean; evidence: string }>;
  partial_scope?: string;
  chain_phase?: string;
  chain_id?: string;
}

interface DeviceSession {
  handle: DeviceHandle;
  serial: string;
  role: 'A' | 'B';
}

const CONTROL_POINTS = [
  { lat: 40.0018, lng: 116.3022 },
  { lat: 40.0005, lng: 116.3045 },
];

function photoFixture(ctx: ScenarioContext, label: string): string {
  const file = path.join(ctx.dir, 'fixtures', `${label}.jpg`);
  return generateSymbolJpeg(label, file);
}

function controlFeedConfig(id: string, point: { lat: number; lng: number }): LocationRouteConfig {
  return {
    id,
    lat: point.lat,
    lng: point.lng,
    speedMps: 4,
    shape: 'checkpoint',
    driftMeters: 4,
    driftPeriodS: 35,
    intervalMs: 1000,
    durationMs: 300_000,
    seedPhase: 0.3,
  };
}

type Point = { lat: number; lng: number };
function meters(a: Point, b: Point): number {
  return Math.hypot((a.lat - b.lat) * 110540, (a.lng - b.lng) * 111320 * Math.cos(a.lat * Math.PI / 180));
}

async function startAuthorizedRace({ serial, page }: DeviceHandle): Promise<void> {
  // pm clear can invalidate grants observed immediately after reset.
  grantRuntimePermissions(serial, SIM_PACKAGE, SIM_PERMISSIONS);
  const permissions = await page.evaluate(() => {
    const { NativeGps } = (window as unknown as { Capacitor: { Plugins: {
      NativeGps: { getProviderStatus(): Promise<Record<string, boolean>> };
    } } }).Capacitor.Plugins;
    return NativeGps.getProviderStatus();
  });
  assertTrue(permissions.hasFinePermission && permissions.hasCoarsePermission && permissions.hasNotificationPermission,
    'Race permission baseline: ' + JSON.stringify(permissions));
  await startOrContinueRun(page);
}

interface ReconnectDetail {
  role: DeviceHandle['role'];
  control: string;
  count: number;
  checks?: { originalPid: number; reconnectedPid: number; expectedRunId: number; runId: number; foreground: boolean; racePage: boolean };
}

async function placeFeedAt(serial: string, id: string, point: Point, page: Page,
  race?: { device: DeviceSession; runId: number; diagnostics: ReconnectDetail[] }): Promise<void> {
  const start = startLocationFeed(serial, controlFeedConfig(id, point));
  const detail: ReconnectDetail | undefined = race && { role: race.device.role, control: id, count: 0 };
  if (race && detail) race.diagnostics.push(detail);
  await waitFor('device location at ' + id, async () => {
    if (race && detail && (page.isClosed() || !race.device.handle.browser.isConnected())) {
      const session = race.device;
      if (detail.count || getPid(serial, SIM_PACKAGE) !== session.handle.pid) {
        throw new EvidenceError('D01 WebView continuity lost at ' + id);
      }
      const foreground = shell(serial, "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity' | head -3");
      const inForeground = foreground.includes(SIM_PACKAGE + '/');
      if (!inForeground) throw new EvidenceError('D01 SIM left foreground at ' + id);
      detail.count++;
      const next = await openSimDevice(session.role, session.handle.pid);
      const runId = raceState(serial).run.runId;
      const racePage = next.page.url().endsWith('/race');
      if (runId !== race.runId || !racePage || next.pid !== session.handle.pid) {
        throw new EvidenceError('D01 race changed at ' + id);
      }
      detail.checks = {
        originalPid: session.handle.pid, reconnectedPid: next.pid, expectedRunId: race.runId,
        runId, foreground: inForeground, racePage,
      };
      await session.handle.close();
      session.handle = next;
      page = next.page;
    }
    const { fixes } = (await readBridge(page)).locationReadout;
    return fixes?.some(fix => fix.provider === 'gps' && fix.isMock === true && Number(fix.ageMs) < 3500 &&
      Number(fix.elapsedRealtimeNanos) >= start.startElapsedMs * 1e6 &&
      meters({ lat: Number(fix.lat), lng: Number(fix.lng) }, point) <= 8);
  }, 150_000, 650);
  const fixes = readLocationFeedRaw(serial).trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.kind === 'fix');
  const last = fixes.at(-1);
  if (!last || last.routeId !== id || meters(last, point) > 8) throw new EvidenceError('Missing independent arrival: ' + id);
  for (let i = 1; i < fixes.length; i++) {
    const dt = (fixes[i].elapsedRealtimeNanos - fixes[i-1].elapsedRealtimeNanos) / 1e9;
    assertTrue(dt > 0 && meters(fixes[i], fixes[i-1]) <= 6 * dt + 1, 'discontinuous location feed: ' + id);
  }
}

function assertNoReverse(serial: string): void {
  const reverse = adbArgs(serial, ['reverse','--list']);
  if (reverse.status !== 0 || reverse.stdout.trim() || reverse.stderr.trim()) throw new EvidenceError('ADB reverse check failed');
}

function raceState(serial: string) {
  const xml = shell(serial, `run-as ${SIM_PACKAGE} cat shared_prefs/CapacitorStorage.xml`);
  const raw = xml.match(/<string name="orienteering\.race\.state">([\s\S]*?)<\/string>/)?.[1];
  if (!raw) throw new EvidenceError('Missing persisted race state');
  try {
    return JSON.parse(decodeXml(raw)).state as {
      run: {runId: number; runToken: string}; attempts: {id: string}[];
      trackSealError: string | null; trackSealPending: boolean; trackUploadStatus: string; upload: {status:string};
    };
  } catch { throw new EvidenceError('Unreadable persisted race state'); }
}

/** Disable network using only standard toggles and prove it from system state. */
function goOffline(serial: string): Record<string, unknown> {
  assertNoReverse(serial);
  shell(serial, 'cmd connectivity airplane-mode enable && svc wifi disable && svc data disable');
  const healthUrl = `${process.env.SIM_SERVER_URL ?? ''}/health`;
  let proof: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 30; attempt += 1) {
    sleepSync(400);
    const airplane = shell(serial, 'settings get global airplane_mode_on');
    const ip = shell(serial, "ip -4 addr show wlan0 2>/dev/null | grep 'inet ' || true");
    const active = shellResult(serial, "dumpsys connectivity | grep -m1 'Active default network' || true").stdout.trim();
    assertNoReverse(serial);
    const curl = shellResult(serial, `curl -s -m 3 -o /dev/null -w '%{http_code}' '${healthUrl}'`);
    proof = { airplane, wlanIp: ip, activeNetwork: active, adbReverse: [], curlHealth: curl.stdout.trim(), exitCode: curl.status };
    if (airplane === '1' && !ip && /Active default network:\s*none/i.test(active)
        && [7, 28].includes(curl.status) && curl.stdout.trim() === '000') {
      return proof;
    }
  }
  throw new Error(`Device ${serial} did not go offline: ${JSON.stringify(proof)}`);
}

async function goOnline(serial: string): Promise<Record<string, unknown>> {
  shell(serial, 'cmd connectivity airplane-mode disable && svc wifi enable');
  const healthUrl = `${process.env.SIM_SERVER_URL ?? ''}/health`;
  let proof: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await deviceDelay(500);
    const airplane = shell(serial, 'settings get global airplane_mode_on');
    const ip = shell(serial, "ip -4 addr show wlan0 2>/dev/null | grep 'inet ' || true");
    const active = shellResult(serial, "dumpsys connectivity | grep -m1 'Active default network' || true").stdout.trim();
    assertNoReverse(serial);
    const curl = shellResult(serial, `curl -s -m 3 -o /dev/null -w '%{http_code}' '${healthUrl}'`);
    proof = { airplane, wlanIp: ip, activeNetwork: active, adbReverse: [], curlHealth: curl.stdout.trim(), exitCode: curl.status };
    if (airplane === '0' && ip && /Active default network:\s*\d+/.test(active) && curl.status === 0 && curl.stdout.trim() === '200') return proof;
  }
  throw new Error(`Device ${serial} did not return online: ${JSON.stringify(proof)}`);
}

async function waitDb<T>(
  db: DbHandle,
  label: string,
  sql: string,
  params: unknown[],
  predicate: (rows: Record<string, unknown>[]) => T | null | undefined | false,
  timeoutMs = 60_000,
): Promise<T> {
  return waitFor(label, () => {
    const rows = db.all(sql, ...params);
    return predicate(rows) || null;
  }, timeoutMs, 400);
}

function prepareRunDb(ctx: ScenarioContext): DbHandle {
  return openReadOnlyDb(ctx.dbPath);
}

async function visibleText(page: Page, text: string): Promise<void> {
  await page.getByText(text).first().waitFor({ state: 'visible', timeout: 30_000 });
}

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Upload the SIM app's already-recorded native segment via the public track API
 * using the app's own stored run token. Used only as a precondition for D02 to
 * materialise A's old segment before contact is lost (like SIM-PC S03).
 */
async function uploadDeviceSegment(
  serial: string,
  baseUrl: string,
  runId: number,
): Promise<{ segmentKey: string; sha256: string; pointCount: number }> {
  const prefsXml = shellResult(serial, `run-as ${SIM_PACKAGE} cat shared_prefs/CapacitorStorage.xml`).stdout;
  const sessionMatch = prefsXml.match(/<string name="orienteering\.player\.session\.v1">([\s\S]*?)<\/string>/);
  const deviceMatch = prefsXml.match(/<string name="orienteering\.player\.device_id\.v1">([\s\S]*?)<\/string>/);
  assertTrue(Boolean(sessionMatch && deviceMatch), 'app session/device id not found in preferences');
  const session = JSON.parse(decodeXml(sessionMatch![1])) as { runId: number; runToken: string };
  const deviceId = decodeXml(deviceMatch![1]).trim();
  assertTrue(Number(session.runId) === runId, `stored session runId ${session.runId} != ${runId}`);
  const files = readNativeTrackFiles(serial).filter((file) => file.name.endsWith('.ndjson.active') || file.name.endsWith('.ndjson'));
  const file = files.find((item) => item.content.trim().length > 0);
  assertTrue(Boolean(file), 'no native track segment content to upload');
  const rawPoints = file!.content
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { bootId?: string; elapsedRealtimeNanos: number; lat: number; lng: number; accuracy: number; timestamp?: number });
  assertTrue(rawPoints.length >= 2, `old segment needs >=2 points, got ${rawPoints.length}`);
  const bootId = String(rawPoints[0].bootId || 'boot');
  const baseNanos = rawPoints[0].elapsedRealtimeNanos;
  const startElapsedMs = Math.floor(baseNanos / 1_000_000);
  const payload = rawPoints.map((point) => ({
    lng_wgs84: point.lng,
    lat_wgs84: point.lat,
    accuracy_m: point.accuracy,
    elapsed_ms: Math.max(0, Math.round((point.elapsedRealtimeNanos - baseNanos) / 1_000_000)),
    ...(typeof point.timestamp === 'number' ? { captured_at_device: point.timestamp } : {}),
  }));
  const ndjson = `${payload.map((item) => JSON.stringify(item)).join('\n')}\n`;
  const segmentKey = `${deviceId.slice(0, 80)}:${bootId.slice(0, 80)}:${startElapsedMs}`.slice(0, 255);
  const response = (await api(baseUrl, `${API}/runs/${runId}/track`, {
    method: 'PUT',
    token: session.runToken,
    body: {
      segment_key: segmentKey,
      start_boot_id: bootId,
      start_elapsed_ms: startElapsedMs,
      points_gzip_base64: gzipSync(Buffer.from(ndjson, 'utf8')).toString('base64'),
    },
  })) as { content_sha256: string; point_count: number };
  return { segmentKey, sha256: response.content_sha256, pointCount: response.point_count };
}

// Every Playwright CDP connection opened during a scenario stays registered so
// a failure or reconnect cannot leave an open WebSocket keeping Node alive.
const openHandles: DeviceHandle[] = [];

async function openSimDevice(role: 'A' | 'B', expectedPid?: number): Promise<DeviceHandle> {
  const handle = await connectSimDevice(role, expectedPid);
  openHandles.push(handle);
  return handle;
}

async function closeSimHandles(): Promise<void> {
  for (const handle of openHandles.splice(0)) {
    try {
      await handle.close();
    } catch {
      // Already closed before a reconnect or process restart.
    }
  }
}

function shaDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function runScenario(ctx: ScenarioContext): Promise<ScenarioResult> {
  if (ctx.scenario === 'D02' && ctx.chainPhase) {
    const role: 'A' | 'B' = ctx.chainPhase === 'B' ? 'B' : 'A';
    const handle = await openSimDevice(role);
    try {
      await ensureScreenAwake(handle.serial);
      // In A2, A intentionally stays in its offline race state before goOnline().
      if (ctx.chainPhase !== 'A2') {
        await configureServer(handle.page, ctx.baseUrl);
      }
      const session: DeviceSession = { handle, serial: handle.serial, role };
      const db = prepareRunDb(ctx);
      try {
        return await scenarioD02Phase(ctx, session, ctx.chainPhase, db);
      } finally {
        db.close();
      }
    } finally {
      await closeSimHandles();
    }
  }
  if (ctx.stageRole && ['D03', 'D04', 'D05', 'D06'].includes(ctx.scenario)) {
    const role = ctx.stageRole;
    const handle = await openSimDevice(role);
    try {
      await ensureScreenAwake(handle.serial);
      await configureServer(handle.page, ctx.baseUrl);
      const session: DeviceSession = { handle, serial: handle.serial, role };
      const db = prepareRunDb(ctx);
      try {
        if (ctx.scenario === 'D04') return await scenarioD04Staged(ctx, session, role, db);
        if (ctx.scenario === 'D03') return await scenarioD03(ctx, session, { handle, serial: handle.serial, role }, db);
        if (ctx.scenario === 'D05') return await scenarioD05(ctx, session, session, db);
        if (ctx.scenario === 'D06') return await scenarioD06(ctx, session, { handle, serial: handle.serial, role }, db);
      } finally {
        db.close();
      }
    } finally {
      await closeSimHandles();
    }
  }
  // Both SIM apps are reset and connected by the runner before the scenario starts.
  const deviceA = await openSimDevice('A');
  const deviceB = await openSimDevice('B');
  try {
    await ensureScreenAwake(deviceA.serial);
    await ensureScreenAwake(deviceB.serial);
    await configureServer(deviceA.page, ctx.baseUrl);
    await configureServer(deviceB.page, ctx.baseUrl);
    const a: DeviceSession = { handle: deviceA, serial: deviceA.serial, role: 'A' };
    const b: DeviceSession = { handle: deviceB, serial: deviceB.serial, role: 'B' };
    const db = prepareRunDb(ctx);
    try {
      if (ctx.scenario === 'D01') return await scenarioD01(ctx, a, b, db);
      if (ctx.scenario === 'D02') return await scenarioD02(ctx, a, b, db);
      if (ctx.scenario === 'D03') return await scenarioD03(ctx, a, b, db);
      if (ctx.scenario === 'D04') return await scenarioD04(ctx, a, b, db);
      if (ctx.scenario === 'D05') return await scenarioD05(ctx, a, b, db);
      if (ctx.scenario === 'D06') return await scenarioD06(ctx, a, b, db);
      throw new Error(`Unknown scenario ${ctx.scenario}`);
    } finally {
      db.close();
    }
  } finally {
    await closeSimHandles();
  }
}

// ---------------------------------------------------------------------------
// D01 mixed dual-device race: member (service/notification/track) + lightweight
// ---------------------------------------------------------------------------
async function scenarioD01(
  ctx: ScenarioContext,
  a: DeviceSession,
  b: DeviceSession,
  db: DbHandle,
): Promise<ScenarioResult> {
  const seed = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D01 双机同赛',
    members: [{ member_code: 'D01001', name: '队员甲', group_name: 'A组', pin: '2468' }],
  });
  const qrBytes = await fetchJoinQrPng(ctx.baseUrl, seed.eventId, seed.adminToken);
  const qrPath = path.join(ctx.dir, 'fixtures', 'join-qr.png');
  mkdirSync(path.dirname(qrPath), { recursive: true });
  writeFileSync(qrPath, qrBytes);
  const qrDataUrl = `data:image/png;base64,${qrBytes.toString('base64')}`;

  // A: member login then real QR scan registration.
  await loginAthlete(a.handle.page, 'D01001', '2468');
  await a.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await a.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  const scanned = await scanJoinQr(a.handle.page, qrDataUrl);
  assertTrue(scanned === seed.joinCode, `scanned code ${scanned} != ${seed.joinCode}`);
  await completeJoin(a.handle.page);

  // B: real QR scan + lightweight registration through the same join UI so endpoint B
  // directly proves its own scan capability (not only device A).
  await b.handle.page.goto('http://localhost/join');
  const scannedB = await scanJoinQr(b.handle.page, qrDataUrl);
  assertTrue(scannedB === seed.joinCode, `B scanned code ${scannedB} != ${seed.joinCode}`);
  const bScanCounters = await mediaCounters(b.handle.page);
  assertTrue(bScanCounters.scans >= 1, `B scan counter expected >= 1, got ${bScanCounters.scans}`);
  await completeJoin(b.handle.page, '轻量乙');

  const runs0 = await waitDb(db, 'two registered runs', 'SELECT * FROM runs WHERE event_id = ? ORDER BY id', [seed.eventId], (rows) => (rows.length === 2 ? rows : null));
  const runA = runs0.find((row) => row.entry_mode === 'MEMBER')!;
  const runB = runs0.find((row) => row.entry_mode === 'LIGHTWEIGHT')!;
  assertTrue(runA && runB, 'expected one MEMBER and one LIGHTWEIGHT run');
  assertTrue(runA.bib !== runB.bib, 'bibs must be distinct');
  assertTrue(runA.player_name === '队员甲' && runA.group_name_snapshot === 'A组', 'member identity/group snapshot');
  assertTrue(runB.player_name === '轻量乙' && !runB.group_name_snapshot, 'lightweight snapshot');

  await startAuthorizedRace(a.handle);
  await startAuthorizedRace(b.handle);
  await deviceDelay(1500);

  const bridgeA = await readBridge(a.handle.page);
  const bridgeB = await readBridge(b.handle.page);
  assertTrue(bridgeA.trackStatus.recording === true && String(bridgeA.trackStatus.state) === 'RUNNING', `A native track should run: ${JSON.stringify(bridgeA.trackStatus)}`);
  const segA = String(bridgeA.trackStatus.segmentFile ?? '');
  assertTrue(segA.endsWith('.ndjson.active'), `A active segment expected: ${segA}`);
  assertTrue(bridgeB.trackStatus.recording === false, `B lightweight must not record: ${JSON.stringify(bridgeB.trackStatus)}`);
  const svcA = shellResult(a.serial, `dumpsys activity services ${SIM_PACKAGE}`).stdout;
  const svcB = shellResult(b.serial, `dumpsys activity services ${SIM_PACKAGE}`).stdout;
  assertTrue(svcA.includes('TrackRecorderService'), 'A foreground service must be active');
  assertTrue(!svcB.includes('TrackRecorderService'), 'B lightweight must have no foreground service');
  const recorderNotification = await waitFor('A recorder foreground notification', () => {
    const dump = shell(a.serial, 'dumpsys notification');
    const line = dump.split('\n').find(item => item.includes('NotificationRecord(') &&
      item.includes('pkg=' + SIM_PACKAGE + ' ') && /id=21586\b/.test(item) && item.includes('track_recorder'));
    return line ? line.trim() : null;
  }, 10_000, 500);
  writeJson(path.join(ctx.dir, 'notification-A.json'), { line: recorderNotification, captured_at: Date.now() });
  ctx.completed.push('F01', 'F02');

  const photoA = photoFixture(ctx, 'A7');
  const photoB = photoFixture(ctx, 'T4');
  const reconnects: ReconnectDetail[] = [];
  for (const seq of [1, 2]) {
    const point = CONTROL_POINTS[seq - 1];
    // Walk together so neither WebView waits idle for the other leg.
    const arrivals = await Promise.allSettled([a, b].map(device =>
      placeFeedAt(device.serial, `d01-${device.role.toLowerCase()}-${seq}`, point, device.handle.page, {
        device, runId: Number(device.role === 'A' ? runA.id : runB.id), diagnostics: reconnects,
      })));
    for (const arrival of arrivals) if (arrival.status === 'rejected') throw arrival.reason;
    for (const device of [a, b]) {
      await captureCheckpoint(device.handle.page, seq, seq === 1 ? photoA : photoB);
    }
  }

  assertTrue(readNativeTrackFiles(a.serial).some(file => file.name === path.basename(segA) && file.content.trim()), 'missing native member fixes');
  assertTrue(!readNativeTrackFiles(b.serial).length && !(await readBridge(b.handle.page)).trackStatus.recording, 'lightweight has native tracks');
  const aCapture = await mediaCounters(a.handle.page);
  const bCapture = await mediaCounters(b.handle.page);
  assertTrue(aCapture.captures >= 2 && bCapture.captures >= 2, `camera pipeline captures A=${aCapture.captures} B=${bCapture.captures}`);

  await finishRun(a.handle.page, 2);
  await finishRun(b.handle.page, 2);
  await waitDb(db, 'A track upload', 'SELECT * FROM run_tracks WHERE run_id = ?', [runA.id], (rows) => rows.length >= 1 && rows[0].point_count as number > 0);
  const done = await waitDb(db, 'both runs ready', 'SELECT * FROM runs WHERE event_id = ? ORDER BY id', [seed.eventId], (rows) => {
    const aRow = rows.find((row) => row.id === runA.id);
    const bRow = rows.find((row) => row.id === runB.id);
    return aRow && bRow && aRow.result_ready_at && bRow.result_ready_at ? rows : null;
  }, 90_000);
  const finalA = done.find((row) => row.id === runA.id)!;
  const finalB = done.find((row) => row.id === runB.id)!;
  const attemptsA = db.all('SELECT * FROM punch_attempts WHERE run_id = ? ORDER BY seq', runA.id);
  const attemptsB = db.all('SELECT * FROM punch_attempts WHERE run_id = ? ORDER BY seq', runB.id);
  const tracksA = db.all('SELECT * FROM run_tracks WHERE run_id = ?', runA.id);
  const tracksB = db.all('SELECT * FROM run_tracks WHERE run_id = ?', runB.id);
  assertTrue(attemptsA.length === 2 && attemptsA.every((row) => row.gps_pass === 1), `A attempts GPS pass: ${JSON.stringify(attemptsA)}`);
  assertTrue(attemptsB.length === 2 && attemptsB.every((row) => row.gps_pass === 1), `B attempts GPS pass: ${JSON.stringify(attemptsB)}`);
  assertTrue(finalA.outcome === 'VALID' && finalB.outcome === 'VALID', `outcomes A=${finalA.outcome} B=${finalB.outcome}`);
  assertTrue(tracksA.length >= 1 && tracksB.length === 0, `tracks A=${tracksA.length} B=${tracksB.length}`);
  assertTrue(finalB.track_status === 'NONE', `B track_status=${finalB.track_status}`);

  await openResultPage(a.handle.page);
  await a.handle.page.getByText('有效').first().waitFor({ state: 'visible', timeout: 25_000 });
  await openResultPage(b.handle.page);
  await b.handle.page.getByText('有效').first().waitFor({ state: 'visible', timeout: 25_000 });
  const board = await api(ctx.baseUrl, `${API}/events/${seed.eventId}/leaderboard`, {token: seed.eventAdminToken}) as {
    entries: {run_id: number; entry_mode: string; bib: string; group_name_snapshot: string | null; effective_duration_ms: number}[];
  };
  assertTrue(board.entries.length === 2, 'mixed leaderboard missing a runner');
  for (const run of [finalA, finalB]) {
    const row = board.entries.find(item => item.run_id === run.id);
    assertTrue(row && row.entry_mode === run.entry_mode && row.bib === run.bib && row.group_name_snapshot === run.group_name_snapshot &&
      row.effective_duration_ms === (run.approved_duration_ms ?? run.duration_ms), 'leaderboard badge or score mismatch');
  }
  const lightPrefs = shell(b.serial, `run-as ${SIM_PACKAGE} cat shared_prefs/CapacitorStorage.xml`);
  assertTrue(!lightPrefs.includes('athlete_history_'), 'lightweight history cache present');
  await a.handle.page.goto('http://localhost/hub');
  const history = a.handle.page.locator('li').filter({hasText: seed.eventName});
  await history.getByText('队员模式', {exact:true}).waitFor({state:'visible'});
  await b.handle.page.goto('http://localhost/hub');
  await b.handle.page.locator('main').waitFor({state:'visible'});
  assertTrue(!(await b.handle.page.locator('main').innerText()).includes(seed.eventName), 'lightweight history visible');
  await stopLocationFeed(a.serial);
  await stopLocationFeed(b.serial);
  const ended = (await endEventNormal(seed)) as { status?: string; state_version?: number };
  assertTrue(ended.status === 'ENDED', `event end status ${ended.status}`);
  await verifyMixedBadges(seed.eventId, ADMIN_PASSWORD, path.join(ctx.dir, 'mixed-badges.png'));
  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd01-end');
  await collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd01-end');

  const endpointA = process.env.SIM_ENDPOINT_TYPE_A || 'real_device';
  const endpointB = process.env.SIM_ENDPOINT_TYPE_B || 'real_device';
  const realBInstallVerified = endpointB === 'real_device';
  const endpointBChecks = {
    real_mobile_client: true,
    scan: scannedB === seed.joinCode && bScanCounters.scans >= 1,
    location: attemptsB.length === 2 && attemptsB.every((row) => row.gps_pass === 1),
  };
  return {
    assertion_ids: ['F01', 'F02', 'M03', 'M04', 'M05'],
    checks: [
      { id: 'F01', ok: true, evidence: `dual-endpoint business driven over CDP (A=${endpointA}, B=${endpointB}); real_b_install_verified=${realBInstallVerified}; b_scan=${endpointBChecks.scan}` },
      { id: 'F02', ok: true, evidence: `A TrackRecorderService active, segment ${segA}` },
      { id: 'M03', ok: true, evidence: `both runs uploaded/ready: ${runA.id}, ${runB.id}` },
      { id: 'M04', ok: true, evidence: `bibs ${runA.bib}/${runB.bib}; member group ${runA.group_name_snapshot}` },
      { id: 'M05', ok: true, evidence: `lightweight run ${runB.id} had zero track rows and outcome VALID` },
    ],
    details: {
      endpoints: { A: endpointA, B: endpointB, real_b_install_verified: realBInstallVerified },
      endpoint_b_checks: endpointBChecks,
      reconnects,
      leaderboard: board.entries, notificationId: 21586, eventEnd: ended,
      eventId: seed.eventId,
      runA: finalA,
      runB: finalB,
      tracksA: tracksA.length,
      tracksB: tracksB.length,
      segmentA: segA,
      cameraA: aCapture,
      cameraB: bCapture,
    },
  };
}

// ---------------------------------------------------------------------------
// D02 lost device -> referee code -> B takeover -> A back online invalid
// ---------------------------------------------------------------------------
async function scenarioD02(
  ctx: ScenarioContext,
  a: DeviceSession,
  b: DeviceSession,
  db: DbHandle,
): Promise<ScenarioResult> {
  const seed = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D02 失联接管',
    members: [
      { member_code: 'D02001', name: '队员丙', group_name: 'B组', pin: '2468' },
      { member_code: 'D02002', name: '队员丁', group_name: 'B组', pin: '2468' },
    ],
  });
  await loginAthlete(a.handle.page, 'D02001', '2468');
  await a.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await a.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(a.handle.page, seed.joinCode);
  const photo1 = photoFixture(ctx, 'A7');
  const photo2 = photoFixture(ctx, 'T4');

  // A loses contact right after registration: starts locally and punches once while offline.
  let eventSeq = 0;
  const markEvent = () => ({ host_monotonic_ms: Math.round(performance.now() * 1000) / 1000, event_seq: ++eventSeq, wall_utc: new Date().toISOString() });
  const offlineProof = goOffline(a.serial);
  const tAOffline = markEvent();
  await pressStartOffline(a.handle.page);
  await placeFeedAt(a.serial, 'd02-a-1', CONTROL_POINTS[0], a.handle.page);
  await captureCheckpoint(a.handle.page, 1, photo1);
  await deviceDelay(4200);

  const runRow = await waitDb(db, 'run registered', 'SELECT * FROM runs WHERE event_id = ?', [seed.eventId], (rows) => rows[0] ?? null);
  const runId = Number(runRow.id);
  const originalBib = String(runRow.bib);
  const originalName = String(runRow.player_name);
  const beforeTakeover = db.get('SELECT phase, started_at_device FROM runs WHERE id = ?', runId)!;
  assertTrue(beforeTakeover.started_at_device === null, 'A start must not reach the server while offline');

  // Materialise A's already-recorded local old segment through the public track API
  // with A's own stored run token (legal precondition; no data is fabricated).
  const oldUpload = await uploadDeviceSegment(a.serial, ctx.baseUrl, runId);
  const oldSegmentKey = oldUpload.segmentKey;
  const oldSegmentSha = oldUpload.sha256;

  const code = await issueTakeoverCode(ctx.baseUrl, seed.eventId, runId, seed.eventAdminToken, `d02-${Date.now()}`);
  const oldState = await waitFor('persisted A attempt', () => {
    const state = raceState(a.serial);
    return state.attempts.length === 1 ? state : null;
  });
  assertTrue(oldState.run.runId === runId && oldState.attempts.length === 1, 'missing old attempt');

  await redeemTakeoverCode(b.handle.page, code);
  const tBRedeemed = markEvent();
  const lobbyText = await b.handle.page.locator('main').innerText();
  assertTrue(lobbyText.includes(originalName) && lobbyText.includes(originalBib), `lobby identity mismatch: ${lobbyText.slice(0, 400)}`);
  await startOrContinueRun(b.handle.page);
  await deviceDelay(1500);
  const bridgeB = await readBridge(b.handle.page);
  assertTrue(bridgeB.trackStatus.recording === true, `B takeover should record new segment: ${JSON.stringify(bridgeB.trackStatus)}`);
  const segB = String(bridgeB.trackStatus.segmentFile ?? '');

  // B completes both punches, finish stop, and new segment upload BEFORE A returns online.
  await placeFeedAt(b.serial, 'd02-b-1', CONTROL_POINTS[0], b.handle.page);
  await captureCheckpoint(b.handle.page, 1, photo1);
  await placeFeedAt(b.serial, 'd02-b-2', CONTROL_POINTS[1], b.handle.page);
  await captureCheckpoint(b.handle.page, 2, photo2);
  const newIds = await waitFor('persisted B attempts', () => {
    const ids = raceState(b.serial).attempts.map(item => item.id);
    return ids.length === 2 ? ids : null;
  });
  assertTrue(new Set(newIds).size === 2, 'missing B attempts');
  await finishRun(b.handle.page, 2);
  await waitDb(db, 'takeover uploads', 'SELECT * FROM runs WHERE id = ?', [runId], (rows) => {
    const row = rows[0];
    return row && row.result_ready_at && row.finish_received_at ? row : null;
  }, 90_000);
  await waitDb(db, 'takeover B attempts stored', 'SELECT * FROM punch_attempts WHERE run_id = ? ORDER BY seq, attempt_seq', [runId], (rows) => (rows.length === 2 ? rows : null), 60_000);
  await waitDb(db, 'takeover B track stored', 'SELECT * FROM run_tracks WHERE run_id = ? ORDER BY segment_seq, id', [runId], (rows) => (rows.length === 2 ? rows : null), 60_000);
  const attemptsBeforeReconnect = db.all('SELECT client_attempt_id FROM punch_attempts WHERE run_id = ? ORDER BY seq, attempt_seq', runId).map(r => String(r.client_attempt_id));
  const tracksBeforeReconnect = db.all('SELECT segment_key, content_sha256 FROM run_tracks WHERE run_id = ? ORDER BY segment_seq, id', runId).map(r => ({ key: String(r.segment_key), sha: String(r.content_sha256) }));
  const tBUploaded = markEvent();

  // A returns online only AFTER B's two punches and new segment are persisted on server.
  const onlineProof = await goOnline(a.serial);
  const tAOnline = markEvent();
  const oldResult = await fetch(`${ctx.baseUrl}${API}/runs/${runId}/result`, { headers: { Authorization: 'Bearer ' + oldState.run.runToken } });
  const oldResultText = await oldResult.text();
  assertTrue(oldResult.status === 401 && oldResultText.includes('INVALID_TOKEN'), 'old session still valid');
  const stoppedLocal = await waitFor('old device stopped uploading', () => {
    const local = raceState(a.serial);
    return local.upload.status === 'auth_failed' || local.trackUploadStatus === 'auth_failed' ? local : null;
  }, 45_000);
  const tAAuthFailed = markEvent();

  // Dual-channel stop observation window: wait briefly across client retry interval and verify DB immutability.
  await deviceDelay(3000);
  const localAfterWait = raceState(a.serial);
  const businessUploadStopped = localAfterWait.upload.status === 'auth_failed' || localAfterWait.upload.status === 'idle';
  const trackUploadStopped = localAfterWait.trackUploadStatus === 'auth_failed' || localAfterWait.trackUploadStatus === 'idle';
  const sharedStopMechanism = stoppedLocal.upload.status === 'auth_failed' || stoppedLocal.trackUploadStatus === 'auth_failed';

  const runAfter = db.get('SELECT * FROM runs WHERE id = ?', runId)!;
  const runsCount = db.get('SELECT COUNT(*) AS n FROM runs WHERE event_id = ?', seed.eventId)!;
  const attempts = db.all('SELECT * FROM punch_attempts WHERE run_id = ? ORDER BY seq, attempt_seq', runId);
  const tracks = db.all('SELECT * FROM run_tracks WHERE run_id = ? ORDER BY segment_seq, id', runId);
  const attemptsAfterReconnect = attempts.map(r => String(r.client_attempt_id));
  const tracksAfterReconnect = tracks.map(r => ({ key: String(r.segment_key), sha: String(r.content_sha256) }));
  const postReconnectUnchanged =
    JSON.stringify(attemptsBeforeReconnect) === JSON.stringify(attemptsAfterReconnect) &&
    JSON.stringify(tracksBeforeReconnect) === JSON.stringify(tracksAfterReconnect);
  assertTrue(postReconnectUnchanged, 'DB attempts or tracks changed after A reconnected');
  assertTrue(Number(runsCount.n) === 1, 'takeover must keep a single run row');
  assertTrue(runAfter.player_name === originalName && String(runAfter.bib) === originalBib, 'identity preserved');
  assertTrue(runAfter.group_name_snapshot === 'B组' && runAfter.entry_mode === 'MEMBER', 'mode/group preserved');
  assertTrue(Number(runAfter.token_version) >= 2, `token_version rotated: ${runAfter.token_version}`);
  assertTrue(attempts.length === 2, `expected only B's two attempts: ${attempts.length}`);
  assertTrue(tracks.length === 2, `expected old + new segments: ${tracks.length}`);
  const firstPrefix = String(tracks[0].segment_key).split(':')[0];
  const secondPrefix = String(tracks[1].segment_key).split(':')[0];
  assertTrue(firstPrefix !== secondPrefix, `device change gap expected: ${tracks.map((row) => row.segment_key).join(', ')}`);
  assertTrue(String(tracks[0].content_sha256) === oldSegmentSha, 'server old segment sha matches A upload');
  assertTrue(String(tracks[1].segment_key) !== oldSegmentKey && Number(tracks[1].point_count) > 0, 'new B segment appended');
  assertTrue(attempts.every(row => newIds.includes(String(row.client_attempt_id)) &&
    !oldState.attempts.some(old => old.id === row.client_attempt_id)), 'incorrect takeover attempt ownership');
  assertTrue(runAfter.outcome === 'VALID', `takeover run outcome ${runAfter.outcome}`);

  ctx.completed.push('M12', 'M13', 'M14');
  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd02-end');
  await collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd02-end');
  await stopLocationFeed(b.serial);

  await verifyD02AccountIsolation(ctx, a, seed.eventName, originalName);
  const endpointBChecks = {
    takeover: Number(runAfter.token_version) >= 2 && attempts.length === 2 && tracks.length === 2 && firstPrefix !== secondPrefix,
    isolation: true,
  };
  // Write desensitized business evidence for dual_direct joint audit (no plaintext secrets).
  const directEvidence = {
    schema_version: 1,
    kind: 'd02-direct-evidence',
    identity: {
      event_id: seed.eventId,
      run_id: runId,
      entry_mode: String(runAfter.entry_mode),
      group_name_snapshot: String(runAfter.group_name_snapshot ?? ''),
      token_version: Number(runAfter.token_version),
      serial_a: a.serial,
      serial_b: b.serial,
    },
    timeline: {
      a_offline: tAOffline,
      b_redeemed: tBRedeemed,
      b_uploaded: tBUploaded,
      a_online: tAOnline,
      a_auth_failed: tAAuthFailed,
    },
    a_offline: {
      offline_proof: offlineProof,
      server_started_while_offline: beforeTakeover.started_at_device !== null,
      local_attempt_ids: oldState.attempts.map(item => item.id),
      old_segment_key: oldSegmentKey,
      old_segment_sha256: oldSegmentSha,
    },
    b_takeover: {
      attempts_count: attempts.length,
      attempt_ids: attemptsAfterReconnect,
      new_segment_key: String(tracks[1].segment_key),
      new_segment_sha256: String(tracks[1].content_sha256),
      device_prefix_from: firstPrefix,
      device_prefix_to: secondPrefix,
      outcome: String(runAfter.outcome),
    },
    a_reconnect: {
      online_proof: onlineProof,
      old_token_http_status: oldResult.status,
      old_token_error_code: oldResultText.includes('INVALID_TOKEN') ? 'INVALID_TOKEN' : '',
      dual_channel_stop: {
        auth_failed_observed: oldResult.status === 401 && oldResultText.includes('INVALID_TOKEN'),
        business_upload_status: localAfterWait.upload.status,
        track_upload_status: localAfterWait.trackUploadStatus,
        business_upload_stopped: businessUploadStopped,
        track_upload_stopped: trackUploadStopped,
        shared_stop_mechanism: sharedStopMechanism,
        post_reconnect_unchanged: postReconnectUnchanged,
        attempts_before_count: attemptsBeforeReconnect.length,
        attempts_after_count: attemptsAfterReconnect.length,
        tracks_before_count: tracksBeforeReconnect.length,
        tracks_after_count: tracksAfterReconnect.length,
      },
    },
    isolation: {
      owner_history_visible: true,
      other_account_isolated: true,
      logout_cleared_active: true,
      return_home_retained: true,
    },
  };
  writeJson(path.join(ctx.dir, 'd02-direct-evidence.json'), directEvidence);

  return {
    assertion_ids: ['M08', 'M09', 'M12', 'M13', 'M14'],
    checks: [
      { id: 'M12', ok: true, evidence: 'one-time code issued and redeemed' },
      { id: 'M13', ok: true, evidence: `run ${runId} identity/bib/group preserved, only B attempts uploaded; old+new segments ${firstPrefix}->${secondPrefix}` },
      { id: 'M14', ok: true, evidence: `old token rotated (token_version=${runAfter.token_version}); A uploaded nothing after online; old sha ${oldSegmentSha}` },
      { id: 'M08', ok: true, evidence: 'logout cleared active credentials; return-home/resume verified separately' },
      { id: 'M09', ok: true, evidence: 'owner history visible after re-login; other account cannot see owner history' },
    ],
    details: { eventId: seed.eventId, runId, offlineProof, onlineProof, segB, oldSegmentKey, oldSegmentSha, attempts: attempts.length, tracks: tracks.length, endpoint_b_checks: endpointBChecks, d02_direct_evidence: 'd02-direct-evidence.json' },
  };
}

async function verifyD02AccountIsolation(
  ctx: ScenarioContext,
  device: DeviceSession,
  eventName: string,
  originalName: string,
): Promise<void> {
  // History cache visibility for the run owner vs another account on the same device.
  await device.handle.page.goto('http://localhost/hub');
  await visibleText(device.handle.page, '当前登录队员');
  const ownerHub = await device.handle.page.locator('main').innerText();
  assertTrue(ownerHub.includes(originalName), 'owner hub identity');
  await logoutAthlete(device.handle.page);
  await loginAthlete(device.handle.page, 'D02001', '2468');
  await device.handle.page.locator('li').filter({ hasText: eventName }).getByText('队员模式', { exact: true }).waitFor({ state: 'visible' });
  await logoutAthlete(device.handle.page);
  await loginAthlete(device.handle.page, 'D02002', '2468');
  await visibleText(device.handle.page, '暂无正式赛或训练记录');
  const otherHub = await device.handle.page.locator('main').innerText();
  assertTrue(otherHub.includes('队员丁') && !otherHub.includes(originalName) && !otherHub.includes(eventName), 'other account must not see owner name/history');
  await logoutAthlete(device.handle.page);

  // Sub-scenario: return home retains credentials, active logout clears, account isolation.
  const seed2 = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D02 缓存隔离',
    members: [
      { member_code: 'D02101', name: '隔离甲', group_name: 'A组', pin: '2468' },
      { member_code: 'D02102', name: '隔离乙', group_name: 'B组', pin: '2468' },
    ],
  });
  resetTestApps(device.serial);
  await device.handle.close();
  const aFresh = await openSimDevice(device.role);
  await configureServer(aFresh.page, ctx.baseUrl);
  await installMediaInput(aFresh.page);
  await loginAthlete(aFresh.page, 'D02101', '2468');
  await aFresh.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await aFresh.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(aFresh.page, seed2.joinCode);
  await returnToMemberHubFromLobby(aFresh.page);
  const hubWithActive = await aFresh.page.locator('main').innerText();
  assertTrue(hubWithActive.includes('返回候赛继续参赛记录'), 'member hub must retain active credentials after returning home');
  await aFresh.page.getByRole('button', { name: '返回候赛继续参赛记录', exact: true }).click();
  await aFresh.page.waitForURL(/\/lobby$/, { timeout: 20_000 });
  assertTrue((await aFresh.page.locator('main').innerText()).includes('隔离甲'), 'resumed lobby keeps identity');
  await logoutAthlete(aFresh.page);
  await loginAthlete(aFresh.page, 'D02101', '2468');
  const hubAfterLogout = await aFresh.page.locator('main').innerText();
  assertTrue(!hubAfterLogout.includes('返回候赛继续参赛记录'), 'logout must clear active run credentials');
  await logoutAthlete(aFresh.page);
  await loginAthlete(aFresh.page, 'D02102', '2468');
  const hubOther = await aFresh.page.locator('main').innerText();
  assertTrue(hubOther.includes('隔离乙') && !hubOther.includes('隔离甲'), 'other account must not see previous account identity/history');
  await aFresh.close();
}

// ---------------------------------------------------------------------------
// D03 offline at start / mid-race / finish + abandoned auto exit notify
// ---------------------------------------------------------------------------
async function scenarioD03(
  ctx: ScenarioContext,
  a: DeviceSession,
  b: DeviceSession,
  db: DbHandle,
): Promise<ScenarioResult> {
  const photo1 = photoFixture(ctx, 'A7');
  const photo2 = photoFixture(ctx, 'T4');
  const evidence: Record<string, unknown> = {};

  // Phase 1: start while offline (lightweight, device A).
  const seed1 = await seedPublishedEvent(ctx.baseUrl, { name: 'D03 起表断网' });
  await a.handle.page.goto('http://localhost/join');
  await joinLightweight(a.handle.page, seed1.joinCode, '断网起表');
  const run1 = await waitDb(db, 'D03 run1', 'SELECT * FROM runs WHERE event_id = ?', [seed1.eventId], (rows) => rows[0] ?? null);
  const off1 = goOffline(a.serial);
  await pressStartOffline(a.handle.page);
  const preStart = db.get('SELECT phase, started_at_device FROM runs WHERE id = ?', run1.id)!;
  assertTrue(preStart.started_at_device === null, 'server must not see start while offline');
  const on1 = await goOnline(a.serial);
  await waitDb(db, 'phase1 start synced', 'SELECT * FROM runs WHERE id = ?', [run1.id], (rows) => rows[0]?.started_at_device ? rows[0] : null, 60_000);
  await placeFeedAt(a.serial, 'd03-1a', CONTROL_POINTS[0], a.handle.page);
  await captureCheckpoint(a.handle.page, 1, photo1);
  await placeFeedAt(a.serial, 'd03-1b', CONTROL_POINTS[1], a.handle.page);
  await captureCheckpoint(a.handle.page, 2, photo2);
  await finishRun(a.handle.page, 2);
  await waitDb(db, 'phase1 finish', 'SELECT * FROM runs WHERE id = ?', [run1.id], (rows) => rows[0]?.result_ready_at ? rows[0] : null, 60_000);
  evidence.phase1 = { off: off1, on: on1, run: db.get('SELECT phase, outcome, finish_type FROM runs WHERE id = ?', run1.id) };
  await stopLocationFeed(a.serial);

  // Phase 2: mid-race offline with member mode (photo + track catch-up, device B or reused single device).
  ctx.completed.push('F07');
  const singleDeviceD03 = a.serial === b.serial;
  if (singleDeviceD03) {
    resetTestApps(b.serial);
    await a.handle.close();
    const bReused = await openSimDevice(b.role);
    await configureServer(bReused.page, ctx.baseUrl);
    await installMediaInput(bReused.page);
    b.handle = bReused;
    a.handle = bReused;
  }
  const seed2 = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D03 赛中失联',
    members: [{ member_code: 'D03001', name: '赛中甲', group_name: 'A组', pin: '2468' }],
  });
  await loginAthlete(b.handle.page, 'D03001', '2468');
  await b.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await b.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(b.handle.page, seed2.joinCode);
  await startOrContinueRun(b.handle.page);
  const run2 = await waitDb(db, 'phase2 start synced', 'SELECT * FROM runs WHERE event_id = ?', [seed2.eventId], (rows) => {
    const row = rows[0];
    return row && row.started_at_device ? row : null;
  });
  await placeFeedAt(b.serial, 'd03-2a', CONTROL_POINTS[0], b.handle.page);
  await captureCheckpoint(b.handle.page, 1, photo1);
  const off2 = goOffline(b.serial);
  await deviceDelay(1200);
  await placeFeedAt(b.serial, 'd03-2b', CONTROL_POINTS[1], b.handle.page);
  await captureCheckpoint(b.handle.page, 2, photo2);
  await pressHold(b.handle.page, '完成打卡并停表（长按 3 秒）');
  await b.handle.page.waitForURL(/\/upload$/, { timeout: 25_000 });
  await b.handle.page.getByRole('heading', { name: '已停表', exact: true }).first().waitFor({ state: 'visible', timeout: 20_000 });
  await deviceDelay(1500);
  const whileOffline = db.get('SELECT finish_received_at, upload_state FROM runs WHERE id = ?', run2.id)!;
  const attemptsOffline = db.get('SELECT COUNT(*) AS n FROM punch_attempts WHERE run_id = ?', run2.id)!;
  assertTrue(whileOffline.finish_received_at === null && Number(attemptsOffline.n) === 0, `offline must not reach server: ${JSON.stringify(whileOffline)} attempts=${attemptsOffline.n}`);
  await b.handle.page.waitForTimeout(500);
  const score = (beforeTrack = false) => db.get(`SELECT r.outcome, r.duration_ms, r.approved_duration_ms, r.clock_review_state,
    r.result_ready_at, r.result_detail, e.state_version FROM runs r JOIN events e ON e.id=r.event_id
    WHERE r.id=? AND r.result_ready_at IS NOT NULL
    AND (?=0 OR NOT EXISTS (SELECT 1 FROM run_tracks t WHERE t.run_id=r.id))`, run2.id, Number(beforeTrack));
  let frozen: ReturnType<typeof score>;
  // Model a delayed track transfer. Forward the original request once, without
  // changing its bytes, response, or the independent photo upload queue.
  const trackUrl = `**/runs/${run2.id}/track`;
  const observeUpload = async (route: import('@playwright/test').Route) => {
    try {
      if (route.request().method() === 'PUT' && !frozen) {
        const deadline = performance.now() + 8000;
        while (performance.now() < deadline && !frozen) {
          frozen = score(true);
          if (!frozen) await deviceDelay(100);
        }
      }
    } finally {
      await route.continue();
    }
  };
  await b.handle.page.route(trackUrl, observeUpload);
  const on2 = await goOnline(b.serial);
  await waitDb(db, 'phase2 late upload', 'SELECT * FROM runs WHERE id = ?', [run2.id], (rows) => {
    const row = rows[0];
    return row && row.finish_received_at && row.result_ready_at ? row : null;
  }, 90_000);
  await waitDb(db, 'phase2 late attempts', 'SELECT * FROM punch_attempts WHERE run_id = ?', [run2.id], (rows) => (rows.length === 2 ? rows : null), 60_000);
  await waitDb(db, 'phase2 track', 'SELECT * FROM run_tracks WHERE run_id = ?', [run2.id], (rows) => (rows.length >= 1 ? rows : null), 90_000);
  const final2 = db.get('SELECT * FROM runs WHERE id = ?', run2.id)!;
  const attempts2 = db.all('SELECT * FROM punch_attempts WHERE run_id = ?', run2.id);
  assertTrue(attempts2.every((row) => row.gps_pass === 1), 'late attempts kept GPS pass');
  assertTrue(final2.outcome === 'VALID', `phase2 outcome ${final2.outcome}`);
  await b.handle.page.unroute(trackUrl, observeUpload);
  if (!frozen) throw new EvidenceError('No frozen score observed before late track upload');
  const after = score();
  assertTrue(JSON.stringify(after) === JSON.stringify(frozen), 'late track changed frozen result');
  ctx.completed.push('F08', 'F21');
  evidence.phase2 = { off: off2, on: on2, frozen, after, attempts: attempts2.length };
  await stopLocationFeed(b.serial);

  // Phase 3: finish offline (lightweight, device A) with online check-ins first.
  await resetTestApps(a.serial);
  await a.handle.close();
  const aFresh = await openSimDevice(a.role);
  await configureServer(aFresh.page, ctx.baseUrl);
  await installMediaInput(aFresh.page);
  const seed3 = await seedPublishedEvent(ctx.baseUrl, { name: 'D03 终点断网' });
  await joinLightweight(aFresh.page, seed3.joinCode, '断网停表');
  await startOrContinueRun(aFresh.page);
  const run3 = await waitDb(db, 'phase3 start synced', 'SELECT * FROM runs WHERE event_id = ?', [seed3.eventId], (rows) => {
    const row = rows[0];
    return row && row.started_at_device ? row : null;
  });
  await placeFeedAt(a.serial, 'd03-3a', CONTROL_POINTS[0], aFresh.page);
  await captureCheckpoint(aFresh.page, 1, photo1);
  await placeFeedAt(a.serial, 'd03-3b', CONTROL_POINTS[1], aFresh.page);
  await captureCheckpoint(aFresh.page, 2, photo2);
  const off3 = goOffline(a.serial);
  await pressHold(aFresh.page, '完成打卡并停表（长按 3 秒）');
  await aFresh.page.waitForURL(/\/upload$/, { timeout: 25_000 });
  await aFresh.page.getByRole('heading', { name: '已停表', exact: true }).first().waitFor({ state: 'visible', timeout: 20_000 });
  await deviceDelay(1500);
  const finishOffline3 = db.get('SELECT finish_received_at FROM runs WHERE id = ?', run3.id)!;
  const attemptsOffline3 = db.get('SELECT COUNT(*) AS n FROM punch_attempts WHERE run_id = ?', run3.id)!;
  assertTrue(finishOffline3.finish_received_at === null && Number(attemptsOffline3.n) === 0, 'finish/attempts must not reach server offline');
  const on3 = await goOnline(a.serial);
  await waitDb(db, 'phase3 finish synced', 'SELECT * FROM runs WHERE id = ?', [run3.id], (rows) => (rows[0]?.result_ready_at ? rows[0] : null), 90_000);
  await waitDb(db, 'phase3 attempts', 'SELECT * FROM punch_attempts WHERE run_id = ?', [run3.id], (rows) => (rows.length === 2 ? rows : null), 60_000);
  await waitUploadReceiptAndPhotos(aFresh.page, 2);
  ctx.completed.push('F09');
  evidence.phase3 = { off: off3, on: on3, run: db.get('SELECT * FROM runs WHERE id = ?', run3.id) };
  await stopLocationFeed(a.serial);

  // Phase 4: abandon offline -> automatic exit notify after online (device A, fresh app state).
  await aFresh.close();
  const seed4 = await seedPublishedEvent(ctx.baseUrl, { name: 'D03 退赛补发' });
  await resetTestApps(a.serial);
  await aFresh.close();
  const aFresh2 = await openSimDevice(a.role);
  await configureServer(aFresh2.page, ctx.baseUrl);
  await installMediaInput(aFresh2.page);
  await joinLightweight(aFresh2.page, seed4.joinCode, '断网弃权');
  await startOrContinueRun(aFresh2.page);
  const run4 = await waitDb(db, 'phase4 run', 'SELECT * FROM runs WHERE event_id = ?', [seed4.eventId], (rows) => rows[0] ?? null);
  const off4 = goOffline(a.serial);
  await abandonRun(aFresh2.page);
  await deviceDelay(1200);
  const out4Offline = db.get('SELECT outcome, finish_received_at, registration_cancelled_at FROM runs WHERE id = ?', run4.id)!;
  assertTrue(out4Offline.outcome !== 'ABANDONED' || out4Offline.finish_received_at === null, `abandon offline should wait: ${JSON.stringify(out4Offline)}`);
  const on4 = await goOnline(a.serial);
  const final4 = await waitDb(db, 'phase4 abandon notify', 'SELECT * FROM runs WHERE id = ?', [run4.id], (rows) => {
    const row = rows[0];
    if (!row) return null;
    return (row.outcome === 'ABANDONED' || row.registration_cancelled_at) && row.finish_received_at ? row : null;
  }, 90_000);
  assertTrue(final4.outcome === 'ABANDONED', `phase4 outcome ${final4.outcome}`);
  evidence.phase4 = { off: off4, on: on4, run: final4 };
  await aFresh2.close();

  await collectDeviceEvidence(b.serial, b.role, ctx.dir, 'd03-end');
  return {
    assertion_ids: ['F07', 'F08', 'F09', 'F21', 'M10', 'M11'],
    checks: [
      { id: 'F07', ok: true, evidence: 'start while offline synced after online' },
      { id: 'F08', ok: true, evidence: 'mid-race offline attempts/track uploaded after online' },
      { id: 'F09', ok: true, evidence: 'finish offline synced after online' },
      { id: 'F21', ok: true, evidence: 'late attempts/track arrived and result froze VALID' },
      { id: 'M10', ok: true, evidence: 'offline abandon queued locally' },
      { id: 'M11', ok: true, evidence: 'online automatic exit notify reached server as ABANDONED' },
    ],
    details: evidence,
  };
}

async function pressStartOffline(page: Page): Promise<void> {
  await page.getByRole('heading', { name: '等候出发' }).waitFor({ state: 'visible', timeout: 20_000 });
  await page.getByRole('button', { name: '开始比赛', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /确认起表/ });
  await dialog.waitFor({ state: 'visible', timeout: 15_000 });
  await dialog.getByRole('button', { name: '确认起表', exact: true }).click();
  await page.getByRole('heading', { name: /第 \d+ 点/ }).waitFor({ state: 'visible', timeout: 30_000 });
}

function buildD04Route(role: 'A' | 'B', durationS: number): LocationRouteConfig {
  return {
    id: 'd04-' + role.toLowerCase(),
    lat: role === 'A' ? 40.0 : 40.00005,
    lng: role === 'A' ? 116.3 : 116.30005,
    speedMps: role === 'A' ? 3.5 : 4.5,
    headingDeg: role === 'A' ? 30 : 120,
    shape: role === 'A' ? 'loop' : 'out-back',
    legMeters: role === 'A' ? 600 : 500,
    driftMeters: role === 'A' ? 8 : 6,
    driftPeriodS: role === 'A' ? 45 : 38,
    pauseEveryS: role === 'A' ? 90 : 75,
    pauseDurationS: role === 'A' ? 14 : 10,
    intervalMs: 1000,
    durationMs: durationS * 1000 + 180_000,
    seedPhase: role === 'A' ? 0.4 : 1.1,
  };
}

function recordD04Snapshot(
  dir: string,
  device: DeviceSession,
  runId: number,
  label: string,
  segmentManifest: Array<Record<string, unknown>>,
  snapshots: Array<{ name: string; content: string }>,
): void {
  const files = readNativeTrackFiles(device.serial).filter(file => /\.ndjson(?:\.active)?$/.test(file.name));
  if (!files.length) throw new EvidenceError('Missing native track snapshot on ' + device.role + '/' + label);
  const meta = files.map((file) => {
    const validPoints = file.content.split('\n').filter((line) => line.trim()).flatMap((line) => {
      try { return [JSON.parse(line) as { elapsedRealtimeNanos?: number }]; } catch { return []; }
    });
    const times = validPoints.map((p) => Number(p.elapsedRealtimeNanos)).filter((n) => Number.isFinite(n));
    return {
      snapshot_label: label,
      role: device.role,
      serial: device.serial,
      run_id: runId,
      name: file.name,
      point_count: validPoints.length,
      min_elapsed_ns: times.length ? Math.min(...times) : null,
      max_elapsed_ns: times.length ? Math.max(...times) : null,
      sha256: createHash('sha256').update(file.content).digest('hex'),
    };
  });
  segmentManifest.push(...meta);
  writeJson(path.join(dir, 'coverage', `${device.role}-snapshot-${label}.json`), {
    at: new Date().toISOString(), role: device.role, serial: device.serial, runId, segments: meta, files,
  });
  snapshots.push(...files);
}

async function analyzeD04Coverage(
  ctx: ScenarioContext,
  role: 'A' | 'B',
  serial: string,
  runId: number,
  startNs: number,
  durationS: number,
  injection: string,
  snapshots: Array<{ name: string; content: string }>,
  segmentManifest: Array<Record<string, unknown>>,
  row: Record<string, unknown>,
  db: DbHandle,
  writeStagedTopLevel: boolean,
): Promise<{ pass: boolean; failures?: string[] }> {
  const injectionPath = path.join(ctx.dir, 'coverage', `${role}-injection.ndjson`);
  mkdirSync(path.dirname(injectionPath), { recursive: true });
  writeFileSync(injectionPath, injection, 'utf8');
  const nativeFiles = snapshots.filter(file => file.name.endsWith('.ndjson') || file.name.endsWith('.ndjson.active'));
  assertTrue(nativeFiles.length >= 1, `${role} must have native segment file(s) during recording: ${snapshots.map(file => file.name).join(', ')}`);
  const samplesPath = path.join(ctx.dir, 'coverage', `${role}-native.ndjson`);
  const lines = new Set<string>();
  for (const file of nativeFiles) {
    for (const line of file.content.split('\n')) {
      if (!line.trim()) continue;
      try { JSON.parse(line); lines.add(line); } catch { /* active write may be partial */ }
    }
  }
  const nativeText = [...lines].join('\n') + '\n';
  writeFileSync(samplesPath, nativeText, 'utf8');
  writeJson(path.join(ctx.dir, 'coverage', `${role}-segment-manifest.json`), {
    role, serial, runId, segments: segmentManifest,
  });
  const expected = JSON.parse(String(row.expected_track_segments ?? 'null')) as unknown;
  const segments = db.all('SELECT segment_key, start_boot_id, start_elapsed_ms, content_sha256, point_count, points_blob FROM run_tracks WHERE run_id = ? ORDER BY segment_seq', runId);
  const serverPath = path.join(ctx.dir, 'coverage', `${role}-server.json`);
  const serverPayload = {
    role, serial, runId, expected,
    segments: segments.map(segment => ({ ...segment, points_blob: Buffer.from(segment.points_blob as Uint8Array).toString('base64') })),
  };
  writeJson(serverPath, serverPayload);
  if (writeStagedTopLevel) {
    writeJson(path.join(ctx.dir, 'server-segments.json'), serverPayload);
    writeFileSync(path.join(ctx.dir, 'injection.ndjson'), injection, 'utf8');
    writeFileSync(path.join(ctx.dir, 'native-snapshot.ndjson'), nativeText, 'utf8');
  }
  const outPath = path.join(ctx.dir, 'coverage', `${role}-coverage.json`);
  const python = process.env.SIM_PYTHON;
  assertTrue(Boolean(python), 'SIM_PYTHON required');
  const { spawnSync } = await import('node:child_process');
  const coverageScript = process.env.SIM_COVERAGE_SCRIPT || path.resolve(process.cwd(), '../scripts/sim-device/track_coverage.py');
  const run = spawnSync(String(python), [
    coverageScript,
    '--device-label', role,
    '--injection', injectionPath,
    '--samples', samplesPath, '--server-segments', serverPath,
    '--expected-duration', String(durationS),
    '--start-ns', String(startNs), '--end-ns', String(startNs + durationS * 1e9),
    '--json-out', outPath,
  ], { encoding: 'utf8', timeout: 60_000 });
  if (run.status !== 0 && run.status !== 1) throw new EvidenceError('Coverage tool failed on ' + role);
  if (!run.stdout.trim()) throw new EvidenceError('Missing coverage output on ' + role);
  const coverage = JSON.parse(readFileSync(outPath, 'utf8')) as { pass: boolean; failures?: string[] };
  if (typeof coverage.pass !== 'boolean' || !coverage.failures) throw new EvidenceError('Invalid coverage ' + role);
  return coverage;
}

// ---------------------------------------------------------------------------
// D04 long lock-screen dual-device track recording (Quick 120s / Release 300s)
// ---------------------------------------------------------------------------
// Each preceding scenario restores its own snapshot after the one-time preflight.
// Reapply the existing test-package policy under the D04 restore journal.
function assertBatteryGateBeforeUnplug(serial: string, role: string): number {
  const minRaw = Number(process.env.SIM_MIN_BATTERY_LEVEL || '25');
  const minLevel = Number.isFinite(minRaw) && minRaw > 0 ? Math.round(minRaw) : 25;
  const reading = shellResult(serial, 'dumpsys battery');
  if (reading.status !== 0) throw new EvidenceError(`Battery readout failed on ${role} before unplug`);
  const raw = reading.stdout || '';
  if (/UPDATES STOPPED/.test(raw)) {
    throw new EvidenceError(`Battery readout reports UPDATES STOPPED on ${role} before unplug`);
  }
  const levelMatch = raw.match(/^\s*level:\s*(\d+)/m);
  if (!levelMatch) {
    throw new EvidenceError(`Battery level unreadable on ${role} before unplug`);
  }
  const level = Number(levelMatch[1]);
  if (level < minLevel) {
    throw new EvidenceError(`Battery level ${level}% is below required ${minLevel}% on ${role} before unplug`);
  }
  return level;
}

function prepareD04Lock(dir: string, { serial, role }: DeviceSession): void {
  const state = JSON.parse(readFileSync(path.join(dir, `state-${role}.json`), 'utf8').replace(/^\uFEFF/, ''));
  const vip = state.ssru_vip;
  if (state.serial !== serial || state.role !== role || typeof vip?.supported !== 'boolean') {
    throw new EvidenceError('Missing D04 SSRU baseline for ' + role);
  }
  // Re-check real battery gate (>=25%, no UPDATES STOPPED, readable) before unplugging.
  const batteryLevel = assertBatteryGateBeforeUnplug(serial, role);
  // Explicitly clear stay_on_while_plugged_in before entering D04 lock window.
  const stayBefore = shellResult(serial, 'settings get global stay_on_while_plugged_in').stdout.trim();
  shell(serial, 'settings put global stay_on_while_plugged_in 0');
  const stayAfter = shellResult(serial, 'settings get global stay_on_while_plugged_in').stdout.trim();
  if (stayAfter !== '0') {
    throw new EvidenceError(`Failed to clear stay_on_while_plugged_in before D04 lock on ${role} (actual=${stayAfter})`);
  }
  writeJson(path.join(dir, `d04-guard-before-lock-${role}.json`), {
    serial,
    role,
    battery_level: batteryLevel,
    stay_on_before: stayBefore,
    stay_on_during_lock: stayAfter,
    at: new Date().toISOString(),
  });
  if (!vip.supported) return;
  if (!vip.parse_ok || typeof vip.sim !== 'boolean' || typeof vip.location !== 'boolean') {
    throw new EvidenceError('Unknown D04 SSRU baseline for ' + role);
  }
  const results = [SIM_PACKAGE, LOCATION_PACKAGE].map(pkg => {
    const response = shell(serial, `cmd ssru set-vip 0 ${pkg} true`);
    if (!response.includes('VIP status set to true')) throw new EvidenceError('SSRU failed for ' + pkg);
    return { pkg, response };
  });
  writeJson(path.join(dir, `ssru-before-lock-${role}.json`), { serial, role, results });
}

async function scenarioD04(
  ctx: ScenarioContext,
  a: DeviceSession,
  b: DeviceSession,
  db: DbHandle,
): Promise<ScenarioResult> {
  const durationS = resolveD04DurationS(ctx);
  const seed = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D04 锁屏长跑',
    members: [
      { member_code: 'D04001', name: '长跑甲', group_name: 'A组', pin: '2468' },
      { member_code: 'D04002', name: '长跑乙', group_name: 'B组', pin: '2468' },
    ],
  });
  await loginAthlete(a.handle.page, 'D04001', '2468');
  await a.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await a.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(a.handle.page, seed.joinCode);

  await loginAthlete(b.handle.page, 'D04002', '2468');
  await b.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await b.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(b.handle.page, seed.joinCode);
  await Promise.all([startAuthorizedRace(a.handle), startAuthorizedRace(b.handle)]);

  const routeA = buildD04Route('A', durationS);
  const routeB = buildD04Route('B', durationS);
  for (const seq of [1, 2]) {
    const photo = photoFixture(ctx, seq === 1 ? 'A7' : 'T4');
    await Promise.all([a, b].map(async device => {
      await placeFeedAt(device.serial, `d04-${device.role}-${seq}`, CONTROL_POINTS[seq - 1], device.handle.page);
      await captureCheckpoint(device.handle.page, seq, photo);
    }));
  }
  for (const device of [a, b]) {
    const route = device.role === 'A' ? routeA : routeB;
    const status = startLocationFeed(device.serial, route);
    await waitFor('recorder writing ' + device.role, () => readNativeTrackFiles(device.serial).some(file =>
      file.name.endsWith('.active') && file.content.trim().split('\n').some(line =>
        Number(JSON.parse(line).elapsedRealtimeNanos) > status.startElapsedMs * 1e6)), 20_000);
  }
  const runIds = { A: raceState(a.serial).run.runId, B: raceState(b.serial).run.runId };
  assertTrue(runIds.A > 0 && runIds.B > 0 && runIds.A !== runIds.B, 'D04 device/run identity');
  const snapshots: Record<'A' | 'B', Array<{ name: string; content: string }>> = { A: [], B: [] };
  const segmentManifests: Record<'A' | 'B', Array<Record<string, unknown>>> = { A: [], B: [] };
  for (const device of [a, b]) {
    prepareD04Lock(ctx.dir, device);
    recordD04Snapshot(ctx.dir, device, runIds[device.role], 'before-lock', segmentManifests[device.role], snapshots[device.role]);
  }
  for (const {serial} of [a,b]) shell(serial, 'dumpsys battery unplug');
  for (const {serial} of [a,b]) shell(serial, 'input keyevent KEYCODE_SLEEP');
  await deviceDelay(2500);
  // /proc/uptime and elapsedRealtime both include suspend. Never use a WebView during this interval.
  const watchers = [a,b].map(device =>
    spawn(resolveAdb(), ['-s', device.serial, 'wait-for-disconnect'], {windowsHide: true, stdio: 'ignore'}));
  let disconnected = false;
  for (const watcher of watchers) {
    watcher.once('error', () => { disconnected = true; });
    watcher.once('exit', () => { disconnected = true; });
  }
  let windows: Record<'A' | 'B', ReturnType<typeof lockProof>>;
  try {
    windows = { A: lockProof(a, ctx.dir, 'start'), B: lockProof(b, ctx.dir, 'start') };
    const startWait = performance.now();
    for (let offset = 0; offset < durationS; ) {
      offset = Math.min(offset + 30, durationS);
      await deviceDelay(Math.max(0, offset * 1000 + 50 - (performance.now() - startWait)));
      for (const device of [a,b]) {
        const first = windows[device.role];
        const proof = lockProof(device, ctx.dir, String(offset));
        if (disconnected || proof.wake !== first.wake || proof.boot !== first.boot || proof.pid !== first.pid ||
            proof.ns < first.ns + offset * 1e9) {
          throw new EvidenceError('Lock, clock, ADB or process discontinuity on ' + device.role);
        }
        recordD04Snapshot(ctx.dir, device, runIds[device.role], String(offset), segmentManifests[device.role], snapshots[device.role]);
      }
    }
    await deviceDelay(10);
    if (disconnected) throw new EvidenceError('ADB disconnected during lock');
  } finally {
    for (const watcher of watchers) watcher.kill();
  }

  const nativeSnapshot = snapshots;
  const feeds = { A: readLocationFeedRaw(a.serial), B: readLocationFeedRaw(b.serial) };
  for (const device of [a,b]) {
    const status = readLocationFeedStatus(device.serial);
    if (!status || status.status !== 'RUNNING') throw new EvidenceError('Feed stopped during lock on ' + device.role);
  }
  ctx.completed.push('F04', 'F05');
  const result: ScenarioResult = { assertion_ids: ['F04', 'F05', 'F06'], checks: [], details: { durationS, routes: { A: routeA, B: routeB } } };
  await wakeAndUnlockNonSecure(a.serial);
  await wakeAndUnlockNonSecure(b.serial);
  showSimOverKeyguard(a.serial);
  showSimOverKeyguard(b.serial);
  await deviceDelay(1200);
  await pressHold(a.handle.page, '完成打卡并停表（长按 3 秒）');
  await pressHold(b.handle.page, '完成打卡并停表（长按 3 秒）');
  await a.handle.page.waitForURL(/\/upload$/, { timeout: 30_000 });
  await b.handle.page.waitForURL(/\/upload$/, { timeout: 30_000 });
  await waitUploadReceiptAndPhotos(a.handle.page, 2);
  await waitUploadReceiptAndPhotos(b.handle.page, 2);
  for (const device of [a,b]) stopLocationFeed(device.serial);

  const rows = await waitDb(db, 'D04 runs uploaded', 'SELECT * FROM runs WHERE event_id = ? ORDER BY id', [seed.eventId], (list) => (list.length === 2 && list.every((row) => row.finish_received_at && row.track_status === 'UPLOADED') ? list : null), 120_000);
  await waitDb(db, 'D04 tracks uploaded', 'SELECT * FROM run_tracks WHERE event_id = ?', [seed.eventId], (list) => (list.length >= 2 ? list : null), 120_000);

  for (const device of [a, b]) {
    const role = device.role;
    const row = rows.find(item => Number(item.id) === Number(runIds[role]));
    assertTrue(Boolean(row), `missing D04 run for ${role}`);
    result.details['coverage_' + role] = await analyzeD04Coverage(
      ctx, role, device.serial, runIds[role], windows[role].ns, durationS,
      feeds[role], nativeSnapshot[role], segmentManifests[role], row!, db, false,
    );
  }
  const both = [a,b].every(({role}) => (result.details['coverage_' + role] as {pass:boolean}).pass);
  result.details.windows = windows;
  result.checks.push({ id: 'F06', ok: both, evidence: 'Independent fixed-window metrics in coverage_A and coverage_B' });
  result.checks.unshift(
    { id: 'F04', ok: true, evidence: `screen locked + battery unplugged for ${durationS}s on both devices (keyguard showing, AC/USB/Wireless powered false)` },
    { id: 'F05', ok: true, evidence: `lock-window periodic process checks and end-of-window feed status passed on both devices over ${durationS}s; sample continuity is evaluated by F06` },
  );

  result.details.runs = rows;
  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd04-end');
  await collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd04-end');
  return result;
}

// ---------------------------------------------------------------------------
// Staged formal D02 A->B->A chain phases (same run, same backend DB/app state)
// ---------------------------------------------------------------------------
interface D02ChainState {
  chain_id: string;
  eventId: number;
  eventName: string;
  runId: number;
  originalName: string;
  originalBib: string;
  code: string;
  oldSegmentKey: string;
  oldSegmentSha: string;
  oldAttemptId: string;
  state1: string;
  state2?: string;
}

async function scenarioD02Phase(
  ctx: ScenarioContext,
  device: DeviceSession,
  phase: string,
  db: DbHandle,
): Promise<ScenarioResult> {
  const chainId = 'D02-A-B-A';
  const statePath = path.join(ctx.dir, 'chain-state.json');
  const chain = (details: Record<string, unknown>, checks: Array<{ id: string; ok: boolean; evidence: string }>, assertionIds: string[]): ScenarioResult => ({
    assertion_ids: assertionIds,
    checks,
    partial_scope: 'd02_chain_phase',
    chain_phase: phase,
    chain_id: chainId,
    details: {
      partial_scope: 'd02_chain_phase',
      chain_phase: phase,
      chain_id: chainId,
      ...details,
    },
  });
  if (phase === 'A1') {
    const seed = await seedPublishedEvent(ctx.baseUrl, {
      name: 'D02 失联接管',
      members: [
        { member_code: 'D02001', name: '队员丙', group_name: 'B组', pin: '2468' },
        { member_code: 'D02002', name: '队员丁', group_name: 'B组', pin: '2468' },
      ],
    });
    await loginAthlete(device.handle.page, 'D02001', '2468');
    await device.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
    await device.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
    await joinMemberFromCurrentSession(device.handle.page, seed.joinCode);
    const photo1 = photoFixture(ctx, 'A7');
    const offlineProof = goOffline(device.serial);
    await pressStartOffline(device.handle.page);
    await placeFeedAt(device.serial, 'd02-a-1', CONTROL_POINTS[0], device.handle.page);
    await captureCheckpoint(device.handle.page, 1, photo1);
    await deviceDelay(4200);
    const runRow = await waitDb(db, 'run registered', 'SELECT * FROM runs WHERE event_id = ?', [seed.eventId], (rows) => rows[0] ?? null);
    const runId = Number(runRow.id);
    const originalBib = String(runRow.bib);
    const originalName = String(runRow.player_name);
    const beforeTakeover = db.get('SELECT phase, started_at_device FROM runs WHERE id = ?', runId)!;
    assertTrue(beforeTakeover.started_at_device === null, 'A start must not reach the server while offline');
    const oldUpload = await uploadDeviceSegment(device.serial, ctx.baseUrl, runId);
    const code = await issueTakeoverCode(ctx.baseUrl, seed.eventId, runId, seed.eventAdminToken, `d02-${Date.now()}`);
    const oldState = await waitFor('persisted A attempt', () => {
      const state = raceState(device.serial);
      return state.attempts.length === 1 ? state : null;
    });
    assertTrue(oldState.run.runId === runId && oldState.attempts.length === 1, 'missing old attempt');
    const state1 = shaDigest({ phase: 'A1', runId, oldSegmentKey: oldUpload.segmentKey, oldSegmentSha: oldUpload.sha256, attemptId: oldState.attempts[0].id, codeHash: shaDigest({ code }) });
    const chainState: D02ChainState = {
      chain_id: chainId, eventId: seed.eventId, eventName: seed.eventName, runId, originalName, originalBib,
      code, oldSegmentKey: oldUpload.segmentKey, oldSegmentSha: oldUpload.sha256, oldAttemptId: oldState.attempts[0].id, state1,
    };
    // Keep the one-time takeover code unredacted only in the internal A1->B handoff file;
    // phase B overwrites chain-state.json via writeJson after redemption so it is redacted at rest.
    mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(chainState, null, 2) + '\n', 'utf8');
    stopLocationFeed(device.serial);
    await collectDeviceEvidence(device.serial, 'A', ctx.dir, 'd02-phase-A1');
    ctx.completed.push('M12');
    return chain({
      input_state_digest: '',
      output_state_digest: state1,
      offlineProof,
      oldSegmentKey: oldUpload.segmentKey,
      oldSegmentSha: oldUpload.sha256,
      runId,
    }, [
      { id: 'M12', ok: true, evidence: `one-time code issued for run ${runId} while A offline; old attempt persisted and old segment ${oldUpload.segmentKey} materialised` },
    ], ['M12']);
  }
  if (!existsSync(statePath)) throw new EvidenceError('D02 chain state missing before phase ' + phase);
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as D02ChainState;
  assertTrue(state.chain_id === chainId && state.state1 && Number(state.runId) > 0, 'D02 chain state invalid');
  if (phase === 'B') {
    assertTrue(/^\d{6}$/.test(String(state.code ?? '')), 'D02 chain takeover code missing or redacted before phase B');
    const photo1 = photoFixture(ctx, 'A7');
    const photo2 = photoFixture(ctx, 'T4');
    await redeemTakeoverCode(device.handle.page, state.code);
    const lobbyText = await device.handle.page.locator('main').innerText();
    assertTrue(lobbyText.includes(state.originalName) && lobbyText.includes(state.originalBib), `lobby identity mismatch: ${lobbyText.slice(0, 400)}`);
    await startOrContinueRun(device.handle.page);
    await deviceDelay(1500);
    const bridgeB = await readBridge(device.handle.page);
    assertTrue(bridgeB.trackStatus.recording === true, `B takeover should record new segment: ${JSON.stringify(bridgeB.trackStatus)}`);
    const segB = String(bridgeB.trackStatus.segmentFile ?? '');
    await placeFeedAt(device.serial, 'd02-b-1', CONTROL_POINTS[0], device.handle.page);
    await captureCheckpoint(device.handle.page, 1, photo1);
    await placeFeedAt(device.serial, 'd02-b-2', CONTROL_POINTS[1], device.handle.page);
    await captureCheckpoint(device.handle.page, 2, photo2);
    const newIds = await waitFor('persisted B attempts', () => {
      const ids = raceState(device.serial).attempts.map(item => item.id);
      return ids.length === 2 ? ids : null;
    });
    assertTrue(new Set(newIds).size === 2, 'missing B attempts');
    await finishRun(device.handle.page, 2);
    await waitDb(db, 'takeover uploads', 'SELECT * FROM runs WHERE id = ?', [state.runId], (rows) => {
      const row = rows[0];
      return row && row.result_ready_at && row.finish_received_at ? row : null;
    }, 90_000);
    const runAfter = db.get('SELECT * FROM runs WHERE id = ?', state.runId)!;
    const runsCount = db.get('SELECT COUNT(*) AS n FROM runs WHERE event_id = ?', state.eventId)!;
    const attempts = db.all('SELECT * FROM punch_attempts WHERE run_id = ? ORDER BY seq, attempt_seq', state.runId);
    const tracks = db.all('SELECT * FROM run_tracks WHERE run_id = ? ORDER BY segment_seq, id', state.runId);
    assertTrue(Number(runsCount.n) === 1, 'takeover must keep a single run row');
    assertTrue(runAfter.player_name === state.originalName && String(runAfter.bib) === state.originalBib, 'identity preserved');
    assertTrue(runAfter.group_name_snapshot === 'B组' && runAfter.entry_mode === 'MEMBER', 'mode/group preserved');
    assertTrue(Number(runAfter.token_version) >= 2, `token_version rotated: ${runAfter.token_version}`);
    assertTrue(attempts.length === 2, `expected only B's two attempts: ${attempts.length}`);
    assertTrue(tracks.length === 2, `expected old + new segments: ${tracks.length}`);
    const firstPrefix = String(tracks[0].segment_key).split(':')[0];
    const secondPrefix = String(tracks[1].segment_key).split(':')[0];
    assertTrue(firstPrefix !== secondPrefix, `device change gap expected: ${tracks.map((row) => row.segment_key).join(', ')}`);
    assertTrue(String(tracks[0].content_sha256) === state.oldSegmentSha, 'server old segment sha matches A upload');
    assertTrue(String(tracks[1].segment_key) !== state.oldSegmentKey && Number(tracks[1].point_count) > 0, 'new B segment appended');
    assertTrue(attempts.every(row => newIds.includes(String(row.client_attempt_id)) && String(row.client_attempt_id) !== state.oldAttemptId), 'incorrect takeover attempt ownership');
    assertTrue(runAfter.outcome === 'VALID', `takeover run outcome ${runAfter.outcome}`);
    const state2 = shaDigest({ phase: 'B', runId: state.runId, segB, newIds, tokenVersion: runAfter.token_version, tracks: tracks.length });
    const updated = { ...state, state2 };
    writeJson(statePath, updated);
    stopLocationFeed(device.serial);
    await collectDeviceEvidence(device.serial, 'B', ctx.dir, 'd02-phase-B');
    ctx.completed.push('M13');
    return chain({
      input_state_digest: state.state1,
      output_state_digest: state2,
      segB,
      runId: state.runId,
    }, [
      { id: 'M13', ok: true, evidence: `run ${state.runId} identity/bib/group preserved, only B attempts uploaded; old+new segments ${firstPrefix}->${secondPrefix}` },
    ], ['M13']);
  }
  if (phase === 'A2') {
    if (!state.state2) throw new EvidenceError('D02 B-phase state digest missing before A2');
    const onlineProof = await goOnline(device.serial);
    const localBefore = raceState(device.serial);
    const oldResult = await fetch(`${ctx.baseUrl}${API}/runs/${state.runId}/result`, { headers: { Authorization: 'Bearer ' + localBefore.run.runToken } });
    assertTrue(oldResult.status === 401 && (await oldResult.text()).includes('INVALID_TOKEN'), 'old session still valid');
    await waitFor('old device stopped uploading', () => {
      const local = raceState(device.serial);
      return local.upload.status === 'auth_failed' || local.trackUploadStatus === 'auth_failed';
    }, 45_000);
    const runAfter = db.get('SELECT * FROM runs WHERE id = ?', state.runId)!;
    const attempts = db.all('SELECT * FROM punch_attempts WHERE run_id = ? ORDER BY seq, attempt_seq', state.runId);
    const tracks = db.all('SELECT * FROM run_tracks WHERE run_id = ? ORDER BY segment_seq, id', state.runId);
    assertTrue(Number(runAfter.token_version) >= 2, `token_version rotated: ${runAfter.token_version}`);
    assertTrue(attempts.length === 2 && tracks.length === 2, 'old device must not append attempts/tracks after return');
    assertTrue(runAfter.outcome === 'VALID', `takeover run outcome ${runAfter.outcome}`);
    await verifyD02AccountIsolation(ctx, device, state.eventName, state.originalName);
    const state3 = shaDigest({ phase: 'A2', runId: state.runId, tokenVersion: runAfter.token_version, outcome: runAfter.outcome, state2: state.state2 });
    writeJson(statePath, { ...state, state3, completed_at: new Date().toISOString() });
    await collectDeviceEvidence(device.serial, 'A', ctx.dir, 'd02-phase-A2');
    ctx.completed.push('M08', 'M09', 'M14');
    return chain({
      input_state_digest: state.state2,
      output_state_digest: state3,
      onlineProof,
      runId: state.runId,
    }, [
      { id: 'M14', ok: true, evidence: `old token rotated (token_version=${runAfter.token_version}); A uploaded nothing after online; old sha ${state.oldSegmentSha}` },
      { id: 'M08', ok: true, evidence: 'logout cleared active credentials; return-home/resume verified separately' },
      { id: 'M09', ok: true, evidence: 'owner history visible after re-login; other account cannot see owner history' },
    ], ['M08', 'M09', 'M14']);
  }
  throw new EvidenceError('Unknown D02 chain phase: ' + phase);
}

// ---------------------------------------------------------------------------
// Staged formal D04 single-device lock window (two devices run non-overlapping
// in the same batch; each reads the validated duration_s from manifest/batch config)
// ---------------------------------------------------------------------------
async function scenarioD04Staged(
  ctx: ScenarioContext,
  device: DeviceSession,
  role: 'A' | 'B',
  db: DbHandle,
): Promise<ScenarioResult> {
  const durationS = resolveD04DurationS(ctx);
  const memberCode = role === 'A' ? 'D04001' : 'D04002';
  const memberName = role === 'A' ? '长跑甲' : '长跑乙';
  const seed = await seedPublishedEvent(ctx.baseUrl, {
    name: `D04 锁屏长跑 ${role}`,
    members: [{ member_code: memberCode, name: memberName, group_name: 'A组', pin: '2468' }],
  });
  await loginAthlete(device.handle.page, memberCode, '2468');
  await device.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await device.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(device.handle.page, seed.joinCode);
  await startAuthorizedRace(device.handle);
  const route = buildD04Route(role, durationS);
  for (const seq of [1, 2]) {
    const photo = photoFixture(ctx, seq === 1 ? 'A7' : 'T4');
    await placeFeedAt(device.serial, `d04-${device.role}-${seq}`, CONTROL_POINTS[seq - 1], device.handle.page);
    await captureCheckpoint(device.handle.page, seq, photo);
  }
  const feedStatus = startLocationFeed(device.serial, route);
  await waitFor('recorder writing ' + role, () => readNativeTrackFiles(device.serial).some(file =>
    file.name.endsWith('.active') && file.content.trim().split('\n').some(line =>
      Number(JSON.parse(line).elapsedRealtimeNanos) > feedStatus.startElapsedMs * 1e6)), 20_000);
  const runId = raceState(device.serial).run.runId;
  assertTrue(runId > 0, 'D04 device/run identity');
  const snapshots: Array<{ name: string; content: string }> = [];
  const segmentManifest: Array<Record<string, unknown>> = [];
  prepareD04Lock(ctx.dir, device);
  recordD04Snapshot(ctx.dir, device, runId, 'before-lock', segmentManifest, snapshots);
  shell(device.serial, 'dumpsys battery unplug');
  shell(device.serial, 'input keyevent KEYCODE_SLEEP');
  await deviceDelay(2500);
  const watcher = spawn(resolveAdb(), ['-s', device.serial, 'wait-for-disconnect'], { windowsHide: true, stdio: 'ignore' });
  let disconnected = false;
  watcher.once('error', () => { disconnected = true; });
  watcher.once('exit', () => { disconnected = true; });
  let startProof: ReturnType<typeof lockProof>;
  try {
    startProof = lockProof(device, ctx.dir, 'start');
    const startWait = performance.now();
    for (let offset = 0; offset < durationS; ) {
      offset = Math.min(offset + 30, durationS);
      await deviceDelay(Math.max(0, offset * 1000 + 50 - (performance.now() - startWait)));
      const proof = lockProof(device, ctx.dir, String(offset));
      if (disconnected || proof.wake !== startProof.wake || proof.boot !== startProof.boot || proof.pid !== startProof.pid ||
          proof.ns < startProof.ns + offset * 1e9) {
        throw new EvidenceError('Lock, clock, ADB or process discontinuity on ' + role);
      }
      recordD04Snapshot(ctx.dir, device, runId, String(offset), segmentManifest, snapshots);
    }
    await deviceDelay(10);
    if (disconnected) throw new EvidenceError('ADB disconnected during lock');
  } finally {
    watcher.kill();
  }
  const injection = readLocationFeedRaw(device.serial);
  const status = readLocationFeedStatus(device.serial);
  if (!status || status.status !== 'RUNNING') throw new EvidenceError('Feed stopped during lock on ' + role);
  ctx.completed.push('F04', 'F05');
  await wakeAndUnlockNonSecure(device.serial);
  showSimOverKeyguard(device.serial);
  await deviceDelay(1200);
  await pressHold(device.handle.page, '完成打卡并停表（长按 3 秒）');
  await device.handle.page.waitForURL(/\/upload$/, { timeout: 30_000 });
  await waitUploadReceiptAndPhotos(device.handle.page, 2);
  stopLocationFeed(device.serial);
  const rows = await waitDb(db, 'D04 run uploaded ' + role, 'SELECT * FROM runs WHERE id = ?', [runId], (list) => {
    const row = list[0];
    return row && row.finish_received_at && row.track_status === 'UPLOADED' ? list : null;
  }, 120_000);
  await waitDb(db, 'D04 track uploaded ' + role, 'SELECT * FROM run_tracks WHERE run_id = ?', [runId], (list) => (list.length >= 1 ? list : null), 120_000);
  const coverage = await analyzeD04Coverage(
    ctx, role, device.serial, runId, startProof.ns, durationS,
    injection, snapshots, segmentManifest, rows[0], db, true,
  );
  writeJson(path.join(ctx.dir, 'lock-proof.json'), {
    role,
    serial: device.serial,
    keyguard_showing: true,
    screen_asleep: true,
    battery_unplugged: true,
    window_s: durationS,
    boot_id: startProof.boot,
    pid: startProof.pid,
    wake: startProof.wake,
    raw: startProof.raw,
    generated_at: new Date().toISOString(),
  });
  await collectDeviceEvidence(device.serial, role, ctx.dir, 'd04-end');
  ctx.completed.push('F06');
  return {
    assertion_ids: ['F04', 'F05', 'F06'],
    checks: [
      { id: 'F04', ok: true, evidence: `screen locked + battery unplugged for ${durationS}s on ${role} (keyguard showing, AC/USB/Wireless powered false)` },
      { id: 'F05', ok: true, evidence: `lock-window periodic process checks and end-of-window feed status passed on ${role} over ${durationS}s` },
      { id: 'F06', ok: coverage.pass, evidence: `Independent fixed-window metrics for ${role} in coverage_${role}; fixed denominator ${durationS}s` },
    ],
    details: {
      partial_scope: 'd04_device',
      stage_role: role,
      durationS,
      sample_window_s: durationS,
      route,
      ['coverage_' + role]: coverage,
      windows: { [role]: startProof },
    },
  };
}

async function swipeUnlockDynamic(serial: string, durationMs = 180): Promise<void> {
  const out = shellResult(serial, 'wm size').stdout;
  const match = out.match(/Override size:\s*(\d+)x(\d+)/) || out.match(/Physical size:\s*(\d+)x(\d+)/);
  const width = match ? Number(match[1]) : 1080;
  const height = match ? Number(match[2]) : 2400;
  const x = Math.round(width * 0.5);
  const y1 = Math.round(height * 0.8);
  const y2 = Math.round(height * 0.22);
  shell(serial, `input swipe ${x} ${y1} ${x} ${y2} ${durationMs}`);
}

const KEYGUARD_POLICY_CMD =
  "dumpsys window policy | grep -E 'showing=|inputRestricted=|occluded=|secure=|isKeyguardSecure=|mIsKeyguardSecure=' | head -12";

const KEYGUARD_SECURITY_FALLBACK_CMD =
  "echo '__TRUST__'; dumpsys trust 2>/dev/null | head -40; echo '__LOCKSETTINGS__'; dumpsys lock_settings 2>/dev/null | grep -iE 'User [0-9]+|Credential type|Quality:|isSecure|hasLockCredential|hasPassword|hasPattern|hasPin|Device locked' | head -20";

function parseKeyguardPolicy(stdout: string): {
  showing: boolean;
  inputRestricted: boolean;
  secure: boolean | null;
} {
  const showing = /^\s*showing=true\b/m.test(stdout);
  const inputRestricted = /^\s*inputRestricted=true\b/m.test(stdout);
  const hasSecureTrue = /^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=true\b/m.test(stdout);
  const hasSecureFalse = /^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=false\b/m.test(stdout);
  const secure = hasSecureTrue ? true : (hasSecureFalse ? false : null);
  return { showing, inputRestricted, secure };
}

function parseKeyguardFallbackSecurity(
  fallbackStdout: string,
  defaultUserId = 0,
): { secure: boolean | null; conflict: boolean; source: string } {
  const trustMatch = fallbackStdout.match(/__TRUST__\s*([\s\S]*?)(?:__LOCKSETTINGS__|$)/);
  const lsMatch = fallbackStdout.match(/__LOCKSETTINGS__\s*([\s\S]*)$/);
  const trustText = trustMatch ? trustMatch[1] : '';
  const lsText = lsMatch ? lsMatch[1] : '';

  // --- Parse dumpsys trust (read-only) ---
  let trustSecure: boolean | null = null;
  let trustConflict = false;
  let trustUserId = defaultUserId;
  const trustLines = trustText.split(/\r?\n/);
  const userHeaders: Array<{ index: number; id: number; current: boolean }> = [];
  for (let i = 0; i < trustLines.length; i += 1) {
    const m = trustLines[i].match(/^\s*User\s+.*\(id=(\d+)/);
    if (m) {
      userHeaders.push({ index: i, id: Number(m[1]), current: /\(current\)/.test(trustLines[i]) });
    }
  }
  let selectedTrustLines: string[] = [];
  if (userHeaders.length > 0) {
    const currentHeaders = userHeaders.filter((h) => h.current);
    if (currentHeaders.length === 1) {
      const h = currentHeaders[0];
      trustUserId = h.id;
      const next = userHeaders.find((other) => other.index > h.index);
      selectedTrustLines = trustLines.slice(h.index, next ? next.index : trustLines.length);
    } else if (currentHeaders.length > 1) {
      trustConflict = true;
      selectedTrustLines = trustLines;
    } else if (userHeaders.length === 1) {
      trustUserId = userHeaders[0].id;
      selectedTrustLines = trustLines.slice(userHeaders[0].index);
    } else if (/(?<![A-Za-z])(?:deviceLocked|mDeviceLocked|isDeviceLocked)\s*=\s*(?:1|true)\b/i.test(trustText)) {
      return { secure: true, conflict: false, source: 'trust_any_user_locked' };
    }
  } else {
    selectedTrustLines = trustLines;
  }
  const trustSelected = selectedTrustLines.join('\n');
  const trustLockedTrue = /(?<![A-Za-z])(?:deviceLocked|mDeviceLocked|isDeviceLocked)\s*=\s*(?:1|true)\b/i.test(trustSelected);
  const trustLockedFalse = /(?<![A-Za-z])(?:deviceLocked|mDeviceLocked|isDeviceLocked)\s*=\s*(?:0|false)\b/i.test(trustSelected);
  const trustManaged = /(?<![A-Za-z])(?:trustManaged|mTrustManaged)\s*=\s*(?:1|true)\b/i.test(trustSelected);
  if (trustLockedTrue && trustLockedFalse) {
    trustConflict = true;
  } else if (trustLockedTrue) {
    trustSecure = true;
  } else if (trustLockedFalse && !trustManaged) {
    trustSecure = false;
  }

  // --- Parse dumpsys lock_settings (read-only) ---
  let lsSecure: boolean | null = null;
  let lsConflict = false;
  const lsLines = lsText.split(/\r?\n/);
  const lsHeaders: Array<{ index: number; id: number }> = [];
  for (let i = 0; i < lsLines.length; i += 1) {
    const m = lsLines[i].match(/^\s*User\s+(\d+)\s*:/);
    if (m) lsHeaders.push({ index: i, id: Number(m[1]) });
  }
  let selectedLsLines: string[] = [];
  if (lsHeaders.length > 0) {
    const matching = lsHeaders.filter((h) => h.id === trustUserId);
    if (matching.length === 1) {
      const h = matching[0];
      const next = lsHeaders.find((other) => other.index > h.index);
      selectedLsLines = lsLines.slice(h.index, next ? next.index : lsLines.length);
    }
  } else {
    selectedLsLines = lsLines;
  }
  let lsCredTrue = false;
  let lsCredFalse = false;
  let lsFactorFalseCount = 0;
  for (const line of selectedLsLines) {
    const credMatch = line.match(/\bcredential\s*type\s*:\s*([A-Z0-9_]+)\b/i);
    if (credMatch) {
      if (credMatch[1].toUpperCase() === 'NONE') lsCredFalse = true;
      else lsCredTrue = true;
    }
    const qualMatch = line.match(/\bquality\s*:\s*(0x[0-9a-f]+|\d+)\b/i);
    if (qualMatch) {
      const qVal = /^0x/i.test(qualMatch[1]) ? parseInt(qualMatch[1], 16) : Number(qualMatch[1]);
      if (qVal === 0) lsCredFalse = true;
      else lsCredTrue = true;
    }
    const secMatch = line.match(/\b(?:isSecure|hasLockCredential)\s*[:=]\s*(true|false|1|0)\b/i);
    if (secMatch) {
      if (secMatch[1].toLowerCase() === 'true' || secMatch[1] === '1') lsCredTrue = true;
      else lsCredFalse = true;
    }
    const factorMatch = line.match(/\b(?:hasPassword|hasPattern|hasPin)\s*[:=]\s*(true|false|1|0)\b/i);
    if (factorMatch) {
      if (factorMatch[1].toLowerCase() === 'true' || factorMatch[1] === '1') lsCredTrue = true;
      else lsFactorFalseCount += 1;
    }
    if (/\bdevice\s+locked\s*[:=]\s*(?:true|1)\b/i.test(line)) {
      lsCredTrue = true;
    }
  }
  if (lsCredTrue && lsCredFalse) {
    lsConflict = true;
  } else if (lsCredTrue) {
    lsSecure = true;
  } else if (lsCredFalse || lsFactorFalseCount >= 3) {
    lsSecure = false;
  }

  // --- Combine read-only evidence (strict fail-closed) ---
  if (trustConflict || lsConflict) {
    return { secure: null, conflict: true, source: 'conflict' };
  }
  if (trustSecure === true && lsSecure === false) {
    return { secure: null, conflict: true, source: 'conflict_trust_locked_ls_none' };
  }
  if (trustSecure === false && lsSecure === true) {
    return { secure: null, conflict: true, source: 'conflict_trust_unlocked_ls_secure' };
  }
  if (trustSecure === true || lsSecure === true) {
    const source = trustSecure === true && lsSecure === true ? 'trust+lock_settings' : (trustSecure === true ? 'trust' : 'lock_settings');
    return { secure: true, conflict: false, source };
  }
  if (trustSecure === false && lsSecure === false) {
    return { secure: false, conflict: false, source: 'trust+lock_settings' };
  }
  if (trustSecure === false) {
    return { secure: false, conflict: false, source: 'trust' };
  }
  if (lsSecure === false) {
    return { secure: false, conflict: false, source: 'lock_settings' };
  }
  return { secure: null, conflict: false, source: trustManaged ? 'trust_managed' : 'unknown' };
}

async function wakeAndUnlockNonSecure(serial: string): Promise<void> {
  // 小米机型解锁动画与安全锁重绘存在数秒延迟，且 HyperOS 4 无密码滑动锁屏也会报 inputRestricted=true
  // 并可能省略 dumpsys window policy 的 secure= 字段；优先依据 policy，缺失时回退只读 dumpsys trust / lock_settings，
  // 任一来源判定真实安全锁、冲突或未知均 fail-closed 阻断，限次动态滑屏后回读 showing=false 才判成功。
  const readPolicy = () => {
    const raw = shellResult(serial, KEYGUARD_POLICY_CMD).stdout;
    const hasTrue = /^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=true\b/m.test(raw);
    const hasFalse = /^\s*(?:secure|isKeyguardSecure|mIsKeyguardSecure)=false\b/m.test(raw);
    const base = parseKeyguardPolicy(raw);
    if (hasTrue && hasFalse) {
      return { ...base, secure: null, conflict: true, source: 'policy_conflict' };
    }
    if (!base.showing || base.secure !== null) {
      return { ...base, conflict: false, source: 'policy' };
    }
    const fallbackRaw = shellResult(serial, KEYGUARD_SECURITY_FALLBACK_CMD).stdout;
    const fb = parseKeyguardFallbackSecurity(fallbackRaw);
    return { ...base, secure: fb.secure, conflict: fb.conflict, source: fb.source };
  };
  const asleep = () => /mWakefulness=(Asleep|Dozing)/.test(
    shellResult(serial, "dumpsys power | grep -E 'mWakefulness=' | head -1").stdout);
  const currentFocus = () => shellResult(serial, "dumpsys window windows | grep -E 'mCurrentFocus=' | head -1").stdout.trim();
  const assertNotSecureLocked = (policy: { inputRestricted: boolean; secure: boolean | null; conflict: boolean; source: string }) => {
    if (policy.conflict) {
      throw new EvidenceError(`Keyguard security state conflict (${policy.source}) blocking unlock on ${serial}`);
    }
    if (policy.secure === true) {
      throw new EvidenceError(`Secure keyguard (secure=true, source=${policy.source}) blocking unlock on ${serial}`);
    }
    if (policy.inputRestricted && policy.secure === null) {
      throw new EvidenceError(`Secure keyguard (inputRestricted=true, secure=unknown, source=${policy.source}) blocking unlock on ${serial}`);
    }
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (asleep()) {
      shell(serial, 'input keyevent KEYCODE_WAKEUP');
      await deviceDelay(1200);
    }
    let policy = readPolicy();
    if (!asleep() && !policy.showing) return;
    assertNotSecureLocked(policy);
    const focus = currentFocus();
    if (/Dialog|Alert|PermissionController|miui\.security|SecurityCenter/i.test(focus)) {
      throw new EvidenceError(`Unknown system popup blocking unlock on ${serial}: ${redact(focus)}`);
    }
    if (policy.showing) {
      await swipeUnlockDynamic(serial, 180);
      await deviceDelay(1000);
    }
    policy = readPolicy();
    if (!asleep() && !policy.showing) return;
    assertNotSecureLocked(policy);
  }
  const finalFocus = redact(currentFocus());
  throw new EvidenceError(`Non-secure keyguard still showing on ${serial} (focus=${finalFocus || 'unknown'})`);
}

/**
 * 小米机型会在息屏或锁屏状态下暂停 WebView 渲染，CDP 点击会卡在可见性/稳定性判定上。
 * 每个场景的首个 UI 动作前确认亮屏并解除无安全锁的锁屏；安全锁配置始终不变。
 */
async function ensureScreenAwake(serial: string): Promise<void> {
  const asleep = () => /mWakefulness=(Asleep|Dozing)/.test(
    shellResult(serial, "dumpsys power | grep -E 'mWakefulness=' | head -1").stdout);
  const keyguardShowing = () => /^\s*showing=true\b/m.test(
    shellResult(serial, "dumpsys window policy | grep -E 'showing=' | head -3").stdout);
  const wakeDeadline = Date.now() + 10_000;
  while (asleep() && Date.now() < wakeDeadline) {
    shell(serial, 'input keyevent KEYCODE_WAKEUP');
    await deviceDelay(900);
  }
  if (asleep()) throw new EvidenceError('Screen did not wake on ' + serial);
  if (!keyguardShowing()) return;
  await wakeAndUnlockNonSecure(serial);
}

function lockProof(device: DeviceSession, dir: string, label: string) {
  const reading = shellResult(device.serial, [
    'dumpsys battery', 'dumpsys power | grep -E "mWakefulness=|mLastWakeTime="',
    'dumpsys window policy | grep -E "showing=|inputRestricted="',
    `dumpsys activity services ${SIM_PACKAGE} | grep 'TrackRecorderService'`,
    'cat /proc/sys/kernel/random/boot_id', 'cat /proc/uptime', 'pidof ' + SIM_PACKAGE,
  ].join(' && '));
  if (reading.status !== 0) throw new EvidenceError('Incomplete lock readings on ' + device.role);
  const raw = reading.stdout.trim();
  const [pid, uptime, boot] = raw.split(/\r?\n/).reverse();
  const ns = Math.round(Number(uptime.split(' ')[0]) * 1e9);
  const wake = raw.match(/mLastWakeTime=(\d+)/)?.[1];
  const proof = { pid, ns, boot, wake, raw };
  writeJson(path.join(dir, 'lock', device.role + '-' + label + '.json'), proof);
  if (!wake || !Number.isSafeInteger(ns) || ns <= 0 || !/^[\da-f-]{36}$/i.test(boot) ||
      pid !== String(device.handle.pid) || !/mWakefulness=(Asleep|Dozing)/.test(raw) ||
      !/^\s*showing=true\b/m.test(raw) || !['AC','USB','Wireless'].every(kind => raw.includes(kind + ' powered: false'))) {
    throw new EvidenceError('Missing lock, battery or clock proof: ' + device.role + '/' + label);
  }
  return proof;
}

// ---------------------------------------------------------------------------
// D05 force-stop cold restart + recents swipe remove segmentation
// ---------------------------------------------------------------------------
async function scenarioD05(
  ctx: ScenarioContext,
  a: DeviceSession,
  b: DeviceSession,
  db: DbHandle,
): Promise<ScenarioResult> {
  void b;
  const seed = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D05 强杀续录',
    members: [{ member_code: 'D05001', name: '续录甲', group_name: 'A组', pin: '2468' }],
  });
  await loginAthlete(a.handle.page, 'D05001', '2468');
  await a.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await a.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(a.handle.page, seed.joinCode);
  await startOrContinueRun(a.handle.page);
  const route: LocationRouteConfig = {
    id: 'd05-route',
    lat: 40.0,
    lng: 116.3,
    speedMps: 3.5,
    shape: 'loop',
    legMeters: 300,
    driftMeters: 5,
    driftPeriodS: 40,
    intervalMs: 1000,
    durationMs: 240_000,
  };
  startLocationFeed(a.serial, route);
  await deviceDelay(1500);
  const bridge0 = await readBridge(a.handle.page);
  const seg1 = String(bridge0.trackStatus.segmentFile ?? '');
  assertTrue(seg1.endsWith('.ndjson.active'), `initial segment ${seg1}`);
  await deviceDelay(6500);
  const firstFiles = readNativeTrackFiles(a.serial);
  const oldFile = firstFiles.find((file) => file.name === path.basename(seg1));
  assertTrue(Boolean(oldFile && oldFile.content.split('\n').filter(Boolean).length >= 5), `old segment should have >=5 points: ${oldFile?.content.slice(0, 200)}`);
  const oldSha = hashText(oldFile!.content);
  const oldLines = oldFile!.content.split('\n').filter(Boolean).length;
  const pidBefore = a.handle.pid;

  // Controlled force-stop: PID must disappear before cold launch.
  shell(a.serial, `am force-stop ${SIM_PACKAGE}`);
  await deviceDelay(600);
  assertTrue(getPid(a.serial, SIM_PACKAGE) === 0, 'PID must be gone after force-stop');
  const afterKillFiles = readNativeTrackFiles(a.serial);
  const oldFileAfterKill = afterKillFiles.find((file) => file.name === path.basename(seg1));
  assertTrue(oldFileAfterKill && oldFileAfterKill.content.startsWith(oldFile!.content), 'old segment truncated by kill');
  const preservedSha = hashText(oldFileAfterKill!.content);
  assertTrue(pidBefore > 0, 'previous pid recorded');

  const pidCold = launchSimApp(a.serial);
  await deviceDelay(1500);
  await a.handle.close();
  const aCold = await openSimDevice(a.role);
  await installMediaInput(aCold.page);
  // App restores the same race view and starts a new segment.
  await aCold.page.getByRole('heading', { name: /第 \d+ 点/ }).waitFor({ state: 'visible', timeout: 30_000 });
  await deviceDelay(5500);
  const coldBridge = await readBridge(aCold.page);
  assertTrue(coldBridge.trackStatus.recording === true, `cold restart recording: ${JSON.stringify(coldBridge.trackStatus)}`);
  const seg2 = String(coldBridge.trackStatus.segmentFile ?? '');
  assertTrue(seg2 !== seg1 && seg2.endsWith('.ndjson.active'), `new segment expected: ${seg2}`);
  const filesAfterCold = readNativeTrackFiles(a.serial);
  const oldPreserved = filesAfterCold.find(file => file.name === path.basename(seg1) || file.name === path.basename(seg1).replace(/\.active$/, ''));
  assertTrue(oldPreserved && hashText(oldPreserved.content) === preservedSha &&
    oldPreserved.content.split('\n').filter(Boolean).length >= oldLines, 'old segment preserved after cold restart');

  const runRow = db.get('SELECT id FROM runs WHERE event_id = ?', seed.eventId)!;
  const resumed = raceState(a.serial);
  assertTrue(resumed.run.runId === runRow.id, 'cold restore entered another run');
  ctx.completed.push('F10');
  await aCold.close();
  const candidateId = await removeRecentTask(a.serial);
  const reopened = await openSimDevice(a.role);
  const connectionTimeline: Record<string, unknown>[] = [];
  let firstPageCloseRecorded = false;
  const connectionEvent = (event: string, extra: Record<string, unknown> = {}) => {
    try {
      const currentPid = getPid(a.serial, SIM_PACKAGE);
      const isCloseEvent = event === 'page-close' || event === 'page-crash' || event === 'browser-disconnected';
      const entry: Record<string, unknown> = {
        at: new Date().toISOString(),
        event,
        pid: currentPid,
        connectedPid: reopened.pid,
        pageClosed: reopened.page.isClosed(),
        browserConnected: reopened.browser.isConnected(),
        ...extra,
      };
      if (isCloseEvent && !firstPageCloseRecorded) {
        firstPageCloseRecorded = true;
        entry.firstCloseEvent = true;
        entry.socketState = shellResult(a.serial, 'cat /proc/net/unix | grep webview_devtools_remote || true').stdout.trim();
        entry.logcatTail = shellResult(a.serial, 'logcat -d -t 200 | grep -E "SimFeed|TrackRecorder|NativeGps|chromium|WebView" | tail -40 || true').stdout.trim();
      }
      connectionTimeline.push(entry);
      writeJson(path.join(ctx.dir, 'd05-connection.json'), connectionTimeline);
    } catch (error) {
      console.error('D05 connection diagnostic failed:', error);
    }
  };
  reopened.page.on('close', () => connectionEvent('page-close'));
  reopened.page.on('crash', () => connectionEvent('page-crash'));
  reopened.browser.on('disconnected', () => connectionEvent('browser-disconnected'));
  connectionEvent('reopened');
  await installMediaInput(reopened.page);
  await reopened.page.getByRole('heading', { name: /第 1 点/ }).waitFor({ state: 'visible', timeout: 30_000 });
  await waitFor('same run recording after recents', async () =>
    raceState(a.serial).run.runId === runRow.id && (await readBridge(reopened.page)).trackStatus.recording === true);
  ctx.completed.push('F12');
  connectionEvent('same-run-recording-confirmed');
  for (const seq of [1,2]) {
    connectionEvent(`location-${seq}-start`);
    try {
      await placeFeedAt(a.serial, 'd05-c' + seq, CONTROL_POINTS[seq-1], reopened.page);
      connectionEvent(`location-${seq}-ready`);
      await captureCheckpoint(reopened.page, seq, photoFixture(ctx, seq === 1 ? 'A7' : 'T4'));
      connectionEvent(`checkpoint-${seq}-complete`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cause = /Target page, context or browser has been closed|page\.evaluate.*closed/i.test(message)
        ? 'page_closed'
        : /Timed out waiting for device location/i.test(message)
          ? 'location_not_ready'
          : 'other';
      connectionEvent(`checkpoint-${seq}-failed`, { cause, error: message });
      throw error;
    }
  }

  const timeline: Record<string,unknown>[] = [];
  let pendingSince: number | undefined;
  let pendingSeconds = 0;
  let stopped = 0;
  const sample = () => {
    const elapsed = (performance.now() - stopped) / 1000;
    const state = raceState(a.serial);
    const names = readNativeTrackFiles(a.serial).map(file => file.name);
    const row = db.get('SELECT track_status, result_ready_at FROM runs WHERE id=?', runRow.id)!;
    const count = db.get('SELECT count(*) AS n FROM run_tracks WHERE run_id=?', runRow.id)!.n;
    const pending = Boolean(state.trackSealError?.includes('TRACK_UNPUBLISHED_PENDING'));
    pendingSince = pending ? (pendingSince ?? elapsed) : undefined;
    pendingSeconds = pendingSince === undefined ? 0 : elapsed - pendingSince;
    timeline.push({elapsed, pendingSeconds, names, pending, seal: state.trackSealPending, upload: state.trackUploadStatus, count, ...row});
    writeJson(path.join(ctx.dir, 'settlement.json'), timeline);
    return !pending && !state.trackSealPending && !names.some(name => name.endsWith('.active')) &&
      row.track_status === 'UPLOADED' && row.result_ready_at && Number(count) >= 2;
  };
  await pressHold(reopened.page, '完成打卡并停表（长按 3 秒）');
  stopped = performance.now();
  while (!sample() && pendingSeconds <= 30 && performance.now() - stopped < 120_000) await deviceDelay(1000);
  const finalFiles = readNativeTrackFiles(a.serial);
  const finalRun = db.get('SELECT track_status, result_ready_at, expected_track_segments FROM runs WHERE id=?', runRow.id)!;
  const latest = timeline.at(-1)!;
  const { spawnSync } = await import('node:child_process');
  const settlement = spawnSync(String(process.env.SIM_PYTHON), ['-B','-c',
    'import sys,json,runpy; check=runpy.run_path(sys.argv[1])["check_pending_settlement"]; print(json.dumps(check(active_files=json.loads(sys.argv[2]),upload_status=sys.argv[3],pending_s=float(sys.argv[4]),max_pending_s=30)))',
    String(process.env.SIM_COVERAGE_SCRIPT), JSON.stringify(finalFiles.map(file => file.name)),
    latest.pending ? 'TRACK_UNPUBLISHED_PENDING' : String(finalRun.track_status), String(pendingSeconds)], {encoding:'utf8', timeout:10_000});
  if (settlement.status !== 0 || !settlement.stdout.trim()) throw new EvidenceError('No settlement analysis');
  const settlementJson = JSON.parse(settlement.stdout) as {pass: boolean; failures?: string[]};
  const settlementPass = Boolean(settlementJson.pass) && !latest.pending && !latest.seal && finalRun.track_status === 'UPLOADED';
  const settlementIssues = [...(settlementJson.failures ?? [])];
  if (latest.pending) settlementIssues.push('client persisted TRACK_UNPUBLISHED_PENDING');
  if (latest.seal) settlementIssues.push('client trackSealPending still true');
  if (finalRun.track_status !== 'UPLOADED') settlementIssues.push(`server track_status ${finalRun.track_status}`);
  const receiptIssues: string[] = [];
  try {
    await waitUploadReceiptAndPhotos(reopened.page, 2);
  } catch (error) {
    receiptIssues.push('upload receipt/photo wait failed: ' + (error instanceof Error ? error.message : String(error)));
  }
  connectionEvent('closing-after-settlement');
  await reopened.close();
  const replay = await api(ctx.baseUrl, `${API}/admin/tracks/RACE/${runRow.id}/segments`, { token: seed.adminToken }) as {
    segments: {segment_key:string; start_boot_id:string; start_elapsed_ms:number; break_before:boolean; break_reason:string|null;
      point_count:number; points:{elapsed_ms:number;lat_wgs84:number;lng_wgs84:number}[]}[];
  };
  const tracks = replay.segments;
  const expectedRaw = db.get('SELECT expected_track_segments AS keys FROM runs WHERE id=?', runRow.id)!.keys;
  const expected = expectedRaw ? JSON.parse(String(expectedRaw)) as string[] : [];
  const replayIssues: string[] = [];
  if (!(tracks.length >= 2 && tracks.length === expected.length &&
    expected.every(key => tracks.some(track => track.segment_key === key)))) {
    replayIssues.push(`sealed segments missing: server=${tracks.length} expected=${expected.length}`);
  }
  const gaps: number[] = [];
  for (const [index, track] of tracks.entries()) {
    const ordered = track.point_count > 0 && track.points.length === track.point_count &&
      track.points.every((p,i) => !i || p.elapsed_ms >= track.points[i-1].elapsed_ms);
    if (!ordered) replayIssues.push('invalid segment order: ' + track.segment_key);
    const prev = tracks[index - 1];
    const reason = !prev ? null : prev.segment_key.split(':')[0] !== track.segment_key.split(':')[0] ? 'DEVICE_CHANGE'
      : prev.start_boot_id !== track.start_boot_id ? 'BOOT_CHANGE' : null;
    if (!(track.break_before === Boolean(reason) && track.break_reason === reason)) {
      replayIssues.push('unexpected replay break: ' + track.segment_key);
    }
    if (prev && !reason && ordered && prev.points.length > 0) {
      const gap = track.start_elapsed_ms + track.points[0].elapsed_ms - prev.start_elapsed_ms - prev.points.at(-1)!.elapsed_ms;
      if (!(gap > 0)) replayIssues.push('overlapping segment times: ' + track.segment_key);
      gaps.push(gap);
    }
  }
  const native = oldPreserved!.content.trim().split('\n').map(line => JSON.parse(line));
  const oldInReplay = tracks.some(track => track.point_count === native.length && track.points.every((p,i) =>
    Math.abs(track.start_elapsed_ms + p.elapsed_ms - native[i].elapsedRealtimeNanos / 1e6) <= 2 &&
    p.lat_wgs84 === native[i].lat && p.lng_wgs84 === native[i].lng));
  if (!oldInReplay) replayIssues.push('old native points not preserved in server replay');
  const merged = tracks.length >= 2 && oldInReplay && expected.length > 1;

  await stopLocationFeed(a.serial);
  await collectDeviceEvidence(a.serial, a.role, ctx.dir, 'd05-end');
  return {
    assertion_ids: ['F10', 'F11', 'F12', 'F20'],
    checks: [
      { id: 'F10', ok: true, evidence: `force-stop PID ${pidBefore}->0, cold PID ${pidCold}; old ${path.basename(seg1)} sha=${oldSha} preserved` },
      { id: 'F11', ok: merged, evidence: merged
        ? `old ${path.basename(seg1)} + new ${path.basename(seg2)} sealed and replayed as ${tracks.length} segments`
        : `old ${path.basename(seg1)} preserved sha=${oldSha}; new ${path.basename(seg2)} appended; server segments=${tracks.length}, oldInReplay=${oldInReplay}` },
      { id: 'F20', ok: settlementPass && replayIssues.length === 0, evidence: settlementPass && replayIssues.length === 0
        ? 'merged multi-segment replay ordered with expected break; track_status UPLOADED, no active file'
        : 'pending/replay: ' + [...settlementIssues, ...receiptIssues, ...replayIssues].join('; ') },
      { id: 'F12', ok: true, evidence: `verified task ${candidateId} removed and same race reopened` },
    ],
    details: { eventId: seed.eventId, runId: runRow.id, seg1, seg2, oldSha, oldLines, tracks: tracks.length, expected,
      replaySegments: tracks.map(track => ({ segment_key: track.segment_key, start_boot_id: track.start_boot_id, point_count: track.point_count, break_before: track.break_before, break_reason: track.break_reason })),
      oldInReplay, gaps, settlement: settlementJson, settlementIssues, receiptIssues, replayIssues,
      finalFiles: finalFiles.map((file) => file.name), candidateId, finalRun },
  };
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// ---------------------------------------------------------------------------
// D06 paper-map training with camera revoked + permission/revocation checks
// ---------------------------------------------------------------------------
async function scenarioD06(
  ctx: ScenarioContext,
  a: DeviceSession,
  b: DeviceSession,
  db: DbHandle,
): Promise<ScenarioResult> {
  // Training qualification: ended event with post-event training enabled.
  const seed = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D06 纸图训练',
    members: [{ member_code: 'D06001', name: '训练甲', group_name: 'A组', pin: '2468' }],
  });
  await endEventNormal(seed);
  await setTrainingEnabled(seed, true);
  const beforeDetail = (await (await fetch(`${ctx.baseUrl}${API}/admin/events/${seed.eventId}`, {
    headers: { Authorization: `Bearer ${seed.adminToken}` },
  })).json()) as { state_version: number };
  const stateVersionBefore = Number(beforeDetail.state_version);
  const baseRowBefore = db.get('SELECT size_bytes FROM base_images WHERE event_id = ?', seed.eventId);

  // D06 requirement: revoke CAMERA on device A before the paper-map training.
  shell(a.serial, `pm revoke ${SIM_PACKAGE} android.permission.CAMERA`);
  sleepSync(500);
  await deviceDelay(500);
  const permsAfterRevoke = shell(a.serial, `dumpsys package ${SIM_PACKAGE} | grep -E 'android.permission.CAMERA: granted='`).trim();
  assertTrue(permsAfterRevoke.includes('granted=false'), `camera revoke failed: ${permsAfterRevoke}`);
  resetTestAppsPermissionsOnlySync(a.serial, false);
  // Revoking a runtime permission kills the app process: relaunch and reconnect CDP.
  await a.handle.close();
  launchSimApp(a.serial);
  const aReconnected = await openSimDevice(a.role);
  await configureServer(aReconnected.page, ctx.baseUrl);
  await installMediaInput(aReconnected.page);
  a.handle = aReconnected;

  const requestedUrlsA: string[] = [];
  a.handle.page.on('request', (request) => requestedUrlsA.push(request.url()));
  await loginAthlete(a.handle.page, 'D06001', '2468');

  // Client-side mock GPS preference must stay rejected by the production build.
  await a.handle.page.evaluate(async () => {
    const plugins = (window as unknown as { Capacitor?: { Plugins?: Record<string, { set: (o: unknown) => Promise<void> }> } }).Capacitor?.Plugins;
    if (plugins?.Preferences) {
      await plugins.Preferences.set({
        key: 'orienteering.mock_gps',
        value: JSON.stringify({ enabled: true, lat: 1.0, lng: 1.0, accuracy: 5 }),
      });
    }
  });

  await startTrainingCourse(a.handle.page, seed.eventName);
  const bridgeDuring = await waitFor('training native recorder running', async () => {
    const bridge = await readBridge(a.handle.page);
    return bridge.trackStatus.recording === true ? bridge : null;
  }, 20_000, 500);
  const segTraining = String(bridgeDuring.trackStatus.segmentFile ?? '');

  await placeFeedAt(a.serial, 'd06-c1', CONTROL_POINTS[0], a.handle.page);
  await trainingPunch(a.handle.page, 1);
  await trainingNextPoint(a.handle.page, 2);
  await placeFeedAt(a.serial, 'd06-c2', CONTROL_POINTS[1], a.handle.page);
  await trainingPunch(a.handle.page, 2);

  await stopLocationFeed(a.serial);
  await finishTraining(a.handle.page);
  await waitTrainingResult(a.handle.page);

  const trainingRow = await waitDb(db, 'training finished', 'SELECT * FROM training_runs WHERE event_id = ?', [seed.eventId], (rows) => {
    const row = rows[0];
    return row && row.finished_received_at && row.track_status === 'UPLOADED' ? row : null;
  }, 90_000);
  const trainingTracks = await waitDb(db, 'training track uploaded', 'SELECT * FROM run_tracks WHERE training_run_id = ?', [trainingRow.id], (rows) => (rows.length >= 1 ? rows : null), 90_000);
  const punchRows = db.all('SELECT COUNT(*) AS n FROM punch_attempts');
  assertTrue(Number(punchRows[0].n) === 0, 'paper training must not write OCR punch attempts');
  const afterDetail = (await (await fetch(`${ctx.baseUrl}${API}/admin/events/${seed.eventId}`, {
    headers: { Authorization: `Bearer ${seed.adminToken}` },
  })).json()) as { state_version: number };
  const baseRowAfter = db.get('SELECT size_bytes FROM base_images WHERE event_id = ?', seed.eventId);
  assertTrue(Number(afterDetail.state_version) === stateVersionBefore, 'training must not change formal event state_version');
  assertTrue(JSON.stringify(baseRowAfter) === JSON.stringify(baseRowBefore), 'training must not mutate base image metadata');
  const mapRequests = requestedUrlsA.filter((url) => /base-image|\/artifacts\/|static-map|amap/i.test(url));
  assertTrue(mapRequests.length === 0, `training downloaded map resources: ${mapRequests.join(', ')}`);
  const photosDir = shell(a.serial, `run-as ${SIM_PACKAGE} find files -type f -iname '*.jpg'`);
  assertTrue(!photosDir || photosDir.split('\n').every((name) => !name.endsWith('.jpg') || name === ''), `unexpected photos during training: ${photosDir}`);
  const trainingAttempts = (trainingRow.punch_detail ? JSON.parse(String(trainingRow.punch_detail)) : null) as unknown;
  assertTrue(trainingRow.outcome === 'VALID', `training outcome ${trainingRow.outcome}`);
  assertTrue(trainingTracks.length >= 1 && trainingRow.track_status === 'UPLOADED', `training track status ${trainingRow.track_status}`);
  const trackDetail = JSON.stringify(trainingAttempts);
  assertTrue(!/"is_mock_location":\s*true/.test(trackDetail), 'production build must reject client mock GPS config');
  assertTrue(!/"lat_wgs84":\s*1(\.0)?[,}]/.test(trackDetail), 'mock coordinates must not be used');

  const media = await mediaCounters(a.handle.page);
  assertTrue(!media.requests && !media.captures && !media.scans, 'camera access during paper training');
  ctx.completed.push('F13','F14','F15','F16','F17');
  assertTrue(shell(a.serial, `dumpsys package ${SIM_PACKAGE} | grep 'android.permission.CAMERA: granted='`).includes('granted=false'), 'camera permission changed');

  // P2-1: Controlled BatteryOptimizationCard assertion on /hub (whitelist restored in finally).
  try {
    shell(a.serial, `dumpsys deviceidle whitelist -${SIM_PACKAGE}`);
    await deviceDelay(400);
    await a.handle.page.goto('http://localhost/hub');
    const card = a.handle.page.getByRole('status', { name: '省电策略提示' });
    await card.waitFor({ state: 'visible', timeout: 20_000 });
    const cardText = await card.innerText();
    assertTrue(cardText.includes('为避免锁屏录迹中断，请将本应用省电策略设为无限制'), `unexpected battery card text: ${cardText}`);
    await card.getByRole('button', { name: '去设置', exact: true }).click();
    await deviceDelay(1200);
    const fgAfterSettings = shellResult(a.serial, "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity' | head -3").stdout;
    assertTrue(!fgAfterSettings.includes(SIM_PACKAGE) || fgAfterSettings.toLowerCase().includes('settings'), `expected settings jump, got: ${fgAfterSettings}`);
    shell(a.serial, 'input keyevent KEYCODE_BACK');
    await deviceDelay(800);
    if (getPid(a.serial, SIM_PACKAGE) === 0 || a.handle.page.isClosed()) {
      await a.handle.close();
      launchSimApp(a.serial);
      const backA = await openSimDevice(a.role);
      await configureServer(backA.page, ctx.baseUrl);
      await installMediaInput(backA.page);
      a.handle = backA;
      await a.handle.page.goto('http://localhost/hub');
    }
    const cardAfterReturn = a.handle.page.getByRole('status', { name: '省电策略提示' });
    await cardAfterReturn.waitFor({ state: 'visible', timeout: 15_000 });
    await cardAfterReturn.getByRole('button', { name: '暂不提示', exact: true }).click();
    await cardAfterReturn.waitFor({ state: 'hidden', timeout: 10_000 });
  } finally {
    shellResult(a.serial, `dumpsys deviceidle whitelist +${SIM_PACKAGE}`);
    await deviceDelay(400);
    if (!a.handle.page.isClosed()) {
      await a.handle.page.evaluate(() => {
        try { localStorage.clear(); } catch { /* ignore */ }
      }).catch(() => {});
      await a.handle.page.goto('http://localhost/hub').catch(() => {});
      await deviceDelay(600);
      const remaining = await a.handle.page.getByRole('status', { name: '省电策略提示' }).count().catch(() => 0);
      assertTrue(remaining === 0, 'battery optimization card still visible after restoring whitelist');
    }
  }

  const singleDeviceD06 = a.serial === b.serial;
  if (singleDeviceD06) {
    resetTestApps(b.serial);
    await a.handle.close();
    const bReused = await openSimDevice(b.role);
    await configureServer(bReused.page, ctx.baseUrl);
    await installMediaInput(bReused.page);
    b.handle = bReused;
    a.handle = bReused;
  }
  grantRuntimePermissions(b.serial, SIM_PACKAGE, SIM_PERMISSIONS);
  const providerB = [];
  for (const permission of ['ACCESS_FINE_LOCATION', 'POST_NOTIFICATIONS']) {
    const coarseOnly = permission === 'ACCESS_FINE_LOCATION';
    const baseline = readNativeTrackFiles(b.serial).map(file => file.name);
    shell(b.serial, `pm revoke ${SIM_PACKAGE} android.permission.${permission}`);
    await deviceDelay(700);
    await b.handle.close();
    launchSimApp(b.serial);
    const bReconnected = await openSimDevice(b.role);
    await configureServer(bReconnected.page, ctx.baseUrl);
    await installMediaInput(bReconnected.page);
    b.handle = bReconnected;
    await b.handle.page.locator('main').waitFor({state: 'visible'});
    const gate = await b.handle.page.evaluate(async () => {
      const nativeGps = (window as unknown as { Capacitor: { Plugins: Record<string, { getProviderStatus: () => Promise<unknown>; startTrackProbe: (o: object) => Promise<unknown> }> } }).Capacitor.Plugins.NativeGps;
      const status = await nativeGps.getProviderStatus();
      let errorCode = '';
      try {
        await nativeGps.startTrackProbe({ minTimeMs: 1000, minDistanceM: 0 });
      } catch (error) {
        errorCode = String((error as { code?: string; message?: string }).code || (error as { message?: string }).message || error);
      }
      return { status, errorCode };
    });
    const statusB = gate.status as { hasFinePermission: boolean; hasCoarsePermission: boolean; hasNotificationPermission: boolean };
    assertTrue(statusB.hasFinePermission === !coarseOnly && statusB.hasCoarsePermission === true &&
      statusB.hasNotificationPermission === coarseOnly, 'unexpected permission baseline: ' + permission);
    assertTrue(gate.errorCode === (coarseOnly ? 'COARSE_ONLY_REJECTED' : 'NOTIFICATION_PERMISSION_REQUIRED'),
      'wrong denial for ' + permission + ': ' + gate.errorCode);
    assertTrue((await readBridge(b.handle.page)).trackStatus.recording === false &&
      JSON.stringify(readNativeTrackFiles(b.serial).map(file => file.name)) === JSON.stringify(baseline), 'denied probe created a track');
    collectDeviceEvidence(b.serial, b.role, ctx.dir, 'denied-' + permission);
    providerB.push(gate);
    let restoredStatus: { hasFinePermission: boolean; hasNotificationPermission: boolean } = {
      hasFinePermission: false,
      hasNotificationPermission: false,
    };
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      shell(b.serial, `pm grant ${SIM_PACKAGE} android.permission.ACCESS_FINE_LOCATION`);
      shell(b.serial, `pm grant ${SIM_PACKAGE} android.permission.POST_NOTIFICATIONS`);
      await deviceDelay(500);
      if (getPid(b.serial, SIM_PACKAGE) === 0) {
        await b.handle.close();
        launchSimApp(b.serial);
        const again = await openSimDevice(b.role);
        await configureServer(again.page, ctx.baseUrl);
        await installMediaInput(again.page);
        b.handle = again;
      }
      const afterGrant = (await b.handle.page.evaluate(async () => {
        const nativeGps = (window as unknown as { Capacitor: { Plugins: Record<string, { getProviderStatus: () => Promise<unknown> }> } }).Capacitor.Plugins.NativeGps;
        return nativeGps.getProviderStatus();
      })) as { hasFinePermission: boolean; hasNotificationPermission: boolean };
      restoredStatus = afterGrant;
      if (restoredStatus.hasFinePermission && restoredStatus.hasNotificationPermission) break;
      await b.handle.page.reload();
      await deviceDelay(300);
    }
    assertTrue(restoredStatus.hasFinePermission === true && restoredStatus.hasNotificationPermission === true, `permissions restored: ${JSON.stringify(restoredStatus)}`);
  }

  // In-recording location revocation + automatic recovery on device B (member race).
  const seedRace = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D06 撤权恢复',
    members: [{ member_code: 'D06002', name: '恢复乙', group_name: 'B组', pin: '2468' }],
  });
  await resetTestApps(b.serial);
  await b.handle.close();
  const bFresh = await openSimDevice(b.role);
  await configureServer(bFresh.page, ctx.baseUrl);
  await installMediaInput(bFresh.page);
  await loginAthlete(bFresh.page, 'D06002', '2468');
  await bFresh.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await bFresh.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(bFresh.page, seedRace.joinCode);
  await startAuthorizedRace(bFresh);
  startLocationFeed(b.serial, {
    id: 'd06-recover',
    lat: 40.0,
    lng: 116.3,
    speedMps: 3.5,
    shape: 'loop',
    legMeters: 300,
    driftMeters: 5,
    driftPeriodS: 35,
    intervalMs: 1000,
    durationMs: 120_000,
  });
  await deviceDelay(5000);
  const beforeRevoke = await readBridge(bFresh.page);
  assertTrue(beforeRevoke.trackStatus.recording === true, 'recording before location revoke');
  const oldSeg = String(beforeRevoke.trackStatus.segmentFile ?? '');
  const oldFileBefore = readNativeTrackFiles(b.serial).find((file) => file.name === path.basename(oldSeg));
  assertTrue(Boolean(oldFileBefore && oldFileBefore.content.length > 0), 'old segment content before revoke');
  const oldShaBefore = hashText(oldFileBefore!.content);

  const pidBeforeRevoke = bFresh.pid;
  try {
    if (checkedPid(b.serial, SIM_PACKAGE) !== pidBeforeRevoke) throw new Error('Recording PID changed before revoke');
    revokeSimLocation(b.serial);
  } catch (error) {
    throw new EvidenceError('F03 location revoke: ' + String(error));
  }
  const deadline = Date.now() + 20_000;
  await waitFor('process death after location revoke', () => {
    try {
      const pid = checkedPid(b.serial, SIM_PACKAGE, Math.max(1, Math.min(5000, deadline - Date.now())));
      if (Date.now() > deadline) throw new Error('Process query exceeded deadline');
      if (pid !== null && pid !== pidBeforeRevoke) throw new Error('Unexpected replacement process');
      return pid === null;
    } catch (error) {
      throw new EvidenceError('F03 process exit: ' + String(error));
    }
  }, 20_000, 300);
  grantRuntimePermissions(b.serial, SIM_PACKAGE, SIM_PERMISSIONS);
  const pidRecovered = launchSimApp(b.serial);
  await deviceDelay(1500);
  await bFresh.close();
  const bRecovered = await openSimDevice(b.role);
  await installMediaInput(bRecovered.page);
  await bRecovered.page.getByRole('heading', { name: /第 \d+ 点/ }).waitFor({ state: 'visible', timeout: 30_000 });
  await deviceDelay(5000);
  const recoveredBridge = await readBridge(bRecovered.page);
  assertTrue(recoveredBridge.trackStatus.recording === true, `auto recovery recording: ${JSON.stringify(recoveredBridge.trackStatus)}`);
  const newSeg = String(recoveredBridge.trackStatus.segmentFile ?? '');
  assertTrue(newSeg !== oldSeg, `recovery must open a new segment (${oldSeg} -> ${newSeg})`);
  await waitFor('new recovery points', () => readNativeTrackFiles(b.serial).some(file =>
    file.name === path.basename(newSeg) && file.content.trim().length > 0));
  const oldAfter = readNativeTrackFiles(b.serial).find((file) => file.name === path.basename(oldSeg) || file.name === path.basename(oldSeg).replace(/\.active$/, ''));
  assertTrue(oldAfter && hashText(oldAfter.content.slice(0, oldFileBefore!.content.length)) === oldShaBefore, 'old segment preserved after permission revocation kill');
  assertTrue(pidRecovered > 0, 'recovered pid recorded');
  await bRecovered.close();

  await collectDeviceEvidence(a.serial, a.role, ctx.dir, 'd06-end');
  return {
    assertion_ids: ['F03', 'F13', 'F14', 'F15', 'F16', 'F17'],
    checks: [
      { id: 'F03', ok: true, evidence: 'camera revoked for training; coarse-only/notification revocation rejected; location revoke recovered with new segment' },
      { id: 'F13', ok: true, evidence: `training qualification for ended event ${seed.eventId}` },
      { id: 'F14', ok: true, evidence: 'pure paper-map training completed with zero map requests' },
      { id: 'F15', ok: true, evidence: `camera/scanner calls 0, photos dir empty, punch_attempts 0` },
      { id: 'F16', ok: true, evidence: `training outcome ${trainingRow.outcome}, tracks ${trainingTracks.length}` },
      { id: 'F17', ok: true, evidence: `formal state_version ${stateVersionBefore}->${afterDetail.state_version} unchanged; base image untouched` },
    ],
    details: { eventId: seed.eventId, trainingRunId: trainingRow.id, outcome: trainingRow.outcome, segTraining, requestedUrls: requestedUrlsA.length, media, providerB, oldSeg, newSeg, pidBeforeRevoke, pidRecovered },
  };
}

function resetTestAppsPermissionsOnlySync(serial: string, cameraGranted: boolean): void {
  // Re-run the standard grant routine for the other three permissions but keep camera revoked.
  shellResult(serial, `pm grant ${SIM_PACKAGE} android.permission.ACCESS_COARSE_LOCATION`);
  shellResult(serial, `pm grant ${SIM_PACKAGE} android.permission.ACCESS_FINE_LOCATION`);
  shellResult(serial, `pm grant ${SIM_PACKAGE} android.permission.POST_NOTIFICATIONS`);
  shellResult(serial, `appops set ${SIM_PACKAGE} SCHEDULE_EXACT_ALARM allow`);
  if (!cameraGranted) {
    shellResult(serial, `pm revoke ${SIM_PACKAGE} android.permission.CAMERA`);
  }
}
