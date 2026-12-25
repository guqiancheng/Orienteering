import { describe, expect, it } from 'vitest';
import type { components } from '../../../src/shared/api/schema';
import { buildMistakeRadar, buildSplitMatrix } from '../../../src/web/pages/historySplits';

type Row = components['schemas']['RunSplitRow'];
type Stat = components['schemas']['LegStatItem'];

function leg(index: number, duration: number) {
  return { leg_index: index, from_seq: index - 1, to_seq: index, duration_ms: duration };
}

function row(id: number, rank: number | null, legs?: Row['legs']): Row {
  return {
    run_id: id,
    rank,
    bib: String(id),
    player_name: `Runner ${id}`,
    entry_mode: 'MEMBER',
    legs,
  };
}

function stat(index: number, min: number, avg: number, samples = 3): Stat {
  return {
    leg_index: index,
    from_seq: index - 1,
    to_seq: index,
    min_duration_ms: min,
    avg_duration_ms: avg,
    sample_count: samples,
  };
}

describe('history splits', () => {
  it.each([
    [2, 1151, false],
    [3, 1150, false],
    [3, 1151, true],
  ] as const)('uses full-field samples=%i and duration=%i for a filtered runner', (count, ms, flag) => {
    const splits = [row(5, 3, [leg(1, ms)])];
    const stats = [stat(1, 800, 1000, count)];
    expect(buildSplitMatrix(splits, stats).rows[0].cells[0].isMistake).toBe(flag);
    const radar = buildMistakeRadar(splits, stats);
    expect(radar?.axes[0]).toMatchObject({
      hasMistake: flag,
      avgLossRatio: 0.25,
      ratioToAvg: ms / 1000,
      lossMs: ms - 800,
      lostToAvgMs: ms - 1000,
    });
    expect(radar?.summary.mistakeCount).toBe(Number(flag));
  });

  it('keeps tied fastest cells, missing splits and stats-only radar axes distinct', () => {
    const splits = [row(2, 1, [leg(3, 20), leg(1, 10)]), row(1, 1, [leg(1, 10)]), row(3, null)];
    const stats = [stat(2, 30, 40), stat(1, 10, 15)];
    const matrix = buildSplitMatrix(splits, stats);
    expect(matrix.columns.map((column) => column.legIndex)).toEqual([1, 3]);
    expect(matrix.rows.map((r) => r.cells[0].isFastest)).toEqual([true, true, false]);
    expect(matrix.rows[1].cells[1]).toEqual({
      durationMs: null, ratioToAvg: null, isFastest: false, isMistake: false,
    });
    expect(buildMistakeRadar(splits, stats, 2)?.axes).toMatchObject([
      { legIndex: 1, lossMs: 0 },
      { legIndex: 2, durationMs: null, ratioToAvg: null },
      { legIndex: 3, durationMs: 20, minDurationMs: null },
    ]);
  });

  it('does not divide by zero or include zero times in the timed summary', () => {
    const splits = [row(1, 1, [leg(1, 0), leg(2, 20)])];
    const stats = [stat(1, 0, 0), stat(2, 0, 0)];
    expect(buildSplitMatrix(splits, stats).rows[0].cells).toMatchObject([
      { durationMs: 0, isFastest: true, ratioToAvg: null },
      { isMistake: false, ratioToAvg: null },
    ]);
    expect(buildMistakeRadar(splits, stats)?.summary).toMatchObject({
      fastestLeg: { legIndex: 2 },
      slowestLeg: { legIndex: 2 },
      totalLossMs: 20,
      totalLostToAvgMs: 20,
      mistakeCount: 0,
      relativeEfficiency: null,
      stabilityScore: null,
    });
  });

  it('breaks equal relative losses by absolute loss and sums both references', () => {
    const splits = [row(1, 1, [leg(1, 300), leg(2, 150)])];
    const radar = buildMistakeRadar(splits, [stat(1, 200, 250), stat(2, 100, 150)]);
    expect(radar?.summary).toMatchObject({
      fastestLeg: { legIndex: 2 },
      slowestLeg: { legIndex: 1 },
      totalLossMs: 150,
      totalLostToAvgMs: 50,
    });
    expect(radar?.summary.relativeEfficiency).toBeCloseTo(66.667);
    expect(radar?.summary.stabilityScore).toBeCloseTo(90.909);
  });

  it('selects explicitly or falls back by rank then run ID without reordering rows', () => {
    const splits = [row(1, null), row(4, 1), row(2, 2), row(3, 1)];
    expect(buildMistakeRadar(splits, [], 1)?.runId).toBe(1);
    expect(buildMistakeRadar(splits, [])?.runId).toBe(3);
    expect(buildMistakeRadar(splits, [], 99)?.runId).toBe(3);
    expect(splits.map((r) => r.run_id)).toEqual([1, 4, 2, 3]);
  });

  it('returns no columns or radar without runners', () => {
    const stats = [stat(1, 1, 2)];
    expect(buildSplitMatrix([], stats)).toEqual({ columns: [], rows: [] });
    expect(buildMistakeRadar([], stats)).toBeNull();
  });
});
