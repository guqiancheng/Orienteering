import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_TIME_RANGE,
  TimeRangeFilter,
  isCustomRangeInverted,
  resolveTimeRange,
  shanghaiDateStartMs,
  shanghaiTodayStartMs,
  withinTimeRange,
  type TimeRangeSelection,
} from '../../../src/web/ui';

const DAY_MS = 24 * 60 * 60 * 1000;
// 2026-12-22 12:00 Asia/Shanghai
const NOW = Date.UTC(2026, 11, 22, 4, 0, 0);

describe('shanghai date helpers', () => {
  it('parses YYYY-MM-DD as Asia/Shanghai midnight in UTC ms', () => {
    expect(shanghaiDateStartMs('2026-12-22')).toBe(Date.UTC(2026, 11, 21, 16, 0, 0));
    expect(shanghaiDateStartMs('2027-01-01')).toBe(Date.UTC(2026, 11, 31, 16, 0, 0));
    expect(shanghaiDateStartMs('2026-13-01')).toBeNull();
    expect(shanghaiDateStartMs('2026-02-30')).toBeNull();
    expect(shanghaiDateStartMs('bad')).toBeNull();
  });

  it('derives Shanghai today start across the UTC date boundary', () => {
    expect(shanghaiTodayStartMs(NOW)).toBe(Date.UTC(2026, 11, 21, 16, 0, 0));
    // 2026-12-22 00:30 Shanghai is still 2026-12-21 in UTC
    expect(shanghaiTodayStartMs(Date.UTC(2026, 11, 21, 16, 30, 0))).toBe(
      Date.UTC(2026, 11, 21, 16, 0, 0),
    );
  });
});

describe('resolveTimeRange presets', () => {
  const todayStart = Date.UTC(2026, 11, 21, 16, 0, 0);

  it('returns null bounds for ALL', () => {
    expect(resolveTimeRange(DEFAULT_TIME_RANGE, NOW)).toEqual({ start: null, end: null });
  });

  it('resolves TODAY / 7D / 30D to Shanghai natural-day windows', () => {
    expect(resolveTimeRange({ ...DEFAULT_TIME_RANGE, preset: 'TODAY' }, NOW)).toEqual({
      start: todayStart,
      end: todayStart + DAY_MS,
    });
    expect(resolveTimeRange({ ...DEFAULT_TIME_RANGE, preset: '7D' }, NOW)).toEqual({
      start: todayStart - 6 * DAY_MS,
      end: todayStart + DAY_MS,
    });
    expect(resolveTimeRange({ ...DEFAULT_TIME_RANGE, preset: '30D' }, NOW)).toEqual({
      start: todayStart - 29 * DAY_MS,
      end: todayStart + DAY_MS,
    });
  });

  it('resolves QUARTER and YEAR boundaries in Asia/Shanghai', () => {
    expect(resolveTimeRange({ ...DEFAULT_TIME_RANGE, preset: 'QUARTER' }, NOW)).toEqual({
      start: Date.UTC(2026, 9, 1) - 8 * 60 * 60 * 1000,
      end: Date.UTC(2027, 0, 1) - 8 * 60 * 60 * 1000,
    });
    expect(resolveTimeRange({ ...DEFAULT_TIME_RANGE, preset: 'YEAR' }, NOW)).toEqual({
      start: Date.UTC(2026, 0, 1) - 8 * 60 * 60 * 1000,
      end: Date.UTC(2027, 0, 1) - 8 * 60 * 60 * 1000,
    });
  });

  it('resolves CUSTOM date range inclusively on the end day', () => {
    const selection: TimeRangeSelection = {
      ...DEFAULT_TIME_RANGE,
      preset: 'CUSTOM',
      customStart: '2026-12-01',
      customEnd: '2026-12-02',
    };
    expect(resolveTimeRange(selection, NOW)).toEqual({
      start: Date.UTC(2026, 11, 1) - 8 * 60 * 60 * 1000,
      end: Date.UTC(2026, 11, 2) - 8 * 60 * 60 * 1000 + DAY_MS,
    });
    expect(isCustomRangeInverted(selection)).toBe(false);
    expect(
      isCustomRangeInverted({ ...selection, customStart: '2026-12-03', customEnd: '2026-12-02' }),
    ).toBe(true);
    // 仅填开始日期时，仅约束下界
    expect(resolveTimeRange({ ...selection, customEnd: '' }, NOW)).toEqual({
      start: Date.UTC(2026, 11, 1) - 8 * 60 * 60 * 1000,
      end: null,
    });
  });
});

describe('withinTimeRange', () => {
  const range = { start: 1000, end: 2000 };

  it('matches inclusive start and exclusive end', () => {
    expect(withinTimeRange(999, range)).toBe(false);
    expect(withinTimeRange(1000, range)).toBe(true);
    expect(withinTimeRange(1999, range)).toBe(true);
    expect(withinTimeRange(2000, range)).toBe(false);
    expect(withinTimeRange(null, range)).toBe(false);
    expect(withinTimeRange(0, range)).toBe(false);
  });

  it('matches every timestamp when the range is unbounded', () => {
    expect(withinTimeRange(null, { start: null, end: null })).toBe(true);
    expect(withinTimeRange(12345, { start: null, end: null })).toBe(true);
  });
});

describe('TimeRangeFilter rendering', () => {
  const basisOptions = [
    { value: 'created', label: '创建时间' },
    { value: 'ended', label: '结束时间' },
  ];

  it('marks the active preset and displays hit counts', () => {
    const html = renderToStaticMarkup(
      <TimeRangeFilter
        value={{ ...DEFAULT_TIME_RANGE, preset: '7D' }}
        onChange={() => undefined}
        basisOptions={basisOptions}
        hits={3}
        total={10}
        unit="场"
      />,
    );
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('命中');
    expect(html).toContain('>3</strong>');
    expect(html).toContain('/ 10 场');
    expect(html).toContain('时间依据');
    expect(html).not.toContain('开始日期');
  });

  it('shows custom date inputs and inverted-date alert when CUSTOM is selected', () => {
    const html = renderToStaticMarkup(
      <TimeRangeFilter
        value={{
          ...DEFAULT_TIME_RANGE,
          preset: 'CUSTOM',
          customStart: '2026-12-05',
          customEnd: '2026-12-01',
        }}
        onChange={() => undefined}
        basisOptions={basisOptions}
        hits={0}
        total={5}
      />,
    );
    expect(html).toContain('开始日期');
    expect(html).toContain('结束日期');
    expect(html).toContain('Asia/Shanghai');
    expect(html).toContain('开始日期不能晚于结束日期');
  });
});
