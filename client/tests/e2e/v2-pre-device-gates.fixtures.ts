/**
 * G31 / P7 Web core-interaction E2E fixtures.
 *
 * Seeds one isolated IMAGE-mode event through the public HTTP API (no AMap key,
 * no direct database access) so the V2 pages can be exercised end to end:
 * CSV-imported members + lightweight runners, mixed-mode history with tracks,
 * and an offline base picture for the coach analysis overlay.
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { APIRequestContext, Page } from '@playwright/test';

export const API = '/api/v1';
export const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD?.trim() || 'e2e-admin-password';
export const EVENT_PIN = '2468';
export const EVENT_NAME = 'G31 校园混排定向验收';

export const SEED_MEMBERS = [
  { member_code: 'G31001', name: '张明', group_name: 'A组', pin: '2468' },
  { member_code: 'G31002', name: '李华', group_name: 'B组', pin: '2468' },
];

export const LIGHTWEIGHT_NAMES = ['王强', '赵敏'];

export interface RoutePoint {
  client_point_id: string;
  seq: number;
  lng_wgs84: number;
  lat_wgs84: number;
  accuracy_m: number;
  captured_at_device: number;
  note: string;
}

export interface SeedRun {
  runId: number;
  token: string;
  bib: string;
  mode: 'MEMBER' | 'LIGHTWEIGHT';
  name: string;
  athleteId?: number;
  trackSegmentKey?: string;
}

export interface SeedResult {
  eventId: number;
  joinCode: string;
  eventName: string;
  adminToken: string;
  eventAdminToken: string;
  members: Array<{ id: number; member_code: string; name: string; group_name: string; token: string }>;
  runs: SeedRun[];
  routePoints: RoutePoint[];
}

const IMAGE_WIDTH = 960;
const IMAGE_HEIGHT = 640;
const IMAGE_SCALE = 1.2; // pixels per metre on the synthetic base map
const IMAGE_ORIGIN_PX = { x: 150, y: 480 };
const IMAGE_ORIGIN_WGS = { lng: 116.3, lat: 40.0 };

function wgsToPixel(lng: number, lat: number): { x: number; y: number } {
  const eastM = (lng - IMAGE_ORIGIN_WGS.lng) * 111_320 * Math.cos((IMAGE_ORIGIN_WGS.lat * Math.PI) / 180);
  const northM = (lat - IMAGE_ORIGIN_WGS.lat) * 110_540;
  return {
    x: IMAGE_ORIGIN_PX.x + eastM * IMAGE_SCALE,
    y: IMAGE_ORIGIN_PX.y - northM * IMAGE_SCALE,
  };
}

export const ROUTE = {
  start: { lng: 116.3, lat: 40.0 },
  controls: [
    { lng: 116.3022, lat: 40.0018, code: 'A7' },
    { lng: 116.3045, lat: 40.0005, code: 'T4' },
  ],
  finish: { lng: 116.3065, lat: 40.002 },
};

export function buildRoutePoints(baseNow: number): RoutePoint[] {
  return [
    { client_point_id: 'pt-start', seq: 0, ...ROUTE.start, note: '起点' },
    { client_point_id: 'pt-c1', seq: 1, ...ROUTE.controls[0], note: '控制点 A7' },
    { client_point_id: 'pt-c2', seq: 2, ...ROUTE.controls[1], note: '控制点 T4' },
    { client_point_id: 'pt-finish', seq: 3, ...ROUTE.finish, note: '终点' },
  ].map((point) => ({
    client_point_id: point.client_point_id,
    seq: point.seq,
    lng_wgs84: point.lng,
    lat_wgs84: point.lat,
    accuracy_m: 5,
    captured_at_device: baseNow,
    note: point.note,
  }));
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

/** Deterministic decorative campus-like picture (no external assets). */
export function makeBaseMapPng(): Buffer {
  const width = IMAGE_WIDTH;
  const height = IMAGE_HEIGHT;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  const setPixel = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = y * (width * 4 + 1) + 1 + x * 4;
    raw[offset] = r;
    raw[offset + 1] = g;
    raw[offset + 2] = b;
    raw[offset + 3] = 255;
  };
  const fillRect = (x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) => {
    for (let y = y0; y < y0 + h; y += 1) {
      for (let x = x0; x < x0 + w; x += 1) setPixel(x, y, r, g, b);
    }
  };
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    for (let x = 0; x < width; x += 1) {
      const checker = (Math.floor(x / 60) + Math.floor(y / 60)) % 2 === 0;
      setPixel(x, y, checker ? 247 : 242, checker ? 244 : 239, checker ? 233 : 222);
    }
  }
  // park blocks, water and paths for a readable tactical map backdrop
  fillRect(60, 60, 250, 160, 196, 226, 190);
  fillRect(360, 90, 220, 130, 204, 231, 199);
  fillRect(640, 70, 240, 150, 198, 228, 193);
  fillRect(110, 340, 260, 190, 201, 229, 197);
  fillRect(450, 350, 180, 140, 214, 233, 222);
  fillRect(700, 330, 190, 200, 200, 228, 195);
  fillRect(330, 295, 320, 32, 190, 214, 238);
  fillRect(620, 250, 34, 250, 188, 212, 236);
  for (let x = 40; x < width - 40; x += 3) {
    fillRect(x, 520, 3, 3, 176, 150, 120);
    fillRect(x, 530, 3, 3, 176, 150, 120);
  }
  for (let y = 40; y < height - 40; y += 3) {
    fillRect(440, y, 3, 3, 176, 150, 120);
  }
  for (let x = 0; x < width; x += 1) {
    fillRect(x, 0, 1, 3, 80, 80, 80);
    fillRect(x, height - 3, 1, 3, 80, 80, 80);
  }
  for (let y = 0; y < height; y += 1) {
    fillRect(0, y, 3, 1, 80, 80, 80);
    fillRect(width - 3, y, 3, 1, 80, 80, 80);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function assertOk(response: { status(): number; text(): Promise<string> }, label: string): Promise<void> {
  if (response.status() < 200 || response.status() >= 300) {
    return response.text().then((text) => {
      throw new Error(`${label} failed (${response.status()}): ${text}`);
    });
  }
  return Promise.resolve();
}

function interpolateRoutePoints(waypoints: Array<{ lng: number; lat: number }>, count: number, baseNow: number, seed: number) {
  const points: Array<{
    lng_wgs84: number;
    lat_wgs84: number;
    accuracy_m: number;
    elapsed_ms: number;
    captured_at_device: number;
  }> = [];
  for (let index = 0; index < count; index += 1) {
    const t = index / (count - 1);
    const scaled = t * (waypoints.length - 1);
    const segment = Math.min(waypoints.length - 2, Math.floor(scaled));
    const local = scaled - segment;
    const from = waypoints[segment];
    const to = waypoints[segment + 1];
    const wobble = Math.sin(t * Math.PI * 4 + seed) * 0.00012;
    const elapsedMs = 1_000 + Math.round(t * 180_000);
    points.push({
      lng_wgs84: from.lng + (to.lng - from.lng) * local + wobble,
      lat_wgs84: from.lat + (to.lat - from.lat) * local + wobble * 0.5,
      accuracy_m: 4.5,
      elapsed_ms: elapsedMs,
      captured_at_device: baseNow + elapsedMs,
    });
  }
  return points;
}

export function buildTrackBody(segmentKey: string, baseNow: number, seed: number) {
  const waypoints = [ROUTE.start, ROUTE.controls[0], ROUTE.controls[1], ROUTE.finish];
  const points = interpolateRoutePoints(waypoints, 120, baseNow, seed);
  const ndjson = `${points.map((point) => JSON.stringify(point)).join('\n')}\n`;
  return {
    segment_key: segmentKey,
    start_boot_id: 'boot-1',
    start_elapsed_ms: 1_000,
    points_gzip_base64: zlib.gzipSync(Buffer.from(ndjson, 'utf8')).toString('base64'),
  };
}

function photoBytes(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(`g31-photo-${tag}`, 'utf8'),
    Buffer.from([0xff, 0xd9]),
  ]);
}

