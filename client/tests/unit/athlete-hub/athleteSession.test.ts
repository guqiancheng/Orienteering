import { beforeEach, describe, expect, it, vi } from 'vitest';

const prefs = vi.hoisted(() => ({
  map: new Map<string, string>(),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: prefs.map.get(key) ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => {
      prefs.map.set(key, value);
    },
    remove: async ({ key }: { key: string }) => {
      prefs.map.delete(key);
    },
  },
}));

import { apiClient, ApiClientError } from '../../../src/shared/api';
import { describeAthleteLoginError } from '../../../src/mobile/pages/AthleteLoginPage';
import {
  ATHLETE_HISTORY_KEY_PREFIX,
  ATHLETE_SESSION_KEY,
  athleteHistoryCacheKey,
  buildAthleteSession,
  clearAthleteSession,
  invalidateAthleteSessionIfCurrent,
  isAthleteSessionUsable,
  isSameAthleteSession,
  loadActiveAthleteSession,
  loadAthleteHistoryCache,
  loadAthleteSession,
  saveAthleteHistoryCache,
  saveAthleteSession,
  type AthleteLoginResponse,
  type AthleteRunSummary,
  type AthleteSession,
} from '../../../src/mobile/session/athleteSession';

function loginResponse(overrides: Partial<AthleteLoginResponse> = {}): AthleteLoginResponse {
  return {
    token: 'tok-a1',
    expires_at: 100_000,
    server_instance_id: 'srv-a',
    athlete: {
      id: 1,
      member_code: 'A001',
      name: '李明',
      group_name: 'A组',
      is_active: true,
      created_at: 1,
      updated_at: 2,
    },
    ...overrides,
  };
}

function raceSummary(overrides: Partial<AthleteRunSummary> = {}): AthleteRunSummary {
  return {
    kind: 'RACE',
    id: 10,
    event_id: 3,
    event_name: '春季校园赛',
    event_status: 'ENDED',
    rule_version: 'RETAKE_V2',
    entry_mode: 'MEMBER',
    group_name_snapshot: 'A组',
    outcome: 'VALID',
    phase: 'CLOSED',
    finish_type: 'FINISHED',
    training_status: null,
    duration_ms: 123_450,
    effective_duration_ms: 123_450,
    track_status: 'UPLOADED',
    provisional: false,
    expired: false,
    bib: '001',
    rank: 2,
    started_at_device: 1_000,
    finished_at_device: 2_000,
    result_ready_at: 3_000,
    prepared_at: null,
    expires_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  prefs.map.clear();
  apiClient.setBaseUrl('');
});

describe('athlete session binding', () => {
  it('builds a session bound to server_instance_id and the login server url', () => {
    const session = buildAthleteSession(loginResponse(), 'http://10.0.0.5:8000/', 5_000);
    expect(session.serverInstanceId).toBe('srv-a');
    expect(session.serverBaseUrl).toBe('http://10.0.0.5:8000');
    expect(session.token).toBe('tok-a1');
    expect(session.athlete.member_code).toBe('A001');
    expect(session.savedAt).toBe(5_000);
  });

  it('persists and revalidates expiry, inactivity and the active server url', async () => {
    apiClient.setBaseUrl('http://srv-a.local:8000');
    const session = buildAthleteSession(loginResponse(), 'http://srv-a.local:8000', 1_000);
    await saveAthleteSession(session);

    expect((await loadAthleteSession())?.serverInstanceId).toBe('srv-a');
    expect(await loadActiveAthleteSession(50_000)).not.toBeNull();
    expect(await loadActiveAthleteSession(100_001)).toBeNull();
    expect(isAthleteSessionUsable({ ...session, athlete: { ...session.athlete, is_active: false } }, 2_000)).toBe(false);

    apiClient.setBaseUrl('http://srv-b.local:8000');
    expect(await loadActiveAthleteSession(2_000)).toBeNull();
  });
});

