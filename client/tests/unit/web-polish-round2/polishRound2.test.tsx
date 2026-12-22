import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { components } from '../../../src/shared/api/schema';
import type { AthleteRunSummary } from '../../../src/web/pages/adminApi';
import { ActivityHeatCalendar } from '../../../src/web/pages/AthleteHistoryPage';
import { MistakeRadar, buildMistakeRadar } from '../../../src/web/pages/HistoryPage';
import { GhostReplayPanel, type TrackPreview } from '../../../src/web/analysis';

type RunSplitRow = components['schemas']['RunSplitRow'];
type LegStatItem = components['schemas']['LegStatItem'];

function makeSplitRow(
  overrides: Partial<RunSplitRow> & Pick<RunSplitRow, 'run_id' | 'bib' | 'player_name' | 'legs'>,
): RunSplitRow {
  return { entry_mode: 'LIGHTWEIGHT', ...overrides };
}

function makeLegStat(legIndex: number, overrides: Partial<LegStatItem> = {}): LegStatItem {
  return {
    leg_index: legIndex,
    from_seq: legIndex - 1,
    to_seq: legIndex,
    sample_count: 3,
    avg_duration_ms: 12000,
    min_duration_ms: 10000,
    max_duration_ms: 16000,
    avg_pace_sec_per_km: 120,
    distance_m: 100,
    ...overrides,
  };
}

describe('WEB-POLISH-ROUND2 radar and calendar polish', () => {
  it('summarizes lost time, reference average and efficiency for the redesigned radar', () => {
    const splits: RunSplitRow[] = [
      makeSplitRow({
        run_id: 1,
        bib: '001',
        player_name: '甲',
        rank: 1,
        legs: [
          { leg_index: 1, from_seq: 0, to_seq: 1, duration_ms: 10000 },
          { leg_index: 2, from_seq: 1, to_seq: 2, duration_ms: 15000 },
        ],
      }),
      makeSplitRow({
        run_id: 2,
        bib: '002',
        player_name: '乙',
        rank: 2,
        legs: [
          { leg_index: 1, from_seq: 0, to_seq: 1, duration_ms: 14000 },
          { leg_index: 2, from_seq: 1, to_seq: 2, duration_ms: 30000 },
        ],
      }),
    ];
    const stats = [
      makeLegStat(1, { avg_duration_ms: 12000, min_duration_ms: 10000 }),
      makeLegStat(2, { avg_duration_ms: 18000, min_duration_ms: 15000 }),
    ];
    const radar = buildMistakeRadar(splits, stats, 2);
    expect(radar?.summary).toMatchObject({
      totalLossMs: 19000,
      totalLostToAvgMs: 14000,
      mistakeCount: 2,
    });
    expect(radar?.summary.relativeEfficiency).toBeCloseTo(
      ((10000 + 15000) / (14000 + 30000)) * 100,
      5,
    );
    expect(radar?.summary.slowestLeg?.legIndex).toBe(2);
    expect(radar?.axes[0]).toMatchObject({
      avgDurationMs: 12000,
      minDurationMs: 10000,
      avgLossRatio: 0.2,
      lostToAvgMs: 2000,
    });
    const markup = renderToStaticMarkup(<MistakeRadar splits={splits} legStats={stats} />);
    expect(markup).toContain('data-testid="mistake-radar-average"');
    expect(markup).toContain('data-testid="mistake-radar-summary"');
    expect(markup).toContain('Lost Time');
  });

  it('renders visible inline heat colors for every non-zero calendar intensity level', () => {
    const base = { event_name: '测试赛', outcome: 'VALID', timestamp: 0 } as const;
    const items: AthleteRunSummary[] = [
      { ...base, id: 1, kind: 'RACE', event_id: 1, finished_at_device: Date.UTC(2026, 0, 1, 4) },
      { ...base, id: 2, kind: 'TRAINING', event_id: 1, finished_at_device: Date.UTC(2026, 0, 1, 5) },
      { ...base, id: 3, kind: 'TRAINING', event_id: 1, finished_at_device: Date.UTC(2026, 0, 1, 6) },
      { ...base, id: 4, kind: 'TRAINING', event_id: 1, finished_at_device: Date.UTC(2026, 0, 1, 7) },
      { ...base, id: 5, kind: 'RACE', event_id: 2, finished_at_device: Date.UTC(2026, 0, 2, 4) },
    ] as unknown as AthleteRunSummary[];
    const markup = renderToStaticMarkup(
      <ActivityHeatCalendar
        items={items}
        year={2026}
        years={[2026]}
        selectedDate={null}
        onYearChange={() => undefined}
        onSelectDate={() => undefined}
      />,
    );
    expect(markup).toContain('data-testid="heat-day-2026-01-01"');
    expect(markup).toContain('data-testid="heat-day-2026-01-02"');
    expect(markup).toContain('color-mix(in srgb, var(--tactical-accent) 25%, transparent)');
    expect(markup).toContain('background-color:var(--tactical-accent)');
    expect(markup).not.toContain('bg-tactical-accent/');
  });

  it('offers quick select-all and reset controls in the ghost replay multi-select area', () => {
    const previews: TrackPreview[] = Array.from({ length: 5 }, (_, index) => ({
      owner_type: 'RACE',
      owner_id: index + 1,
      segment_count: 1,
      point_count: 2,
      decimation_step: 1,
      points: [],
    }));
    const markup = renderToStaticMarkup(
      <GhostReplayPanel
        previews={previews}
        labelOf={(preview) => `选手${preview.owner_id}`}
      />,
    );
    expect(markup).toContain('data-testid="ghost-select-all"');
    expect(markup).toContain('data-testid="ghost-select-reset"');
    expect(markup).toContain('全选（前 4 条）');
    expect(markup).toContain('重置（仅留首条）');
    expect(markup).toContain('已选 4 条');
  });
});
