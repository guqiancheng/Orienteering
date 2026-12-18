import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import JoinPage from '../../../src/mobile/pages/JoinPage';
import {
  ACTIVE_RUN_CREDENTIALS_PREFIX,
  activeRunCredentialsKey,
  clearActiveRunCredentials,
  clearAllActiveRunCredentials,
  loadActiveRunCredentials,
  saveActiveRunCredentials,
  type AthleteSession,
} from '../../../src/mobile/session/athleteSession';
import type { PlayerSession } from '../../../src/mobile/session/playerSession';
import type { PreferencesLike } from '../../../src/mobile/race/types';

const T0 = 1_700_000_000_000;

function memoryPreferences() {
  const data = new Map<string, string>();
  return {
    data,
    async get({ key }: { key: string }) {
      return { value: data.get(key) ?? null };
    },
    async set({ key, value }: { key: string; value: string }) {
      data.set(key, value);
    },
    async remove({ key }: { key: string }) {
      data.delete(key);
    },
    async keys() {
      return { keys: [...data.keys()] };
    },
  } satisfies PreferencesLike & { data: Map<string, string> };
}

const athleteSession: AthleteSession = {
  token: 'athlete-token-1',
  expiresAt: T0 + 100_000,
  serverInstanceId: 'srv-a',
  serverBaseUrl: '',
  athlete: {
    id: 1,
    member_code: 'M001',
    name: '张三',
    group_name: 'A组',
    is_active: true,
    created_at: 1,
    updated_at: 2,
  },
  savedAt: T0,
};

const memberPlayer: PlayerSession = {
  ruleVersion: 'RETAKE_V2',
  eventId: 7,
  eventName: '校园定向正式赛',
  playerName: '张三',
  bib: '001',
  runId: 42,
  runToken: 'run-token-1',
  n: 1,
  started: false,
  joinedAt: T0,
  entryMode: 'MEMBER',
  athleteId: 1,
  serverInstanceId: 'srv-a',
};

describe('member JoinPage locked name (G03)', () => {
  it('locks the name field to the athlete profile and explains member mode', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/join']}>
        <JoinPage
          initialSession={null}
          initialAthleteSession={athleteSession}
          initialEvent={{
            event_id: 7,
            name: '校园定向正式赛',
            control_count: 1,
            status: 'PUBLISHED',
          }}
        />
      </MemoryRouter>,
    );
    expect(html).toContain('队员模式：张三（M001）');
    expect(html).toContain('A组');
    expect(html).toContain('姓名已由队员档案锁定');
    expect(html).toContain('readonly=""');
    expect(html).toContain('value="张三"');
    expect(html).toContain('以队员模式报名并进入候赛');
  });
});

describe('activeRunCredentials slot lifecycle (G05/G10)', () => {
  it('uses activeRunCredentials_<serverInstanceId>_<athleteId> and isolates athletes', async () => {
    const prefs = memoryPreferences();
    expect(activeRunCredentialsKey('srv-a', 1)).toBe('activeRunCredentials_srv-a_1');
    expect(activeRunCredentialsKey('srv-a', 1).startsWith(ACTIVE_RUN_CREDENTIALS_PREFIX)).toBe(true);
    await saveActiveRunCredentials('srv-a', 1, memberPlayer, T0, prefs);
    await saveActiveRunCredentials('srv-a', 2, { ...memberPlayer, runId: 99 }, T0, prefs);
    const first = await loadActiveRunCredentials('srv-a', 1, prefs);
    const second = await loadActiveRunCredentials('srv-a', 2, prefs);
    expect(first?.session.runId).toBe(42);
    expect(second?.session.runId).toBe(99);
    expect(await loadActiveRunCredentials('srv-b', 1, prefs)).toBeNull();

    await clearActiveRunCredentials('srv-a', 1, prefs);
    expect(await loadActiveRunCredentials('srv-a', 1, prefs)).toBeNull();
    expect(await loadActiveRunCredentials('srv-a', 2, prefs)).not.toBeNull();

    prefs.data.set('athlete_history_srv-a_1.json', '{"items":[]}');
    await clearAllActiveRunCredentials(prefs, { serverInstanceId: 'srv-a', athleteId: 2 });
    expect([...prefs.data.keys()].filter((key) => key.startsWith('activeRunCredentials_'))).toEqual(
      [],
    );
    expect(prefs.data.has('athlete_history_srv-a_1.json')).toBe(true);
  });
});
