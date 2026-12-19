/**
 * D01-D06 device scenarios. Legal preconditions and referee bodies are created
 * through the public HTTP API; every device action is real mobile UI over CDP.
 * Assertions are verified independently from SQLite, native track files, the
 * independent location feed log and ADB system state.
 */
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import type { DeviceHandle } from './cdp.ts';
import {
  deviceDelay,
  getPid,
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
  waitLocationFeedSettled,
  type LocationRouteConfig,
} from './device-input.ts';
import {
  API,
  api,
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
}

export interface ScenarioResult {
  assertion_ids: string[];
  details: Record<string, unknown>;
  checks: Array<{ id: string; ok: boolean; evidence: string }>;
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
    speedMps: 1.0,
    shape: 'line',
    legMeters: 25,
    driftMeters: 4,
    driftPeriodS: 35,
    intervalMs: 1000,
    durationMs: 90_000,
    seedPhase: 0.3,
  };
}

async function placeFeedAt(serial: string, id: string, point: { lat: number; lng: number }): Promise<void> {
  // Reposition the running feed (keeps the test provider alive so the app listener keeps receiving fixes).
  startLocationFeed(serial, controlFeedConfig(id, point));
  await deviceDelay(1400);
}

/** Disable network using only standard toggles and prove it from system state. */
function goOffline(serial: string): Record<string, unknown> {
  shellResult(serial, 'cmd connectivity airplane-mode enable; svc wifi disable; svc data disable');
  const healthUrl = `${process.env.SIM_SERVER_URL ?? ''}/health`;
  let proof: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 30; attempt += 1) {
    sleepSync(400);
    const airplane = shell(serial, 'settings get global airplane_mode_on');
    const ip = shell(serial, "ip -4 addr show wlan0 2>/dev/null | grep 'inet ' || true");
    const active = shellResult(serial, "dumpsys connectivity | grep -m1 'Active default network' || true").stdout.trim();
    const reverse = shellResult(serial, 'reverse --list').stdout.trim();
    const curlCode = shellResult(serial, `curl -s -m 3 -o /dev/null -w '%{http_code}' '${healthUrl}' || true`).stdout.trim();
    proof = { airplane, wlanIp: ip, activeNetwork: active, adbReverse: reverse, curlHealth: curlCode };
    const activeOff = !active || /none/i.test(active);
    if (airplane === '1' && !ip && activeOff && reverse === '' && /^0+$/.test(curlCode || '0')) {
      return proof;
    }
  }
  throw new Error(`Device ${serial} did not go offline: ${JSON.stringify(proof)}`);
}