describe('G05 athlete history cache isolation', () => {
  it('stores each cache under athlete_history_<serverInstanceId>_<athleteId>.json', async () => {
    expect(athleteHistoryCacheKey('srv-a', 7)).toBe('athlete_history_srv-a_7.json');
    expect(ATHLETE_HISTORY_KEY_PREFIX).toBe('athlete_history_');

    await saveAthleteHistoryCache('srv-a', 1, [raceSummary({ id: 10, event_name: 'A服甲队员' })], 100);
    await saveAthleteHistoryCache('srv-b', 1, [raceSummary({ id: 20, event_name: 'B服甲队员' })], 200);
    await saveAthleteHistoryCache('srv-a', 2, [raceSummary({ id: 30, event_name: 'A服乙队员' })], 300);

    expect(prefs.map.has('athlete_history_srv-a_1.json')).toBe(true);
    expect(prefs.map.has('athlete_history_srv-b_1.json')).toBe(true);
    expect(prefs.map.has('athlete_history_srv-a_2.json')).toBe(true);

    expect((await loadAthleteHistoryCache('srv-a', 1))?.items[0].event_name).toBe('A服甲队员');
    expect((await loadAthleteHistoryCache('srv-b', 1))?.items[0].event_name).toBe('B服甲队员');
    expect((await loadAthleteHistoryCache('srv-a', 2))?.items[0].event_name).toBe('A服乙队员');
    expect(await loadAthleteHistoryCache('srv-b', 2)).toBeNull();
  });

  it('rejects mismatched or corrupted cache slots instead of leaking data', async () => {
    const key = athleteHistoryCacheKey('srv-a', 1);
    prefs.map.set(
      key,
      JSON.stringify({
        serverInstanceId: 'srv-b',
        athleteId: 1,
        syncedAt: 1,
        items: [raceSummary()],
      }),
    );
    expect(await loadAthleteHistoryCache('srv-a', 1)).toBeNull();

    prefs.map.set(key, '{not-json');
    expect(await loadAthleteHistoryCache('srv-a', 1)).toBeNull();
  });

  it('keeps only lightweight summary fields and strips unknown blobs', async () => {
    const contaminated = { ...raceSummary(), photo_blob: 'polaroid', track_blob: 'track-points' };
    await saveAthleteHistoryCache('srv-a', 1, [contaminated as AthleteRunSummary], 10);
    const raw = prefs.map.get('athlete_history_srv-a_1.json') ?? '';
    expect(raw).not.toContain('photo_blob');
    expect(raw).not.toContain('track_blob');
    expect(await loadAthleteHistoryCache('srv-a', 1)).not.toBeNull();
  });

  it('logout clears only the athlete session and keeps isolated history caches hidden until same-account relogin', async () => {
    apiClient.setBaseUrl('http://srv-a.local:8000');
    const sessionA1 = buildAthleteSession(loginResponse(), 'http://srv-a.local:8000', 1_000);
    await saveAthleteSession(sessionA1);
    await saveAthleteHistoryCache('srv-a', 1, [raceSummary({ event_name: '甲队员历史' })], 1_500);

    await clearAthleteSession();
    expect(prefs.map.has(ATHLETE_SESSION_KEY)).toBe(false);
    expect(await loadAthleteSession()).toBeNull();
    expect(await loadActiveAthleteSession(2_000)).toBeNull();
    expect(await loadAthleteHistoryCache('srv-a', 1)).not.toBeNull();

    const sessionA2 = buildAthleteSession(
      loginResponse({
        token: 'tok-a2',
        athlete: { ...loginResponse().athlete, id: 2, member_code: 'A002', name: '王芳' },
      }),
      'http://srv-a.local:8000',
      2_000,
    );
    await saveAthleteSession(sessionA2);
    const activeA2 = await loadActiveAthleteSession(2_100);
    expect(activeA2?.athlete.id).toBe(2);
    expect(
      await loadAthleteHistoryCache(activeA2!.serverInstanceId, activeA2!.athlete.id),
    ).toBeNull();

    await saveAthleteSession(sessionA1);
    const relogged = await loadActiveAthleteSession(2_200);
    expect(relogged?.serverInstanceId).toBe('srv-a');
    expect(
      (await loadAthleteHistoryCache(relogged!.serverInstanceId, relogged!.athlete.id))?.items[0]
        .event_name,
    ).toBe('甲队员历史');
  });

  it('switches to the matching isolated slot when the server changes', async () => {
    apiClient.setBaseUrl('http://srv-a.local:8000');
    const sessionA = buildAthleteSession(loginResponse(), 'http://srv-a.local:8000', 1_000);
    await saveAthleteHistoryCache('srv-a', 1, [raceSummary({ event_name: 'A服历史' })], 1_100);

    apiClient.setBaseUrl('http://srv-b.local:8000');
    const sessionB = buildAthleteSession(
      loginResponse({
        token: 'tok-b1',
        server_instance_id: 'srv-b',
        athlete: { ...loginResponse().athlete, id: 5, member_code: 'B005', name: '赵敏' },
      }),
      'http://srv-b.local:8000',
      2_000,
    );
    await saveAthleteSession(sessionB);
    await saveAthleteHistoryCache('srv-b', 5, [raceSummary({ event_name: 'B服历史' })], 2_100);

    const activeB = await loadActiveAthleteSession(2_200);
    expect(activeB?.serverInstanceId).toBe('srv-b');
    expect(
      (await loadAthleteHistoryCache(activeB!.serverInstanceId, activeB!.athlete.id))?.items[0]
        .event_name,
    ).toBe('B服历史');
    expect(await loadAthleteHistoryCache('srv-b', 1)).toBeNull();
    expect(
      (await loadAthleteHistoryCache('srv-a', 1))?.items[0].event_name,
    ).toBe('A服历史');
    expect(sessionA.serverInstanceId).toBe('srv-a');
  });
});

