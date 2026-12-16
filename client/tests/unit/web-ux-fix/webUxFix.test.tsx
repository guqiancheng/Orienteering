import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ArtifactPanel } from '../../../src/web/pages/ArtifactPanel';
import { CourseEditor } from '../../../src/web/course-editor/CourseEditor';
import { ImageCourseEditor, MarkerGlyph } from '../../../src/web/image-editor/ImageCourseEditor';
import type { AdminEventDetail } from '../../../src/web/pages/adminApi';
import { resolveStudioBackTarget } from '../../../src/web/map-studio/MapStudioPage';

const TOKEN_KEY = 'orienteering.admin.token.v1';

function stubBrowser(): void {
  const data = new Map<string, string>([[TOKEN_KEY, 'test-token']]);
  vi.stubGlobal('window', {
    location: { origin: 'http://192.0.2.10:15511', hostname: '192.0.2.10' },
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

function render(node: ReactNode, path = '/events/4'): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

const DRAFT_EVENT: AdminEventDetail = {
  id: 4,
  name: '图片制图测试赛',
  status: 'DRAFT',
  join_code: null,
  gps_radius_m: 20,
  map_mode: 'IMAGE',
  basemap_meta: null,
  image_meta: {
    width_px: 1200,
    height_px: 1800,
    mime_type: 'image/png',
    render_mode: 'BASE_MAP',
    image_url: '/api/v1/admin/events/4/base-image',
    size_bytes: 1000,
    sha256: 'abc123',
    uploaded_at: 1_700_000_000_000,
  },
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

function buttonTagFor(html: string, text: string): string {
  const index = html.indexOf(text);
  expect(index, `missing button text ${text}`).toBeGreaterThan(-1);
  const open = html.lastIndexOf('<button', index);
  const close = html.indexOf('>', open);
  return html.slice(open, close + 1);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  stubBrowser();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MapStudio back button target', () => {
  it('returns to the event when opened from an event', () => {
    expect(resolveStudioBackTarget(7, 0)).toBe('event');
    expect(resolveStudioBackTarget(7, 3)).toBe('event');
  });

  it('returns to the previous page or the event list for standalone studio entry', () => {
    expect(resolveStudioBackTarget(null, 2)).toBe('history');
    expect(resolveStudioBackTarget(null, 0)).toBe('events');
  });
});

describe('ArtifactPanel bulk download', () => {
  it('disables bulk download when no artifacts exist', () => {
    const html = render(<ArtifactPanel event={DRAFT_EVENT} onChanged={() => undefined} />);
    expect(html).toContain('一键下载全部');
    expect(buttonTagFor(html, '一键下载全部')).toMatch(/\bdisabled=""/);
  });

  it('enables bulk download once ready artifacts exist', () => {
    const withArtifacts: AdminEventDetail = {
      ...DRAFT_EVENT,
      artifacts: {
        'map_player.png': {
          name: 'map_player.png',
          download_url: '/api/v1/admin/events/4/artifacts/map_player.png',
          status: 'READY',
          revision: 1,
        },
      },
    };
    const html = render(<ArtifactPanel event={withArtifacts} onChanged={() => undefined} />);
    expect(buttonTagFor(html, '一键下载全部')).not.toMatch(/\bdisabled=""/);
    expect(buttonTagFor(html, '一键下载全部')).toContain(
      'title="将全部已生成的可下载产物打包为单个 ZIP 压缩包并下载"',
    );
  });
});

describe('CourseEditor point list card layout', () => {
  it('gives every point the same header slots and aligned two-column action bar', () => {
    const html = renderToStaticMarkup(
      <CourseEditor
        initialCourse={{
          start: { lng: 116.397428, lat: 39.90923 },
          controls: [{ lng: 116.3981, lat: 39.9095, code: 'A3' }],
          finish: { lng: 116.399, lat: 39.9098 },
        }}
      />,
    );

    expect(html.match(/data-testid="course-point-actions"/g)).toHaveLength(3);
    expect(html.match(/class="mt-3 grid grid-cols-2 gap-2"/g)).toHaveLength(3);
    expect(html.match(/data-testid="course-point-code"/g)).toHaveLength(3);
    expect(html.match(/class="min-h-12"/g)).toHaveLength(2);
    expect(html.match(/在此后插入/g)).toHaveLength(1);
    expect(html.match(/>删除</g)).toHaveLength(3);
  });
});

describe('ImageCourseEditor marker glyphs and point rows', () => {
  it('draws one ring for controls even when selected and two rings only for the finish', () => {
    const selectedControl = renderToStaticMarkup(
      <MarkerGlyph kind="CONTROL" bound finished={false} selected />,
    );
    expect(selectedControl.match(/<circle\b/g)).toHaveLength(1);
    expect(selectedControl).toContain('r="13"');
    expect(selectedControl).toContain('drop-shadow');

    const finish = renderToStaticMarkup(
      <MarkerGlyph kind="FINISH" bound finished={false} />,
    );
    expect(finish.match(/<circle\b/g)).toHaveLength(2);
    expect(finish.match(/<circle\b[^>]*\br="14"/g)).toHaveLength(1);
    expect(finish.match(/<circle\b[^>]*\br="7"/g)).toHaveLength(1);
  });

  it('keeps code badges and delete buttons in fixed columns for every route point row', () => {
    const withPoints: AdminEventDetail = {
      ...DRAFT_EVENT,
      checkpoints: [
        {
          id: 1,
          event_id: 4,
          kind: 'START',
          seq: 0,
          code: null,
          lng_gcj02: null,
          lat_gcj02: null,
          bound_survey_point_id: null,
          image_marker: { x: 0.1, y: 0.1, label_dx_mm: 0, label_dy_mm: 0 },
        },
        {
          id: 2,
          event_id: 4,
          kind: 'CONTROL',
          seq: 1,
          code: 'A3',
          lng_gcj02: null,
          lat_gcj02: null,
          bound_survey_point_id: null,
          image_marker: { x: 0.5, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 },
        },
        {
          id: 3,
          event_id: 4,
          kind: 'FINISH',
          seq: 2,
          code: null,
          lng_gcj02: null,
          lat_gcj02: null,
          bound_survey_point_id: null,
          image_marker: { x: 0.9, y: 0.9, label_dx_mm: 0, label_dy_mm: 0 },
        },
      ],
    };
    const html = render(
      <ImageCourseEditor event={withPoints} onChanged={() => undefined} />,
      '/events/4/course',
    );

    expect(html.match(/data-testid="route-point-row-/g)).toHaveLength(3);
    expect(html.match(/data-testid="image-point-code"/g)).toHaveLength(3);
    expect(html.match(/class="flex w-12 shrink-0 justify-end pt-1"/g)).toHaveLength(3);
    expect(html.match(/aria-label="删除/g)).toHaveLength(3);
  });
});

describe('ImageCourseEditor toolbar actions', () => {
  it('exposes fit-to-window and fullscreen controls with matching labels', () => {
    const html = render(
      <ImageCourseEditor event={DRAFT_EVENT} onChanged={() => undefined} />,
      '/events/4/course',
    );
    expect(html).toContain('aria-label="适应窗口"');
    expect(buttonTagFor(html, 'data-testid="image-editor-fit-window"')).toContain(
      'data-testid="image-editor-fit-window"',
    );
    expect(html).toContain('aria-label="进入全屏"');
    expect(html).toContain('aria-pressed="false"');
  });
});

describe('CourseEditor fit-to-route control', () => {
  it('disables zoom-to-all with an explicit hint when the route is empty', () => {
    const html = renderToStaticMarkup(<CourseEditor />);
    expect(buttonTagFor(html, '缩放到全部点')).toMatch(/\bdisabled=""/);
    expect(html).toContain('暂无点位可缩放');
  });

  it('enables zoom-to-all as soon as the route has a point', () => {
    const html = renderToStaticMarkup(
      <CourseEditor
        initialCourse={{
          start: { lng: 116.397428, lat: 39.90923 },
          controls: [{ lng: 116.3981, lat: 39.9095, code: 'A3' }],
        }}
      />,
    );
    expect(buttonTagFor(html, '缩放到全部点')).not.toMatch(/\bdisabled=""/);
    expect(html).not.toContain('暂无点位可缩放');
  });
});
