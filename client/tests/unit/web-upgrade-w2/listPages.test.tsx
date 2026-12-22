// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventListPage } from '../../../src/web/pages/EventListPage';
import { HistoryPage } from '../../../src/web/pages/HistoryPage';
import {
  cloneAdminEvent,
  listAdminEventsResponse,
  restoreAdminEvent,
  type AdminEventDetail,
  type AdminEventSummary,
  type EventStatusCounts,
} from '../../../src/web/pages/adminApi';

vi.mock('../../../src/web/pages/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/web/pages/adminApi')>();
  return {
    ...actual,
    listAdminEventsResponse: vi.fn(),
    restoreAdminEvent: vi.fn(),
    cloneAdminEvent: vi.fn(),
  };
});

const TOKEN_KEY = 'orienteering.admin.token.v1';

const COUNTS: EventStatusCounts = {
  active_total: 12,
  published: 1,
  draft: 4,
  ended: 7,
  deleted: 2,
};

function makeEvent(
  overrides: Partial<AdminEventSummary> & Pick<AdminEventSummary, 'id' | 'name'>,
): AdminEventSummary {
  return {
    status: 'ENDED',
    gps_radius_m: 25,
    map_mode: 'ONLINE',
    format_tag: 'STANDARD',
    control_count: 5,
    course_revision: 1,
    state_version: 0,
    max_runners: 50,
    registered_count: 10,
    registration_cancelled_count: 0,
    occupied_count: 0,
    finished_count: 8,
    valid_count: 7,
    created_at: Date.UTC(2026, 11, 20, 4, 0, 0),
    published_at: Date.UTC(2026, 11, 20, 5, 0, 0),
    ended_at: Date.UTC(2026, 11, 21, 4, 0, 0),
    ...overrides,
  };
}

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

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((item) =>
    item.textContent?.includes(label),
  );
  expect(button, `missing button: ${label}`).toBeTruthy();
  return button as HTMLButtonElement;
}

function clickElement(element: Element | null): void {
  expect(element).not.toBeNull();
  act(() => {
    (element as HTMLElement).click();
  });
}

