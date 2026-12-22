import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MonthGroupSection,
  formatMonthLabel,
  groupByMonth,
  monthKeyShanghai,
} from '../../../src/web/ui';

interface Sample {
  id: number;
  ts: number | null;
  label: string;
}

describe('month grouping helpers', () => {
  it('computes Asia/Shanghai month keys across UTC boundaries', () => {
    expect(monthKeyShanghai(Date.UTC(2026, 11, 31, 15, 59, 0))).toBe('2026-12');
    expect(monthKeyShanghai(Date.UTC(2026, 11, 31, 16, 0, 0))).toBe('2027-01');
    expect(formatMonthLabel('2026-12')).toBe('2026 年 12 月');
    expect(formatMonthLabel('unscheduled')).toBe('unscheduled');
  });

  it('groups by month descending and collects unscheduled items', () => {
    const items: Sample[] = [
      { id: 1, ts: Date.UTC(2026, 10, 5, 2, 0, 0), label: 'Nov A' },
      { id: 2, ts: Date.UTC(2026, 11, 2, 2, 0, 0), label: 'Dec A' },
      { id: 3, ts: null, label: 'Draft' },
      { id: 4, ts: Date.UTC(2026, 11, 10, 2, 0, 0), label: 'Dec B' },
    ];
    const groups = groupByMonth(items, (item) => item.ts);
    expect(groups.map((group) => group.key)).toEqual(['2026-12', '2026-11', 'unscheduled']);
    expect(groups[0].label).toBe('2026 年 12 月');
    expect(groups[0].items.map((item) => item.id)).toEqual([2, 4]);
    expect(groups[2].label).toBe('未排期草稿');
    expect(groups[2].items.map((item) => item.id)).toEqual([3]);
  });

  it('supports custom unscheduled predicate and hiding unscheduled group', () => {
    const items: Sample[] = [
      { id: 1, ts: Date.UTC(2026, 11, 2, 2, 0, 0), label: 'Dec A' },
      { id: 2, ts: Date.UTC(2026, 11, 3, 2, 0, 0), label: 'Dec B' },
    ];
    const groups = groupByMonth(items, (item) => item.ts, {
      unscheduledLabel: '未排期',
      isUnscheduled: (item) => item.id === 2,
    });
    expect(groups.map((group) => group.key)).toEqual(['2026-12', 'unscheduled']);
    expect(groups[1].items.map((item) => item.id)).toEqual([2]);
    expect(groups[1].label).toBe('未排期');
    expect(groupByMonth(items, (item) => item.ts, { includeUnscheduled: false })).toHaveLength(1);
  });
});

describe('MonthGroupSection rendering', () => {
  const groups = groupByMonth<Sample>(
    [
      { id: 1, ts: Date.UTC(2026, 11, 2, 2, 0, 0), label: 'Dec A' },
      { id: 2, ts: null, label: 'Draft' },
    ],
    (item) => item.ts,
  );

  it('renders month header, horizontal divider, collapse toggle and item bodies', () => {
    const html = renderToStaticMarkup(
      <MonthGroupSection
        groups={groups}
        countUnit="场"
        renderItem={(item) => <span>{item.label}</span>}
      />,
    );
    expect(html).toContain('data-month-group="2026-12"');
    expect(html).toContain('2026 年 12 月');
    expect(html).toContain('data-month-group="unscheduled"');
    expect(html).toContain('未排期草稿');
    expect(html.match(/data-testid="month-group-divider"/g)).toHaveLength(2);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('折叠');
    expect(html).toContain('Dec A');
    expect(html).toContain('Draft');
    expect(html).toContain('1 场');
  });

  it('renders collapsed groups without body content', () => {
    const html = renderToStaticMarkup(
      <MonthGroupSection
        groups={groups}
        defaultCollapsedKeys={['2026-12']}
        renderItem={(item) => <span>{item.label}</span>}
      />,
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('展开');
    expect(html).not.toContain('Dec A');
    expect(html).toContain('Draft');
  });

  it('supports custom group body rendering for tables', () => {
    const html = renderToStaticMarkup(
      <MonthGroupSection
        groups={groups}
        renderItem={() => null}
        renderGroupBody={(items) => <table data-custom-table><tbody><tr><td>{items.length}</td></tr></tbody></table>}
      />,
    );
    expect(html.match(/data-custom-table/g)).toHaveLength(2);
  });

  it('renders the empty message when there are no groups', () => {
    const html = renderToStaticMarkup(
      <MonthGroupSection groups={[]} renderItem={() => null} emptyMessage="暂无赛事" />,
    );
    expect(html).toContain('暂无赛事');
  });
});