async function adminLogin(request: APIRequestContext): Promise<string> {
  const response = await request.post(`${API}/admin/login`, { data: { password: ADMIN_PASSWORD } });
  await assertOk(response, 'admin login');
  return (await response.json()).token as string;
}

async function pollResultValid(
  request: APIRequestContext,
  runId: number,
  token: string,
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const response = await request.get(`${API}/runs/${runId}/result`, { headers: bearer(token) });
    await assertOk(response, `poll result ${runId}`);
    last = (await response.json()) as Record<string, unknown>;
    if (last.result_ready_at != null) {
      if (last.outcome !== 'VALID') {
        throw new Error(`run ${runId} outcome ${String(last.outcome)}: ${JSON.stringify(last)}`);
      }
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`run ${runId} result did not settle: ${JSON.stringify(last)}`);
}

export async function seedV2Scenario(request: APIRequestContext): Promise<SeedResult> {
  const adminToken = await adminLogin(request);
  const adminHeaders = bearer(adminToken);

  const created = await request.post(`${API}/admin/events`, {
    headers: adminHeaders,
    data: { name: EVENT_NAME, admin_pin: EVENT_PIN, max_runners: 10, gps_radius_m: 25, map_mode: 'IMAGE' },
  });
  await assertOk(created, 'create event');
  const eventId = (await created.json()).id as number;

  const baseImage = await request.post(`${API}/admin/events/${eventId}/base-image`, {
    headers: adminHeaders,
    multipart: {
      file: { name: 'campus-map.png', mimeType: 'image/png', buffer: makeBaseMapPng() },
      render_mode: 'BASE_MAP',
    },
  });
  await assertOk(baseImage, 'upload base image');

  const session = await request.post(`${API}/events/${eventId}/admin-session`, {
    data: { pin: EVENT_PIN },
  });
  await assertOk(session, 'event admin session');
  const eventAdminToken = (await session.json()).admin_token as string;
  const eventAdminHeaders = bearer(eventAdminToken);

  const baseNow = Date.now() - 300_000;
  const routePoints = buildRoutePoints(baseNow);
  const survey = await request.post(`${API}/events/${eventId}/survey-collections`, {
    headers: eventAdminHeaders,
    data: {
      batch_id: `g31-batch-${Date.now()}`,
      name: 'G31 校园控制点实测',
      points: routePoints.map((point) => ({
        client_point_id: point.client_point_id,
        seq: point.seq,
        lng_wgs84: point.lng_wgs84,
        lat_wgs84: point.lat_wgs84,
        accuracy_m: point.accuracy_m,
        captured_at_device: point.captured_at_device,
        note: point.note,
      })),
    },
  });
  await assertOk(survey, 'upload survey collection');
  const collectionId = (await survey.json()).collection_id as number;

  const collection = await request.get(`${API}/events/${eventId}/survey-collections/${collectionId}`, {
    headers: eventAdminHeaders,
  });
  await assertOk(collection, 'get survey collection');
  const surveyPoints = (await collection.json()).points as Array<{ id: number; client_point_id: string }>;
  const surveyIdByClientId = new Map(surveyPoints.map((point) => [point.client_point_id, point.id]));

  const pixelCenter = (lng: number, lat: number) => {
    const pixel = wgsToPixel(lng, lat);
    return {
      x: Number((pixel.x / IMAGE_WIDTH).toFixed(6)),
      y: Number((pixel.y / IMAGE_HEIGHT).toFixed(6)),
    };
  };
  const course = await request.put(`${API}/admin/events/${eventId}/course/image-points`, {
    headers: adminHeaders,
    data: {
      points: [
        { kind: 'START', ...pixelCenter(ROUTE.start.lng, ROUTE.start.lat), survey_point_id: surveyIdByClientId.get('pt-start') },
        {
          kind: 'CONTROL',
          ...pixelCenter(ROUTE.controls[0].lng, ROUTE.controls[0].lat),
          code: ROUTE.controls[0].code,
          survey_point_id: surveyIdByClientId.get('pt-c1'),
        },
        {
          kind: 'CONTROL',
          ...pixelCenter(ROUTE.controls[1].lng, ROUTE.controls[1].lat),
          code: ROUTE.controls[1].code,
          survey_point_id: surveyIdByClientId.get('pt-c2'),
        },
        { kind: 'FINISH', ...pixelCenter(ROUTE.finish.lng, ROUTE.finish.lat), survey_point_id: surveyIdByClientId.get('pt-finish') },
      ],
    },
  });
  await assertOk(course, 'save image course');

  const render = await request.post(`${API}/admin/events/${eventId}/render`, { headers: adminHeaders });
  await assertOk(render, 'render IMAGE event');
  const publish = await request.post(`${API}/admin/events/${eventId}/publish`, { headers: adminHeaders });
  await assertOk(publish, 'publish event');
  const joinCode = (await publish.json()).join_code as string;

  // Seed two members through the real CSV import endpoint.
  const csv = [
    'member_code,name,group_name,pin',
    ...SEED_MEMBERS.map((member) => `${member.member_code},${member.name},${member.group_name},${member.pin}`),
  ].join('\n');
  const imported = await request.post(`${API}/admin/athletes/import`, {
    headers: adminHeaders,
    multipart: {
      file: { name: 'seed-athletes.csv', mimeType: 'text/csv', buffer: Buffer.from(`${csv}\n`, 'utf8') },
    },
  });
  await assertOk(imported, 'import seed athletes');

  const members = [];
  for (const member of SEED_MEMBERS) {
    const login = await request.post(`${API}/athlete/login`, {
      data: { member_code: member.member_code, pin: member.pin },
    });
    await assertOk(login, `athlete login ${member.member_code}`);
    const body = await login.json();
    members.push({
      id: body.athlete.id as number,
      member_code: body.athlete.member_code as string,
      name: body.athlete.name as string,
      group_name: body.athlete.group_name as string,
      token: body.token as string,
    });
  }

  const runners: Array<{ mode: 'MEMBER' | 'LIGHTWEIGHT'; name: string; athlete?: (typeof members)[number]; deviceId: string }> = [
    { mode: 'MEMBER', name: members[0].name, athlete: members[0], deviceId: 'g31-member-01' },
    { mode: 'MEMBER', name: members[1].name, athlete: members[1], deviceId: 'g31-member-02' },
    { mode: 'LIGHTWEIGHT', name: LIGHTWEIGHT_NAMES[0], deviceId: 'g31-light-01' },
    { mode: 'LIGHTWEIGHT', name: LIGHTWEIGHT_NAMES[1], deviceId: 'g31-light-02' },
  ];

  const runs: SeedRun[] = [];
  for (const [index, runner] of runners.entries()) {
    const headers = runner.athlete ? bearer(runner.athlete.token) : {};
    const joined = await request.post(`${API}/events/${eventId}/runs`, {
      headers,
      data: {
        player_name: runner.name,
        device_id: runner.deviceId,
        join_request_id: `g31-join-${index + 1}-${baseNow}`,
      },
    });
    await assertOk(joined, `join run ${runner.name}`);
    const joinBody = await joined.json();
    const runId = joinBody.run_id as number;
    const token = joinBody.run_token as string;
    const segmentKey = `${runner.deviceId}:boot-1:0`;

    const start = await request.post(`${API}/runs/${runId}/start`, {
      headers: bearer(token),
      data: { started_at_device: baseNow, started_boot_id: 'boot-1', started_elapsed_ms: 1_000 },
    });
    await assertOk(start, `start run ${runner.name}`);

    const attemptIds = [`g31-${index + 1}-1`, `g31-${index + 1}-2`];
    const finishData: Record<string, unknown> = {
      type: 'FINISHED',
      started_at_device: baseNow,
      started_boot_id: 'boot-1',
      started_elapsed_ms: 1_000,
      finished_at_device: baseNow + 180_000,
      finished_boot_id: 'boot-1',
      finished_elapsed_ms: 181_000,
      expected_attempt_ids: attemptIds,
    };
    if (runner.mode === 'MEMBER') finishData.expected_segment_keys = [segmentKey];
    const finish = await request.post(`${API}/runs/${runId}/finish-intent`, {
      headers: bearer(token),
      data: finishData,
    });
    await assertOk(finish, `finish-intent ${runner.name}`);

    for (let seq = 1; seq <= 2; seq += 1) {
      const control = ROUTE.controls[seq - 1];
      const attemptId = attemptIds[seq - 1];
      const capturedElapsed = 60_000 * seq;
      const upload = await request.put(`${API}/runs/${runId}/attempts/${attemptId}`, {
        headers: bearer(token),
        multipart: {
          seq: String(seq),
          attempt_seq: String(seq),
          captured_at_device: String(baseNow + capturedElapsed),
          captured_boot_id: 'boot-1',
          captured_elapsed_ms: String(capturedElapsed),
          lng: String(control.lng),
          lat: String(control.lat),
          accuracy: '5.0',
          gps_fix_age_ms: '100',
          gps_provider: 'gps',
          photo: { name: 'attempt.jpg', mimeType: 'image/jpeg', buffer: photoBytes(`${index}-${seq}`) },
        },
      });
      await assertOk(upload, `upload attempt ${runner.name} ${seq}`);
    }

    if (runner.mode === 'MEMBER') {
      const track = await request.put(`${API}/runs/${runId}/track`, {
        headers: bearer(token),
        data: buildTrackBody(segmentKey, baseNow, index),
      });
      await assertOk(track, `upload track ${runner.name}`);
    }

    runs.push({
      runId,
      token,
      bib: joinBody.bib as string,
      mode: runner.mode,
      name: runner.name,
      athleteId: runner.athlete?.id,
      trackSegmentKey: runner.mode === 'MEMBER' ? segmentKey : undefined,
    });
  }

  for (const run of runs) await pollResultValid(request, run.runId, run.token);

  const previewResponse = await request.get(`${API}/events/${eventId}/end-preview`, {
    headers: eventAdminHeaders,
  });
  await assertOk(previewResponse, 'end preview');
  const preview = await previewResponse.json();
  const endPayload: Record<string, unknown> = {
    expected_state_version: preview.state_version,
    mode: preview.can_normal_end ? 'NORMAL' : 'FORCE',
    confirm_dnf_run_ids: (preview.not_finished ?? []).map((row: { run_id: number }) => row.run_id),
    confirm_incomplete_upload_run_ids: (preview.incomplete_upload ?? []).map((row: { run_id: number }) => row.run_id),
    confirm_keep_appealed_run_ids: (preview.pending_appeals ?? []).map((row: { run_id: number }) => row.run_id),
    confirm_in_review_window_run_ids: (preview.in_review_window ?? []).map((row: { run_id: number }) => row.run_id),
    reject_pending_clock_reviews: (preview.pending_clock_reviews ?? []).length > 0,
  };
  const ended = await request.post(`${API}/events/${eventId}/end`, {
    headers: eventAdminHeaders,
    data: endPayload,
  });
  await assertOk(ended, 'end event');

  return {
    eventId,
    joinCode,
    eventName: EVENT_NAME,
    adminToken,
    eventAdminToken,
    members,
    runs,
    routePoints,
  };
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableSortJson(item));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.keys(record)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = stableSortJson(record[key]);
        return acc;
      }, {});
  }
  return value;
}