function renderPage(element: JSX.Element, path: string): void {
  act(() => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={path} element={element} />
          <Route path="*" element={<div data-testid="route-probe">/events/other</div>} />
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
  vi.mocked(listAdminEventsResponse).mockReset();
  vi.mocked(restoreAdminEvent).mockReset();
  vi.mocked(cloneAdminEvent).mockReset();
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

describe('EventListPage deleted panel, views and actions', () => {
  it('renders four status cards and switches to the deleted panel to restore drafts', async () => {
    const activeEvents = [
      makeEvent({
        id: 1,
        name: '冬季公开赛',
        status: 'PUBLISHED',
        format_tag: 'MICRO',
        created_at: Date.UTC(2026, 11, 20, 4, 0, 0),
      }),
    ];
    const deletedEvent = makeEvent({
      id: 2,
      name: '待恢复草稿',
      status: 'DRAFT',
      deleted_at: Date.UTC(2026, 11, 21, 4, 0, 0),
    });
    vi.mocked(listAdminEventsResponse).mockImplementation(async (filter) => {
      if (filter?.deletedOnly) return { items: [deletedEvent], counts: COUNTS };
      return { items: activeEvents, counts: COUNTS };
    });
    vi.mocked(restoreAdminEvent).mockResolvedValue({ id: 2 } as AdminEventDetail);

    renderPage(<EventListPage />, '/events');
    await settle();

    const metricLabels = Array.from(container.querySelectorAll('.tac-metric__label')).map(
      (node) => node.textContent,
    );
    expect(metricLabels).toEqual(['赛事总数', '已发布', '草稿', '已删除']);
    expect(container.textContent).toContain('冬季公开赛');
    expect(container.textContent).toContain('百米赛');
    expect(listAdminEventsResponse).toHaveBeenCalledWith({ status: null, deletedOnly: false });

    const deletedCardLabel = Array.from(container.querySelectorAll('.tac-metric__label')).find(
      (node) => node.textContent === '已删除',
    );
    clickElement(deletedCardLabel?.closest('button') ?? null);
    await settle();
    expect(listAdminEventsResponse).toHaveBeenCalledWith({ status: null, deletedOnly: true });
    expect(container.textContent).toContain('待恢复草稿');
    expect(container.textContent).toContain('已删除草稿');

    clickElement(findButton('恢复草稿'));
    await settle();
    expect(restoreAdminEvent).toHaveBeenCalledWith(2);
    expect(container.textContent).toContain('已恢复草稿「待恢复草稿」');
  });

  it('switches between card, table and calendar views', async () => {
    vi.mocked(listAdminEventsResponse).mockResolvedValue({
      items: [
        makeEvent({
          id: 3,
          name: '十二月月历赛',
          status: 'DRAFT',
          created_at: Date.UTC(2026, 11, 20, 4, 0, 0),
          ended_at: null,
        }),
      ],
      counts: COUNTS,
    });

    renderPage(<EventListPage />, '/events');
    await settle();
    expect(container.querySelector('[data-month-group]')).not.toBeNull();

    clickElement(findButton('紧凑表格'));
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.textContent).toContain('克隆为草稿');

    clickElement(findButton('月历'));
    expect(container.querySelector('[data-calendar-month="2026-12"]')).not.toBeNull();
    expect(container.textContent).toContain('周一');
    expect(container.textContent).toContain('十二月月历赛');
  });

  it('clones an active event and navigates to the new draft detail', async () => {
    vi.mocked(listAdminEventsResponse).mockResolvedValue({
      items: [makeEvent({ id: 4, name: '可克隆赛事', status: 'PUBLISHED' })],
      counts: COUNTS,
    });
    vi.mocked(cloneAdminEvent).mockResolvedValue({ id: 44 } as AdminEventDetail);

    renderPage(<EventListPage />, '/events');
    await settle();
    clickElement(findButton('克隆为草稿'));
    await settle();

    expect(cloneAdminEvent).toHaveBeenCalledWith(4);
    expect(container.querySelector('[data-testid="route-probe"]')?.textContent).toBe(
      '/events/other',
    );
  });
});

describe('HistoryPage season strip, time filter and month grouping', () => {
  it('lists ended events grouped by month with season chronicle and clone action', async () => {
    vi.mocked(listAdminEventsResponse).mockResolvedValue({
      items: [
        makeEvent({
          id: 21,
          name: '2026 冬季赛',
          ended_at: Date.UTC(2026, 11, 20, 4, 0, 0),
          total_distance_m: 1200,
        }),
        makeEvent({
          id: 22,
          name: '2025 年度赛',
          ended_at: Date.UTC(2025, 9, 1, 4, 0, 0),
          total_distance_m: 2400,
        }),
      ],
      counts: COUNTS,
    });
    vi.mocked(cloneAdminEvent).mockResolvedValue({ id: 99 } as AdminEventDetail);

    renderPage(<HistoryPage />, '/history');
    await settle();

    expect(container.querySelector('[data-testid="season-chronicle-strip"]')).not.toBeNull();
    expect(container.textContent).toContain('赛季编年史高光');
    expect(container.querySelector('[data-month-group="2026-12"]')).not.toBeNull();
    expect(container.querySelector('[data-month-group="2025-10"]')).not.toBeNull();
    expect(container.textContent).toContain('2026 冬季赛');
    expect(container.textContent).toContain('标准赛');
    expect(listAdminEventsResponse).toHaveBeenCalledWith({ status: 'ENDED' });

    clickElement(findButton('克隆为草稿'));
    await settle();
    expect(cloneAdminEvent).toHaveBeenCalledWith(21);
  });
});
