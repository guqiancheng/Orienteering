// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoachAnalysisPage } from '../../../src/web/pages/CoachAnalysisPage';
import { getEventAnalysisInRange } from '../../../src/web/analysis/api';
import {
  fetchEventBasemapForAnalysis,
  fetchEventBaseImage,
  getAdminEvent,
  getEventHistory,
  type AdminEventDetail,
} from '../../../src/web/pages/adminApi';
import type { EventAnalysis } from '../../../src/web/analysis';

vi.mock('../../../src/web/analysis/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/web/analysis/api')>();
  return { ...actual, getEventAnalysisInRange: vi.fn() };
});

vi.mock('../../../src/web/pages/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/web/pages/adminApi')>();
  return {
    ...actual,
    getAdminEvent: vi.fn(),
    getEventHistory: vi.fn(),
    fetchEventBaseImage: vi.fn(),
    fetchEventBasemapForAnalysis: vi.fn(),
  };
});

const TOKEN_KEY = 'orienteering.admin.token.v1';

const EVENT: AdminEventDetail = {
  id: 9,
  name: '教练分析测试赛',
  status: 'ENDED',
  join_code: 'ABC123',
  gps_radius_m: 20,
  map_mode: 'ONLINE',
  basemap_meta: null,
  image_meta: null,
  distance_style: null,
  total_distance_m: 1200,
  course_revision: 2,
  artifact_revision: 2,
  artifacts: {},
  state_version: 1,
  max_runners: 50,
  registered_count: 5,
  registration_cancelled_count: 0,
  occupied_count: 0,
  created_at: 0,
  published_at: 1,
  ended_at: 2,
  checkpoints: [],
};

const ANALYSIS: EventAnalysis = {
  event_id: 9,
  scope: 'RACE',
  generated_at: 1_700_000_000_000,
  cache_key: 'analysis:v1:9:RACE:10:2',
  entry_modes: ['MEMBER'],
  track_count: 5,
  segment_count: 5,
  point_count: 10,
  max_uploaded_at: 10,
  heatmap: {
    cols: 2,
    rows: 2,
    max_value: 4,
    values: [0, 2, 4, 0],
    bbox_gcj02: [116.39, 39.9, 116.4, 39.91],
  },
  registration: null,
  leg_detours: [],
  stop_hotspots: [],
  previews: Array.from({ length: 5 }, (_, index) => ({
    owner_type: 'RACE' as const,
    owner_id: index + 1,
    segment_count: 1,
    point_count: 2,
    decimation_step: 1,
    points: [
      { lng_wgs84: 116.394, lat_wgs84: 39.904, elapsed_ms: 0 },
      { lng_wgs84: 116.396, lat_wgs84: 39.906, elapsed_ms: 1_000 },
    ],
  })),
};

let container: HTMLDivElement;
let root: Root;

function flushMicrotasks(): Promise<void> {
  let chain = Promise.resolve();
  for (let index = 0; index < 10; index += 1) chain = chain.then(() => undefined);
  return chain;
}

async function settle(): Promise<void> {
  await act(async () => {
    await flushMicrotasks();
  });
  await act(async () => {
    await flushMicrotasks();
  });
}

function previewButton(ownerId: number): HTMLButtonElement {
  const button = container.querySelector(`[data-testid="analysis-preview-RACE-${ownerId}"]`);
  expect(button, `missing preview ${ownerId}`).not.toBeNull();
  return button as HTMLButtonElement;
}

function pressedPreviewIds(): number[] {
  return [1, 2, 3, 4, 5].filter(
    (ownerId) => previewButton(ownerId).getAttribute('aria-pressed') === 'true',
  );
}

function ghostButton(testId: string): HTMLButtonElement {
  const button = container.querySelector(`[data-testid="${testId}"]`);
  expect(button, `missing ghost button ${testId}`).not.toBeNull();
  return button as HTMLButtonElement;
}

function ghostListLength(): number {
  return container.querySelectorAll('[data-testid="ghost-preview-list"] li').length;
}

