/**
 * Independent observations for SIM-DEVICE: public HTTP API setup, read-only
 * SQLite evidence, native bridge readouts and device evidence collection.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import type { Page } from '@playwright/test';
import { deviceDelay, shellResult, sleepSync } from './cdp.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => {
    prepare: (sql: string) => { all: (...params: unknown[]) => Record<string, unknown>[]; get: (...params: unknown[]) => Record<string, unknown> | undefined; run: (...params: unknown[]) => unknown };
    close: () => void;
  };
};

export const API = '/api/v1';
export const ADMIN_PASSWORD = process.env.SIM_ADMIN_PASSWORD?.trim() || 'sim-device-admin-password';
export const EVENT_PIN = '2468';

export const ROUTE = {
  start: { lng: 116.3, lat: 40.0 },
  controls: [
    { lng: 116.3022, lat: 40.0018, code: 'A7' },
    { lng: 116.3045, lat: 40.0005, code: 'T4' },
  ],
  finish: { lng: 116.3065, lat: 40.002 },
};

export interface EventSeed {
  baseUrl: string;
  eventId: number;
  joinCode: string;
  eventName: string;
  adminToken: string;
  eventAdminToken: string;
  controlCodes: string[];
  members: Array<{ id: number; memberCode: string; name: string; groupName: string; token: string }>;
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  token?: string;
  raw?: boolean;
}

export async function api(baseUrl: string, urlPath: string, options: ApiOptions = {}): Promise<unknown> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    body,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`API ${options.method ?? 'GET'} ${urlPath} failed (${response.status}): ${text}`);
  }
  if (options.raw) return response;
  const text = await response.text();
  return text ? (JSON.parse(text) as unknown) : null;
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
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

/** Deterministic synthetic base map PNG (no external assets). */
export function makeBaseMapPng(): Buffer {
  const width = 960;
  const height = 640;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    for (let x = 0; x < width; x += 1) {
      const checker = (Math.floor(x / 60) + Math.floor(y / 60)) % 2 === 0;
      const offset = y * (width * 4 + 1) + 1 + x * 4;
      raw[offset] = checker ? 247 : 242;
      raw[offset + 1] = checker ? 244 : 239;
      raw[offset + 2] = checker ? 233 : 222;
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pixelCenter(lng: number, lat: number): { x: number; y: number } {
  const eastM = (lng - 116.3) * 111_320 * Math.cos((40.0 * Math.PI) / 180);
  const northM = (lat - 40.0) * 110_540;
  return {
    x: Number(((150 + eastM * 1.2) / 960).toFixed(6)),
    y: Number(((480 - northM * 1.2) / 640).toFixed(6)),
  };
}

export async function adminLogin(baseUrl: string, password = ADMIN_PASSWORD): Promise<string> {
  const response = (await api(baseUrl, `${API}/admin/login`, { body: { password } })) as { token: string };
  return response.token;
}

export interface EventOptions {
  name: string;
  adminPassword?: string;
  pin?: string;
  members?: Array<{ member_code: string; name: string; group_name: string; pin: string }>;
  maxRunners?: number;
  controlCodes?: string[];
}

export async function seedPublishedEvent(baseUrl: string, options: EventOptions): Promise<EventSeed> {
  const adminToken = await adminLogin(baseUrl, options.adminPassword ?? ADMIN_PASSWORD);
  const pin = options.pin ?? EVENT_PIN;
  const created = (await api(baseUrl, `${API}/admin/events`, {
    method: 'POST',
    token: adminToken,
    body: { name: options.name, admin_pin: pin, max_runners: options.maxRunners ?? 12, gps_radius_m: 25, map_mode: 'IMAGE' },
  })) as { id: number };
  const eventId = created.id;
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(makeBaseMapPng())], { type: 'image/png' }), 'map.png');
  form.append('render_mode', 'BASE_MAP');
  const upload = await fetch(`${baseUrl}${API}/admin/events/${eventId}/base-image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  if (!upload.ok) throw new Error(`base image upload failed: ${await upload.text()}`);
  const session = (await api(baseUrl, `${API}/events/${eventId}/admin-session`, {
    method: 'POST',
    body: { pin },
  })) as { admin_token: string };
  const eventAdminToken = session.admin_token;
  const codes = options.controlCodes ?? ROUTE.controls.map((item) => item.code);
  const points = [
    { client_point_id: 'pt-start', seq: 0, lng_wgs84: ROUTE.start.lng, lat_wgs84: ROUTE.start.lat, accuracy_m: 5, captured_at_device: Date.now() - 300_000, note: '起点' },
    { client_point_id: 'pt-c1', seq: 1, lng_wgs84: ROUTE.controls[0].lng, lat_wgs84: ROUTE.controls[0].lat, accuracy_m: 5, captured_at_device: Date.now() - 300_000, note: '控制点 1' },
    { client_point_id: 'pt-c2', seq: 2, lng_wgs84: ROUTE.controls[1].lng, lat_wgs84: ROUTE.controls[1].lat, accuracy_m: 5, captured_at_device: Date.now() - 300_000, note: '控制点 2' },
    { client_point_id: 'pt-finish', seq: 3, lng_wgs84: ROUTE.finish.lng, lat_wgs84: ROUTE.finish.lat, accuracy_m: 5, captured_at_device: Date.now() - 300_000, note: '终点' },
  ];
  const survey = (await api(baseUrl, `${API}/events/${eventId}/survey-collections`, {
    method: 'POST',
    token: eventAdminToken,
    body: { batch_id: `sim-device-${Date.now()}`, name: 'SIM 控制点', points },
  })) as { collection_id: number };
  const collection = (await api(
    baseUrl,
    `${API}/events/${eventId}/survey-collections/${survey.collection_id}`,
    { token: eventAdminToken },
  )) as { points: Array<{ id: number; client_point_id: string }> };
  const surveyIds = new Map(collection.points.map((item) => [item.client_point_id, item.id]));
  await api(baseUrl, `${API}/admin/events/${eventId}/course/image-points`, {
    method: 'PUT',
    token: adminToken,
    body: {
      points: [
        { kind: 'START', ...pixelCenter(ROUTE.start.lng, ROUTE.start.lat), survey_point_id: surveyIds.get('pt-start') },
        { kind: 'CONTROL', ...pixelCenter(ROUTE.controls[0].lng, ROUTE.controls[0].lat), code: codes[0], survey_point_id: surveyIds.get('pt-c1') },
        { kind: 'CONTROL', ...pixelCenter(ROUTE.controls[1].lng, ROUTE.controls[1].lat), code: codes[1], survey_point_id: surveyIds.get('pt-c2') },
        { kind: 'FINISH', ...pixelCenter(ROUTE.finish.lng, ROUTE.finish.lat), survey_point_id: surveyIds.get('pt-finish') },
      ],
    },
  });
  await api(baseUrl, `${API}/admin/events/${eventId}/render`, { method: 'POST', token: adminToken });
  const publish = (await api(baseUrl, `${API}/admin/events/${eventId}/publish`, { method: 'POST', token: adminToken })) as { join_code: string };
  const members: EventSeed['members'] = [];
  if (options.members && options.members.length > 0) {
    const csv = ['member_code,name,group_name,pin', ...options.members.map((m) => `${m.member_code},${m.name},${m.group_name},${m.pin}`)].join('\n');
    const csvForm = new FormData();
    csvForm.append('file', new Blob([`${csv}\n`], { type: 'text/csv' }), 'members.csv');
    const imported = await fetch(`${baseUrl}${API}/admin/athletes/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: csvForm,
    });
    if (!imported.ok) throw new Error(`athlete import failed: ${await imported.text()}`);
    for (const member of options.members) {
      const login = (await api(baseUrl, `${API}/athlete/login`, {
        method: 'POST',
        body: { member_code: member.member_code, pin: member.pin },
      })) as { athlete: { id: number; member_code: string; name: string; group_name: string | null }; token: string };
      members.push({
        id: login.athlete.id,
        memberCode: login.athlete.member_code,
        name: login.athlete.name,
        groupName: login.athlete.group_name ?? '',
        token: login.token,
      });
    }
  }
  return {
    baseUrl,
    eventId,
    joinCode: publish.join_code,
    eventName: options.name,
    adminToken,
    eventAdminToken,
    controlCodes: codes,
    members,
  };
}

