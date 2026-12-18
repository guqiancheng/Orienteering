import { Preferences } from '@capacitor/preferences';
import { apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import type { PreferencesLike } from '../race/types';
import type { PlayerSession } from './playerSession';

/**
 * 队员模式会话与个人历史摘要缓存。
 *
 * - 会话以 `server_instance_id` 绑定服务器实例，并记录登录时的服务器地址，
 *   切换服务器或会话过期/停用后不再视为有效会话；只保留一条当前会话。
 * - 个人历史摘要按 `(server_instance_id, athlete_id)` 隔离存储为
 *   `athlete_history_<serverInstanceId>_<athleteId>.json` 键下的轻量 JSON，
 *   手动退出队员模式只清会话、不清历史缓存；其他模式或账号不能读取该槽位。
 */

export type AthleteLoginResponse = components['schemas']['AthleteLoginResponse'];
export type AthleteProfile = components['schemas']['AthleteResponse'];
export type AthleteRunSummary = components['schemas']['AthleteRunSummary'];

export const ATHLETE_SESSION_KEY = 'orienteering.athlete.session.v1';
export const ATHLETE_HISTORY_KEY_PREFIX = 'athlete_history_';
/** Unfinished member run credentials: `activeRunCredentials_<serverInstanceId>_<athleteId>`. */
export const ACTIVE_RUN_CREDENTIALS_PREFIX = 'activeRunCredentials_';

export interface ActiveRunCredentials {
  serverInstanceId: string;
  athleteId: number;
  savedAt: number;
  session: PlayerSession;
}

export function activeRunCredentialsKey(serverInstanceId: string, athleteId: number): string {
  return `${ACTIVE_RUN_CREDENTIALS_PREFIX}${serverInstanceId}_${athleteId}`;
}

export interface AthleteSession {
  token: string;
  expiresAt: number;
  serverInstanceId: string;
  serverBaseUrl: string;
  athlete: AthleteProfile;
  savedAt: number;
}

export interface AthleteHistoryCache {
  serverInstanceId: string;
  athleteId: number;
  syncedAt: number;
  items: AthleteRunSummary[];
}

/** 个人历史摘要缓存的隔离槽位键：`athlete_history_<serverInstanceId>_<athleteId>.json`。 */
export function athleteHistoryCacheKey(serverInstanceId: string, athleteId: number): string {
  return `${ATHLETE_HISTORY_KEY_PREFIX}${serverInstanceId}_${athleteId}.json`;
}

function normalizeBaseUrl(raw: string | undefined): string {
  let normalized = (raw ?? '').trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

async function readPreference(key: string): Promise<string | null> {
  try {
    const { value } = await Preferences.get({ key });
    return value ?? null;
  } catch {
    return null;
  }
}

function parseAthleteProfile(raw: unknown): AthleteProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as Partial<AthleteProfile>;
  if (
    typeof parsed.id !== 'number' ||
    !Number.isSafeInteger(parsed.id) ||
    parsed.id < 1 ||
    typeof parsed.member_code !== 'string' ||
    !parsed.member_code ||
    typeof parsed.name !== 'string'
  ) {
    return null;
  }
  return {
    id: parsed.id,
    member_code: parsed.member_code,
    name: parsed.name,
    group_name: typeof parsed.group_name === 'string' ? parsed.group_name : null,
    is_active: parsed.is_active !== false,
    created_at: typeof parsed.created_at === 'number' ? parsed.created_at : 0,
    updated_at: typeof parsed.updated_at === 'number' ? parsed.updated_at : 0,
  };
}

function parseAthleteSession(raw: string): AthleteSession | null {
  try {
    const parsed = JSON.parse(raw) as Partial<AthleteSession>;
    if (
      typeof parsed.token !== 'string' ||
      !parsed.token ||
      typeof parsed.expiresAt !== 'number' ||
      !Number.isFinite(parsed.expiresAt) ||
      typeof parsed.serverInstanceId !== 'string' ||
      !parsed.serverInstanceId
    ) {
      return null;
    }
    const athlete = parseAthleteProfile(parsed.athlete);
    if (!athlete) return null;
    return {
      token: parsed.token,
      expiresAt: parsed.expiresAt,
      serverInstanceId: parsed.serverInstanceId,
      serverBaseUrl: typeof parsed.serverBaseUrl === 'string' ? parsed.serverBaseUrl : '',
      athlete,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    };
  } catch {
    return null;
  }
}

/** 由登录响应构建本机队员会话（绑定 server_instance_id 与登录时的服务器地址）。 */
export function buildAthleteSession(
  response: AthleteLoginResponse,
  serverBaseUrl: string = apiClient.getBaseUrl(),
  nowMs: number = Date.now(),
): AthleteSession {
  return {
    token: response.token,
    expiresAt: response.expires_at,
    serverInstanceId: response.server_instance_id,
    serverBaseUrl: normalizeBaseUrl(serverBaseUrl),
    athlete: { ...response.athlete, is_active: response.athlete.is_active !== false },
    savedAt: nowMs,
  };
}

export async function loadAthleteSession(
  preferences: Pick<PreferencesLike, 'get'> = Preferences,
): Promise<AthleteSession | null> {
  let raw: string | null = null;
  try {
    raw = (await preferences.get({ key: ATHLETE_SESSION_KEY })).value ?? null;
  } catch {
    return null;
  }
  return raw ? parseAthleteSession(raw) : null;
}

export async function saveAthleteSession(session: AthleteSession): Promise<void> {
  await Preferences.set({ key: ATHLETE_SESSION_KEY, value: JSON.stringify(session) });
}

/** 手动退出队员模式：只清除当前队员会话，保留按槽位隔离的历史摘要缓存。 */
export async function clearAthleteSession(preferences: Pick<PreferencesLike, 'remove'> = Preferences): Promise<void> {
  await preferences.remove({ key: ATHLETE_SESSION_KEY });
}

export async function saveActiveRunCredentials(
  serverInstanceId: string,
  athleteId: number,
  session: PlayerSession,
  savedAt: number = Date.now(),
  preferences: Pick<PreferencesLike, 'set'> = Preferences,
): Promise<void> {
  if (!serverInstanceId || !Number.isSafeInteger(athleteId) || athleteId < 1) return;
  const record: ActiveRunCredentials = { serverInstanceId, athleteId, savedAt, session };
  await preferences.set({
    key: activeRunCredentialsKey(serverInstanceId, athleteId),
    value: JSON.stringify(record),
  });
}

export async function loadActiveRunCredentials(
  serverInstanceId: string,
  athleteId: number,
  preferences: Pick<PreferencesLike, 'get'> = Preferences,
): Promise<ActiveRunCredentials | null> {
  if (!serverInstanceId || !Number.isSafeInteger(athleteId) || athleteId < 1) return null;
  let raw: string | null = null;
  try {
    raw = (await preferences.get({ key: activeRunCredentialsKey(serverInstanceId, athleteId) }))
      .value;
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveRunCredentials>;
    if (
      !parsed ||
      parsed.serverInstanceId !== serverInstanceId ||
      parsed.athleteId !== athleteId ||
      !parsed.session ||
      typeof parsed.session.runId !== 'number' ||
      typeof parsed.session.runToken !== 'string' ||
      !parsed.session.runToken
    ) {
      return null;
    }
    return {
      serverInstanceId,
      athleteId,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      session: parsed.session as PlayerSession,
    };
  } catch {
    return null;
  }
}

export async function clearActiveRunCredentials(
  serverInstanceId: string,
  athleteId: number,
  preferences: Pick<PreferencesLike, 'remove'> = Preferences,
): Promise<void> {
  if (!serverInstanceId || !Number.isSafeInteger(athleteId) || athleteId < 1) return;
  await preferences.remove({ key: activeRunCredentialsKey(serverInstanceId, athleteId) });
}

/** 清除指定队员槽位及其历史缓存之外的未闭环凭证（手动退出队员模式用）。 */
export async function clearAllActiveRunCredentials(
  preferences: PreferencesLike = Preferences,
  known?: { serverInstanceId?: string | null; athleteId?: number | null },
): Promise<void> {
  if (
    known?.serverInstanceId &&
    typeof known.athleteId === 'number' &&
    Number.isSafeInteger(known.athleteId) &&
    known.athleteId > 0
  ) {
    await preferences.remove({
      key: activeRunCredentialsKey(known.serverInstanceId, known.athleteId),
    });
  }
  if (typeof preferences.keys !== 'function') return;
  const { keys } = await preferences.keys();
  for (const key of keys) {
    if (key.startsWith(ACTIVE_RUN_CREDENTIALS_PREFIX)) {
      await preferences.remove({ key });
    }
  }
}

export function isAthleteSessionUsable(
  session: AthleteSession | null | undefined,
  now: number = Date.now(),
): boolean {
  return Boolean(
    session &&
      session.token &&
      session.athlete.is_active !== false &&
      Number.isFinite(session.expiresAt) &&
      session.expiresAt > now,
  );
}

/** 判断两个队员会话是否属于同一账号、服务器实例、令牌与服务器地址。 */
export function isSameAthleteSession(
  a: AthleteSession | null | undefined,
  b: AthleteSession | null | undefined,
): boolean {
  return Boolean(
    a &&
      b &&
      a.token === b.token &&
      a.serverInstanceId === b.serverInstanceId &&
      a.athlete.id === b.athlete.id &&
      normalizeBaseUrl(a.serverBaseUrl) === normalizeBaseUrl(b.serverBaseUrl),
  );
}

/**
 * 仅在目标会话仍是当前持久化会话（且请求未被取消/卸载）时才清除队员会话。
 * 用于延迟到达的 401/403：若期间已切换到新账号或新服务器，绝不误删当前会话。
 */
export async function invalidateAthleteSessionIfCurrent(
  target: AthleteSession,
  isStillCurrent: () => boolean = () => true,
): Promise<boolean> {
  if (!isStillCurrent()) return false;
  const stored = await loadAthleteSession();
  if (!stored || !isSameAthleteSession(stored, target)) return false;
  if (!isStillCurrent()) return false;
  await clearAthleteSession();
  return true;
}

/**
 * 读取对当前生效服务器有效的队员会话。
 * 切换服务器地址后旧服会话不再生效（缓存槽位仍按 server_instance_id 保留）。
 */
export async function loadActiveAthleteSession(now: number = Date.now()): Promise<AthleteSession | null> {
  const session = await loadAthleteSession();
  if (!isAthleteSessionUsable(session, now)) return null;
  if (!session) return null;
  if (normalizeBaseUrl(session.serverBaseUrl) !== normalizeBaseUrl(apiClient.getBaseUrl())) {
    return null;
  }
  return session;
}

const SUMMARY_FIELDS: readonly (keyof AthleteRunSummary)[] = [
  'kind',
  'id',
  'event_id',
  'event_name',
  'event_status',
  'rule_version',
  'entry_mode',
  'group_name_snapshot',
  'outcome',
  'phase',
  'finish_type',
  'training_status',
  'duration_ms',
  'effective_duration_ms',
  'track_status',
  'provisional',
  'expired',
  'bib',
  'rank',
  'started_at_device',
  'finished_at_device',
  'result_ready_at',
  'prepared_at',
  'expires_at',
];

/** 仅保留轻量成绩/训练摘要字段，丢弃任何未知扩展（避免混入照片或轨迹 blob）。 */
function sanitizeSummary(raw: unknown): AthleteRunSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  if (
    (source.kind !== 'RACE' && source.kind !== 'TRAINING') ||
    typeof source.id !== 'number' ||
    typeof source.event_id !== 'number' ||
    typeof source.event_name !== 'string'
  ) {
    return null;
  }
  const copy: Record<string, unknown> = {};
  for (const field of SUMMARY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, field) && source[field] !== undefined) {
      copy[field] = source[field];
    }
  }
  return copy as unknown as AthleteRunSummary;
}

