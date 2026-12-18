import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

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

import AthleteHubPage, {
  describeSummaryStatus,
  formatSummaryDuration,
} from '../../../src/mobile/pages/AthleteHubPage';
import AthleteLoginPage from '../../../src/mobile/pages/AthleteLoginPage';
import JoinPage from '../../../src/mobile/pages/JoinPage';
import { MOBILE_ROUTES } from '../../../src/mobile/paths';
import { resolvePlayerHomeTarget } from '../../../src/mobile/routes';
import type {
  AthleteRunSummary,
  AthleteSession,
} from '../../../src/mobile/session/athleteSession';

beforeEach(() => {
  prefs.map.clear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function render(node: ReactNode, path: string): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

function buttonTexts(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((match) =>
    match[1].replace(/<[^>]+>/g, '').trim(),
  );
}

const SESSION: AthleteSession = {
  token: 'tok-a1',
  expiresAt: 9_999_999_999_999,
  serverInstanceId: 'srv-a',
  serverBaseUrl: '',
  athlete: {
    id: 1,
    member_code: 'A001',
    name: '李明',
    group_name: 'A组',
    is_active: true,
    created_at: 1,
    updated_at: 2,
  },
  savedAt: 1_000,
};

const RACE_ITEM: AthleteRunSummary = {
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
};

const TRAINING_ITEM: AthleteRunSummary = {
  kind: 'TRAINING',
  id: 21,
  event_id: 3,
  event_name: '春季校园赛',
  event_status: 'ENDED',
  rule_version: 'RETAKE_V2',
  entry_mode: 'MEMBER',
  group_name_snapshot: 'A组',
  outcome: 'VALID',
  phase: null,
  finish_type: null,
  training_status: 'SUBMITTED',
  duration_ms: 98_765,
  effective_duration_ms: 98_765,
  track_status: 'UPLOADED',
  provisional: false,
  expired: false,
  bib: null,
  rank: null,
  started_at_device: 4_000,
  finished_at_device: 5_000,
  result_ready_at: null,
  prepared_at: 3_500,
  expires_at: 9_000,
};

describe('athlete routes and startup restore', () => {
  it('adds the athlete login and /hub route constants', () => {
    expect(MOBILE_ROUTES.ATHLETE_LOGIN).toBe('/athlete/login');
    expect(MOBILE_ROUTES.HUB).toBe('/hub');
  });

  it('keeps active runs first, then restores an athlete session to /hub, otherwise /join', () => {
    expect(resolvePlayerHomeTarget('race', true)).toBe(MOBILE_ROUTES.RACE);
    expect(resolvePlayerHomeTarget('confirm', true)).toBe(MOBILE_ROUTES.RACE);
    expect(resolvePlayerHomeTarget('upload', true)).toBe(MOBILE_ROUTES.UPLOAD);
    expect(resolvePlayerHomeTarget('result', true)).toBe(MOBILE_ROUTES.RESULT);
    expect(resolvePlayerHomeTarget('join', true)).toBe(MOBILE_ROUTES.HUB);
    expect(resolvePlayerHomeTarget('join', false)).toBe(MOBILE_ROUTES.JOIN);
  });

  it('keeps lightweight mode at /join when no active run or athlete session exists', () => {
    expect(resolvePlayerHomeTarget('race', false)).toBe(MOBILE_ROUTES.RACE);
    expect(resolvePlayerHomeTarget('join', false)).toBe(MOBILE_ROUTES.JOIN);
  });
});

describe('athlete login and join entry markup', () => {
  it('renders the member login page with member code and PIN only (no QR login)', () => {
    const html = render(<AthleteLoginPage />, MOBILE_ROUTES.ATHLETE_LOGIN);
    expect(html).toMatch(/id="athlete-member-code"/);
    expect(html).toMatch(/id="athlete-pin"/);
    expect(html).toContain('登录队员模式');
    expect(html).toContain('bg-mobile-bg');
    expect(html).not.toContain('web-tactical');
    const buttons = buttonTexts(html);
    expect(buttons.some((text) => text.includes('扫描'))).toBe(false);
  });

  it('adds a member login entry on JoinPage without changing the lightweight signup flow', () => {
    const html = render(<JoinPage initialSession={null} />, MOBILE_ROUTES.JOIN);
    const buttons = buttonTexts(html);
    expect(buttons.filter((text) => text === '队员登录')).toHaveLength(1);
    expect(buttons).toContain('查询赛事');
    expect(buttons).toContain('扫描二维码');
    expect(buttons.filter((text) => text === '现场管理员登录')).toHaveLength(1);
  });
});

describe('athlete hub markup', () => {
  it('shows the isolated cached history, sync entry and logout/training/scan entries', () => {
    const html = render(
      <AthleteHubPage
        initialSession={SESSION}
        initialCache={{ serverInstanceId: 'srv-a', athleteId: 1, syncedAt: 5_000, items: [RACE_ITEM, TRAINING_ITEM] }}
      />,
      MOBILE_ROUTES.HUB,
    );
    expect(html).toContain('李明');
    expect(html).toContain('A001');
    expect(html).toContain('春季校园赛');
    expect(html).toContain('成绩有效');
    expect(html).toContain('2 条');
    const buttons = buttonTexts(html);
    expect(buttons).toContain('退出队员模式');
    expect(buttons).toContain('扫码参赛');
    expect(buttons).toContain('训练库');
    expect(buttons.filter((text) => text.includes('查看单场详情与个人战报'))).toHaveLength(1);
    expect(html).toContain('bg-mobile-bg');
    expect(html).not.toContain('web-tactical');
  });

  it('shows an empty state without cached history and never renders another account name', () => {
    const html = render(
      <AthleteHubPage initialSession={SESSION} initialCache={null} />,
      MOBILE_ROUTES.HUB,
    );
    expect(html).toContain('暂无正式赛或训练记录');
    expect(html).not.toContain('王芳');
  });

  it('formats summary duration and status for race and training entries', () => {
    expect(formatSummaryDuration(123_450)).toBe('02:03.5');
    expect(formatSummaryDuration(null)).toBe('—');
    expect(describeSummaryStatus(RACE_ITEM)).toBe('成绩有效');
    expect(describeSummaryStatus({ ...TRAINING_ITEM, expired: true, training_status: 'IN_PROGRESS' })).toBe(
      '已过期未交卷',
    );
    expect(describeSummaryStatus({ ...RACE_ITEM, outcome: 'DNF' })).toBe('未完赛');
    expect(describeSummaryStatus({ ...RACE_ITEM, outcome: null })).toBe('尚未出分');
  });
});