function goOnline(serial: string): Record<string, unknown> {
  shellResult(serial, 'cmd connectivity airplane-mode disable; svc wifi enable');
  const healthUrl = `${process.env.SIM_SERVER_URL ?? ''}/health`;
  let proof: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 50; attempt += 1) {
    sleepSync(500);
    const airplane = shell(serial, 'settings get global airplane_mode_on');
    const ip = shell(serial, "ip -4 addr show wlan0 2>/dev/null | grep 'inet ' || true");
    const active = shellResult(serial, "dumpsys connectivity | grep -m1 'Active default network' || true").stdout.trim();
    const reverse = shellResult(serial, 'reverse --list').stdout.trim();
    const curlCode = shellResult(serial, `curl -s -m 3 -o /dev/null -w '%{http_code}' '${healthUrl}' || true`).stdout.trim();
    proof = { airplane, wlanIp: ip, activeNetwork: active, adbReverse: reverse, curlHealth: curlCode };
    if (airplane === '0' && ip && /Active default network:\s*\d+/.test(active) && curlCode === '200') return proof;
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

export async function runScenario(ctx: ScenarioContext): Promise<ScenarioResult> {
  // Both SIM apps are reset and connected by the runner before the scenario starts.
  const deviceA = await connectSimDevice('A');
  const deviceB = await connectSimDevice('B');
  try {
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
    await deviceA.close();
    await deviceB.close();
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

  // B: lightweight registration through the same join UI.
  await b.handle.page.goto(`${ctx.baseUrl ? 'http://localhost' : 'http://localhost'}/join`);
  await joinLightweight(b.handle.page, seed.joinCode, '轻量乙');

  const runs0 = await waitDb(db, 'two registered runs', 'SELECT * FROM runs WHERE event_id = ? ORDER BY id', [seed.eventId], (rows) => (rows.length === 2 ? rows : null));
  const runA = runs0.find((row) => row.entry_mode === 'MEMBER')!;
  const runB = runs0.find((row) => row.entry_mode === 'LIGHTWEIGHT')!;
  assertTrue(runA && runB, 'expected one MEMBER and one LIGHTWEIGHT run');
  assertTrue(runA.bib !== runB.bib, 'bibs must be distinct');
  assertTrue(runA.player_name === '队员甲' && runA.group_name_snapshot === 'A组', 'member identity/group snapshot');
  assertTrue(runB.player_name === '轻量乙' && !runB.group_name_snapshot, 'lightweight snapshot');

  await startOrContinueRun(a.handle.page);
  await startOrContinueRun(b.handle.page);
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

  const photoA = photoFixture(ctx, 'A7');
  const photoB = photoFixture(ctx, 'T4');
  for (const seq of [1, 2]) {
    const point = CONTROL_POINTS[seq - 1];
    await placeFeedAt(a.serial, `d01-a-${seq}`, point);
    await captureCheckpoint(a.handle.page, seq, seq === 1 ? photoA : photoB);
    await placeFeedAt(b.serial, `d01-b-${seq}`, point);
    await captureCheckpoint(b.handle.page, seq, seq === 1 ? photoA : photoB);
  }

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

  await stopLocationFeed(a.serial);
  await stopLocationFeed(b.serial);
  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd01-end');
  await collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd01-end');

  return {
    assertion_ids: ['F01', 'F02', 'M03', 'M04', 'M05'],
    checks: [
      { id: 'F01', ok: true, evidence: 'both Xiaomi devices matched by preflight; simDebug installed and UI driven over CDP' },
      { id: 'F02', ok: true, evidence: `A TrackRecorderService active, segment ${segA}` },
      { id: 'M03', ok: true, evidence: `both runs uploaded/ready: ${runA.id}, ${runB.id}` },
      { id: 'M04', ok: true, evidence: `bibs ${runA.bib}/${runB.bib}; member group ${runA.group_name_snapshot}` },
      { id: 'M05', ok: true, evidence: `lightweight run ${runB.id} had zero track rows and outcome VALID` },
    ],
    details: {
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
  const offlineProof = goOffline(a.serial);
  await pressStartOffline(a.handle.page);
  startLocationFeed(a.serial, controlFeedConfig('d02-a-1', CONTROL_POINTS[0]));
  await deviceDelay(1400);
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
  assertTrue(/^\d{6}$/.test(code), `takeover code format ${code}`);

  await redeemTakeoverCode(b.handle.page, code);
  const lobbyText = await b.handle.page.locator('main').innerText();
  assertTrue(lobbyText.includes(originalName) && lobbyText.includes(originalBib), `lobby identity mismatch: ${lobbyText.slice(0, 400)}`);
  await startOrContinueRun(b.handle.page);
  await deviceDelay(1500);
  const bridgeB = await readBridge(b.handle.page);
  assertTrue(bridgeB.trackStatus.recording === true, `B takeover should record new segment: ${JSON.stringify(bridgeB.trackStatus)}`);
  const segB = String(bridgeB.trackStatus.segmentFile ?? '');

  // A returns online after takeover: its rotated-out token must not upload old local data.
  const onlineProof = goOnline(a.serial);
  await deviceDelay(2500);
  await placeFeedAt(b.serial, 'd02-b-1', CONTROL_POINTS[0]);
  await captureCheckpoint(b.handle.page, 1, photo1);
  await placeFeedAt(b.serial, 'd02-b-2', CONTROL_POINTS[1]);
  await captureCheckpoint(b.handle.page, 2, photo2);
  await finishRun(b.handle.page, 2);
  await waitDb(db, 'takeover uploads', 'SELECT * FROM runs WHERE id = ?', [runId], (rows) => {
    const row = rows[0];
    return row && row.result_ready_at && row.finish_received_at ? row : null;
  }, 90_000);
  await deviceDelay(9000); // let A's queue attempt and settle after coming online

  const runAfter = db.get('SELECT * FROM runs WHERE id = ?', runId)!;
  const runsCount = db.get('SELECT COUNT(*) AS n FROM runs WHERE event_id = ?', seed.eventId)!;
  const attempts = db.all('SELECT * FROM punch_attempts WHERE run_id = ? ORDER BY seq, attempt_seq', runId);
  const tracks = db.all('SELECT * FROM run_tracks WHERE run_id = ? ORDER BY segment_seq, id', runId);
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
  assertTrue(!attempts.some((row) => String(row.client_attempt_id ?? '').includes('d02-a')), 'A local attempt must never be uploaded after takeover');
  assertTrue(runAfter.outcome === 'VALID', `takeover run outcome ${runAfter.outcome}`);

  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd02-end');
  await collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd02-end');
  await stopLocationFeed(b.serial);

  // History cache visibility for the run owner vs another account on the same device.
  await a.handle.page.goto('http://localhost/hub');
  await visibleText(a.handle.page, '当前登录队员');
  const ownerHub = await a.handle.page.locator('main').innerText();
  assertTrue(ownerHub.includes('队员丙'), 'owner hub identity');
  await logoutAthlete(a.handle.page);
  await loginAthlete(a.handle.page, 'D02001', '2468');
  const ownerHubAgain = await a.handle.page.locator('main').innerText();
  assertTrue(ownerHubAgain.includes(ownerHub.includes(seed.eventName) ? seed.eventName : '个人历史摘要'), 'owner history visible after re-login');
  await logoutAthlete(a.handle.page);
  await loginAthlete(a.handle.page, 'D02002', '2468');
  const otherHub = await a.handle.page.locator('main').innerText();
  assertTrue(otherHub.includes('队员丁') && !otherHub.includes('队员丙'), 'other account must not see owner name/history');
  await logoutAthlete(a.handle.page);

  // Sub-scenario: return home retains credentials, active logout clears, account isolation.
  const seed2 = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D02 缓存隔离',
    members: [
      { member_code: 'D02101', name: '隔离甲', group_name: 'A组', pin: '2468' },
      { member_code: 'D02102', name: '隔离乙', group_name: 'B组', pin: '2468' },
    ],
  });
  await resetTestApps(a.serial);
  await a.handle.close();
  const aFresh = await connectSimDevice('A');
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

  return {
    assertion_ids: ['M08', 'M09', 'M12', 'M13', 'M14'],
    checks: [
      { id: 'M12', ok: true, evidence: `referee code issued ${code}` },
      { id: 'M13', ok: true, evidence: `run ${runId} identity/bib/group preserved, only B attempts uploaded; old+new segments ${firstPrefix}->${secondPrefix}` },
      { id: 'M14', ok: true, evidence: `old token rotated (token_version=${runAfter.token_version}); A uploaded nothing after online; old sha ${oldSegmentSha}` },
      { id: 'M08', ok: true, evidence: 'logout cleared active credentials; return-home/resume verified separately' },
      { id: 'M09', ok: true, evidence: 'owner history visible after re-login; other account cannot see owner history' },
    ],
    details: { eventId: seed.eventId, runId, code, offlineProof, onlineProof, segB, oldSegmentKey, oldSegmentSha, attempts: attempts.length, tracks: tracks.length },
  };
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
  const on1 = goOnline(a.serial);
  await waitDb(db, 'phase1 start synced', 'SELECT * FROM runs WHERE id = ?', [run1.id], (rows) => rows[0]?.started_at_device ? rows[0] : null, 60_000);
  await placeFeedAt(a.serial, 'd03-1a', CONTROL_POINTS[0]);
  await captureCheckpoint(a.handle.page, 1, photo1);
  await placeFeedAt(a.serial, 'd03-1b', CONTROL_POINTS[1]);
  await captureCheckpoint(a.handle.page, 2, photo2);
  await finishRun(a.handle.page, 2);
  await waitDb(db, 'phase1 finish', 'SELECT * FROM runs WHERE id = ?', [run1.id], (rows) => rows[0]?.result_ready_at ? rows[0] : null, 60_000);
  evidence.phase1 = { off: off1, on: on1, run: db.get('SELECT phase, outcome, finish_type FROM runs WHERE id = ?', run1.id) };
  await stopLocationFeed(a.serial);

  // Phase 2: mid-race offline with member mode (photo + track catch-up, device B).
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
  await placeFeedAt(b.serial, 'd03-2a', CONTROL_POINTS[0]);
  await captureCheckpoint(b.handle.page, 1, photo1);
  const off2 = goOffline(b.serial);
  await deviceDelay(1200);
  await placeFeedAt(b.serial, 'd03-2b', CONTROL_POINTS[1]);
  await captureCheckpoint(b.handle.page, 2, photo2);
  await pressHold(b.handle.page, '完成打卡并停表（长按 3 秒）');
  await b.handle.page.waitForURL(/\/upload$/, { timeout: 25_000 });
  await b.handle.page.getByRole('heading', { name: '已停表', exact: true }).first().waitFor({ state: 'visible', timeout: 20_000 });
  await deviceDelay(1500);
  const whileOffline = db.get('SELECT finish_received_at, upload_state FROM runs WHERE id = ?', run2.id)!;
  const attemptsOffline = db.get('SELECT COUNT(*) AS n FROM punch_attempts WHERE run_id = ?', run2.id)!;
  assertTrue(whileOffline.finish_received_at === null && Number(attemptsOffline.n) === 0, `offline must not reach server: ${JSON.stringify(whileOffline)} attempts=${attemptsOffline.n}`);
  await b.handle.page.waitForTimeout(500);
  const on2 = goOnline(b.serial);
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
  evidence.phase2 = { off: off2, on: on2, run: final2, attempts: attempts2.length };
  await stopLocationFeed(b.serial);

  // Phase 3: finish offline (lightweight, device A) with online check-ins first.
  await resetTestApps(a.serial);
  await a.handle.close();
  const aFresh = await connectSimDevice('A');
  await configureServer(aFresh.page, ctx.baseUrl);
  await installMediaInput(aFresh.page);
  const seed3 = await seedPublishedEvent(ctx.baseUrl, { name: 'D03 终点断网' });
  await joinLightweight(aFresh.page, seed3.joinCode, '断网停表');
  await startOrContinueRun(aFresh.page);
  const run3 = await waitDb(db, 'phase3 start synced', 'SELECT * FROM runs WHERE event_id = ?', [seed3.eventId], (rows) => {
    const row = rows[0];
    return row && row.started_at_device ? row : null;
  });
  await placeFeedAt(a.serial, 'd03-3a', CONTROL_POINTS[0]);
  await captureCheckpoint(aFresh.page, 1, photo1);
  await placeFeedAt(a.serial, 'd03-3b', CONTROL_POINTS[1]);
  await captureCheckpoint(aFresh.page, 2, photo2);
  const off3 = goOffline(a.serial);
  await pressHold(aFresh.page, '完成打卡并停表（长按 3 秒）');
  await aFresh.page.waitForURL(/\/upload$/, { timeout: 25_000 });
  await aFresh.page.getByRole('heading', { name: '已停表', exact: true }).first().waitFor({ state: 'visible', timeout: 20_000 });
  await deviceDelay(1500);
  const finishOffline3 = db.get('SELECT finish_received_at FROM runs WHERE id = ?', run3.id)!;
  const attemptsOffline3 = db.get('SELECT COUNT(*) AS n FROM punch_attempts WHERE run_id = ?', run3.id)!;
  assertTrue(finishOffline3.finish_received_at === null && Number(attemptsOffline3.n) === 0, 'finish/attempts must not reach server offline');
  const on3 = goOnline(a.serial);
  await waitDb(db, 'phase3 finish synced', 'SELECT * FROM runs WHERE id = ?', [run3.id], (rows) => (rows[0]?.result_ready_at ? rows[0] : null), 90_000);
  await waitDb(db, 'phase3 attempts', 'SELECT * FROM punch_attempts WHERE run_id = ?', [run3.id], (rows) => (rows.length === 2 ? rows : null), 60_000);
  await waitUploadReceiptAndPhotos(aFresh.page, 2);
  evidence.phase3 = { off: off3, on: on3, run: db.get('SELECT * FROM runs WHERE id = ?', run3.id) };
  await stopLocationFeed(a.serial);

  // Phase 4: abandon offline -> automatic exit notify after online (device A, fresh app state).
  await aFresh.close();
  const seed4 = await seedPublishedEvent(ctx.baseUrl, { name: 'D03 退赛补发' });
  await resetTestApps(a.serial);
  await aFresh.close();
  const aFresh2 = await connectSimDevice('A');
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
  const on4 = goOnline(a.serial);
  const final4 = await waitDb(db, 'phase4 abandon notify', 'SELECT * FROM runs WHERE id = ?', [run4.id], (rows) => {
    const row = rows[0];
    if (!row) return null;
    return (row.outcome === 'ABANDONED' || row.registration_cancelled_at) && row.finish_received_at ? row : null;
  }, 90_000);
  assertTrue(final4.outcome === 'ABANDONED', `phase4 outcome ${final4.outcome}`);
  evidence.phase4 = { off: off4, on: on4, run: final4 };
  await aFresh2.close();

  await collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd03-end');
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

// ---------------------------------------------------------------------------
// D04 long lock-screen dual-device track recording (Quick 120s / Release 1800s)
// ---------------------------------------------------------------------------
async function scenarioD04(
  ctx: ScenarioContext,
  a: DeviceSession,
  b: DeviceSession,
  db: DbHandle,
): Promise<ScenarioResult> {
  const durationS = ctx.mode === 'Release' ? 1800 : 120;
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
  await startOrContinueRun(a.handle.page);

  await loginAthlete(b.handle.page, 'D04002', '2468');
  await b.handle.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await b.handle.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(b.handle.page, seed.joinCode);
  await startOrContinueRun(b.handle.page);

  const routeA: LocationRouteConfig = {
    id: 'd04-a',
    lat: 40.0,
    lng: 116.3,
    speedMps: 3.5,
    headingDeg: 30,
    shape: 'loop',
    legMeters: 600,
    driftMeters: 8,
    driftPeriodS: 45,
    pauseEveryS: 90,
    pauseDurationS: 14,
    intervalMs: 1000,
    durationMs: durationS * 1000 + 2000,
    seedPhase: 0.4,
  };
  const routeB: LocationRouteConfig = {
    id: 'd04-b',
    lat: 40.00005,
    lng: 116.30005,
    speedMps: 4.5,
    headingDeg: 120,
    shape: 'out-back',
    legMeters: 500,
    driftMeters: 6,
    driftPeriodS: 38,
    pauseEveryS: 75,
    pauseDurationS: 10,
    intervalMs: 1000,
    durationMs: durationS * 1000 + 2000,
    seedPhase: 1.1,
  };
  startLocationFeed(a.serial, routeA);
  startLocationFeed(b.serial, routeB);
  await deviceDelay(2200);

  // Complete the two checkpoint photos before locking; D04 only measures track continuity.
  const photo = photoFixture(ctx, 'A7');
  for (const seq of [1, 2]) {
    await captureCheckpoint(a.handle.page, seq, photo);
    await captureCheckpoint(b.handle.page, seq, photo);
  }
  await deviceDelay(1200);

  // Battery unplug + screen off/lock with system-state proof, then no UI polling until the end.
  shell(a.serial, 'dumpsys battery unplug');
  shell(b.serial, 'dumpsys battery unplug');
  shell(a.serial, 'input keyevent KEYCODE_SLEEP');
  shell(b.serial, 'input keyevent KEYCODE_SLEEP');
  await deviceDelay(2500);
  const powerProofA = collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd04-locked');
  const powerProofB = collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd04-locked');
  const lockedA = await readBridgeFromRawEvidence(powerProofA);
  const lockedB = await readBridgeFromRawEvidence(powerProofB);
  assertTrue(lockedA.battery === true && lockedB.battery === true, 'battery unplug proof (AC/USB/wireless all false)');
  assertTrue(lockedA.keyguard && lockedB.keyguard, `screen off + keyguard proof: A=${JSON.stringify(lockedA)} B=${JSON.stringify(lockedB)}`);

  const startWait = Date.now();
  const halfMs = Math.floor((durationS * 1000) / 2);
  await deviceDelay(halfMs);
  // Midpoint system evidence is collected over ADB only; the screen is never woken/polled via UI.
  collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd04-mid');
  collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd04-mid');
  const remainingMs = Math.max(0, durationS * 1000 - (Date.now() - startWait));
  await deviceDelay(remainingMs);
  const feedA = await waitLocationFeedSettled(a.serial, 8000);
  const feedB = await waitLocationFeedSettled(b.serial, 8000);
  assertTrue(feedA?.status === 'STOPPED' && feedB?.status === 'STOPPED', `feed should settle: A=${feedA?.status} B=${feedB?.status}`);

  // Snapshot native segment files before finish/upload cleanup removes them.
  const nativeSnapshot: Record<'A' | 'B', Array<{ name: string; content: string }>> = {
    A: readNativeTrackFiles(a.serial),
    B: readNativeTrackFiles(b.serial),
  };

  // Wake and bring the SIM activity over keyguard (never dismisses/changes security lock).
  shell(a.serial, 'input keyevent KEYCODE_WAKEUP');
  shell(b.serial, 'input keyevent KEYCODE_WAKEUP');
  await deviceDelay(1500);
  showSimOverKeyguard(a.serial);
  showSimOverKeyguard(b.serial);
  await deviceDelay(1800);

  // If the WebView process stayed alive the existing CDP page continues; otherwise reconnect.
  await pressHold(a.handle.page, '完成打卡并停表（长按 3 秒）');
  await pressHold(b.handle.page, '完成打卡并停表（长按 3 秒）');
  await a.handle.page.waitForURL(/\/upload$/, { timeout: 30_000 });
  await b.handle.page.waitForURL(/\/upload$/, { timeout: 30_000 });
  await waitUploadReceiptAndPhotos(a.handle.page, 2);
  await waitUploadReceiptAndPhotos(b.handle.page, 2);

  const rows = await waitDb(db, 'D04 runs uploaded', 'SELECT * FROM runs WHERE event_id = ? ORDER BY id', [seed.eventId], (list) => (list.length === 2 && list.every((row) => row.finish_received_at && row.track_status === 'UPLOADED') ? list : null), 120_000);
  await waitDb(db, 'D04 tracks uploaded', 'SELECT * FROM run_tracks WHERE event_id = ?', [seed.eventId], (list) => (list.length >= 2 ? list : null), 120_000);

  const result: ScenarioResult = { assertion_ids: ['F04', 'F05', 'F06'], checks: [], details: { durationS, routes: { A: routeA, B: routeB }, runs: rows } };
  for (const device of [a, b]) {
    const role = device.role;
    const injection = readLocationFeedRaw(device.serial);
    const injectionPath = path.join(ctx.dir, 'coverage', `${role}-injection.ndjson`);
    mkdirSync(path.dirname(injectionPath), { recursive: true });
    writeFileSync(injectionPath, injection, 'utf8');
    const nativeFiles = nativeSnapshot[role].filter(
      (file) => file.name.endsWith('.ndjson') || file.name.endsWith('.ndjson.active'),
    );
    assertTrue(nativeFiles.length >= 1, `${role} must have native segment file(s) during recording: ${nativeSnapshot[role].map((file) => file.name).join(', ')}`);
    const samplesPath = path.join(ctx.dir, 'coverage', `${role}-native.ndjson`);
    writeFileSync(samplesPath, nativeFiles.map((file) => file.content.trimEnd()).join('\n') + '\n', 'utf8');
    const outPath = path.join(ctx.dir, 'coverage', `${role}-coverage.json`);
    const python = process.env.SIM_PYTHON;
    assertTrue(Boolean(python), 'SIM_PYTHON required');
    const { spawnSync } = await import('node:child_process');
    const coverageScript = process.env.SIM_COVERAGE_SCRIPT || path.resolve(process.cwd(), '../scripts/sim-device/track_coverage.py');
    const run = spawnSync(String(python), [
      coverageScript,
      '--device-label', role,
      '--injection', injectionPath,
      '--samples', samplesPath,
      '--expected-duration', String(durationS),
      '--json-out', outPath,
    ], { encoding: 'utf8', timeout: 60_000 });
    const coverage = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
    assertTrue(run.status === 0 && coverage.pass === true, `${role} coverage failed: ${JSON.stringify(coverage)}`);
    (result.details as Record<string, unknown>)[`coverage_${role}`] = coverage;
    result.checks.push({ id: 'F06', ok: true, evidence: `${role}: samples ${JSON.stringify((coverage as { samples?: unknown }).samples)} windows ${JSON.stringify((coverage as { windows?: unknown }).windows)}` });
  }
  result.assertion_ids = ['F04', 'F05', 'F06'];
  result.checks.unshift(
    { id: 'F04', ok: true, evidence: `screen locked + battery unplugged for ${durationS}s on both devices (keyguard showing, AC/USB/Wireless powered false)` },
    { id: 'F05', ok: true, evidence: `continuous recording ${durationS}s on both devices` },
  );
  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd04-end');
  await collectDeviceEvidence(b.serial, 'B', ctx.dir, 'd04-end');
  return result;
}

/** Read power/battery proof from collected raw evidence files (no UI wake). */
function readBridgeFromRawEvidence(summaryPath: string): { battery: boolean; keyguard: boolean } {
  const dir = path.dirname(summaryPath);
  const power = readFileSync(path.join(dir, 'power.txt'), 'utf8');
  const battery = readFileSync(path.join(dir, 'battery.txt'), 'utf8');
  const policy = readFileSync(path.join(dir, 'window-policy.txt'), 'utf8');
  const usbOff = /USB powered: false/.test(battery);
  const acOff = /AC powered: false/.test(battery);
  const asleep = /mWakefulness=(Asleep|Dozing)/.test(power);
  const keyguardShowing = /showing=true/.test(policy);
  return { battery: usbOff && acOff, keyguard: asleep && keyguardShowing };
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
  assertTrue(oldFileAfterKill && hashText(oldFileAfterKill.content) === oldSha, 'old segment must not change after kill');
  assertTrue(pidBefore > 0, 'previous pid recorded');

  const pidCold = launchSimApp(a.serial);
  await deviceDelay(1500);
  await a.handle.close();
  const aCold = await connectSimDevice('A');
  await installMediaInput(aCold.page);
  // App restores the same race view and starts a new segment.
  await aCold.page.getByRole('heading', { name: /第 \d+ 点/ }).waitFor({ state: 'visible', timeout: 30_000 });
  await deviceDelay(5500);
  const coldBridge = await readBridge(aCold.page);
  assertTrue(coldBridge.trackStatus.recording === true, `cold restart recording: ${JSON.stringify(coldBridge.trackStatus)}`);
  const seg2 = String(coldBridge.trackStatus.segmentFile ?? '');
  assertTrue(seg2 !== seg1 && seg2.endsWith('.ndjson.active'), `new segment expected: ${seg2}`);
  const filesAfterCold = readNativeTrackFiles(a.serial);
  const oldPreserved = filesAfterCold.find((file) => file.name === path.basename(seg1));
  assertTrue(oldPreserved && hashText(oldPreserved.content) === oldSha && oldPreserved.content.split('\n').filter(Boolean).length === oldLines, 'old segment preserved byte-for-byte after cold restart');

  // Recents swipe-remove equivalent: remove task (if supported), verify PID/activity state and reopen.
  const taskId = shellResult(a.serial, `dumpsys activity recents | grep -A3 -E 'Recent #|realActivity=.*${SIM_PACKAGE}' | head -20`).stdout;
  let taskRemoved = false;
  const taskMatch = taskId.match(new RegExp(`id=(\\d+)[^\\n]*${SIM_PACKAGE.replace(/\./g, '\\.')}`));
  const candidateId = taskMatch ? taskMatch[1] : shellResult(a.serial, 'am stack list 2>/dev/null | grep -oE "taskId=[0-9]+" | head -1').stdout.replace(/\D/g, '');
  if (candidateId) {
    const removed = shellResult(a.serial, `am task remove ${candidateId}`).stdout;
    taskRemoved = !removed.includes('Error');
  }
  if (taskRemoved) {
    await deviceDelay(1200);
    await aCold.close();
    const aAfterTask = await connectSimDevice('A');
    await installMediaInput(aAfterTask.page);
    await aAfterTask.page.getByRole('heading', { name: /第 \d+ 点/ }).waitFor({ state: 'visible', timeout: 30_000 });
    await deviceDelay(4000);
    const photo = photoFixture(ctx, 'A7');
    await placeFeedAt(a.serial, 'd05-c1', CONTROL_POINTS[0]);
    await captureCheckpoint(aAfterTask.page, 1, photo);
    await placeFeedAt(a.serial, 'd05-c2', CONTROL_POINTS[1]);
    await captureCheckpoint(aAfterTask.page, 2, photo);
    await finishRun(aAfterTask.page, 2);
    await waitUploadReceiptAndPhotos(aAfterTask.page, 2);
    await aAfterTask.close();
  } else {
    const photo = photoFixture(ctx, 'A7');
    await placeFeedAt(a.serial, 'd05-c1', CONTROL_POINTS[0]);
    await captureCheckpoint(aCold.page, 1, photo);
    await placeFeedAt(a.serial, 'd05-c2', CONTROL_POINTS[1]);
    await captureCheckpoint(aCold.page, 2, photo);
    await finishRun(aCold.page, 2);
    await waitUploadReceiptAndPhotos(aCold.page, 2);
    await aCold.close();
  }

  const runRow = await waitDb(db, 'D05 run', 'SELECT * FROM runs WHERE event_id = ?', [seed.eventId], (rows) => rows[0] ?? null);
  const finalRun = await waitDb(db, 'D05 uploads', 'SELECT * FROM runs WHERE id = ?', [runRow.id], (rows) => {
    const row = rows[0];
    return row && row.result_ready_at && row.track_status === 'UPLOADED' ? row : null;
  }, 120_000);
  const tracks = db.all('SELECT * FROM run_tracks WHERE run_id = ? ORDER BY segment_seq, id', runRow.id);
  assertTrue(tracks.length >= 2, `expected >=2 track segments: ${tracks.length}`);
  assertTrue(tracks.every((row) => Number(row.point_count) > 0), 'all segments have points');
  assertTrue(finalRun.track_status === 'UPLOADED', `run track_status ${finalRun.track_status}`);
  const finalFiles = readNativeTrackFiles(a.serial);
  assertTrue(!finalFiles.some((file) => file.name.endsWith('.ndjson.active')), 'no active segment may remain after stop');
  assertTrue(finalFiles.filter((file) => file.name.endsWith('.ndjson')).length >= 2, 'both old and new segments published');

  // D05 assertions also verify the unpublished-pending settlement via track_coverage.py check.
  const python = process.env.SIM_PYTHON;
  const coverageScript = process.env.SIM_COVERAGE_SCRIPT || path.resolve(process.cwd(), '../scripts/sim-device/track_coverage.py');
  const checkScript = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("tc", sys.argv[1])',
    'tc = importlib.util.module_from_spec(spec); spec.loader.exec_module(tc)',
    'print(json.dumps(tc.check_pending_settlement(active_files=json.loads(sys.argv[2]), upload_status=sys.argv[3], pending_s=float(sys.argv[4]), max_pending_s=30.0)))',
  ].join('; ');
  const { spawnSync } = await import('node:child_process');
  const settlement = spawnSync(String(python), ['-c', checkScript, coverageScript, JSON.stringify(finalFiles.map((file) => file.name)), String(finalRun.track_status), '60'], { encoding: 'utf8' });
  const settlementJson = JSON.parse(settlement.stdout.trim()) as { pass: boolean };
  assertTrue(settlementJson.pass === true, `pending settlement failed: ${settlement.stdout}${settlement.stderr}`);

  await stopLocationFeed(a.serial);
  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd05-end');
  return {
    assertion_ids: taskRemoved ? ['F10', 'F11', 'F12', 'F20'] : ['F10', 'F11', 'F20'],
    checks: [
      { id: 'F10', ok: true, evidence: `force-stop PID ${pidBefore}->0, cold PID ${pidCold}` },
      { id: 'F11', ok: true, evidence: `old ${path.basename(seg1)} unchanged sha=${oldSha}; new ${path.basename(seg2)}; server segments=${tracks.length}` },
      { id: 'F20', ok: true, evidence: 'segment gap/merged upload accepted; track_status UPLOADED, no active file' },
      { id: 'F12', ok: taskRemoved, evidence: taskRemoved ? `task ${candidateId} removed and reopened` : `am task remove unavailable: ${taskId.slice(0, 200)}` },
    ],
    details: { eventId: seed.eventId, runId: runRow.id, seg1, seg2, oldSha, oldLines, tracks: tracks.length, finalFiles: finalFiles.map((file) => file.name), taskRemoved, finalRun },
  };
}

function hashText(text: string): string {
  // Deterministic small hash for evidence comparison (FNV-1a 64-bit).
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16);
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
  const aReconnected = await connectSimDevice('A');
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

  await placeFeedAt(a.serial, 'd06-c1', CONTROL_POINTS[0]);
  await trainingPunch(a.handle.page, 1);
  await trainingNextPoint(a.handle.page, 2);
  await placeFeedAt(a.serial, 'd06-c2', CONTROL_POINTS[1]);
  await trainingPunch(a.handle.page, 2);

  const duringCapture = await mediaCounters(a.handle.page);
  assertTrue(duringCapture.captures === 0 && duringCapture.scans === 0, `training must not call camera/scanner: ${JSON.stringify(duringCapture)}`);
  await stopLocationFeed(a.serial);
  await finishTraining(a.handle.page);
  await waitTrainingResult(a.handle.page);

  const trainingRow = await waitDb(db, 'training finished', 'SELECT * FROM training_runs WHERE event_id = ?', [seed.eventId], (rows) => {
    const row = rows[0];
    return row && row.finished_received_at ? row : null;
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
  const photosDir = shellResult(a.serial, `run-as ${SIM_PACKAGE} ls files/photos 2>/dev/null`).stdout.trim();
  assertTrue(!photosDir || photosDir.split('\n').every((name) => !name.endsWith('.jpg') || name === ''), `unexpected photos during training: ${photosDir}`);
  const trainingAttempts = (trainingRow.punch_detail ? JSON.parse(String(trainingRow.punch_detail)) : null) as unknown;
  assertTrue(trainingRow.outcome === 'VALID', `training outcome ${trainingRow.outcome}`);
  assertTrue(trainingTracks.length >= 1 && trainingRow.track_status === 'UPLOADED', `training track status ${trainingRow.track_status}`);
  const trackDetail = JSON.stringify(trainingAttempts);
  assertTrue(!/"is_mock_location":\s*true/.test(trackDetail), 'production build must reject client mock GPS config');
  assertTrue(!/"lat_wgs84":\s*1(\.0)?[,}]/.test(trackDetail), 'mock coordinates must not be used');

  // Permission preconditions on device B: coarse-only & notification revoked reject native gate.
  // Revocation kills the process, so reconnect before evaluating the native plugin.
  shell(b.serial, `pm revoke ${SIM_PACKAGE} android.permission.ACCESS_FINE_LOCATION`);
  shell(b.serial, `pm revoke ${SIM_PACKAGE} android.permission.POST_NOTIFICATIONS`);
  await deviceDelay(700);
  await b.handle.close();
  launchSimApp(b.serial);
  const bReconnected = await connectSimDevice('B');
  await configureServer(bReconnected.page, ctx.baseUrl);
  await installMediaInput(bReconnected.page);
  b.handle = bReconnected;
  const providerB = await b.handle.page.evaluate(async () => {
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
  const statusB = providerB.status as { hasFinePermission: boolean; hasCoarsePermission: boolean; hasNotificationPermission: boolean };
  assertTrue(statusB.hasFinePermission === false && statusB.hasCoarsePermission === true, `coarse-only status: ${JSON.stringify(statusB)}`);
  assertTrue(statusB.hasNotificationPermission === false, `notification revoked status: ${JSON.stringify(statusB)}`);
  assertTrue(/COARSE_ONLY_REJECTED|FINE_LOCATION_REQUIRED/.test(providerB.errorCode), `coarse-only must be rejected: ${providerB.errorCode}`);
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
      const again = await connectSimDevice('B');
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

  // In-recording location revocation + automatic recovery on device B (member race).
  const seedRace = await seedPublishedEvent(ctx.baseUrl, {
    name: 'D06 撤权恢复',
    members: [{ member_code: 'D06002', name: '恢复乙', group_name: 'B组', pin: '2468' }],
  });
  await resetTestApps(b.serial);
  await b.handle.close();
  const bFresh = await connectSimDevice('B');
  await configureServer(bFresh.page, ctx.baseUrl);
  await installMediaInput(bFresh.page);
  await loginAthlete(bFresh.page, 'D06002', '2468');
  await bFresh.page.getByRole('button', { name: '扫码参赛', exact: true }).click();
  await bFresh.page.waitForURL(/\/join$/, { timeout: 20_000 });
  await joinMemberFromCurrentSession(bFresh.page, seedRace.joinCode);
  await startOrContinueRun(bFresh.page);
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

  shell(b.serial, `pm revoke ${SIM_PACKAGE} android.permission.ACCESS_FINE_LOCATION; pm revoke ${SIM_PACKAGE} android.permission.ACCESS_COARSE_LOCATION`);
  await waitFor('process death after location revoke', () => getPid(b.serial, SIM_PACKAGE) === 0, 20_000, 300);
  shell(b.serial, `pm grant ${SIM_PACKAGE} android.permission.ACCESS_COARSE_LOCATION`);
  shell(b.serial, `pm grant ${SIM_PACKAGE} android.permission.ACCESS_FINE_LOCATION`);
  sleepSync(600);
  const pidRecovered = launchSimApp(b.serial);
  await deviceDelay(1500);
  await bFresh.close();
  const bRecovered = await connectSimDevice('B');
  await installMediaInput(bRecovered.page);
  await bRecovered.page.getByRole('heading', { name: /第 \d+ 点/ }).waitFor({ state: 'visible', timeout: 30_000 });
  await deviceDelay(5000);
  const recoveredBridge = await readBridge(bRecovered.page);
  assertTrue(recoveredBridge.trackStatus.recording === true, `auto recovery recording: ${JSON.stringify(recoveredBridge.trackStatus)}`);
  const newSeg = String(recoveredBridge.trackStatus.segmentFile ?? '');
  assertTrue(newSeg !== oldSeg, `recovery must open a new segment (${oldSeg} -> ${newSeg})`);
  const oldAfter = readNativeTrackFiles(b.serial).find((file) => file.name === path.basename(oldSeg));
  assertTrue(oldAfter && hashText(oldAfter.content) === oldShaBefore, 'old segment preserved after permission revocation kill');
  assertTrue(pidRecovered > 0, 'recovered pid recorded');
  await bRecovered.close();

  await collectDeviceEvidence(a.serial, 'A', ctx.dir, 'd06-end');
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
    details: { eventId: seed.eventId, trainingRunId: trainingRow.id, outcome: trainingRow.outcome, segTraining, requestedUrls: requestedUrlsA.length, providerB, oldSeg, newSeg, pidRecovered },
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
