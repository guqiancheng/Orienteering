import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { FormatTagBadge, normalizeFormatTag } from '../../../src/web/ui';
import {
  buildEventCalendarMonths,
  buildEventMonthGroups,
  eventBasisTimestamp,
  filterEventsByTimeRange,
} from '../../../src/web/pages/EventListPage';
import {
  DEFAULT_HISTORY_TIME_RANGE,
  SeasonChronicleStrip,
  buildSeasonChronicles,
  filterHistoryByTimeRange,
  groupHistoryByMonth,
  historyBasisTimestamp,
} from '../../../src/web/pages/HistoryPage';
import {
  cloneAdminEvent,
  listAdminEventsResponse,
  restoreAdminEvent,
  type AdminEventSummary,
} from '../../../src/web/pages/adminApi';
import { apiClient } from '../../../src/shared/api';

const DAY_MS = 24 * 60 * 60 * 1000;
// 2026-12-22 12:00 Asia/Shanghai
const NOW = Date.UTC(2026, 11, 22, 4, 0, 0);

function makeEvent(overrides: Partial<AdminEventSummary> & Pick<AdminEventSummary, 'id' | 'name'>): AdminEventSummary {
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

describe('format tag badge', () => {
  it('normalizes tags and renders localized labels', () => {
    expect(normalizeFormatTag(undefined)).toBe('STANDARD');
    expect(normalizeFormatTag('NIGHT')).toBe('NIGHT');
    expect(renderToStaticMarkup(<FormatTagBadge tag="MICRO" />)).toContain('百米赛');
    const html = renderToStaticMarkup(<FormatTagBadge tag="SCORE" />);
    expect(html).toContain('积分赛');
    expect(html).toContain('data-format-tag="SCORE"');
    expect(renderToStaticMarkup(<FormatTagBadge />)).toContain('标准赛');
  });
});

describe('event list time filtering, month groups and calendar', () => {
  const events = [
    makeEvent({ id: 1, name: '十二月赛', created_at: Date.UTC(2026, 11, 20, 4, 0, 0), ended_at: Date.UTC(2026, 11, 21, 4, 0, 0) }),
    makeEvent({ id: 2, name: '十一月赛', created_at: Date.UTC(2026, 10, 10, 4, 0, 0), ended_at: Date.UTC(2026, 10, 11, 4, 0, 0) }),
    makeEvent({
      id: 3,
      name: '未排期草稿',
      status: 'DRAFT',
      created_at: 0,
      published_at: null,
      ended_at: null,
    }),
  ];

  it('resolves basis timestamps per field', () => {
    expect(eventBasisTimestamp(events[0], 'created')).toBe(events[0].created_at);
    expect(eventBasisTimestamp(events[0], 'published')).toBe(events[0].published_at ?? null);
    expect(eventBasisTimestamp(events[2], 'ended')).toBeNull();
  });

  it('filters events by the selected time range and basis', () => {
    const last7 = filterEventsByTimeRange(
      events,
      { preset: '7D', basis: 'created', customStart: '', customEnd: '' },
      NOW,
    );
    expect(last7.map((event) => event.id)).toEqual([1]);

    const custom = filterEventsByTimeRange(
      events,
      { preset: 'CUSTOM', basis: 'created', customStart: '2026-11-01', customEnd: '2026-11-30' },
      NOW,
    );
    expect(custom.map((event) => event.id)).toEqual([2]);

    const endedRange = filterEventsByTimeRange(
      events,
      { preset: '30D', basis: 'ended', customStart: '', customEnd: '' },
      NOW,
    );
    expect(endedRange.map((event) => event.id)).toEqual([1]);

    const endedNovember = filterEventsByTimeRange(
      events,
      { preset: 'CUSTOM', basis: 'ended', customStart: '2026-11-01', customEnd: '2026-11-30' },
      NOW,
    );
    expect(endedNovember.map((event) => event.id)).toEqual([2]);
  });

  it('groups events by month and keeps unscheduled drafts separate', () => {
    const groups = buildEventMonthGroups(events, 'created');
    expect(groups.map((group) => group.key)).toEqual(['2026-12', '2026-11', 'unscheduled']);
    expect(groups[2].label).toBe('未排期草稿');
    expect(groups[0].items.map((event) => event.id)).toEqual([1]);
  });

  it('builds a Monday-first calendar grid per month with events on their day', () => {
    const groups = buildEventMonthGroups(events, 'created');
    const months = buildEventCalendarMonths(groups, 'created');
    expect(months.map((month) => month.key)).toEqual(['2026-12', '2026-11']);
    const december = months[0];
    expect(december.cells.length % 7).toBe(0);
    const december20 = december.cells.find((cell) => cell.day === 20);
    expect(december20?.events.map((event) => event.id)).toEqual([1]);
    // 2026-12-01 为周二，周一列留空
    expect(december.cells[0]).toEqual({ day: null, events: [] });
    expect(december.cells[1].day).toBe(1);
  });
});

describe('history list time filter, month groups and season chronicle', () => {
  const historyEvents = [
    makeEvent({
      id: 11,
      name: '2026 冬季赛',
      ended_at: Date.UTC(2026, 11, 20, 4, 0, 0),
      total_distance_m: 1200,
      finished_count: 8,
      valid_count: 6,
    }),
    makeEvent({
      id: 12,
      name: '2026 夏季长距离',
      ended_at: Date.UTC(2026, 6, 10, 4, 0, 0),
      total_distance_m: 3400,
      finished_count: 12,
      valid_count: 9,
    }),
    makeEvent({
      id: 13,
      name: '2025 年度赛',
      ended_at: Date.UTC(2025, 9, 1, 4, 0, 0),
      total_distance_m: 800,
      finished_count: 5,
      valid_count: 4,
    }),
  ];

  it('filters and groups history events by the selected basis', () => {
    expect(historyBasisTimestamp(historyEvents[0], 'ended')).toBe(historyEvents[0].ended_at);
    expect(historyBasisTimestamp(historyEvents[0], 'created')).toBe(historyEvents[0].created_at);

    const filtered = filterHistoryByTimeRange(
      historyEvents,
      { ...DEFAULT_HISTORY_TIME_RANGE, preset: 'YEAR', basis: 'ended' },
      NOW,
    );
    expect(filtered.map((event) => event.id)).toEqual([11, 12]);

    const groups = groupHistoryByMonth(filtered, 'ended');
    expect(groups.map((group) => group.key)).toEqual(['2026-12', '2026-07']);
    const july = groups[1];
    expect(july.label).toBe('2026 年 7 月');
  });

  it('aggregates season highlights and renders the chronicle strip', () => {
    const seasons = buildSeasonChronicles(historyEvents);
    expect(seasons.map((season) => season.year)).toEqual([2026, 2025]);
    expect(seasons[0]).toMatchObject({
      eventCount: 2,
      finishedCount: 20,
      validCount: 15,
      totalDistanceM: 4600,
    });
    expect(seasons[0].longestEvent).toMatchObject({ id: 12, name: '2026 夏季长距离' });
    expect(seasons[1]).toMatchObject({ eventCount: 1, totalDistanceM: 800 });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SeasonChronicleStrip events={historyEvents} />
      </MemoryRouter>,
    );
    expect(html).toContain('赛季编年史高光横轴');
    expect(html).toContain('2026');
    expect(html).toContain('2025');
    expect(html).toContain('最长路线');
    expect(html).toContain('2026 夏季长距离');
    expect(html.match(/data-testid="season-chronicle-strip"/g)).toHaveLength(1);
  });

  it('renders nothing for an empty season strip', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SeasonChronicleStrip events={[]} />
      </MemoryRouter>,
    );
    expect(html).toBe('');
  });
});

