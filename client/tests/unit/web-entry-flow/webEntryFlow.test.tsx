import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { EventNewPage } from '../../../src/web/pages/EventNewPage';
import { ImageMaterialsPanel } from '../../../src/web/pages/ImageMaterialsPanel';
import type { AdminEventDetail } from '../../../src/web/pages/adminApi';
import { eventMapStudioPath } from '../../../src/web/routes';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal('window', {
    location: { origin: 'http://192.0.2.10:15503', hostname: '192.0.2.10' },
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

function inputTag(html: string, name: string, value: string): string {
  const match = html.match(
    new RegExp(`<input\\b[^>]*name="${name}"[^>]*value="${value}"[^>]*>`),
  );
  expect(match, `missing input ${name}=${value}`).not.toBeNull();
  return match![0];
}

const DRAFT_EVENT: AdminEventDetail = {
  id: 4,
  name: '图片制图测试赛',
  status: 'DRAFT',
  join_code: null,
  gps_radius_m: 20,
  map_mode: 'ONLINE',
  basemap_meta: null,
  image_meta: null,
  distance_style: null,
  total_distance_m: null,
  course_revision: 1,
  artifact_revision: null,
  artifacts: {},
  state_version: 1,
  max_runners: 50,
  registered_count: 0,
  registration_cancelled_count: 0,
  occupied_count: 0,
  created_at: 0,
  published_at: null,
  ended_at: null,
  checkpoints: [],
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stubBrowser();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('eventMapStudioPath', () => {
  it('appends an optional render_mode query without changing the route path', () => {
    expect(eventMapStudioPath(7)).toBe('/events/7/map-studio');
    expect(eventMapStudioPath(7, null)).toBe('/events/7/map-studio');
    expect(eventMapStudioPath(7, 'BASE_MAP')).toBe('/events/7/map-studio?render_mode=BASE_MAP');
    expect(eventMapStudioPath(7, 'FINISHED_MAP')).toBe(
      '/events/7/map-studio?render_mode=FINISHED_MAP',
    );
  });
});

describe('EventNewPage image entry', () => {
  it('keeps only the first-level map mode and removes the render mode selector', () => {
    const html = render(<EventNewPage />, '/events/new');

    expect(html).toContain('在线高德');
    expect(html).toContain('图片制图');
    expect(html).toContain(
      '网页全流程不加载高德；创建草稿后到详情页上传底图或使用 Web 制图工作台',
    );
    expect(html).not.toContain('图片出图方式');
    expect(html).not.toContain('旧底图');
    expect(html).not.toContain('成品图');
    expect(html).not.toContain('name="render-mode"');
  });
});

describe('ImageMaterialsPanel setup order', () => {
  it('shows render mode first, then upload and Web studio side by side', () => {
    const html = render(
      <ImageMaterialsPanel
        event={DRAFT_EVENT}
        isDraft
        initialRenderMode="BASE_MAP"
        onChanged={() => undefined}
      />,
      '/events/4',
    );

    const renderModeIndex = html.indexOf('图片出图方式');
    const uploadIndex = html.indexOf('选择 JPG/PNG 底图');
    const studioIndex = html.indexOf('打开 Web 制图工作台');

    expect(renderModeIndex).toBeGreaterThan(-1);
    expect(uploadIndex).toBeGreaterThan(renderModeIndex);
    expect(studioIndex).toBeGreaterThan(renderModeIndex);
    expect(html).toContain('上传并启用图片制图');
    expect(html).toContain('旧底图（系统绘制点圈）');
    expect(html).toContain('成品图（保留原图）');
    expect(inputTag(html, 'detail-render-mode', 'BASE_MAP')).toMatch(/\bchecked\b/);
    expect(inputTag(html, 'detail-render-mode', 'FINISHED_MAP')).not.toMatch(/\bchecked\b/);
  });

  it('reflects the render mode passed from the detail page query or draft intent', () => {
    const html = render(
      <ImageMaterialsPanel
        event={DRAFT_EVENT}
        isDraft
        initialRenderMode="FINISHED_MAP"
        onChanged={() => undefined}
      />,
      '/events/4?map_mode=IMAGE&render_mode=FINISHED_MAP',
    );

    expect(inputTag(html, 'detail-render-mode', 'FINISHED_MAP')).toMatch(/\bchecked\b/);
    expect(inputTag(html, 'detail-render-mode', 'BASE_MAP')).not.toMatch(/\bchecked\b/);
  });
});