export function sanitizeHistorySummaries(items: readonly AthleteRunSummary[]): AthleteRunSummary[] {
  const result: AthleteRunSummary[] = [];
  for (const item of items) {
    const clean = sanitizeSummary(item);
    if (clean) result.push(clean);
  }
  return result;
}

/**
 * 读取指定 `(serverInstanceId, athleteId)` 槽位的历史摘要缓存。
 * 槽位元数据与请求不匹配或内容损坏时返回 null，绝不跨账号/跨服务器返回数据。
 */
export async function loadAthleteHistoryCache(
  serverInstanceId: string,
  athleteId: number,
): Promise<AthleteHistoryCache | null> {
  if (!serverInstanceId || !Number.isSafeInteger(athleteId) || athleteId < 1) return null;
  const raw = await readPreference(athleteHistoryCacheKey(serverInstanceId, athleteId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AthleteHistoryCache>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.serverInstanceId !== serverInstanceId ||
      parsed.athleteId !== athleteId ||
      !Array.isArray(parsed.items)
    ) {
      return null;
    }
    return {
      serverInstanceId,
      athleteId,
      syncedAt: typeof parsed.syncedAt === 'number' ? parsed.syncedAt : 0,
      items: sanitizeHistorySummaries(parsed.items as AthleteRunSummary[]),
    };
  } catch {
    return null;
  }
}

export async function saveAthleteHistoryCache(
  serverInstanceId: string,
  athleteId: number,
  items: readonly AthleteRunSummary[],
  syncedAt: number = Date.now(),
): Promise<AthleteHistoryCache> {
  const cache: AthleteHistoryCache = {
    serverInstanceId,
    athleteId,
    syncedAt,
    items: sanitizeHistorySummaries(items),
  };
  await Preferences.set({
    key: athleteHistoryCacheKey(serverInstanceId, athleteId),
    value: JSON.stringify(cache),
  });
  return cache;
}
