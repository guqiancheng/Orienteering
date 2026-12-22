import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Activity,
  ArrowLeft,
  Copy,
  Download,
  History,
  Image as ImageIcon,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Trophy,
} from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import {
  CommandPalette,
  FormatTagBadge,
  MetricTile,
  MonthGroupSection,
  MotionGrid,
  MotionGridItem,
  SpotlightCard,
  TimeRangeFilter,
  buildEventCommandItems,
  cn,
  groupByMonth,
  resolveTimeRange,
  withinTimeRange,
  type MonthGroup,
  type TimeRangeBasisOption,
  type TimeRangeSelection,
} from '../ui';
import type { components } from '../../shared/api/schema';
import { formatLeaderboardName } from '../../shared/time';
import { WEB_ROUTES, athleteHistoryPath, eventCoachAnalysisPath, eventDetailPath } from '../paths';
import { AdminLayout } from './AdminLayout';
import {
  cloneAdminEvent,
  exportEventHistoryCsv,
  getEventHistory,
  listAdminEventsResponse,
  purgeEventMedia,
  renderEventPoster,
  updateEventTrainingSetting,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
import { STATUS_LABELS, formatMeters, formatTimestamp, statusTone } from './view';

type AdminEventSummary = components['schemas']['AdminEventSummary'];
type EventHistory = components['schemas']['EventHistoryResponse'];
type LeaderboardEntry = components['schemas']['LeaderboardEntry'];
type HistoryRunItem = components['schemas']['HistoryRunItem'];
type ControlStatItem = components['schemas']['ControlStatItem'];
type LegStatItem = components['schemas']['LegStatItem'];
type RunSplitRow = components['schemas']['RunSplitRow'];
type EntryMode = components['schemas']['EntryMode'];

export type EntryModeFilter = 'ALL' | 'LIGHTWEIGHT' | 'MEMBER';
export type HistoryRunStatusKey =
  | 'VALID'
  | 'INVALID'
  | 'ABANDONED'
  | 'DNF'
  | 'INCOMPLETE_UPLOAD'
  | 'CANCELLED'
  | 'PENDING';
export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger';

export const ENTRY_MODE_LABELS: Record<EntryMode, string> = {
  LIGHTWEIGHT: '轻量模式',
  MEMBER: '队员模式',
};

export const ENTRY_MODE_FILTERS: readonly { value: EntryModeFilter; label: string }[] = [
  { value: 'ALL', label: '全部' },
  { value: 'LIGHTWEIGHT', label: '轻量模式' },
  { value: 'MEMBER', label: '队员模式' },
];

export const RUN_STATUS_ORDER: readonly HistoryRunStatusKey[] = [
  'VALID',
  'INVALID',
  'ABANDONED',
  'DNF',
  'INCOMPLETE_UPLOAD',
  'CANCELLED',
  'PENDING',
];

export const RUN_STATUS_META: Record<HistoryRunStatusKey, { label: string; tone: BadgeTone }> = {
  VALID: { label: '有效', tone: 'success' },
  INVALID: { label: '无效', tone: 'danger' },
  ABANDONED: { label: '弃权', tone: 'warning' },
  DNF: { label: 'DNF', tone: 'warning' },
  INCOMPLETE_UPLOAD: { label: '缺件', tone: 'warning' },
  CANCELLED: { label: '候赛取消', tone: 'neutral' },
  PENDING: { label: '未出分', tone: 'neutral' },
};

export function normalizeEntryMode(mode?: EntryMode | null): EntryMode {
  return mode === 'MEMBER' ? 'MEMBER' : 'LIGHTWEIGHT';
}

export function classifyHistoryRun(
  run: Pick<HistoryRunItem, 'outcome' | 'registration_cancelled_at' | 'phase'>,
): { key: HistoryRunStatusKey; label: string; tone: BadgeTone } {
  if (run.registration_cancelled_at != null) {
    return { key: 'CANCELLED', ...RUN_STATUS_META.CANCELLED };
  }
  if (run.outcome && run.outcome in RUN_STATUS_META) {
    const key = run.outcome as HistoryRunStatusKey;
    return { key, ...RUN_STATUS_META[key] };
  }
  return { key: 'PENDING', ...RUN_STATUS_META.PENDING };
}

export function filterLeaderboardByMode(
  entries: LeaderboardEntry[],
  mode: EntryModeFilter,
): LeaderboardEntry[] {
  if (mode === 'ALL') return entries;
  return entries.filter((entry) => normalizeEntryMode(entry.entry_mode) === mode);
}

export function filterRunsByMode(runs: HistoryRunItem[], mode: EntryModeFilter): HistoryRunItem[] {
  if (mode === 'ALL') return runs;
  return runs.filter((run) => normalizeEntryMode(run.entry_mode) === mode);
}

export function summarizeRunStatuses(
  runs: HistoryRunItem[],
): Record<HistoryRunStatusKey, number> {
  const summary: Record<HistoryRunStatusKey, number> = {
    VALID: 0,
    INVALID: 0,
    ABANDONED: 0,
    DNF: 0,
    INCOMPLETE_UPLOAD: 0,
    CANCELLED: 0,
    PENDING: 0,
  };
  for (const run of runs) summary[classifyHistoryRun(run).key] += 1;
  return summary;
}

export function formatDurationMs(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const totalTenths = Math.round(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const body = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
  return hours > 0 ? `${hours}:${body}` : body;
}

export function formatPassRate(rate?: number | null): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return '—';
  const clamped = Math.min(1, Math.max(0, rate));
  return `${(clamped * 100).toFixed(1)}%`;
}

export function formatPace(secPerKm?: number | null): string {
  if (typeof secPerKm !== 'number' || !Number.isFinite(secPerKm) || secPerKm <= 0) return '—';
  const rounded = Math.round(secPerKm);
  const minutes = Math.floor(rounded / 60);
  const seconds = rounded % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')} /km`;
}

export function formatLegInterval(
  leg: Pick<LegStatItem, 'from_seq' | 'to_seq'>,
  controlCount: number,
): string {
  const from = leg.from_seq === 0 ? '起点' : `第 ${leg.from_seq} 点`;
  const to = leg.to_seq > controlCount ? '终点' : `第 ${leg.to_seq} 点`;
  return `${from} → ${to}`;
}

export function formatRunNotes(run: HistoryRunItem): string {
  const notes: string[] = [];
  if (run.tied) notes.push('并列');
  if (run.clock_anomaly) notes.push('时钟异常');
  if (run.clock_review_state === 'APPROVED') notes.push('已核准用时');
  else if (run.clock_review_state === 'REJECTED') notes.push('核时驳回');
  else if (run.clock_review_state === 'PENDING') notes.push('待核时');
  if (run.appeal_state === 'APPEALED') notes.push('申诉中');
  else if (run.appeal_state === 'ACCEPTED') notes.push('申诉成立');
  else if (run.appeal_state === 'REJECTED') notes.push('申诉驳回');
  else if (run.appeal_state === 'AUTO_LOCKED') notes.push('自动锁定');
  if (run.missing && run.missing.length > 0) notes.push(`缺件 ${run.missing.length} 项`);
  if (run.track_status === 'PARTIAL') notes.push('轨迹部分上传');
  else if (run.track_status === 'FAILED') notes.push('轨迹上传失败');
  return notes.length > 0 ? notes.join(' · ') : '—';
}

export function EntryModeBadge({ mode }: { mode?: EntryMode | null }) {
  const normalized = normalizeEntryMode(mode);
  return (
    <Badge tone={normalized === 'MEMBER' ? 'success' : 'neutral'}>
      {ENTRY_MODE_LABELS[normalized]}
    </Badge>
  );
}

export function RunStatusBadge({
  run,
}: {
  run: Pick<HistoryRunItem, 'outcome' | 'registration_cancelled_at' | 'phase'>;
}) {
  const status = classifyHistoryRun(run);
  return <Badge tone={status.tone}>{status.label}</Badge>;
}

export function AllRunsTable({
  runs,
  emptyMessage = '本赛事暂无全员参赛明细。',
}: {
  runs: HistoryRunItem[];
  emptyMessage?: string;
}) {
  if (runs.length === 0) {
    return (
      <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        {emptyMessage}
      </p>
    );
  }
  return (
    <div className="mt-3 w-full min-w-0 overflow-x-auto">
      <table className="w-full min-w-[820px] border-collapse text-left text-sm">
        <thead>
          <tr className="whitespace-nowrap border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              参赛号
            </th>
            <th scope="col" className="py-2 pr-4">
              选手
            </th>
            <th scope="col" className="py-2 pr-4">
              参与模式
            </th>
            <th scope="col" className="py-2 pr-4">
              组别
            </th>
            <th scope="col" className="py-2 pr-4">
              状态
            </th>
            <th scope="col" className="py-2 pr-4">
              名次
            </th>
            <th scope="col" className="py-2 pr-4">
              用时
            </th>
            <th scope="col" className="py-2 pr-4">
              轨迹上传
            </th>
            <th scope="col" className="py-2 pr-4">
              备注
            </th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => {
            const status = classifyHistoryRun(run);
            return (
              <tr
                key={run.run_id}
                data-run-status={status.key}
                className="border-b border-tactical-divider last:border-b-0"
              >
                <td className="whitespace-nowrap py-3 pr-4 align-top tabular-nums">{run.bib}</td>
                <th scope="row" className="whitespace-nowrap py-3 pr-4 text-left align-top text-base font-bold">
                  {run.entry_mode === 'MEMBER' &&
                  typeof run.athlete_id === 'number' &&
                  Number.isInteger(run.athlete_id) &&
                  run.athlete_id > 0 ? (
                    <Link
                      to={athleteHistoryPath(run.athlete_id)}
                      className="text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                    >
                      {formatLeaderboardName(run)}
                    </Link>
                  ) : (
                    formatLeaderboardName(run)
                  )}
                </th>
                <td className="whitespace-nowrap py-3 pr-4 align-top">
                  <EntryModeBadge mode={run.entry_mode} />
                </td>
                <td className="whitespace-nowrap py-3 pr-4 align-top">{run.group_name_snapshot ?? '—'}</td>
                <td className="whitespace-nowrap py-3 pr-4 align-top">
                  <RunStatusBadge run={run} />
                </td>
                <td className="whitespace-nowrap py-3 pr-4 align-top tabular-nums">{run.rank ?? '—'}</td>
                <td className="whitespace-nowrap py-3 pr-4 align-top tabular-nums">
                  {formatDurationMs(run.effective_duration_ms ?? run.duration_ms)}
                </td>
                <td className="whitespace-nowrap py-3 pr-4 align-top tabular-nums">
                  {run.expected_count > 0 ? `${run.uploaded_count} / ${run.expected_count}` : '—'}
                </td>
                <td className="py-3 pr-4 align-top">{formatRunNotes(run)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ControlStatsTable({ stats }: { stats: ControlStatItem[] }) {
  if (stats.length === 0) {
    return (
      <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        暂无点位通过率统计。
      </p>
    );
  }
  return (
    <div className="mt-3 w-full min-w-0 overflow-x-auto">
      <table className="w-full min-w-[520px] border-collapse text-left text-sm">
        <thead>
          <tr className="whitespace-nowrap border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              序号
            </th>
            <th scope="col" className="py-2 pr-4">
              点标
            </th>
            <th scope="col" className="py-2 pr-4">
              通过
            </th>
            <th scope="col" className="py-2 pr-4">
              未通过
            </th>
            <th scope="col" className="py-2 pr-4">
              缺件
            </th>
            <th scope="col" className="py-2 pr-4">
              通过率
            </th>
          </tr>
        </thead>
        <tbody>
          {stats.map((stat) => {
            const rateWidth =
              stat.total > 0 ? Math.min(100, Math.max(0, Math.round(stat.pass_rate * 100))) : 0;
            return (
              <tr key={stat.seq} className="border-b border-tactical-divider last:border-b-0">
                <td className="py-3 pr-4 tabular-nums">{stat.seq}</td>
                <td className="py-3 pr-4 font-bold tracking-widest">{stat.expected_code ?? '—'}</td>
                <td className="py-3 pr-4 tabular-nums">{stat.passed}</td>
                <td className="py-3 pr-4 tabular-nums">{stat.failed}</td>
                <td className="py-3 pr-4 tabular-nums">{stat.missing}</td>
                <td className="min-w-[150px] py-3 pr-4 align-top">
                  <span className="font-bold tabular-nums">
                    {stat.total > 0 ? formatPassRate(stat.pass_rate) : '—'}
                  </span>
                  {stat.total > 0 ? (
                    <div
                      className="mt-1.5 h-1.5 w-full max-w-[160px] overflow-hidden rounded-full bg-tactical-surface-2"
                      aria-hidden="true"
                    >
                      <div
                        className={cn(
                          'h-full rounded-full',
                          rateWidth >= 80
                            ? 'bg-tactical-green'
                            : rateWidth >= 50
                              ? 'bg-tactical-amber'
                              : 'bg-tactical-danger',
                        )}
                        style={{ width: `${rateWidth}%` }}
                      />
                    </div>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function LegStatsTable({
  stats,
  controlCount,
}: {
  stats: LegStatItem[];
  controlCount: number;
}) {
  if (stats.length === 0) {
    return (
      <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        暂无分段用时统计。
      </p>
    );
  }
  return (
    <div className="mt-3 w-full min-w-0 overflow-x-auto">
      <table className="w-full min-w-[680px] border-collapse text-left text-sm">
        <thead>
          <tr className="whitespace-nowrap border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              赛段
            </th>
            <th scope="col" className="py-2 pr-4">
              区间
            </th>
            <th scope="col" className="py-2 pr-4">
              样本
            </th>
            <th scope="col" className="py-2 pr-4">
              平均用时
            </th>
            <th scope="col" className="py-2 pr-4">
              最快
            </th>
            <th scope="col" className="py-2 pr-4">
              最慢
            </th>
            <th scope="col" className="py-2 pr-4">
              平均配速
            </th>
            <th scope="col" className="py-2 pr-4">
              距离
            </th>
          </tr>
        </thead>
        <tbody>
          {stats.map((leg) => (
            <tr key={leg.leg_index} className="border-b border-tactical-divider last:border-b-0">
              <td className="py-3 pr-4 tabular-nums">{leg.leg_index}</td>
              <td className="py-3 pr-4">{formatLegInterval(leg, controlCount)}</td>
              <td className="py-3 pr-4 tabular-nums">{leg.sample_count}</td>
              <td className="py-3 pr-4 tabular-nums">{formatDurationMs(leg.avg_duration_ms)}</td>
              <td className="py-3 pr-4 tabular-nums">{formatDurationMs(leg.min_duration_ms)}</td>
              <td className="py-3 pr-4 tabular-nums">{formatDurationMs(leg.max_duration_ms)}</td>
              <td className="py-3 pr-4 tabular-nums">{formatPace(leg.avg_pace_sec_per_km)}</td>
              <td className="py-3 pr-4 tabular-nums">{formatMeters(leg.distance_m)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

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

function neutralizeCsvCell(value: string): string {
  if (/^[=+\-@]/.test(value)) return `'${value}`;
  return value;
}

function escapeCsvCell(value: string): string {
  const safe = neutralizeCsvCell(value);
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** 导出分段明细 CSV（含 UTF-8 BOM 与公式注入中和）。 */
export function buildSplitsCsv(splits: readonly RunSplitRow[]): string {
  if (splits.length === 0) return '';
  const header = [
    'run_id',
    'bib',
    'player_name',
    'rank',
    'leg_index',
    'from_seq',
    'to_seq',
    'duration_ms',
  ];
  const lines: string[] = [header.join(',')];
  for (const row of splits) {
    for (const leg of row.legs ?? []) {
      lines.push(
        [
          String(row.run_id),
          escapeCsvCell(row.bib),
          escapeCsvCell(row.player_name),
          row.rank != null ? String(row.rank) : '',
          String(leg.leg_index),
          String(leg.from_seq),
          String(leg.to_seq),
          String(leg.duration_ms),
        ].join(','),
      );
    }
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function SplitMatrixTable({
  splits,
  legStats,
  controlCount,
}: {
  splits: readonly RunSplitRow[];
  legStats: readonly LegStatItem[];
  controlCount: number;
}) {
  const matrix = useMemo(() => buildSplitMatrix(splits, legStats), [splits, legStats]);
  if (matrix.rows.length === 0 || matrix.columns.length === 0) {
    return (
      <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        暂无可用分段矩阵数据（需已采纳打卡明细且形成完整赛段）。
      </p>
    );
  }
  return (
    <div className="mt-3 w-full min-w-0 overflow-x-auto">
      <table
        data-testid="split-matrix-table"
        className="w-full border-collapse text-left text-sm"
      >
        <thead>
          <tr className="whitespace-nowrap border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              选手
            </th>
            <th scope="col" className="py-2 pr-4">
              总用时
            </th>
            {matrix.columns.map((column) => {
              const stat = legStats.find((item) => item.leg_index === column.legIndex);
              return (
                <th key={column.legIndex} scope="col" className="whitespace-nowrap py-2 pr-4">
                  <span className="block">
                    {stat ? formatLegInterval(stat, controlCount) : `第 ${column.legIndex} 段`}
                  </span>
                  <span className="block text-xs font-normal text-tactical-muted">
                    样本 {column.sampleCount}
                    {column.sampleCount < SPLIT_MISTAKE_MIN_SAMPLES ? '（不标红）' : ''}
                  </span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {matrix.rows.map((row) => (
            <tr key={row.runId} className="border-b border-tactical-divider last:border-b-0">
              <th scope="row" className="whitespace-nowrap py-3 pr-4 text-left align-top font-bold">
                <span className="tabular-nums text-tactical-muted">#{row.bib}</span> {row.playerName}
                {row.rank != null ? (
                  <span className="ml-2 text-xs font-normal text-tactical-muted">第 {row.rank} 名</span>
                ) : null}
              </th>
              <td className="whitespace-nowrap py-3 pr-4 align-top tabular-nums">
                {formatDurationMs(row.effectiveDurationMs)}
              </td>
              {row.cells.map((cell, index) => (
                <td
                  key={matrix.columns[index].legIndex}
                  data-mistake={cell.isMistake ? 'true' : undefined}
                  data-fastest={cell.isFastest ? 'true' : undefined}
                  className={cn(
                    'py-3 pr-4 align-top tabular-nums',
                    cell.isMistake
                      ? 'bg-tactical-danger/10 font-bold text-tactical-danger'
                      : cell.isFastest
                        ? 'font-bold text-tactical-green'
                        : '',
                  )}
                  title={
                    cell.isMistake && cell.ratioToAvg
                      ? `慢于均值 ${Math.round((cell.ratioToAvg - 1) * 100)}%`
                      : undefined
                  }
                >
                  {formatDurationMs(cell.durationMs)}
                  {cell.isFastest ? <span className="ml-1 text-xs">最快</span> : null}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MistakeRadar({
  splits,
  legStats,
}: {
  splits: readonly RunSplitRow[];
  legStats: readonly LegStatItem[];
}) {
  const [selectedRunId, setSelectedRunId] = useState<number | 'auto'>('auto');
  const radar = useMemo(
    () =>
      buildMistakeRadar(
        splits,
        legStats,
        selectedRunId === 'auto' ? undefined : selectedRunId,
      ),
    [splits, legStats, selectedRunId],
  );
  if (!radar || radar.axes.length === 0) {
    return (
      <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        暂无可用于失误雷达的分段样本。
      </p>
    );
  }
  const size = 300;
  const center = size / 2;
  const maxRadius = 96;
  const maxLoss = Math.max(
    ...radar.axes.map((axis) => axis.lossRatio),
    ...radar.axes.map((axis) => axis.avgLossRatio ?? 0),
    0.01,
  );
  const pointAt = (index: number, ratio: number): [number, number] => {
    const angle = (Math.PI * 2 * index) / radar.axes.length - Math.PI / 2;
    const radius = Math.max(0, (ratio / maxLoss) * maxRadius);
    return [center + radius * Math.cos(angle), center + radius * Math.sin(angle)];
  };
  const polygonPoints = radar.axes
    .map((axis, index) => pointAt(index, axis.lossRatio).map((n) => n.toFixed(1)).join(','))
    .join(' ');
  const hasAverageReference = radar.axes.some((axis) => axis.avgLossRatio !== null);
  const averagePolygonPoints = radar.axes
    .map((axis, index) =>
      pointAt(index, axis.avgLossRatio ?? 0).map((n) => n.toFixed(1)).join(','),
    )
    .join(' ');
  const topMistakes = [...radar.axes]
    .filter((axis) => axis.lossMs > 0)
    .sort((left, right) => right.lossMs - left.lossMs)
    .slice(0, 3);
  const summary = radar.summary;
  const formatScore = (value: number | null, suffix: string) =>
    value === null ? '—' : `${value.toFixed(1)}${suffix}`;
  return (
    <div className="mt-3 grid gap-3 rounded-xl border border-tactical-divider tac-glass-nested p-4 md:grid-cols-[240px_1fr]">
      <div className="grid content-start gap-3">
        <div>
          <label htmlFor="mistake-radar-run" className="text-xs font-bold text-tactical-muted">
            选择选手
          </label>
          <select
            id="mistake-radar-run"
            value={selectedRunId === 'auto' ? 'auto' : String(selectedRunId)}
            onChange={(event) =>
              setSelectedRunId(event.target.value === 'auto' ? 'auto' : Number(event.target.value))
            }
            className="mt-1 min-h-9 w-full rounded-lg border border-tactical-border bg-transparent px-2 py-1 text-sm"
          >
            <option value="auto">自动（最佳名次）</option>
            {splits.map((row) => (
              <option key={row.run_id} value={row.run_id}>
                #{row.bib} {row.player_name}
              </option>
            ))}
          </select>
        </div>
        <ul className="grid gap-1 text-xs text-tactical-muted" aria-label="雷达图例">
          <li className="inline-flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-2.5 w-2.5 rounded-sm border-2"
              style={{
                borderColor: 'var(--tactical-accent, #10B981)',
                backgroundColor: 'color-mix(in srgb, var(--tactical-accent, #10B981) 22%, transparent)',
              }}
            />
            当前选手（越靠中心损耗越小）
          </li>
          <li className="inline-flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-0 w-4 border-t-2 border-dashed"
              style={{ borderColor: 'var(--tactical-ink-muted, #93ACB2)' }}
            />
            全场均值参考
          </li>
          <li className="inline-flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: 'var(--tactical-danger, #EF4444)' }}
            />
            失误段（慢于均值 ≥ {Math.round((SPLIT_MISTAKE_RATIO - 1) * 100)}%）
          </li>
        </ul>
      </div>
      <div className="grid gap-3 lg:grid-cols-[300px_1fr] lg:items-start">
        <div>
          <svg
            data-testid="mistake-radar"
            role="img"
            aria-label={`失误雷达：${radar.playerName} 各赛段相对最快成绩的时间损失与全场均值参考`}
            viewBox={`0 0 ${size} ${size}`}
            className="h-auto w-full max-w-[300px]"
          >
            {[0.25, 0.5, 0.75, 1].map((level) => (
              <polygon
                key={`radar-ring-${level}`}
                points={radar.axes
                  .map((_, index) =>
                    pointAt(index, maxLoss * level).map((n) => n.toFixed(1)).join(','),
                  )
                  .join(' ')}
                fill="none"
                stroke="var(--tactical-border, rgba(148, 226, 213, 0.16))"
                strokeWidth="1"
              />
            ))}
            {radar.axes.map((axis, index) => {
              const [x, y] = pointAt(index, maxLoss);
              const [labelX, labelY] = pointAt(index, maxLoss * 1.16);
              return (
                <g key={`radar-axis-${axis.legIndex}`}>
                  <line
                    x1={center}
                    y1={center}
                    x2={x}
                    y2={y}
                    stroke="var(--tactical-border, rgba(148, 226, 213, 0.16))"
                  />
                  <text
                    x={labelX}
                    y={labelY}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    fontSize="11"
                    fontWeight={axis.hasMistake ? 700 : 400}
                    fill={
                      axis.hasMistake
                        ? 'var(--tactical-danger, #EF4444)'
                        : 'var(--tactical-ink-muted, #93ACB2)'
                    }
                  >
                    {axis.legIndex}
                  </text>
                </g>
              );
            })}
            {hasAverageReference ? (
              <polygon
                data-testid="mistake-radar-average"
                points={averagePolygonPoints}
                fill="none"
                stroke="var(--tactical-ink-muted, #93ACB2)"
                strokeWidth="1.6"
                strokeDasharray="4 3"
                strokeLinejoin="round"
              >
                <title>全场各赛段平均用时相对最快基准的损耗参考</title>
              </polygon>
            ) : null}
            <polygon
              data-testid="mistake-radar-player"
              points={polygonPoints}
              fill="var(--tactical-accent, #10B981)"
              fillOpacity="0.22"
              stroke="var(--tactical-accent, #10B981)"
              strokeWidth="2"
              strokeLinejoin="round"
            />
            {radar.axes.map((axis, index) => {
              const [x, y] = pointAt(index, axis.lossRatio);
              return (
                <circle
                  key={axis.legIndex}
                  cx={x}
                  cy={y}
                  r={axis.hasMistake ? 5.5 : 3.5}
                  fill={
                    axis.hasMistake
                      ? 'var(--tactical-danger, #EF4444)'
                      : 'var(--tactical-accent, #10B981)'
                  }
                  stroke="var(--tactical-surface, #0B1419)"
                  strokeWidth="1"
                >
                  <title>
                    {`第 ${axis.legIndex} 段：本人 ${formatDurationMs(axis.durationMs)} / 均值 ${formatDurationMs(axis.avgDurationMs)} / 相对最快 +${formatDurationMs(axis.lossMs)}`}
                  </title>
                </circle>
              );
            })}
          </svg>
        </div>
        <div className="grid gap-3">
          <dl
            data-testid="mistake-radar-summary"
            className="grid grid-cols-2 gap-2"
          >
            <div className="rounded-lg border border-tactical-divider tac-control-surface p-2.5">
              <dt className="text-xs text-tactical-muted">Lost Time（相对最快基准）</dt>
              <dd className="mt-0.5 text-lg font-bold tabular-nums text-tactical-danger">
                +{formatDurationMs(summary.totalLossMs)}
              </dd>
              <dd className="text-xs text-tactical-muted tabular-nums">
                相对全场均值多耗 +{formatDurationMs(summary.totalLostToAvgMs)}
              </dd>
            </div>
            <div className="min-w-0 rounded-lg border border-tactical-divider tac-control-surface p-2.5">
              <dt className="text-xs text-tactical-muted">相对效率 / 综合稳定性</dt>
              <dd className="mt-0.5 text-lg font-bold tabular-nums text-tactical-ink">
                {formatScore(summary.relativeEfficiency, '%')} ·{' '}
                {formatScore(summary.stabilityScore, '')}
              </dd>
              <dd className="text-xs leading-relaxed text-tactical-muted break-words">
                效率 = 最快基准和 / 本人总用时；稳定性越高表示各段波动越小
              </dd>
            </div>
            <div className="rounded-lg border border-tactical-divider tac-control-surface p-2.5">
              <dt className="text-xs text-tactical-muted">最快段</dt>
              <dd className="mt-0.5 text-sm font-bold tabular-nums text-tactical-ink">
                {summary.fastestLeg
                  ? `第 ${summary.fastestLeg.legIndex} 段 · ${formatDurationMs(summary.fastestLeg.durationMs)}`
                  : '—'}
              </dd>
              <dd className="text-xs text-tactical-muted tabular-nums">
                {summary.fastestLeg
                  ? `相对最快 +${formatDurationMs(summary.fastestLeg.lossMs)}`
                  : '暂无完整分段'}
              </dd>
            </div>
            <div className="rounded-lg border border-tactical-divider tac-control-surface p-2.5">
              <dt className="text-xs text-tactical-muted">最慢段 / 失误段</dt>
              <dd className="mt-0.5 text-sm font-bold tabular-nums text-tactical-ink">
                {summary.slowestLeg
                  ? `第 ${summary.slowestLeg.legIndex} 段 · ${formatDurationMs(summary.slowestLeg.durationMs)}`
                  : '—'}
              </dd>
              <dd className="text-xs text-tactical-muted tabular-nums">
                {summary.slowestLeg
                  ? `相对最快 +${formatDurationMs(summary.slowestLeg.lossMs)} · 标红 ${summary.mistakeCount} 段`
                  : '暂无完整分段'}
              </dd>
            </div>
          </dl>
          <p className="text-sm text-tactical-muted">
            当前选手：<strong className="text-tactical-ink">{radar.playerName}</strong>
            {topMistakes.length > 0 ? (
              <>
                ；主要时间损失：
                {topMistakes
                  .map((axis) => `第 ${axis.legIndex} 段 +${formatDurationMs(axis.lossMs)}`)
                  .join('、')}
              </>
            ) : (
              '；各赛段均达到最快分段水平'
            )}
          </p>
        </div>
      </div>
    </div>
  );
}

export function PaceCard({
  history,
  legStats,
}: {
  history: EventHistory;
  legStats: readonly LegStatItem[];
}) {
  return (
    <Card
      aria-labelledby="pace-card-title"
      className="print:break-inside-avoid"
      data-testid="pace-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="pace-card-title" className="text-lg font-bold">
            分段配速参考卡（Pace Card）
          </h2>
          <p className="mt-1 text-xs leading-5 text-tactical-muted">
            可打印赛前参考：按赛段列出距离、平均用时、平均配速与最快分段。
          </p>
        </div>
        <Button
          variant="secondary"
          className="min-h-9 px-3 py-1.5 text-sm print:hidden"
          disabled={legStats.length === 0}
          onClick={() => window.print()}
        >
          打印 Pace Card
        </Button>
      </div>
      <dl className="mt-3 grid gap-2 rounded-xl border border-tactical-divider tac-glass-nested p-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-tactical-muted">赛事</dt>
          <dd className="font-bold">{history.name}</dd>
        </div>
        <div>
          <dt className="text-tactical-muted">路线总长</dt>
          <dd className="font-bold tabular-nums">{formatMeters(history.total_distance_m)}</dd>
        </div>
        <div>
          <dt className="text-tactical-muted">打卡点</dt>
          <dd className="font-bold tabular-nums">{history.control_count} 个</dd>
        </div>
      </dl>
      {legStats.length === 0 ? (
        <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
          暂无分段用时统计，无法生成配速参考卡。
        </p>
      ) : (
        <div className="mt-3 w-full min-w-0 overflow-x-auto">
          <table className="w-full min-w-[700px] border-collapse text-left text-sm">
            <thead>
              <tr className="whitespace-nowrap border-b border-tactical-border text-tactical-muted">
                <th scope="col" className="py-2 pr-4">
                  赛段
                </th>
                <th scope="col" className="py-2 pr-4">
                  区间
                </th>
                <th scope="col" className="py-2 pr-4">
                  距离
                </th>
                <th scope="col" className="py-2 pr-4">
                  平均用时
                </th>
                <th scope="col" className="py-2 pr-4">
                  平均配速
                </th>
                <th scope="col" className="py-2 pr-4">
                  最快分段
                </th>
                <th scope="col" className="py-2 pr-4">
                  参考目标（平均 × 1.1）
                </th>
              </tr>
            </thead>
            <tbody>
              {legStats.map((leg) => (
                <tr key={leg.leg_index} className="whitespace-nowrap border-b border-tactical-divider last:border-b-0">
                  <td className="py-2 pr-4 tabular-nums">{leg.leg_index}</td>
                  <td className="py-2 pr-4">{formatLegInterval(leg, history.control_count)}</td>
                  <td className="py-2 pr-4 tabular-nums">{formatMeters(leg.distance_m)}</td>
                  <td className="py-2 pr-4 tabular-nums">{formatDurationMs(leg.avg_duration_ms)}</td>
                  <td className="py-2 pr-4 tabular-nums">{formatPace(leg.avg_pace_sec_per_km)}</td>
                  <td className="py-2 pr-4 tabular-nums">{formatDurationMs(leg.min_duration_ms)}</td>
                  <td className="py-2 pr-4 tabular-nums">
                    {typeof leg.avg_duration_ms === 'number' && Number.isFinite(leg.avg_duration_ms)
                      ? formatDurationMs(Math.round(leg.avg_duration_ms * 1.1))
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function historyDetailPath(eventId: number): string {
  return WEB_ROUTES.HISTORY_DETAIL.replace(':eventId', String(eventId));
}

async function loadHistorySearchItems() {
  const response = await listAdminEventsResponse();
  return buildEventCommandItems(response.items, (event) =>
    event.status === 'ENDED' ? historyDetailPath(event.id) : eventDetailPath(event.id),
  );
}

const HISTORY_BASIS_OPTIONS: readonly TimeRangeBasisOption[] = [
  { value: 'ended', label: '结束时间' },
  { value: 'published', label: '发布时间' },
  { value: 'created', label: '创建时间' },
];

export const DEFAULT_HISTORY_TIME_RANGE: TimeRangeSelection = {
  preset: 'ALL',
  basis: 'ended',
  customStart: '',
  customEnd: '',
};

export function historyBasisTimestamp(
  event: Pick<AdminEventSummary, 'created_at' | 'published_at' | 'ended_at'>,
  basis: string,
): number | null {
  if (basis === 'published') return event.published_at ?? null;
  if (basis === 'created') return event.created_at;
  return event.ended_at ?? null;
}

export function filterHistoryByTimeRange(
  events: readonly AdminEventSummary[],
  selection: TimeRangeSelection,
  nowMs: number = Date.now(),
): AdminEventSummary[] {
  const range = resolveTimeRange(selection, nowMs);
  return events.filter((event) =>
    withinTimeRange(historyBasisTimestamp(event, selection.basis), range),
  );
}

export function groupHistoryByMonth(
  events: readonly AdminEventSummary[],
  basis: string,
): Array<MonthGroup<AdminEventSummary>> {
  const sorted = [...events].sort((left, right) => {
    const leftTs = historyBasisTimestamp(left, basis) ?? 0;
    const rightTs = historyBasisTimestamp(right, basis) ?? 0;
    return rightTs - leftTs;
  });
  return groupByMonth(sorted, (event) => historyBasisTimestamp(event, basis), {
    unscheduledLabel: '未排期',
  });
}

export interface SeasonChronicleHighlight {
  year: number;
  eventCount: number;
  finishedCount: number;
  validCount: number;
  totalDistanceM: number;
  longestEvent: { id: number; name: string; distanceM: number | null } | null;
}

/** 按 Asia/Shanghai 年度聚合赛季高光（场次、完赛、有效、累计里程与最长路线）。 */
export function buildSeasonChronicles(
  events: readonly AdminEventSummary[],
): SeasonChronicleHighlight[] {
  const byYear = new Map<number, AdminEventSummary[]>();
  for (const event of events) {
    const timestamp = event.ended_at ?? event.created_at;
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) continue;
    const year = new Date(timestamp + 8 * 60 * 60 * 1000).getUTCFullYear();
    const bucket = byYear.get(year);
    if (bucket) bucket.push(event);
    else byYear.set(year, [event]);
  }
  return [...byYear.entries()]
    .sort(([left], [right]) => right - left)
    .map(([year, items]) => {
      let finishedCount = 0;
      let validCount = 0;
      let totalDistanceM = 0;
      let longestEvent: SeasonChronicleHighlight['longestEvent'] = null;
      for (const event of items) {
        finishedCount += event.finished_count;
        validCount += event.valid_count;
        const distance = event.total_distance_m ?? 0;
        if (Number.isFinite(distance) && distance > 0) {
          totalDistanceM += distance;
          if (longestEvent === null || distance > (longestEvent.distanceM ?? 0)) {
            longestEvent = { id: event.id, name: event.name, distanceM: distance };
          }
        }
      }
      return {
        year,
        eventCount: items.length,
        finishedCount,
        validCount,
        totalDistanceM,
        longestEvent,
      };
    });
}

/** 历史列表顶部赛季编年史高光横轴：按赛季横向排列场次、完赛与最长路线。 */
export function SeasonChronicleStrip({ events }: { events: readonly AdminEventSummary[] }) {
  const seasons = buildSeasonChronicles(events);
  if (seasons.length === 0) return null;
  return (
    <section aria-label="赛季编年史高光横轴" className="mt-4 grid min-w-0 gap-3">
      <header className="flex min-w-0 items-center gap-3">
        <h2 className="shrink-0 text-base font-bold text-tactical-ink">赛季编年史高光</h2>
        <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-tactical-divider" />
        <span className="shrink-0 text-xs text-tactical-muted">共 {seasons.length} 个赛季</span>
      </header>
      <ol
        data-testid="season-chronicle-strip"
        className="-mx-1 flex w-full min-w-0 snap-x gap-3 overflow-x-auto px-1 pb-3 pt-2"
      >
        {seasons.map((season) => (
          <li
            key={season.year}
            className="tac-float-card min-w-[268px] shrink-0 snap-start rounded-xl border border-tactical-border tac-glass-nested p-4 sm:min-w-[280px]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-lg font-extrabold text-tactical-accent">
                {season.year}
              </span>
              <Badge tone="neutral">{season.eventCount} 场</Badge>
            </div>
            <dl className="mt-3 grid grid-cols-[repeat(3,minmax(0,auto))] gap-x-3 text-xs">
              <div>
                <dt className="text-tactical-muted">完赛人次</dt>
                <dd className="whitespace-nowrap text-lg font-bold tabular-nums sm:text-xl">{season.finishedCount}</dd>
              </div>
              <div>
                <dt className="text-tactical-muted">有效成绩</dt>
                <dd className="whitespace-nowrap text-lg font-bold tabular-nums sm:text-xl">{season.validCount}</dd>
              </div>
              <div>
                <dt className="text-tactical-muted">累计里程</dt>
                <dd className="whitespace-nowrap text-lg font-bold tabular-nums sm:text-xl">{formatMeters(season.totalDistanceM)}</dd>
              </div>
            </dl>
            {season.longestEvent ? (
              <p className="mt-3 truncate border-t border-tactical-divider pt-3 text-sm text-tactical-muted">
                最长路线：
                <Link
                  className="font-bold text-tactical-accent underline decoration-tactical-border underline-offset-4 hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                  to={historyDetailPath(season.longestEvent.id)}
                >
                  {season.longestEvent.name}
                </Link>
              </p>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function rankBadgeClass(rank: number): string {
  if (rank === 1) return 'border-tactical-amber text-tactical-amber';
  if (rank === 2) return 'border-tactical-ink-muted text-tactical-ink';
  if (rank === 3) return 'border-tactical-border-strong text-tactical-accent';
  return 'border-tactical-border text-tactical-muted';
}

function rankBadgeLabel(rank: number): string | null {
  if (rank === 1) return '冠军';
  if (rank === 2) return '亚军';
  if (rank === 3) return '季军';
  return null;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export interface HistoryLoadTicket {
  requestId: number;
  epoch: number;
}

export interface HistoryRequestGate {
  beginLoad(): HistoryLoadTicket;
  beginWrite(): void;
  endWrite(): void;
  isCurrent(ticket: HistoryLoadTicket): boolean;
}

/**
 * 协调历史详情读取与写操作：写操作期间及写操作前发出的读取结果一律作废，
 * 避免迟到的 GET 响应覆盖刚成功的开关或清理状态。
 */
export function createHistoryRequestGate(): HistoryRequestGate {
  let loadRequestId = 0;
  let mutationEpoch = 0;
  let activeWrites = 0;
  return {
    beginLoad() {
      loadRequestId += 1;
      return { requestId: loadRequestId, epoch: mutationEpoch };
    },
    beginWrite() {
      activeWrites += 1;
      mutationEpoch += 1;
      loadRequestId += 1;
    },
    endWrite() {
      activeWrites = Math.max(0, activeWrites - 1);
      mutationEpoch += 1;
      loadRequestId += 1;
    },
    isCurrent(ticket) {
      return (
        activeWrites === 0 &&
        ticket.requestId === loadRequestId &&
        ticket.epoch === mutationEpoch
      );
    },
  };
}

/**
 * 网页历史提供只读赛事列表与最终排行榜摘要；详情页扩展为全员明细、点位/分段统计、
 * CSV 与战报导出及已结束赛事维护操作，现场仲裁仍在 App 管理员端完成。
 */
export function HistoryPage() {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [events, setEvents] = useState<AdminEventSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [timeRange, setTimeRange] = useState<TimeRangeSelection>(DEFAULT_HISTORY_TIME_RANGE);
  const [cloningId, setCloningId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await listAdminEventsResponse({ status: 'ENDED' });
      setEvents(response.items);
    } catch (err) {
      setEvents([]);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredEvents = useMemo(
    () => filterHistoryByTimeRange(events, timeRange),
    [events, timeRange],
  );
  const monthGroups = useMemo(
    () => groupHistoryByMonth(filteredEvents, timeRange.basis),
    [filteredEvents, timeRange.basis],
  );
  const basisLabel =
    HISTORY_BASIS_OPTIONS.find((option) => option.value === timeRange.basis)?.label ?? '结束时间';

  const handleClone = useCallback(
    async (event: AdminEventSummary) => {
      if (cloningId !== null) return;
      setCloningId(event.id);
      setError('');
      try {
        const cloned = await cloneAdminEvent(event.id);
        navigate(eventDetailPath(cloned.id));
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setCloningId(null);
      }
    },
    [cloningId, navigate, reportFailure],
  );

  const renderHistoryTable = (items: readonly AdminEventSummary[]) => (
    <>
      <div className="grid gap-3 md:hidden" data-testid="history-mobile-list">
        {items.map((event) => (
          <article
            key={event.id}
            data-history-card-id={event.id}
            className="grid gap-3 rounded-xl border border-tactical-border tac-glass-nested p-3.5"
          >
            <div className="grid gap-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <Link
                    className="text-sm font-bold leading-5 text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                    to={historyDetailPath(event.id)}
                  >
                    {event.name}
                  </Link>
                  <span className="ml-1.5 whitespace-nowrap font-mono text-xs font-normal text-tactical-muted">
                    #{event.id}
                  </span>
                </div>
                <Badge tone={statusTone(event.status)}>{STATUS_LABELS[event.status]}</Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-tactical-muted">
                <span className="shrink-0 whitespace-nowrap">
                  <FormatTagBadge tag={event.format_tag} />
                </span>
                <span className="whitespace-nowrap tabular-nums">
                  {formatTimestamp(historyBasisTimestamp(event, timeRange.basis))}
                </span>
              </div>
            </div>

            <dl className="grid grid-cols-3 gap-2 rounded-lg border border-tactical-divider/70 bg-black/10 px-3 py-2 text-xs">
              <div>
                <dt className="text-tactical-muted">打卡点</dt>
                <dd className="mt-0.5 text-sm font-bold tabular-nums text-tactical-ink">
                  {event.control_count}
                </dd>
              </div>
              <div>
                <dt className="text-tactical-muted">路线总长</dt>
                <dd className="mt-0.5 whitespace-nowrap text-sm font-bold tabular-nums text-tactical-ink">
                  {formatMeters(event.total_distance_m)}
                </dd>
              </div>
              <div>
                <dt className="text-tactical-muted">完赛 / 有效</dt>
                <dd className="mt-0.5 whitespace-nowrap text-sm font-bold tabular-nums text-tactical-ink">
                  {event.finished_count} / {event.valid_count}
                </dd>
              </div>
            </dl>

            <p className="text-xs text-tactical-muted tabular-nums">
              报名 {event.registered_count} · 候赛取消 {event.registration_cancelled_count} · 当前占位 {event.occupied_count}
            </p>

            <div className="grid grid-cols-2 gap-2 border-t border-tactical-divider pt-2.5">
              <Link
                className="inline-flex min-h-10 w-full items-center justify-center whitespace-nowrap rounded-lg border border-tactical-border px-3 py-1.5 text-xs font-bold text-tactical-accent transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                to={historyDetailPath(event.id)}
              >
                查看详情
              </Link>
              <Button
                variant="secondary"
                className="min-h-10 w-full justify-center whitespace-nowrap px-3 py-1.5 text-xs"
                disabled={cloningId !== null}
                onClick={() => void handleClone(event)}
              >
                <Copy size={14} aria-hidden="true" />
                {cloningId === event.id ? '正在克隆…' : '克隆为草稿'}
              </Button>
            </div>
          </article>
        ))}
      </div>

      <div className="hidden w-full min-w-0 overflow-x-auto rounded-xl border border-tactical-divider tac-glass-nested md:block">
        <table className="w-full min-w-[980px] border-collapse text-left text-sm">
          <thead>
            <tr className="whitespace-nowrap border-b border-tactical-border text-tactical-muted">
              <th scope="col" className="px-3 py-2 pr-4">
                赛事名称
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                状态
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                赛制
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                打卡点
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                路线总长
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                累计报名 / 候赛取消 / 当前占位
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                完赛 / 有效
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                {basisLabel}
              </th>
              <th scope="col" className="px-3 py-2 pr-4">
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((event) => (
              <tr
                key={event.id}
                data-history-event-id={event.id}
                className="border-b border-tactical-divider last:border-b-0"
              >
                <th scope="row" className="px-3 py-3 pr-4 text-left align-top text-base font-bold">
                  <Link
                    className="text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                    to={historyDetailPath(event.id)}
                  >
                    {event.name}
                  </Link>
                  <span className="ml-2 font-mono text-xs font-normal text-tactical-muted">
                    #{event.id}
                  </span>
                </th>
                <td className="whitespace-nowrap px-3 py-3 pr-4 align-top">
                  <Badge tone={statusTone(event.status)}>{STATUS_LABELS[event.status]}</Badge>
                </td>
                <td className="whitespace-nowrap px-3 py-3 pr-4 align-top">
                  <FormatTagBadge tag={event.format_tag} />
                </td>
                <td className="whitespace-nowrap px-3 py-3 pr-4 align-top tabular-nums">{event.control_count}</td>
                <td className="whitespace-nowrap px-3 py-3 pr-4 align-top tabular-nums">
                  {formatMeters(event.total_distance_m)}
                </td>
                <td className="whitespace-nowrap px-3 py-3 pr-4 align-top tabular-nums">
                  {event.registered_count} / {event.registration_cancelled_count} /{' '}
                  {event.occupied_count}
                </td>
                <td className="whitespace-nowrap px-3 py-3 pr-4 align-top tabular-nums">
                  {event.finished_count} / {event.valid_count}
                </td>
                <td className="whitespace-nowrap px-3 py-3 pr-4 align-top tabular-nums">
                  {formatTimestamp(historyBasisTimestamp(event, timeRange.basis))}
                </td>
                <td className="px-3 py-3 pr-4 align-top">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      className="inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border border-tactical-border px-2 py-1 text-xs font-bold text-tactical-accent transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                      to={historyDetailPath(event.id)}
                    >
                      查看详情
                    </Link>
                    <Button
                      variant="secondary"
                      className="min-h-8 shrink-0 whitespace-nowrap px-2 py-1 text-xs"
                      disabled={cloningId !== null}
                      onClick={() => void handleClone(event)}
                    >
                      <Copy size={14} aria-hidden="true" />
                      {cloningId === event.id ? '正在克隆…' : '克隆为草稿'}
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );

  return (
    <AdminLayout
      title="历史赛事"
      description="展示已结束赛事与最终排行榜摘要；进入详情可查看全员明细、统计并导出 CSV 与战报长图。"
      backgroundVariant="trails"
      actions={
        <Button
          variant="secondary"
          className="min-h-11 px-3 py-1.5 text-sm"
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCw size={16} aria-hidden="true" />
          刷新
        </Button>
      }
    >
      <MotionGrid>
        <MotionGridItem className="min-w-0">
          <SpotlightCard interactive={false} className="grid min-w-0 gap-4 p-4 sm:p-6">
            <div className="flex min-w-0 items-start gap-2 rounded-xl border border-tactical-border tac-glass-nested p-3.5 text-sm leading-6 text-tactical-muted sm:p-4">
              <History size={18} className="mt-0.5 shrink-0 text-tactical-accent" aria-hidden="true" />
              <p className="min-w-0 break-words">
                网页历史为只读聚合视图：展示全员参赛明细、点位通过率与分段统计，支持导出 CSV、生成战报长图并由管理员清理本场全部原片；现场仲裁仍在 App 管理员端完成。
              </p>
            </div>

            <SeasonChronicleStrip events={events} />

            <TimeRangeFilter
              value={timeRange}
              onChange={setTimeRange}
              basisOptions={HISTORY_BASIS_OPTIONS}
              hits={filteredEvents.length}
              total={events.length}
              unit="场"
            />

            {error ? (
              <p
                role="alert"
                className="rounded-xl border border-tactical-danger tac-control-surface px-4 py-3 text-sm font-bold text-tactical-danger"
              >
                {error}
              </p>
            ) : null}

            {loading ? (
              <p className="text-sm leading-6 text-tactical-muted">正在加载历史赛事…</p>
            ) : filteredEvents.length === 0 ? (
              <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                {events.length === 0
                  ? '暂无已结束赛事。赛事关赛后会自动出现在此列表。'
                  : '当前时间筛选条件下没有历史赛事，可调整时间范围或切换时间依据。'}
              </p>
            ) : (
              <MonthGroupSection
                groups={monthGroups}
                countUnit="场"
                renderItem={() => null}
                renderGroupBody={(items) => renderHistoryTable(items)}
              />
            )}
          </SpotlightCard>
        </MotionGridItem>
      </MotionGrid>

      <CommandPalette
        onNavigate={(path) => navigate(path)}
        loadSearchItems={loadHistorySearchItems}
      />
    </AdminLayout>
  );
}

export function HistoryDetailPage() {
  const params = useParams();
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [history, setHistory] = useState<EventHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modeFilter, setModeFilter] = useState<EntryModeFilter>('ALL');
  const [exportingCsv, setExportingCsv] = useState(false);
  const [posterBusy, setPosterBusy] = useState(false);
  const [savingTraining, setSavingTraining] = useState(false);
  const [purgeDialogOpen, setPurgeDialogOpen] = useState(false);
  const [purging, setPurging] = useState(false);
  const [loadGate] = useState(createHistoryRequestGate);
  const writeInFlightRef = useRef(false);

  const eventId = params.eventId && /^\d+$/.test(params.eventId) ? Number(params.eventId) : null;

  const load = useCallback(async () => {
    if (eventId === null) {
      setError('赛事 ID 无效。');
      setLoading(false);
      return;
    }
    const ticket = loadGate.beginLoad();
    setLoading(true);
    setError('');
    try {
      const response = await getEventHistory(eventId);
      if (!loadGate.isCurrent(ticket)) return;
      setHistory(response);
    } catch (err) {
      if (!loadGate.isCurrent(ticket)) return;
      setHistory(null);
      setError(reportFailure(err));
    } finally {
      if (loadGate.isCurrent(ticket)) setLoading(false);
    }
  }, [eventId, loadGate, reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  const allRuns = useMemo(() => history?.all_runs ?? [], [history]);
  const leaderboard = useMemo(() => history?.leaderboard ?? [], [history]);
  const athleteIdByRunId = useMemo(() => {
    const map = new Map<number, number>();
    for (const run of allRuns) {
      if (
        run.entry_mode === 'MEMBER' &&
        typeof run.athlete_id === 'number' &&
        Number.isInteger(run.athlete_id) &&
        run.athlete_id > 0
      ) {
        map.set(run.run_id, run.athlete_id);
      }
    }
    return map;
  }, [allRuns]);
  const filteredRuns = useMemo(() => filterRunsByMode(allRuns, modeFilter), [allRuns, modeFilter]);
  const legStats = useMemo(() => history?.leg_stats ?? [], [history]);
  const perRunSplits = useMemo(() => history?.per_run_splits ?? [], [history]);
  const filteredSplits = useMemo(() => {
    if (modeFilter === 'ALL') return perRunSplits;
    const allowedRunIds = new Set(filteredRuns.map((run) => run.run_id));
    return perRunSplits.filter((row) => allowedRunIds.has(row.run_id));
  }, [perRunSplits, filteredRuns, modeFilter]);
  const filteredEntries = useMemo(
    () => filterLeaderboardByMode(leaderboard, modeFilter),
    [leaderboard, modeFilter],
  );
  const modeCounts = useMemo(() => {
    const sourceRuns = allRuns.length > 0 ? allRuns : leaderboard;
    return {
      ALL: sourceRuns.length,
      LIGHTWEIGHT: sourceRuns.filter((item) => normalizeEntryMode(item.entry_mode) === 'LIGHTWEIGHT')
        .length,
      MEMBER: sourceRuns.filter((item) => normalizeEntryMode(item.entry_mode) === 'MEMBER').length,
    } satisfies Record<EntryModeFilter, number>;
  }, [allRuns, leaderboard]);
  const runStatusSummary = useMemo(() => summarizeRunStatuses(filteredRuns), [filteredRuns]);
  const maxDurationMs = filteredEntries.reduce((max, entry) => {
    const ms = entry.effective_duration_ms;
    return Number.isFinite(ms) && ms >= 0 ? Math.max(max, ms) : max;
  }, 0);

  const handleExportCsv = useCallback(async () => {
    if (!history) return;
    setExportingCsv(true);
    setError('');
    setNotice('');
    try {
      const { blob, filename } = await exportEventHistoryCsv(history.event_id);
      triggerBlobDownload(blob, filename);
      setNotice('已导出 CSV 成绩明细。');
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setExportingCsv(false);
    }
  }, [history, reportFailure]);

  const handleExportSplitsCsv = useCallback(() => {
    if (!history) return;
    const csv = buildSplitsCsv(filteredSplits);
    if (!csv) {
      setNotice('当前筛选下暂无可导出的分段明细。');
      return;
    }
    triggerBlobDownload(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `event-${history.event_id}-splits.csv`,
    );
    setNotice('已导出分段 CSV。');
  }, [history, filteredSplits]);

  const handleDownloadPoster = useCallback(async () => {
    if (!history) return;
    setPosterBusy(true);
    setError('');
    setNotice('');
    try {
      const { blob, filename } = await renderEventPoster(history.event_id);
      triggerBlobDownload(blob, filename);
      setNotice('已生成并下载战报长图 PNG。');
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setPosterBusy(false);
    }
  }, [history, reportFailure]);

  const handleToggleTraining = useCallback(
    async (next: boolean) => {
      if (!history || writeInFlightRef.current) return;
      writeInFlightRef.current = true;
      loadGate.beginWrite();
      setSavingTraining(true);
      setError('');
      setNotice('');
      try {
        const result = await updateEventTrainingSetting(history.event_id, next);
        setHistory((current) =>
          current
            ? { ...current, allow_post_event_training: result.allow_post_event_training }
            : current,
        );
        setNotice(result.allow_post_event_training ? '已开启赛后复用训练。' : '已关闭赛后复用训练。');
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        loadGate.endWrite();
        writeInFlightRef.current = false;
        setSavingTraining(false);
      }
    },
    [history, loadGate, reportFailure],
  );

  const handlePurgeMedia = useCallback(async () => {
    if (!history || writeInFlightRef.current) return;
    writeInFlightRef.current = true;
    loadGate.beginWrite();
    setPurging(true);
    setError('');
    setNotice('');
    try {
      const result = await purgeEventMedia(history.event_id);
      setHistory((current) =>
        current ? { ...current, photo_purged_at: result.photo_purged_at } : current,
      );
      setNotice(
        `已清理本场原片 ${result.purged_photo_count} 张，清除逐点定位坐标 ${result.cleared_location_count} 条。`,
      );
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      loadGate.endWrite();
      writeInFlightRef.current = false;
      setPurging(false);
      setPurgeDialogOpen(false);
    }
  }, [history, loadGate, reportFailure]);

  const purgedAt = history?.photo_purged_at ?? null;
  const isPurged = purgedAt != null;
  const allowTraining = history?.allow_post_event_training ?? true;
  const manageBusy = savingTraining || purging;

  return (
    <AdminLayout
      title={history ? history.name : '历史赛事榜单'}
      description="只读历史详情：全员参赛明细、点位通过率与分段统计，支持导出 CSV、生成战报长图与赛后维护。"
      backgroundVariant="trails"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            disabled={loading || exportingCsv || !history}
            onClick={() => void handleExportCsv()}
          >
            <Download size={16} aria-hidden="true" />
            {exportingCsv ? '正在导出…' : '导出 CSV'}
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            disabled={loading || posterBusy || !history}
            onClick={() => void handleDownloadPoster()}
          >
            <ImageIcon size={16} aria-hidden="true" />
            {posterBusy ? '正在生成…' : '生成战报长图'}
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            disabled={loading || manageBusy}
            onClick={() => void load()}
          >
            <RefreshCw size={16} aria-hidden="true" />
            刷新
          </Button>
        </div>
      }
    >
      <div className="grid gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            className="w-fit"
            onClick={() => navigate(WEB_ROUTES.HISTORY)}
          >
            <ArrowLeft size={18} aria-hidden="true" />
            返回历史列表
          </Button>
          {history ? (
            <Link
              to={eventCoachAnalysisPath(history.event_id)}
              data-testid="history-coach-analysis-entry"
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-tactical-border px-3 py-1.5 text-sm font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            >
              <Activity size={16} aria-hidden="true" />
              教练分析台
            </Link>
          ) : null}
          {isPurged ? <Badge tone="success">原片已清理</Badge> : null}
        </div>

        {error ? (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-tactical-danger tac-control-surface p-3 text-sm font-bold text-tactical-danger"
          >
            <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        ) : null}
        {notice ? (
          <p
            role="status"
            className="rounded-xl border border-tactical-border-strong tac-control-surface px-4 py-3 text-sm font-bold text-tactical-accent"
          >
            {notice}
          </p>
        ) : null}

        {loading ? (
          <Card>
            <p className="text-sm leading-6 text-tactical-muted">正在加载榜单摘要…</p>
          </Card>
        ) : history ? (
          <>
            <Card className="grid gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Trophy size={20} className="text-tactical-amber" aria-hidden="true" />
                  <h2 className="text-lg font-bold">赛事摘要</h2>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={statusTone(history.status)}>{STATUS_LABELS[history.status]}</Badge>
                  {isPurged ? <Badge tone="success">原片已清理</Badge> : null}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
                <MetricTile label="打卡点" value={history.control_count} unit="个" tone="magenta" />
                <MetricTile label="路线总长" value={formatMeters(history.total_distance_m)} tone="default" />
                <MetricTile
                  label="累计报名"
                  value={history.registered_count}
                  unit="人"
                  hint={`候赛取消 ${history.registration_cancelled_count} 人`}
                  tone="green"
                />
                <MetricTile
                  label="完赛 / 有效"
                  value={`${history.finished_count} / ${history.valid_count}`}
                  hint={`当前占位 ${history.occupied_count} 人`}
                  tone="amber"
                />
              </div>
              <dl className="grid grid-cols-2 gap-3 rounded-xl border border-tactical-divider tac-glass-nested p-4 text-sm xl:grid-cols-4">
                <div>
                  <dt className="text-tactical-muted">发布时间</dt>
                  <dd className="mt-0.5 font-bold">{formatTimestamp(history.published_at)}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">结束时间</dt>
                  <dd className="mt-0.5 font-bold">{formatTimestamp(history.ended_at)}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">原片状态</dt>
                  <dd className="mt-0.5 font-bold">
                    {isPurged ? `已清理（${formatTimestamp(purgedAt)}）` : '未清理'}
                  </dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">赛后复用训练</dt>
                  <dd className="mt-0.5 font-bold">{allowTraining ? '已开启' : '已关闭'}</dd>
                </div>
              </dl>
            </Card>

            <Card className="grid gap-4" aria-labelledby="history-maintenance-title">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="history-maintenance-title" className="text-lg font-bold">
                  赛后设置与数据清理
                </h2>
                {isPurged ? (
                  <Badge tone="success">原片已清理</Badge>
                ) : (
                  <Badge tone="neutral">原片未清理</Badge>
                )}
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="tac-float-card rounded-xl border border-tactical-divider tac-glass-nested p-4">
                  <h3 className="text-base font-bold">赛后复用训练</h3>
                  <p className="mt-1 text-sm leading-6 text-tactical-muted">
                    开启后，队员模式可在本赛事结束后携带原纸质地图复用该路线训练；训练记录独立保存，不写入正式榜单、不占参赛名额。
                  </p>
                  <label
                    htmlFor="allow-post-event-training"
                    className="mt-3 flex cursor-pointer items-center gap-3 text-sm font-bold"
                  >
                    <input
                      id="allow-post-event-training"
                      type="checkbox"
                      role="switch"
                      aria-checked={allowTraining}
                      checked={allowTraining}
                      disabled={manageBusy || history.status !== 'ENDED'}
                      onChange={(event) => void handleToggleTraining(event.target.checked)}
                      className="h-5 w-5 accent-[var(--tactical-accent,#10B981)]"
                    />
                    <span>{allowTraining ? '已开启赛后复用训练' : '已关闭赛后复用训练'}</span>
                    {savingTraining ? (
                      <span className="text-xs font-normal text-tactical-muted">正在保存…</span>
                    ) : null}
                  </label>
                </div>
                <div className="tac-float-card rounded-xl border border-tactical-divider tac-glass-nested p-4">
                  <h3 className="text-base font-bold">本场原片与定位坐标清理</h3>
                  {isPurged ? (
                    <p className="mt-1 text-sm leading-6 text-tactical-muted">
                      本场原片与逐点定位坐标已于{' '}
                      <strong className="font-bold text-tactical-ink">
                        {formatTimestamp(purgedAt)}
                      </strong>{' '}
                      清理，不再可恢复；基础底图、线上素材库与轨迹不受影响。
                    </p>
                  ) : (
                    <p className="mt-1 text-sm leading-6 text-tactical-muted">
                      仅删除本赛事全部打卡原片并清空逐点定位坐标；不会删除基础底图、线上素材库或轨迹，也不影响 72 小时轨迹补传窗口。操作不可恢复。
                    </p>
                  )}
                  <div className="mt-3">
                    <Button
                      variant="danger"
                      disabled={isPurged || manageBusy}
                      onClick={() => setPurgeDialogOpen(true)}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                      {isPurged ? '本场原片已清理' : '清理本场全部原片'}
                    </Button>
                  </div>
                </div>
              </div>
            </Card>

            <Card className="grid gap-4" aria-labelledby="history-mode-filter-title">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 id="history-mode-filter-title" className="text-lg font-bold">
                    参与模式筛选
                  </h2>
                  <p className="mt-1 text-sm leading-6 text-tactical-muted">
                    轻量模式与队员模式允许同场混排；筛选仅影响下方榜单与全员明细的展示，不改变统计口径与原始名次。
                  </p>
                </div>
                <div role="group" aria-label="参与模式筛选" className="flex flex-wrap items-center gap-2">
                  {ENTRY_MODE_FILTERS.map(({ value, label }) => (
                    <Button
                      key={value}
                      variant={modeFilter === value ? 'primary' : 'secondary'}
                      aria-pressed={modeFilter === value}
                      className="min-h-10 px-3 py-1.5 text-sm"
                      onClick={() => setModeFilter(value)}
                    >
                      {label} ({modeCounts[value]})
                    </Button>
                  ))}
                </div>
              </div>
            </Card>

            <Card>
              <h2 className="text-lg font-bold">最终排行榜</h2>
              {filteredEntries.length === 0 ? (
                <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                  {leaderboard.length === 0
                    ? '本赛事没有可计入榜单的有效成绩。'
                    : '当前筛选下没有可计入榜单的有效成绩。'}
                </p>
              ) : (
                <div className="mt-3 w-full min-w-0 overflow-x-auto">
                  <table className="w-full min-w-[720px] border-collapse text-left text-sm">
                    <thead>
                      <tr className="whitespace-nowrap border-b border-tactical-border text-tactical-muted">
                        <th scope="col" className="py-2 pr-4">
                          名次
                        </th>
                        <th scope="col" className="py-2 pr-4">
                          选手
                        </th>
                        <th scope="col" className="py-2 pr-4">
                          参与模式
                        </th>
                        <th scope="col" className="py-2 pr-4">
                          组别
                        </th>
                        <th scope="col" className="py-2 pr-4">
                          参赛号
                        </th>
                        <th scope="col" className="py-2 pr-4">
                          用时
                        </th>
                        <th scope="col" className="py-2 pr-4">
                          备注
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredEntries.map((entry) => {
                        const ms = entry.effective_duration_ms;
                        const barWidth =
                          Number.isFinite(ms) && ms >= 0 && maxDurationMs > 0
                            ? Math.max(6, Math.round((ms / maxDurationMs) * 100))
                            : 0;
                        const badgeLabel = rankBadgeLabel(entry.rank);
                        return (
                          <tr key={entry.run_id} className="border-b border-tactical-divider last:border-b-0">
                            <td className="py-3 pr-4 align-top">
                              <span className="inline-flex items-center gap-2">
                                <span
                                  className={cn(
                                    'inline-flex h-8 min-w-8 items-center justify-center rounded-full border px-2 text-sm font-bold tabular-nums',
                                    rankBadgeClass(entry.rank),
                                  )}
                                >
                                  {entry.rank}
                                </span>
                                {badgeLabel ? (
                                  <span className="text-xs font-bold text-tactical-muted">
                                    {badgeLabel}
                                  </span>
                                ) : null}
                              </span>
                            </td>
                            <th scope="row" className="py-3 pr-4 text-left align-top text-base font-bold">
                              {entry.entry_mode === 'MEMBER' && athleteIdByRunId.has(entry.run_id) ? (
                                <Link
                                  to={athleteHistoryPath(athleteIdByRunId.get(entry.run_id)!)}
                                  className="text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                                >
                                  {formatLeaderboardName(entry)}
                                </Link>
                              ) : (
                                formatLeaderboardName(entry)
                              )}
                            </th>
                            <td className="py-3 pr-4 align-top">
                              <EntryModeBadge mode={entry.entry_mode} />
                            </td>
                            <td className="py-3 pr-4 align-top">{entry.group_name_snapshot ?? '—'}</td>
                            <td className="py-3 pr-4 align-top tabular-nums">{entry.bib}</td>
                            <td className="min-w-[160px] py-3 pr-4 align-top">
                              <span className="font-bold tabular-nums">
                                {formatDurationMs(entry.effective_duration_ms)}
                              </span>
                              {barWidth > 0 ? (
                                <div
                                  className="mt-1.5 h-1.5 w-full max-w-[220px] overflow-hidden rounded-full bg-tactical-surface-2"
                                  aria-hidden="true"
                                >
                                  <div
                                    className={cn(
                                      'h-full rounded-full',
                                      entry.rank === 1 ? 'bg-tactical-green' : 'bg-tactical-accent',
                                    )}
                                    style={{ width: `${barWidth}%` }}
                                  />
                                </div>
                              ) : null}
                            </td>
                            <td className="py-3 pr-4 align-top">
                              {entry.tied ? <Badge tone="warning">并列</Badge> : '—'}
                              {entry.clock_review_state === 'APPROVED' ? (
                                <span className="ml-2 text-xs text-tactical-muted">已核准用时</span>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card aria-labelledby="history-all-runs-title">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="history-all-runs-title" className="text-lg font-bold">
                  全员参赛明细
                </h2>
                <span className="text-xs text-tactical-muted">
                  当前显示 {filteredRuns.length} / {allRuns.length} 条
                </span>
              </div>
              {filteredRuns.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  {RUN_STATUS_ORDER.filter((key) => runStatusSummary[key] > 0).map((key) => (
                    <Badge key={key} tone={RUN_STATUS_META[key].tone}>
                      {RUN_STATUS_META[key].label} {runStatusSummary[key]}
                    </Badge>
                  ))}
                </div>
              ) : null}
              <AllRunsTable
                runs={filteredRuns}
                emptyMessage={
                  allRuns.length === 0 ? '本赛事暂无全员参赛明细。' : '当前筛选下没有参赛记录。'
                }
              />
            </Card>

            <div className="grid gap-4 xl:grid-cols-2">
              <Card aria-labelledby="history-control-stats-title">
                <h2 id="history-control-stats-title" className="text-lg font-bold">
                  点位通过率统计
                </h2>
                <p className="mt-1 text-xs leading-5 text-tactical-muted">
                  按结果明细聚合，含补拍采纳结果；无结果明细的记录不计入分母。
                </p>
                <ControlStatsTable stats={history.control_stats ?? []} />
              </Card>
              <Card aria-labelledby="history-leg-stats-title">
                <h2 id="history-leg-stats-title" className="text-lg font-bold">
                  分段用时统计
                </h2>
                <p className="mt-1 text-xs leading-5 text-tactical-muted">
                  按赛段聚合已采纳打卡用时；时钟异常或跨开机周期的样本由服务端排除。
                </p>
                <LegStatsTable
                  stats={history.leg_stats ?? []}
                  controlCount={history.control_count}
                />
              </Card>
            </div>

            <Card aria-labelledby="history-split-matrix-title">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 id="history-split-matrix-title" className="text-lg font-bold">
                    分段矩阵与失误雷达
                  </h2>
                  <p className="mt-1 text-xs leading-5 text-tactical-muted">
                    逐选手对照各赛段用时；仅当该赛段样本 ≥ {SPLIT_MISTAKE_MIN_SAMPLES} 且慢于均值{' '}
                    {Math.round((SPLIT_MISTAKE_RATIO - 1) * 100)}% 时标红提示失误。
                  </p>
                </div>
                <Button
                  variant="secondary"
                  className="min-h-9 px-3 py-1.5 text-sm"
                  disabled={filteredSplits.length === 0}
                  onClick={handleExportSplitsCsv}
                >
                  <Download size={14} aria-hidden="true" />
                  导出分段 CSV
                </Button>
              </div>
              <SplitMatrixTable
                splits={filteredSplits}
                legStats={legStats}
                controlCount={history.control_count}
              />
              <MistakeRadar splits={filteredSplits} legStats={legStats} />
            </Card>

            <PaceCard history={history} legStats={legStats} />
          </>
        ) : null}
      </div>

      <Dialog
        open={purgeDialogOpen}
        onOpenChange={(open) => {
          if (!manageBusy) setPurgeDialogOpen(open);
        }}
        title="确认清理本场全部原片？"
        description="将永久删除本赛事全部打卡原片并清空逐点定位坐标，操作不可恢复；基础底图、线上素材库与轨迹不受影响。"
        initialFocusCancel
        actions={
          <Button
            variant="danger"
            disabled={manageBusy}
            onClick={() => void handlePurgeMedia()}
          >
            <Trash2 size={16} aria-hidden="true" />
            {purging ? '正在清理…' : '确认清理'}
          </Button>
        }
      >
        <p className="text-sm leading-6 text-tactical-muted">
          仅限已结束赛事；清理后本场将标记为「原片已清理」，重复点击不会产生额外影响。
        </p>
      </Dialog>

      <CommandPalette
        onNavigate={(path) => navigate(path)}
        loadSearchItems={loadHistorySearchItems}
      />
    </AdminLayout>
  );
}
