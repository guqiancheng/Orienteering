import type { components } from '../../shared/api/schema';

type LegStatItem = components['schemas']['LegStatItem'];
type RunSplitRow = components['schemas']['RunSplitRow'];

export interface SplitMatrixCell {
  durationMs: number | null;
  ratioToAvg: number | null;
  isFastest: boolean;
  isMistake: boolean;
}

export interface SplitMatrixColumn {
  legIndex: number;
  sampleCount: number;
  avgDurationMs: number | null;
  minDurationMs: number | null;
}

export interface SplitMatrixRow {
  runId: number;
  bib: string;
  playerName: string;
  rank: number | null;
  outcome: string | null;
  effectiveDurationMs: number | null;
  cells: SplitMatrixCell[];
}

export interface SplitMatrixData {
  columns: SplitMatrixColumn[];
  rows: SplitMatrixRow[];
}

/** 样本达到阈值才将慢于均值的赛段标红，避免少量样本误判。 */
export const SPLIT_MISTAKE_MIN_SAMPLES = 3;
export const SPLIT_MISTAKE_RATIO = 1.15;

export function buildSplitMatrix(
  splits: readonly RunSplitRow[],
  legStats: readonly LegStatItem[],
): SplitMatrixData {
  const statByLeg = new Map<number, LegStatItem>();
  for (const stat of legStats) statByLeg.set(stat.leg_index, stat);
  const legIndexes = [
    ...new Set(splits.flatMap((row) => (row.legs ?? []).map((leg) => leg.leg_index))),
  ].sort((left, right) => left - right);
  const columns: SplitMatrixColumn[] = legIndexes.map((legIndex) => {
    const stat = statByLeg.get(legIndex);
    return {
      legIndex,
      sampleCount: stat?.sample_count ?? 0,
      avgDurationMs: stat?.avg_duration_ms ?? null,
      minDurationMs: stat?.min_duration_ms ?? null,
    };
  });
  const rows: SplitMatrixRow[] = splits.map((row) => {
    const durationByLeg = new Map<number, number>();
    for (const leg of row.legs ?? []) durationByLeg.set(leg.leg_index, leg.duration_ms);
    return {
      runId: row.run_id,
      bib: row.bib,
      playerName: row.player_name,
      rank: row.rank ?? null,
      outcome: row.outcome ?? null,
      effectiveDurationMs: row.effective_duration_ms ?? null,
      cells: columns.map((column) => {
        const duration = durationByLeg.get(column.legIndex);
        if (typeof duration !== 'number' || !Number.isFinite(duration)) {
          return { durationMs: null, ratioToAvg: null, isFastest: false, isMistake: false };
        }
        const avgDuration =
          typeof column.avgDurationMs === 'number' && Number.isFinite(column.avgDurationMs)
            ? column.avgDurationMs
            : null;
        const hasAvg = avgDuration !== null && avgDuration > 0;
        const ratio = hasAvg && avgDuration !== null ? duration / avgDuration : null;
        const isFastest =
          typeof column.minDurationMs === 'number' &&
          Number.isFinite(column.minDurationMs) &&
          duration <= column.minDurationMs;
        const isMistake =
          hasAvg &&
          ratio !== null &&
          ratio > SPLIT_MISTAKE_RATIO &&
          column.sampleCount >= SPLIT_MISTAKE_MIN_SAMPLES;
        return {
          durationMs: duration,
          ratioToAvg: ratio,
          isFastest,
          isMistake,
        };
      }),
    };
  });
  return { columns, rows };
}

export interface MistakeRadarAxis {
  legIndex: number;
  label: string;
  durationMs: number | null;
  lossMs: number;
  lossRatio: number;
  hasMistake: boolean;
  /** 该赛段全场最快成绩（基准）。 */
  minDurationMs: number | null;
  /** 该赛段全场平均用时。 */
  avgDurationMs: number | null;
  /** 本人用时 / 全场平均用时；小于 1 表示快于均值。 */
  ratioToAvg: number | null;
  /** 全场平均相对最快基准的损耗比例，用于叠加均值参考多边形。 */
  avgLossRatio: number | null;
  /** 相对全场均值多耗的秒数（快于均值时为 0）。 */
  lostToAvgMs: number;
}

export interface MistakeRadarSummary {
  totalLossMs: number;
  totalLostToAvgMs: number;
  fastestLeg: MistakeRadarAxis | null;
  slowestLeg: MistakeRadarAxis | null;
  /** 各段最快基准之和 / 本人总用时，100% 表示每段均达到全场最快。 */
  relativeEfficiency: number | null;
  /** 各段相对均值波动越小越接近 100。 */
  stabilityScore: number | null;
  mistakeCount: number;
}

export interface MistakeRadarData {
  runId: number;
  bib: string;
  playerName: string;
  axes: MistakeRadarAxis[];
  summary: MistakeRadarSummary;
}