export async function fetchJoinQrPng(baseUrl: string, eventId: number, adminToken: string): Promise<Buffer> {
  const response = (await api(baseUrl, `${API}/admin/events/${eventId}/artifacts/join_qr.png`, {
    token: adminToken,
    raw: true,
  })) as Response;
  return Buffer.from(await response.arrayBuffer());
}

export async function fetchEventDetail(baseUrl: string, eventId: number, adminToken: string): Promise<Record<string, unknown>> {
  return (await api(baseUrl, `${API}/admin/events/${eventId}`, { token: adminToken })) as Record<string, unknown>;
}

export async function issueTakeoverCode(
  baseUrl: string,
  eventId: number,
  runId: number,
  eventAdminToken: string,
  requestId: string,
): Promise<string> {
  const response = (await api(baseUrl, `${API}/events/${eventId}/runs/${runId}/takeover-code`, {
    method: 'POST',
    token: eventAdminToken,
    body: { request_id: requestId },
  })) as { code: string };
  return response.code;
}

export async function endEventNormal(seed: EventSeed): Promise<void> {
  const detail = await fetchEventDetail(seed.baseUrl, seed.eventId, seed.adminToken);
  const version = Number(detail.state_version ?? 0);
  await api(seed.baseUrl, `${API}/events/${seed.eventId}/end`, {
    method: 'POST',
    token: seed.eventAdminToken,
    body: { expected_state_version: version, mode: 'NORMAL' },
  });
}