/** Seeds one valid post-event training run with punches + track (for history/compare). */
export async function seedTrainingRun(
  request: APIRequestContext,
  seed: SeedResult,
  memberIndex: number,
  durationSec: number,
  clientTrainingId: string,
): Promise<number> {
  const member = seed.members[memberIndex];
  const prepared = await request.post(`${API}/athlete/training-runs/prepare`, {
    headers: bearer(member.token),
    data: { event_id: seed.eventId, client_training_id: clientTrainingId },
  });
  await assertOk(prepared, `prepare training ${clientTrainingId}`);
  const prep = await prepared.json();
  const trainingRunId = prep.training_run_id as number;
  const uploadHeaders = bearer(prep.training_upload_token as string);
  const baseNow = Date.now() - 180_000;
  const segmentKey = `${clientTrainingId}:boot-1:0`;
  const totalMs = durationSec * 1000;
  const punches = ROUTE.controls.map((control, index) => {
    const seq = index + 1;
    const capturedElapsed = 1_000 + Math.round(((seq / (ROUTE.controls.length + 1)) * totalMs));
    return {
      seq,
      attempt_seq: seq,
      captured_at_device: baseNow + capturedElapsed,
      captured_boot_id: 'boot-1',
      captured_elapsed_ms: capturedElapsed,
      lng_wgs84: control.lng,
      lat_wgs84: control.lat,
      accuracy_m: 5.0,
      is_mock_location: false,
    };
  });
  const finishBody: Record<string, unknown> = {
    started_at_device: baseNow,
    started_boot_id: 'boot-1',
    started_elapsed_ms: 1_000,
    finished_at_device: baseNow + totalMs,
    finished_boot_id: 'boot-1',
    finished_elapsed_ms: 1_000 + totalMs,
    expected_segment_keys: [segmentKey],
    punches,
  };
  const canonical = JSON.stringify(stableSortJson(finishBody));
  finishBody.payload_sha256 = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  const finished = await request.post(`${API}/athlete/training-runs/${trainingRunId}/finish`, {
    headers: uploadHeaders,
    data: finishBody,
  });
  await assertOk(finished, `finish training ${clientTrainingId}`);
  const trackBody = buildTrackBody(segmentKey, baseNow, memberIndex + 20);
  const uploaded = await request.put(`${API}/athlete/training-runs/${trainingRunId}/track`, {
    headers: uploadHeaders,
    data: trackBody,
  });
  await assertOk(uploaded, `upload training track ${clientTrainingId}`);
  return trainingRunId;
}

export async function loginAdminViaUi(page: Page): Promise<void> {
  await page.goto('/login');
  await page.locator('#admin-password').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: /^(登录|正在登录…)$/ }).click();
  await page.waitForURL('**/events', { timeout: 30_000 });
}
