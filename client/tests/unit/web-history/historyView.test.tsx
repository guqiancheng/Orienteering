import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { components } from '../../../src/shared/api/schema';
import {
  AllRunsTable,
  ControlStatsTable,
  LegStatsTable,
  classifyHistoryRun,
  filterLeaderboardByMode,
  filterRunsByMode,
  formatDurationMs,
  formatLegInterval,
  formatPace,
  formatPassRate,
  summarizeRunStatuses,
} from '../../../src/web/pages/HistoryPage';

type HistoryRunItem = components['schemas']['HistoryRunItem'];
type LeaderboardEntry = components['schemas']['LeaderboardEntry'];

function makeRun(
  overrides: Partial<HistoryRunItem> & Pick<HistoryRunItem, 'run_id' | 'bib' | 'player_name'>,
): HistoryRunItem {
  return {
    event_id: 9,
    entry_mode: 'LIGHTWEIGHT',
    phase: 'CLOSED',
    outcome: 'VALID',
    appeal_state: 'NONE',
    upload_state: 'READY',
    clock_review_state: 'NONE',
    clock_anomaly: false,
    tied: false,
    uploaded_count: 2,
    expected_count: 2,
    ...overrides,
  };
}

describe('history run classification', () => {
  it('distinguishes every registered outcome including waiting-list cancellation', () => {
    expect(classifyHistoryRun(makeRun({ run_id: 1, bib: '001', player_name: 'A', outcome: 'VALID' }))).toMatchObject({
      key: 'VALID',
      label: '有效',
    });
    expect(classifyHistoryRun(makeRun({ run_id: 2, bib: '002', player_name: 'B', outcome: 'INVALID' }))).toMatchObject({
      key: 'INVALID',
      label: '无效',
    });
    expect(classifyHistoryRun(makeRun({ run_id: 3, bib: '003', player_name: 'C', outcome: 'ABANDONED' }))).toMatchObject({
      key: 'ABANDONED',
      label: '弃权',
    });
    expect(classifyHistoryRun(makeRun({ run_id: 4, bib: '004', player_name: 'D', outcome: 'DNF' }))).toMatchObject({
      key: 'DNF',
      label: 'DNF',
    });
    expect(
      classifyHistoryRun(makeRun({ run_id: 5, bib: '005', player_name: 'E', outcome: 'INCOMPLETE_UPLOAD' })),
    ).toMatchObject({ key: 'INCOMPLETE_UPLOAD', label: '缺件' });
    expect(
      classifyHistoryRun(
        makeRun({
          run_id: 6,
          bib: '006',
          player_name: 'F',
          outcome: null,
          registration_cancelled_at: 1_700_000_000_000,
        }),
      ),
    ).toMatchObject({ key: 'CANCELLED', label: '候赛取消' });
    expect(
      classifyHistoryRun(makeRun({ run_id: 7, bib: '007', player_name: 'G', outcome: null })),
    ).toMatchObject({ key: 'PENDING', label: '未出分' });
  });

  it('summarizes all statuses in one pass', () => {
    const runs = [
      makeRun({ run_id: 1, bib: '001', player_name: 'A', outcome: 'VALID' }),
      makeRun({ run_id: 2, bib: '002', player_name: 'B', outcome: 'INVALID' }),
      makeRun({ run_id: 3, bib: '003', player_name: 'C', outcome: 'DNF' }),
      makeRun({
        run_id: 4,
        bib: '004',
        player_name: 'D',
        outcome: null,
        registration_cancelled_at: 1_700_000_000_000,
      }),
    ];
    expect(summarizeRunStatuses(runs)).toMatchObject({
      VALID: 1,
      INVALID: 1,
      DNF: 1,
      CANCELLED: 1,
      ABANDONED: 0,
      INCOMPLETE_UPLOAD: 0,
      PENDING: 0,
    });
  });
});

describe('mixed entry mode filtering', () => {
  const leaderboard: LeaderboardEntry[] = [
    {
      rank: 1,
      run_id: 1,
      player_name: '队员甲',
      bib: '001',
      effective_duration_ms: 60_000,
      clock_review_state: 'NONE',
      tied: false,
      entry_mode: 'MEMBER',
    },
    {
      rank: 2,
      run_id: 2,
      player_name: '轻量乙',
      bib: '002',
      effective_duration_ms: 70_000,
      clock_review_state: 'NONE',
      tied: false,
    },
  ];

  it('keeps original ranks while filtering the leaderboard by entry mode', () => {
    expect(filterLeaderboardByMode(leaderboard, 'ALL').map((entry) => entry.run_id)).toEqual([1, 2]);
    expect(filterLeaderboardByMode(leaderboard, 'MEMBER').map((entry) => entry.run_id)).toEqual([1]);
    expect(filterLeaderboardByMode(leaderboard, 'LIGHTWEIGHT').map((entry) => entry.run_id)).toEqual([2]);
  });

  it('treats missing entry_mode as LIGHTWEIGHT and filters full runs the same way', () => {
    const runs = [
      makeRun({ run_id: 1, bib: '001', player_name: '队员甲', entry_mode: 'MEMBER' }),
      makeRun({ run_id: 2, bib: '002', player_name: '轻量乙' }),
    ];
    expect(filterRunsByMode(runs, 'MEMBER').map((run) => run.run_id)).toEqual([1]);
    expect(filterRunsByMode(runs, 'LIGHTWEIGHT').map((run) => run.run_id)).toEqual([2]);
    expect(filterRunsByMode(runs, 'ALL')).toHaveLength(2);
  });
});

