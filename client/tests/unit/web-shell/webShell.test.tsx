import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { AdminLayout } from '../../../src/web/pages/AdminLayout';
import { EventNewPage } from '../../../src/web/pages/EventNewPage';
import { LoginPage } from '../../../src/web/pages/LoginPage';
import { statusPulseTone } from '../../../src/web/pages/view';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    location: { origin: 'http://192.0.2.10:15505', hostname: '192.0.2.10' },
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, String(value));
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    },
  });
}

function render(node: ReactNode, path: string): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stubBrowser();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Web tactical shell', () => {
  it('renders AdminLayout with floating navigation links and the current page marked', () => {
    const html = render(
      <AdminLayout
        title="赛事列表"
        description="调度说明"
        actions={<button type="button">页面操作</button>}
      >
        <p>内容区</p>
      </AdminLayout>,
      '/events',
    );

    expect(html).toContain('web-tactical');
    expect(html).toContain('<header aria-label="导航栏"');
    expect(html).toContain('aria-label="主导航"');
    expect(html).toContain('href="/events"');
    expect(html).toContain('href="/history"');
    expect(html).toContain('href="/athletes"');
    expect(html).toContain('队员管理');
    expect(html).toContain('href="/map-studio"');
    expect(html).toContain('href="/events/new"');
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/events"/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="背景流动" aria-pressed="true"');
    expect(html).toContain('退出登录');
    expect(html).toContain('页面操作');
    expect(html).toContain('内容区');
  });

  it('renders LoginPage with the decorative topo backdrop and the preserved password field', () => {
    const html = render(<LoginPage />, '/login');

    expect(html).toContain('web-tactical');
    expect(html).toContain('tac-topo');
    expect(html).toContain('for="admin-password"');
    expect(html).toContain('id="admin-password"');
    expect(html).toContain('管理员口令');
    expect(html).toContain('登录');
  });

  it('keeps event creation form ids and map-mode choices inside the tactical shell', () => {
    const html = render(<EventNewPage />, '/events/new');

    expect(html).toContain('web-tactical');
    expect(html).toContain('id="event-name"');
    expect(html).toContain('id="event-gps-radius"');
    expect(html).toContain('id="event-admin-pin"');
    expect(html).toContain('id="event-max-runners"');
    expect(html).toContain('name="map-mode"');
    expect(html).toContain('value="ONLINE"');
    expect(html).toContain('value="IMAGE"');
  });

  it('orders navigation symmetrically with 新建赛事 in the center', () => {
    const html = render(
      <AdminLayout title="赛事列表">
        <p>内容区</p>
      </AdminLayout>,
      '/events',
    );
    const hrefs = Array.from(html.matchAll(/<a[^>]*href="([^"]+)"/g)).map((match) => match[1]);
    expect(hrefs).toEqual(['/events', '/history', '/events/new', '/athletes', '/map-studio']);
  });

  it('keeps 队员管理 active on athlete history routes', () => {
    const html = render(
      <AdminLayout title="队员战绩趋势">
        <p>战绩内容</p>
      </AdminLayout>,
      '/athletes/3/history',
    );

    expect(html).toContain('href="/athletes"');
    expect(html).toContain('队员管理');
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/athletes"/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it('maps event statuses to textual pulse tones', () => {
    expect(statusPulseTone('DRAFT')).toBe('warning');
    expect(statusPulseTone('PUBLISHED')).toBe('success');
    expect(statusPulseTone('ENDED')).toBe('idle');
  });
});