export async function setTrainingEnabled(seed: EventSeed, enabled: boolean): Promise<void> {
  await api(seed.baseUrl, `${API}/admin/events/${seed.eventId}/training-setting`, {
    method: 'PATCH',
    token: seed.adminToken,
    body: { allow_post_event_training: enabled },
  });
}

export interface DbHandle {
  all: (sql: string, ...params: unknown[]) => Record<string, unknown>[];
  get: (sql: string, ...params: unknown[]) => Record<string, unknown> | undefined;
  close: () => void;
}

export function openReadOnlyDb(dbPath = process.env.SIM_DB_PATH || ''): DbHandle {
  if (!dbPath || !existsSync(dbPath)) throw new Error(`SQLite database not found: ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  return {
    all: (sql, ...params) => db.prepare(sql).all(...params),
    get: (sql, ...params) => db.prepare(sql).get(...params),
    close: () => db.close(),
  };
}

export interface BridgeReadout {
  deviceInfo: Record<string, unknown>;
  locationReadout: Record<string, unknown> & { fixes?: Array<Record<string, unknown>> };
  trackStatus: Record<string, unknown>;
  tracksSummary: Record<string, unknown> & { files?: Array<Record<string, unknown>> };
}

export async function readBridge(page: Page): Promise<BridgeReadout> {
  const raw = await page.evaluate(() => {
    const bridge = (window as unknown as {
      __simInputBridge?: {
        deviceInfo: () => string;
        locationReadout: () => string;
        trackStatus: () => string;
        tracksSummary: () => string;
      };
    }).__simInputBridge;
    if (!bridge) throw new Error('window.__simInputBridge missing');
    return {
      deviceInfo: bridge.deviceInfo(),
      locationReadout: bridge.locationReadout(),
      trackStatus: bridge.trackStatus(),
      tracksSummary: bridge.tracksSummary(),
    };
  });
  return {
    deviceInfo: JSON.parse(raw.deviceInfo) as Record<string, unknown>,
    locationReadout: JSON.parse(raw.locationReadout) as BridgeReadout['locationReadout'],
    trackStatus: JSON.parse(raw.trackStatus) as Record<string, unknown>,
    tracksSummary: JSON.parse(raw.tracksSummary) as BridgeReadout['tracksSummary'],
  };
}

export function outputDir(): string {
  const dir = process.env.SIM_SCENARIO_DIR;
  if (!dir) throw new Error('SIM_SCENARIO_DIR is required');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeJson(file: string, payload: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export function collectDeviceEvidence(serial: string, role: 'A' | 'B', dir: string, label: string): string {
  const evidenceScript = fileURLToPath(new URL('../../../../scripts/sim-device/evidence.ps1', import.meta.url));
  const command = `. '${evidenceScript}'; Collect-SimDeviceEvidence -Serial '${serial}' -Role '${role}' -SimDir '${dir}' -Label '${label}' | Out-Null`;
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.status !== 0) {
    throw new Error(`evidence collection failed: ${result.stdout}${result.stderr}`);
  }
  return path.join(dir, 'evidence', `${role}-${label}`, 'summary.json');
}

export async function waitFor<T>(
  label: string,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 45_000,
  intervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await deviceDelay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError}` : ''}`);
}

export function assertTrue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export function pidAlive(serial: string, pkg: string): number {
  const out = shellResult(serial, `pidof ${pkg}`).stdout.trim();
  const match = out.match(/\d+/);
  return match ? Number(match[0]) : 0;
}

export function sleepMs(ms: number): void {
  sleepSync(ms);
}