function summarizeRadarAxes(axes: readonly MistakeRadarAxis[]): MistakeRadarSummary {
  const timed = axes.filter((axis) => typeof axis.durationMs === 'number' && axis.durationMs > 0);
  let fastestLeg: MistakeRadarAxis | null = null;
  let slowestLeg: MistakeRadarAxis | null = null;
  for (const axis of timed) {
    if (
      fastestLeg === null ||
      axis.lossRatio < fastestLeg.lossRatio ||
      (axis.lossRatio === fastestLeg.lossRatio && axis.lossMs < fastestLeg.lossMs)
    ) {
      fastestLeg = axis;
    }
    if (
      slowestLeg === null ||
      axis.lossRatio > slowestLeg.lossRatio ||
      (axis.lossRatio === slowestLeg.lossRatio && axis.lossMs > slowestLeg.lossMs)
    ) {
      slowestLeg = axis;
    }
  }
  const withMin = timed.filter(
    (axis) => typeof axis.minDurationMs === 'number' && axis.minDurationMs > 0,
  );
  const totalDuration = withMin.reduce((sum, axis) => sum + (axis.durationMs ?? 0), 0);
  const totalMin = withMin.reduce((sum, axis) => sum + (axis.minDurationMs ?? 0), 0);
  const relativeEfficiency =
    totalDuration > 0 && totalMin > 0
      ? Math.min(100, (totalMin / totalDuration) * 100)
      : null;
  const ratios = axes
    .map((axis) => axis.ratioToAvg)
    .filter((ratio): ratio is number => typeof ratio === 'number' && ratio > 0);
  let stabilityScore: number | null = null;
  if (ratios.length === 1) {
    stabilityScore = 100;
  } else if (ratios.length > 1) {
    const mean = ratios.reduce((sum, ratio) => sum + ratio, 0) / ratios.length;
    const variance =
      ratios.reduce((sum, ratio) => sum + (ratio - mean) ** 2, 0) / ratios.length;
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
    stabilityScore = Math.max(0, Math.min(100, (1 - cv) * 100));
  }
  return {
    totalLossMs: axes.reduce((sum, axis) => sum + axis.lossMs, 0),
    totalLostToAvgMs: axes.reduce((sum, axis) => sum + axis.lostToAvgMs, 0),
    fastestLeg,
    slowestLeg,
    relativeEfficiency,
    stabilityScore,
    mistakeCount: axes.filter((axis) => axis.hasMistake).length,
  };
}

/** 以各赛段最快成绩与全场均值为基准，计算某位选手的损耗雷达轴与综合指标。 */
export function buildMistakeRadar(
  splits: readonly RunSplitRow[],
  legStats: readonly LegStatItem[],
  runId?: number,
): MistakeRadarData | null {
  if (splits.length === 0) return null;
  const target =
    (typeof runId === 'number' ? splits.find((row) => row.run_id === runId) : undefined) ??
    [...splits].sort((left, right) => {
      const leftRank = left.rank ?? Number.MAX_SAFE_INTEGER;
      const rightRank = right.rank ?? Number.MAX_SAFE_INTEGER;
      return leftRank - rightRank || left.run_id - right.run_id;
    })[0];
  if (!target) return null;
  const statByLeg = new Map<number, LegStatItem>();
  for (const stat of legStats) statByLeg.set(stat.leg_index, stat);
  const durationByLeg = new Map<number, number>();
  for (const leg of target.legs ?? []) durationByLeg.set(leg.leg_index, leg.duration_ms);
  const legIndexes = [...new Set([...statByLeg.keys(), ...durationByLeg.keys()])].sort(
    (left, right) => left - right,
  );
  const axes: MistakeRadarAxis[] = legIndexes.map((legIndex) => {
    const stat = statByLeg.get(legIndex);
    const duration = durationByLeg.get(legIndex) ?? null;
    const minDuration = stat?.min_duration_ms ?? null;
    const avgDuration = stat?.avg_duration_ms ?? null;
    const lossMs =
      typeof duration === 'number' && typeof minDuration === 'number' && duration > minDuration
        ? duration - minDuration
        : 0;
    const lossRatio = typeof minDuration === 'number' && minDuration > 0 ? lossMs / minDuration : 0;
    const ratioToAvg =
      typeof duration === 'number' && typeof avgDuration === 'number' && avgDuration > 0
        ? duration / avgDuration
        : null;
    const avgLossRatio =
      typeof avgDuration === 'number' &&
      typeof minDuration === 'number' &&
      minDuration > 0 &&
      avgDuration > minDuration
        ? (avgDuration - minDuration) / minDuration
        : null;
    const lostToAvgMs =
      typeof duration === 'number' && typeof avgDuration === 'number' && duration > avgDuration
        ? duration - avgDuration
        : 0;
    const hasMistake =
      typeof duration === 'number' &&
      typeof avgDuration === 'number' &&
      avgDuration > 0 &&
      duration / avgDuration > SPLIT_MISTAKE_RATIO &&
      (stat?.sample_count ?? 0) >= SPLIT_MISTAKE_MIN_SAMPLES;
    return {
      legIndex,
      label: `第 ${legIndex} 段`,
      durationMs: duration,
      lossMs,
      lossRatio,
      hasMistake,
      minDurationMs: typeof minDuration === 'number' ? minDuration : null,
      avgDurationMs: typeof avgDuration === 'number' ? avgDuration : null,
      ratioToAvg,
      avgLossRatio,
      lostToAvgMs,
    };
  });
  return {
    runId: target.run_id,
    bib: target.bib,
    playerName: target.player_name,
    axes,
    summary: summarizeRadarAxes(axes),
  };
}
