import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { EventNewPage } from '../../../src/web/pages/EventNewPage';
import { EventDetailActions } from '../../../src/web/pages/EventDetailPage';
import { EventCourseHeaderActions } from '../../../src/web/pages/EventCoursePage';
import { ImageMaterialsPanel } from '../../../src/web/pages/ImageMaterialsPanel';
import type { AdminEventDetail } from '../../../src/web/pages/adminApi';
import {
  MapStudioBlockedCard,
  resolveStudioGateStatus,
} from '../../../src/web/map-studio/MapStudioPage';
import { eventMapStudioPath } from '../../../src/web/paths';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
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
  }));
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

describe('EventNewPage map mode entry', () => {
  it('keeps only the first-level map mode and removes the render mode selector', () => {
    const html = render(<EventNewPage />, '/events/new');

    expect(html).toContain('在线高德');
    expect(html).toContain('图片底图模式');
    expect(html).toContain('创建后直达高德地图选点页，选点即得坐标并自动连线；无需手机采集点。');
    expect(html).toContain(
      '创建后进入详情页，选择 A 纯净底图或 B 成品图并从本地或线上底图库导入。',
    );
    expect(html).not.toContain('图片出图方式');
    expect(html).not.toContain('旧底图');
    expect(html).not.toContain('name="render-mode"');
    expect(html).not.toContain('name="detail-render-mode"');
  });
});

describe('detail and course actions after the V1.7 four-flow split', () => {
  it('drops the Web studio entry from the detail action pod and keeps route editing', () => {
    const online = render(<EventDetailActions event={DRAFT_EVENT} />, '/events/4');
    expect(online).not.toContain('Web 制图工作台');
    expect(online).toContain('编辑路线');

    const image = render(
      <EventDetailActions event={{ ...DRAFT_EVENT, map_mode: 'IMAGE' }} />,
      '/events/4',
    );
    expect(image).not.toContain('Web 制图工作台');
    expect(image).toContain('进入布点与坐标关联');

    for (const status of ['PUBLISHED', 'ENDED'] as const) {
      const html = render(<EventDetailActions event={{ ...DRAFT_EVENT, status }} />, '/events/4');
      expect(html).not.toContain('Web 制图工作台');
      expect(html).not.toContain('编辑路线');
      expect(html).not.toContain('进入布点与坐标关联');
    }
  });

  it('keeps only the back entry on the course page header', () => {
    const draft = render(<EventCourseHeaderActions event={DRAFT_EVENT} />, '/events/4/course');
    expect(draft).not.toContain('Web 制图工作台');
    expect(draft).toContain('返回赛事详情');

    const published = render(
      <EventCourseHeaderActions event={{ ...DRAFT_EVENT, status: 'PUBLISHED' }} />,
      '/events/4/course',
    );
    expect(published).not.toContain('Web 制图工作台');
    expect(published).toContain('返回赛事详情');
  });

  it('only admits DRAFT events to the event map studio', () => {
    expect(resolveStudioGateStatus('DRAFT')).toBe('ready');
    expect(resolveStudioGateStatus('PUBLISHED')).toBe('blocked');
    expect(resolveStudioGateStatus('ENDED')).toBe('blocked');
  });

  it('shows a Chinese blocking card with return entries for published and ended events', () => {
    const published = renderToStaticMarkup(
      <MapStudioBlockedCard
        eventName="已发布测试赛"
        status="PUBLISHED"
        onBackToEvent={() => undefined}
        onBackToEvents={() => undefined}
      />,
    );
    expect(published).toContain('当前赛事已发布或已结束，无法打开 Web 制图工作台');
    expect(published).toContain('已发布测试赛');
    expect(published).toContain('已发布');
    expect(published).toContain('返回赛事详情');
    expect(published).toContain('返回赛事列表');
    expect(published).not.toContain('保存为赛场底图并去布点');

    const ended = renderToStaticMarkup(
      <MapStudioBlockedCard
        eventName="已结束测试赛"
        status="ENDED"
        onBackToEvent={() => undefined}
        onBackToEvents={() => undefined}
      />,
    );
    expect(ended).toContain('已结束测试赛');
    expect(ended).toContain('已结束');
    expect(ended).not.toContain('保存为赛场底图并去布点');
  });
});

describe('ImageMaterialsPanel A/B materials', () => {
  const IMAGE_DRAFT: AdminEventDetail = { ...DRAFT_EVENT, map_mode: 'IMAGE' };

  it('shows A/B wording with local upload and online library side by side', () => {
    const html = render(
      <ImageMaterialsPanel
        event={IMAGE_DRAFT}
        isDraft
        initialRenderMode="BASE_MAP"
        onChanged={() => undefined}
      />,
      '/events/4',
    );

    const renderModeIndex = html.indexOf('图片出图方式');
    const uploadIndex = html.indexOf('选择 JPG / PNG 底图');
    const libraryIndex = html.indexOf('从线上底图库导入');

    expect(html).toContain('A 纯净底图 / B 成品图');
    expect(html).toContain('图片底图模式');
    expect(renderModeIndex).toBeGreaterThan(-1);
    expect(uploadIndex).toBeGreaterThan(renderModeIndex);
    expect(libraryIndex).toBeGreaterThan(renderModeIndex);
    expect(html).toContain('上传并启用图片底图模式');
    expect(html).toContain('A · 纯净底图（系统绘制点圈与连线）');
    expect(html).toContain('B · 成品图（保留原图，点线透明）');
    expect(html).not.toContain('Web 制图工作台');
    expect(html).not.toContain('打开 Web 制图工作台');
    expect(inputTag(html, 'detail-render-mode', 'BASE_MAP')).toMatch(/\bchecked\b/);
    expect(inputTag(html, 'detail-render-mode', 'FINISHED_MAP')).not.toMatch(/\bchecked\b/);
  });

  it('reflects the render mode passed from the start page and never renders for ONLINE', () => {
    const html = render(
      <ImageMaterialsPanel
        event={IMAGE_DRAFT}
        isDraft
        initialRenderMode="FINISHED_MAP"
        onChanged={() => undefined}
      />,
      '/events/4?render_mode=FINISHED_MAP',
    );

    expect(inputTag(html, 'detail-render-mode', 'FINISHED_MAP')).toMatch(/\bchecked\b/);
    expect(inputTag(html, 'detail-render-mode', 'BASE_MAP')).not.toMatch(/\bchecked\b/);

    const onlineHtml = render(
      <ImageMaterialsPanel
        event={DRAFT_EVENT}
        isDraft
        initialRenderMode="BASE_MAP"
        onChanged={() => undefined}
      />,
      '/events/4',
    );
    expect(onlineHtml).toBe('');
  });
});