describe('history statistics formatting', () => {
  it('formats durations, pass rates, paces and leg intervals', () => {
    expect(formatDurationMs(65_430)).toBe('01:05.4');
    expect(formatDurationMs(3_665_400)).toBe('1:01:05.4');
    expect(formatDurationMs(null)).toBe('—');
    expect(formatPassRate(0.875)).toBe('87.5%');
    expect(formatPassRate(1.2)).toBe('100.0%');
    expect(formatPassRate(undefined)).toBe('—');
    expect(formatPace(240)).toBe('4:00 /km');
    expect(formatPace(null)).toBe('—');
    expect(formatLegInterval({ from_seq: 0, to_seq: 1 }, 3)).toBe('起点 → 第 1 点');
    expect(formatLegInterval({ from_seq: 3, to_seq: 4 }, 3)).toBe('第 3 点 → 终点');
  });
});

describe('history detail tables', () => {
  it('renders every registered runner with mode badges and outcome labels', () => {
    const runs = [
      makeRun({
        run_id: 1,
        bib: '001',
        player_name: '队员甲',
        entry_mode: 'MEMBER',
        group_name_snapshot: 'A组',
        rank: 1,
        effective_duration_ms: 60_000,
      }),
      makeRun({ run_id: 2, bib: '002', player_name: '无效乙', outcome: 'INVALID' }),
      makeRun({ run_id: 3, bib: '003', player_name: '弃权丙', outcome: 'ABANDONED' }),
      makeRun({ run_id: 4, bib: '004', player_name: '缺件丁', outcome: 'DNF' }),
      makeRun({
        run_id: 5,
        bib: '005',
        player_name: '少传戊',
        outcome: 'INCOMPLETE_UPLOAD',
        uploaded_count: 4,
        expected_count: 6,
        missing: ['3', '4'],
      }),
      makeRun({
        run_id: 6,
        bib: '006',
        player_name: '取消己',
        outcome: null,
        registration_cancelled_at: 1_700_000_000_000,
      }),
    ];
    const html = renderToStaticMarkup(<AllRunsTable runs={runs} />);
    expect(html).toContain('队员甲');
    expect(html).toContain('A组');
    expect(html).toContain('队员模式');
    expect(html).toContain('轻量模式');
    expect(html).toContain('有效');
    expect(html).toContain('无效');
    expect(html).toContain('弃权');
    expect(html).toContain('DNF');
    expect(html).toContain('缺件');
    expect(html).toContain('候赛取消');
    expect(html).toContain('4 / 6');
    expect(html).toContain('缺件 2 项');
    expect(html.match(/data-run-status=/g)).toHaveLength(6);
  });

  it('renders control pass rates and leg summaries', () => {
    const controlHtml = renderToStaticMarkup(
      <ControlStatsTable
        stats={[
          {
            seq: 1,
            expected_code: '31',
            total: 10,
            passed: 8,
            failed: 2,
            missing: 1,
            pass_rate: 0.8,
          },
          { seq: 2, expected_code: null, total: 0, passed: 0, failed: 0, missing: 0, pass_rate: 0 },
        ]}
      />,
    );
    expect(controlHtml).toContain('31');
    expect(controlHtml).toContain('80.0%');
    expect(controlHtml).toContain('—');

    const legHtml = renderToStaticMarkup(
      <LegStatsTable
        controlCount={2}
        stats={[
          {
            leg_index: 1,
            from_seq: 0,
            to_seq: 1,
            sample_count: 4,
            avg_duration_ms: 125_000,
            min_duration_ms: 110_000,
            max_duration_ms: 140_000,
            avg_pace_sec_per_km: 300,
            distance_m: 500,
          },
          {
            leg_index: 3,
            from_seq: 2,
            to_seq: 3,
            sample_count: 3,
            avg_duration_ms: null,
            min_duration_ms: null,
            max_duration_ms: null,
            avg_pace_sec_per_km: null,
            distance_m: null,
          },
        ]}
      />,
    );
    expect(legHtml).toContain('起点 → 第 1 点');
    expect(legHtml).toContain('第 2 点 → 终点');
    expect(legHtml).toContain('02:05.0');
    expect(legHtml).toContain('5:00 /km');
    expect(legHtml).toContain('500 m');
  });
});