describe('R2 stale 401 invalidation guard', () => {
  it('keeps a newer account session when a delayed 401 from the previous account resolves', async () => {
    apiClient.setBaseUrl('http://srv-a.local:8000');
    const sessionA = buildAthleteSession(loginResponse(), 'http://srv-a.local:8000', 1_000);
    await saveAthleteSession(sessionA);
    await saveAthleteHistoryCache('srv-a', 1, [raceSummary({ event_name: 'A历史' })], 1_100);

    let rejectRequest!: (error: unknown) => void;
    const pending401 = new Promise<never>((_resolve, reject) => {
      rejectRequest = reject;
    }).catch((error: unknown) => error);

    apiClient.setBaseUrl('http://srv-b.local:8000');
    const sessionB = buildAthleteSession(
      loginResponse({
        token: 'tok-b2',
        server_instance_id: 'srv-b',
        athlete: { ...loginResponse().athlete, id: 2, member_code: 'B002', name: '王芳' },
      }),
      'http://srv-b.local:8000',
      2_000,
    );
    await saveAthleteSession(sessionB);

    rejectRequest(new ApiClientError(401, 'TOKEN_EXPIRED', 'expired'));
    const delayedError = await pending401;
    expect(delayedError).toBeInstanceOf(ApiClientError);

    const cleared = await invalidateAthleteSessionIfCurrent(sessionA, () => true);
    expect(cleared).toBe(false);
    const activeB = await loadActiveAthleteSession(2_100);
    expect(activeB?.token).toBe('tok-b2');
    expect(activeB?.athlete.id).toBe(2);
    expect((await loadAthleteHistoryCache('srv-a', 1))?.items[0].event_name).toBe('A历史');
  });

  it('clears the matching current session and keeps its isolated history cache', async () => {
    apiClient.setBaseUrl('http://srv-a.local:8000');
    const sessionA = buildAthleteSession(loginResponse(), 'http://srv-a.local:8000', 1_000);
    await saveAthleteSession(sessionA);
    await saveAthleteHistoryCache('srv-a', 1, [raceSummary()], 1_100);

    const cleared = await invalidateAthleteSessionIfCurrent(sessionA, () => true);
    expect(cleared).toBe(true);
    expect(await loadAthleteSession()).toBeNull();
    expect((await loadAthleteHistoryCache('srv-a', 1))?.items).toHaveLength(1);
  });

  it('does nothing when the request was cancelled or its component unmounted', async () => {
    apiClient.setBaseUrl('http://srv-a.local:8000');
    const sessionA = buildAthleteSession(loginResponse(), 'http://srv-a.local:8000', 1_000);
    await saveAthleteSession(sessionA);

    const cleared = await invalidateAthleteSessionIfCurrent(sessionA, () => false);
    expect(cleared).toBe(false);
    expect((await loadActiveAthleteSession(2_000))?.token).toBe('tok-a1');
  });

  it('compares token, server instance, athlete id and server base url', () => {
    const base = buildAthleteSession(loginResponse(), 'http://srv-a.local:8000', 1_000);
    expect(isSameAthleteSession(base, { ...base })).toBe(true);
    expect(isSameAthleteSession(base, { ...base, token: 'other' })).toBe(false);
    expect(isSameAthleteSession(base, { ...base, serverInstanceId: 'srv-b' })).toBe(false);
    expect(
      isSameAthleteSession(base, { ...base, athlete: { ...base.athlete, id: 2 } }),
    ).toBe(false);
    expect(isSameAthleteSession(base, { ...base, serverBaseUrl: 'http://srv-b.local:8000' })).toBe(
      false,
    );
  });
});

describe('athlete login errors', () => {
  it('maps 401, 429, 403 and network failures to actionable Chinese messages', () => {
    expect(describeAthleteLoginError(new ApiClientError(401, 'INVALID_CREDENTIALS', 'bad'))).toContain(
      '不正确',
    );
    expect(describeAthleteLoginError(new ApiClientError(429, 'ATHLETE_LOCKED', 'locked'))).toContain(
      '过多',
    );
    expect(describeAthleteLoginError(new ApiClientError(403, 'ATHLETE_INACTIVE', 'inactive'))).toContain(
      '停用',
    );
    expect(describeAthleteLoginError(new Error('offline'))).toContain('网络异常');
  });
});

export type { AthleteSession };
