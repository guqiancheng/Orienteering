import { Preferences } from '@capacitor/preferences';
import { apiClient } from '../../shared/api';
import { resetPendingExitNotifyBackoff } from '../race/exitNotifyQueue';

/** 本机参赛会话、设备标识与服务器地址的持久化访问层。 */
export interface PlayerSession {
  ruleVersion?: 'LEGACY' | 'RETAKE_V2';
  eventId: number;
  eventName: string;
  playerName: string;
  bib: string;
  runId: number;
  runToken: string;
  n: number;
  started: boolean;
  joinedAt: number;
  /** V2 P3: LIGHTWEIGHT unless joined with a valid Athlete Token. */
  entryMode?: 'LIGHTWEIGHT' | 'MEMBER';
  athleteId?: number | null;
  serverInstanceId?: string;
  /** Normalized base URL of the server where this run was joined. */
  serverBaseUrl?: string;
}

const SESSION_KEY = 'orienteering.player.session.v1';
const DEVICE_ID_KEY = 'orienteering.player.device_id.v1';
const JOIN_REQUEST_KEY = 'orienteering.player.join_request.v1';
const SERVER_URL_KEY = 'orienteering.server_url.v1';
const DEFAULT_BASE_URL = apiClient.getBaseUrl();

function createUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function readPreference(key: string): Promise<string | null> {
  try {
    const { value } = await Preferences.get({ key });
    return value;
  } catch {
    return null;
  }
}

function parseSession(raw: string): PlayerSession | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PlayerSession>;
    if (
      typeof parsed.eventId !== 'number' ||
      typeof parsed.runId !== 'number' ||
      typeof parsed.runToken !== 'string' ||
      !parsed.runToken ||
      typeof parsed.n !== 'number' ||
      typeof parsed.eventName !== 'string'
    ) {
      return null;
    }
    return {
      ruleVersion: parsed.ruleVersion === 'RETAKE_V2' ? 'RETAKE_V2' : 'LEGACY',
      eventId: parsed.eventId,
      eventName: parsed.eventName,
      playerName: typeof parsed.playerName === 'string' ? parsed.playerName : '',
      bib: typeof parsed.bib === 'string' ? parsed.bib : '',
      runId: parsed.runId,
      runToken: parsed.runToken,
      n: parsed.n,
      started: parsed.started === true,
      joinedAt: typeof parsed.joinedAt === 'number' ? parsed.joinedAt : 0,
      entryMode: parsed.entryMode === 'MEMBER' ? 'MEMBER' : 'LIGHTWEIGHT',
      athleteId:
        typeof parsed.athleteId === 'number' && Number.isSafeInteger(parsed.athleteId) && parsed.athleteId > 0
          ? parsed.athleteId
          : null,
      ...(typeof parsed.serverInstanceId === 'string' && parsed.serverInstanceId
        ? { serverInstanceId: parsed.serverInstanceId }
        : {}),
      ...(typeof parsed.serverBaseUrl === 'string' && normalizeServerUrl(parsed.serverBaseUrl)
        ? { serverBaseUrl: normalizeServerUrl(parsed.serverBaseUrl) }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function loadPlayerSession(): Promise<PlayerSession | null> {
  const raw = await readPreference(SESSION_KEY);
  return raw ? parseSession(raw) : null;
}

export async function savePlayerSession(session: PlayerSession): Promise<void> {
  await Preferences.set({ key: SESSION_KEY, value: JSON.stringify(session) });
}

export async function clearPlayerSession(): Promise<void> {
  try {
    await Preferences.remove({ key: SESSION_KEY });
  } catch {
    // A missing session is equivalent to a cleared session.
  }
}

export async function getOrCreateDeviceId(): Promise<string> {
  const existing = await readPreference(DEVICE_ID_KEY);
  if (existing) return existing;
  const created = createUuid();
  await Preferences.set({ key: DEVICE_ID_KEY, value: created });
  return created;
}

interface PendingJoinRequest {
  id: string;
  name: string;
}

export async function getOrCreateJoinRequestId(name: string): Promise<string> {
  const raw = await readPreference(JOIN_REQUEST_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<PendingJoinRequest>;
      if (parsed.id && parsed.name === name) {
        return parsed.id;
      }
    } catch {
      // Regenerate below when the stored request is unreadable.
    }
  }
  const id = createUuid();
  await Preferences.set({ key: JOIN_REQUEST_KEY, value: JSON.stringify({ id, name }) });
  return id;
}

export async function clearJoinRequest(): Promise<void> {
  try {
    await Preferences.remove({ key: JOIN_REQUEST_KEY });
  } catch {
    // The next submission regenerates a request id when content changes.
  }
}

export function normalizeServerUrl(raw: string): string {
  let normalized = raw.trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isValidServerUrl(raw: string): boolean {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) return true;
  try {
    const parsed = new URL(normalized);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function loadServerUrl(): Promise<string> {
  return (await readPreference(SERVER_URL_KEY)) ?? '';
}

export async function saveServerUrl(raw: string): Promise<string> {
  const normalized = normalizeServerUrl(raw);
  if (normalized) {
    await Preferences.set({ key: SERVER_URL_KEY, value: normalized });
  } else {
    await Preferences.remove({ key: SERVER_URL_KEY });
  }
  apiClient.setBaseUrl(normalized || DEFAULT_BASE_URL);
  try {
    await resetPendingExitNotifyBackoff();
  } catch {
    // A damaged queue or storage failure must not block saving the server address.
  }
  return normalized;
}

export async function applyStoredServerUrl(): Promise<string> {
  const stored = await loadServerUrl();
  if (stored) {
    apiClient.setBaseUrl(stored);
  }
  return stored;
}