describe('stateful adminApi calls for deleted panel, restore and clone', () => {
  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  beforeEach(() => {
    const data = new Map<string, string>([['orienteering.admin.token.v1', 'unit-token']]);
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => data.set(key, String(value)),
        removeItem: (key: string) => data.delete(key),
      },
    });
    apiClient.setTokenProvider(() => 'unit-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    apiClient.setTokenProvider(undefined);
  });

  it('requests deleted_only=true and returns counts', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const payload = {
      items: [makeEvent({ id: 6, name: '已删草稿', status: 'DRAFT', deleted_at: 1_700_000_000_000 })],
      counts: { active_total: 10, published: 1, draft: 4, ended: 5, deleted: 1 },
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(payload));

    const response = await listAdminEventsResponse({ deletedOnly: true });
    expect(response.counts?.deleted).toBe(1);
    expect(response.items[0].deleted_at).toBe(1_700_000_000_000);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('/api/v1/admin/events?deleted_only=true');
    expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
  });

  it('posts restore and clone commands to their endpoints', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 5, name: '恢复赛', status: 'DRAFT' }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 9, name: '恢复赛（副本）', status: 'DRAFT' }));

    const restored = await restoreAdminEvent(5);
    const cloned = await cloneAdminEvent(5);

    expect(restored.id).toBe(5);
    expect(cloned.id).toBe(9);
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/v1/admin/events/5/restore');
    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(String(fetchMock.mock.calls[1][0])).toBe('/api/v1/admin/events/5/clone');
    expect(fetchMock.mock.calls[1][1]?.method).toBe('POST');
    expect(DAY_MS).toBeGreaterThan(0);
  });
});
