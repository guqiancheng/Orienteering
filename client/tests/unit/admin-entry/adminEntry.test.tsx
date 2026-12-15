import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import JoinPage, { type PlayerSession } from '../../../src/mobile/pages/JoinPage';
import SettingsPage from '../../../src/mobile/pages/SettingsPage';
import { MOBILE_ROUTES } from '../../../src/mobile/routes';

// react-router warns about useLayoutEffect on every server render; the pages are client-only.
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const SESSION: PlayerSession = {
  eventId: 7,
  eventName: '测试赛',
  playerName: '选手甲',
  bib: '012',
  runId: 31,
  runToken: 'token-31',
  n: 3,
  started: false,
  joinedAt: 0,
};

const PUBLISHED_EVENT = {
  event_id: 7,
  name: '测试赛',
  status: 'PUBLISHED' as const,
  control_count: 3,
};

function render(page: ReactNode, path: string): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>);
}

function buttonTexts(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((match) =>
    match[1].replace(/<[^>]+>/g, '').trim(),
  );
}

describe('admin entry', () => {
  it('targets the existing admin login route', () => {
    expect(MOBILE_ROUTES.ADMIN_LOGIN).toBe('/admin/login');
  });

  it('is visible on the join page before any lookup or sign-up', () => {
    const html = render(<JoinPage initialSession={null} />, MOBILE_ROUTES.JOIN);
    const texts = buttonTexts(html);

    expect(texts.filter((text) => text === '现场管理员登录')).toHaveLength(1);
    expect(texts).toContain('查询赛事');
    expect(texts).toContain('扫描二维码');
    expect(html).toMatch(/id="join-code"/);
    expect(html).toMatch(/aria-label="打开设置"/);
  });

  it('stays on the join page once an event is found', () => {
    const html = render(
      <JoinPage initialSession={null} initialEvent={PUBLISHED_EVENT} />,
      MOBILE_ROUTES.JOIN,
    );
    const texts = buttonTexts(html);

    expect(texts.filter((text) => text === '现场管理员登录')).toHaveLength(1);
    expect(texts).toContain('报名并进入候赛');
    expect(html).toMatch(/id="player-name"/);
    expect(html).not.toMatch(/id="player-bib"/);
    expect(texts).not.toContain('参赛号');
  });

  it('stays on the join page when the device already holds a run', () => {
    const html = render(<JoinPage initialSession={SESSION} />, MOBILE_ROUTES.JOIN);
    const texts = buttonTexts(html);

    expect(texts.filter((text) => text === '现场管理员登录')).toHaveLength(1);
    expect(texts).toContain('进入候赛');
    expect(texts).toContain('查看成绩');
  });

  it('is visible on the settings page without a run', () => {
    const html = render(<SettingsPage initialSession={null} />, MOBILE_ROUTES.SETTINGS);
    const texts = buttonTexts(html);

    expect(texts.filter((text) => text === '现场管理员登录')).toHaveLength(1);
    expect(texts).toContain('前往加入比赛');
    expect(texts).toContain('扫描接管二维码');
    expect(texts).toContain('保存地址');
    expect(texts).toContain('恢复默认');
    expect(html).toMatch(/id="takeover-code"/);
    expect(html).toMatch(/id="server-url"/);
  });

  it('is visible on the settings page with a run', () => {
    const html = render(<SettingsPage initialSession={SESSION} />, MOBILE_ROUTES.SETTINGS);
    const texts = buttonTexts(html);

    expect(texts.filter((text) => text === '现场管理员登录')).toHaveLength(1);
    expect(texts).toContain('进入候赛');
    expect(texts).toContain('查看成绩');
    expect(texts).toContain('领用参赛记录');
  });
});