function ghostPanelText(): string {
  return container.querySelector('[data-testid="ghost-replay-panel"]')?.textContent ?? '';
}

function clickElement(element: Element | null): void {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).click();
  });
}

function renderPage(): void {
  act(() => {
    root.render(
      <MemoryRouter initialEntries={['/events/9/analysis']}>
        <Routes>
          <Route path="/events/:eventId/analysis" element={<CoachAnalysisPage />} />
          <Route path="*" element={<div data-testid="route-probe" />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  window.localStorage.setItem(TOKEN_KEY, 'unit-test-token');
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    })),
  );
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    null as unknown as CanvasRenderingContext2D,
  );
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:mock'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });

  vi.mocked(getAdminEvent).mockReset();
  vi.mocked(getAdminEvent).mockResolvedValue(EVENT);
  vi.mocked(getEventHistory).mockReset();
  vi.mocked(getEventHistory).mockResolvedValue({ all_runs: [] } as never);
  vi.mocked(fetchEventBaseImage).mockReset();
  vi.mocked(fetchEventBaseImage).mockResolvedValue(new Blob());
  vi.mocked(fetchEventBasemapForAnalysis).mockReset();
  vi.mocked(fetchEventBasemapForAnalysis).mockResolvedValue(null);
  vi.mocked(getEventAnalysisInRange).mockReset();
  vi.mocked(getEventAnalysisInRange).mockResolvedValue(ANALYSIS);

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = '';
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WEB-POLISH-ROUND2 coach analysis Ghost Replay selection', () => {
  it('keeps select-all/reset and page multi-select in one controlled selection state', async () => {
    renderPage();
    await settle();

    // 初始仅回退选中首条，全选可用、重置禁用，页面与面板计数一致。
    expect(pressedPreviewIds()).toEqual([1]);
    expect(container.textContent).toContain('已选 1 / 4 条');
    expect(ghostPanelText()).toContain('已选 1 条');
    expect(ghostListLength()).toBe(1);
    expect(ghostButton('ghost-select-all').disabled).toBe(false);
    expect(ghostButton('ghost-select-reset').disabled).toBe(true);

    // 全选前 4 条：页面勾选与面板列表同步为 4 条。
    clickElement(ghostButton('ghost-select-all'));
    expect(pressedPreviewIds()).toEqual([1, 2, 3, 4]);
    expect(container.textContent).toContain('已选 4 / 4 条');
    expect(ghostPanelText()).toContain('已选 4 条');
    expect(ghostListLength()).toBe(4);
    expect(ghostButton('ghost-select-all').disabled).toBe(true);
    expect(ghostButton('ghost-select-reset').disabled).toBe(false);
    expect(previewButton(5).disabled).toBe(true);

    // 重置仅留首条。
    clickElement(ghostButton('ghost-select-reset'));
    expect(pressedPreviewIds()).toEqual([1]);
    expect(container.textContent).toContain('已选 1 / 4 条');
    expect(ghostPanelText()).toContain('已选 1 条');
    expect(ghostListLength()).toBe(1);
    expect(ghostButton('ghost-select-all').disabled).toBe(false);
    expect(ghostButton('ghost-select-reset').disabled).toBe(true);

    // 页面手动多选 4 条后取消一条，面板跟随页面选中，不再重置为全部候选。
    clickElement(previewButton(2));
    clickElement(previewButton(3));
    clickElement(previewButton(4));
    expect(pressedPreviewIds()).toEqual([1, 2, 3, 4]);
    expect(ghostListLength()).toBe(4);

    clickElement(previewButton(2));
    expect(pressedPreviewIds()).toEqual([1, 3, 4]);
    expect(container.textContent).toContain('已选 3 / 4 条');
    expect(ghostPanelText()).toContain('已选 3 条');
    expect(ghostListLength()).toBe(3);
    expect(ghostButton('ghost-select-reset').disabled).toBe(false);
  });
});
