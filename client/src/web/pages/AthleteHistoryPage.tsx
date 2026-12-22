import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Activity, ArrowLeft, Award, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { Badge, Button, Card, Dialog, Input } from '../../shared/ui';
import {
  MetricTile,
  MonthGroupSection,
  MotionGrid,
  MotionGridItem,
  SpotlightCard,
  TacticalSelect,
  TimeRangeFilter,
  groupByMonth,
  isCustomRangeInverted,
  resolveTimeRange,
  withinTimeRange,
  type TimeRangeBasisOption,
  type TimeRangeSelection,
} from '../ui';
import { WEB_ROUTES, athleteRecordDetailPath } from '../paths';
import { AdminLayout } from './AdminLayout';
import {
  deleteAdminAthleteTracks,
  getAdminAthleteHistory,
  getAdminEvent,
  isUnauthorized,
  type AthleteHistory,
  type AthleteRunSummary,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
import { EntryModeBadge, formatDurationMs, formatPace } from './HistoryPage';
import {
  ATHLETE_KIND_FILTERS,
  ATHLETE_KIND_META,
  TRACK_STATUS_META,
  buildTrendPoints,
  classifyAthleteRecord,
  computePaceSecPerKm,
  effectiveDurationMs,
  filterAthleteRecords,
  recordTimestamp,
  summarizeAthleteRecords,
  type AthleteKindFilter,
  type AthleteTrendPoint,
} from './athleteHistoryView';
import { getAthletesLeaderboard, type AthleteLeaderboardResponse } from '../analysis';
import { formatTimestamp } from './view';

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const ATHLETE_TIME_BASIS_OPTIONS: readonly TimeRangeBasisOption[] = [
  { value: 'time', label: '记录时间' },
];

export const DEFAULT_ATHLETE_TIME_RANGE: TimeRangeSelection = {
  preset: 'ALL',
  basis: 'time',
  customStart: '',
  customEnd: '',
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** UTC 毫秒对应的 Asia/Shanghai 日期键（YYYY-MM-DD）。 */
export function shanghaiDateKey(ms: number): string {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

export function shanghaiYear(ms: number): number {
  return new Date(ms + SHANGHAI_OFFSET_MS).getUTCFullYear();
}

export function currentShanghaiYear(nowMs: number = Date.now()): number {
  return shanghaiYear(nowMs);
}

export interface ActivityCalendarDay {
  date: string;
  count: number;
  raceCount: number;
  trainingCount: number;
  /** 0 = 无记录，1–4 递增热力。 */
  intensity: number;
}

export interface ActivityCalendarWeek {
  weekIndex: number;
  days: Array<ActivityCalendarDay | null>;
}

export interface ActivityCalendarData {
  year: number;
  weeks: ActivityCalendarWeek[];
  totalCount: number;
  activeDays: number;
  maxCount: number;
}

export function buildActivityCalendarYearOptions(
  items: readonly AthleteRunSummary[],
): number[] {
  const years = new Set<number>();
  for (const item of items) {
    const timestamp = recordTimestamp(item);
    if (timestamp > 0) years.add(shanghaiYear(timestamp));
  }
  return [...years].sort((left, right) => right - left);
}

/** 按 Asia/Shanghai 自然日聚合年度参赛/训练热力日历（周一为一周起点）。 */
export function buildActivityCalendar(
  items: readonly AthleteRunSummary[],
  year: number,
): ActivityCalendarData {
  const counts = new Map<string, { race: number; training: number }>();
  for (const item of items) {
    const timestamp = recordTimestamp(item);
    if (!(timestamp > 0) || shanghaiYear(timestamp) !== year) continue;
    const key = shanghaiDateKey(timestamp);
    const bucket = counts.get(key) ?? { race: 0, training: 0 };
    if (item.kind === 'RACE') bucket.race += 1;
    else bucket.training += 1;
    counts.set(key, bucket);
  }
  let maxCount = 0;
  let totalCount = 0;
  for (const bucket of counts.values()) {
    const count = bucket.race + bucket.training;
    totalCount += count;
    if (count > maxCount) maxCount = count;
  }
  const yearStartUtc = Date.UTC(year, 0, 1);
  const nextYearStartUtc = Date.UTC(year + 1, 0, 1);
  const leadingEmpty = (new Date(yearStartUtc).getUTCDay() + 6) % 7;
  const cells: Array<ActivityCalendarDay | null> = Array.from({ length: leadingEmpty }, () => null);
  for (let cursor = yearStartUtc; cursor < nextYearStartUtc; cursor += DAY_MS) {
    const dateValue = new Date(cursor);
    const date = `${dateValue.getUTCFullYear()}-${pad2(dateValue.getUTCMonth() + 1)}-${pad2(dateValue.getUTCDate())}`;
    const bucket = counts.get(date);
    const count = bucket ? bucket.race + bucket.training : 0;
    const intensity =
      count === 0 ? 0 : maxCount <= 1 ? 1 : Math.max(1, Math.min(4, Math.ceil((count / maxCount) * 4)));
    cells.push({
      date,
      count,
      raceCount: bucket?.race ?? 0,
      trainingCount: bucket?.training ?? 0,
      intensity,
    });
  }
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks: ActivityCalendarWeek[] = [];
  for (let index = 0; index < cells.length; index += 7) {
    weeks.push({ weekIndex: weeks.length, days: cells.slice(index, index + 7) });
  }
  return {
    year,
    weeks,
    totalCount,
    activeDays: counts.size,
    maxCount,
  };
}

/**
 * 热力等级底色：tactical 颜色 Token 是 CSS 变量，Tailwind 3 无法为 `bg-.../25`
 * 这类透明度修饰生成规则，会导致 1–3 级色块透明只剩最高级橙点；改用内联 color-mix 保证 0–4 级均可见。
 */
const CALENDAR_INTENSITY_BG: Record<number, string> = {
  0: 'var(--tactical-surface-2)',
  1: 'color-mix(in srgb, var(--tactical-accent) 25%, transparent)',
  2: 'color-mix(in srgb, var(--tactical-accent) 45%, transparent)',
  3: 'color-mix(in srgb, var(--tactical-accent) 70%, transparent)',
  4: 'var(--tactical-accent)',
};

export function ActivityHeatCalendar({
  items,
  year,
  years,
  selectedDate,
  onYearChange,
  onSelectDate,
}: {
  items: readonly AthleteRunSummary[];
  year: number;
  years: readonly number[];
  selectedDate: string | null;
  onYearChange: (year: number) => void;
  onSelectDate: (date: string) => void;
}) {
  const calendar = useMemo(() => buildActivityCalendar(items, year), [items, year]);
  const yearOptions = [...years];
  if (!yearOptions.includes(year)) yearOptions.push(year);
  return (
    <div className="grid gap-3" data-testid="activity-heat-calendar">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <TacticalSelect
            aria-label="选择热力日历年份"
            size="sm"
            value={String(year)}
            options={yearOptions.map((option) => ({ value: String(option), label: `${option} 年` }))}
            onChange={(next) => onYearChange(Number(next))}
          />
          <Badge tone="neutral">{calendar.totalCount} 条记录</Badge>
          <Badge tone="neutral">{calendar.activeDays} 个活跃日</Badge>
        </div>
        <span className="text-xs text-tactical-muted">点击有记录的日期可联动时间筛选</span>
      </div>
      <div className="overflow-x-auto pb-1">
        <div className="flex gap-1" role="img" aria-label={`${year} 年参赛与训练热力日历`}>
          {calendar.weeks.map((week) => (
            <div key={week.weekIndex} className="grid grid-rows-7 gap-1">
              {week.days.map((day, dayIndex) =>
                day ? (
                  <button
                    key={day.date}
                    type="button"
                    data-testid={`heat-day-${day.date}`}
                    data-count={day.count}
                    aria-label={`${day.date} 共 ${day.count} 条记录`}
                    aria-pressed={selectedDate === day.date}
                    disabled={day.count === 0}
                    title={`${day.date}：正式赛 ${day.raceCount} 条 / 训练 ${day.trainingCount} 条`}
                    onClick={() => onSelectDate(day.date)}
                    className={`h-3.5 w-3.5 rounded-sm border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-tactical-focus ${
                      selectedDate === day.date
                        ? 'border-tactical-ink ring-2 ring-tactical-ink/60'
                        : 'border-tactical-divider'
                    } ${day.count === 0 ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
                    style={{ backgroundColor: CALENDAR_INTENSITY_BG[day.intensity] }}
                  />
                ) : (
                  <span key={`empty-${week.weekIndex}-${dayIndex}`} className="h-3.5 w-3.5" />
                ),
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-1.5 text-xs text-tactical-muted">
        <span>少</span>
        {[0, 1, 2, 3, 4].map((level) => (
          <span
            key={level}
            aria-hidden="true"
            className="inline-block h-3 w-3 rounded-sm border border-tactical-divider"
            style={{ backgroundColor: CALENDAR_INTENSITY_BG[level] }}
          />
        ))}
        <span>多</span>
      </div>
    </div>
  );
}

export type LeaderboardEntryData = NonNullable<AthleteLeaderboardResponse['entries']>[number];

export function AthleteHonorPanel({
  entry,
  loading,
}: {
  entry: LeaderboardEntryData | null;
  loading?: boolean;
}) {
  if (loading) {
    return (
      <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        正在加载荣誉勋章与战术风格画像…
      </p>
    );
  }
  if (!entry) {
    return (
      <p className="mt-3 rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        暂未取得赛季荣誉数据；有效正式赛累计 ≥ 3 场后自动颁发荣誉勋章与战术风格画像。
      </p>
    );
  }
  return (
    <div className="mt-3 grid gap-3" data-testid="athlete-honor-panel">
      <div className="rounded-xl border border-tactical-divider tac-glass-nested p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-bold text-tactical-muted">战术风格画像</span>
          <Badge tone="neutral">{entry.style_code}</Badge>
        </div>
        <p className="mt-1 text-base font-bold text-tactical-ink">{entry.style_label}</p>
        <p className="mt-1 text-sm leading-6 text-tactical-muted">{entry.style_description}</p>
      </div>
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-bold">荣誉勋章</h3>
          <span className="text-xs text-tactical-muted tabular-nums">
            有效正式赛 {entry.valid_race_count} 场 · 赛后训练 {entry.training_count} 次
          </span>
        </div>
        {(entry.badges ?? []).length === 0 ? (
          <p className="mt-2 rounded-xl border border-dashed border-tactical-border p-3 text-sm leading-6 text-tactical-muted">
            有效正式赛不足 3 场（当前 {entry.valid_race_count} 场），累计 3 场及以上有效正式赛后自动颁发荣誉勋章。
          </p>
        ) : (
          <ul className="mt-2 grid gap-2 sm:grid-cols-2" data-testid="athlete-badges">
            {(entry.badges ?? []).map((badge) => (
              <li
                key={badge.code}
                data-badge-code={badge.code}
                className="flex items-start gap-2 rounded-xl border border-tactical-divider tac-glass-nested p-3"
              >
                <Award size={18} className="mt-0.5 shrink-0 text-tactical-amber" aria-hidden="true" />
                <div>
                  <p className="text-sm font-bold text-tactical-ink">{badge.label}</p>
                  <p className="mt-0.5 text-xs leading-5 text-tactical-muted">{badge.description}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      <dl className="grid gap-2 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-tactical-muted">赛季积分</dt>
          <dd className="font-bold tabular-nums">{entry.score}</dd>
        </div>
        <div>
          <dt className="text-tactical-muted">前三次数</dt>
          <dd className="font-bold tabular-nums">{entry.top3_count}</dd>
        </div>
        <div>
          <dt className="text-tactical-muted">零失误连胜</dt>
          <dd className="font-bold tabular-nums">{entry.zero_mistake_streak}</dd>
        </div>
        <div>
          <dt className="text-tactical-muted">最快赛段</dt>
          <dd className="font-bold tabular-nums">{entry.fastest_leg_count}</dd>
        </div>
      </dl>
    </div>
  );
}

function AthleteActiveBadge({ active }: { active?: boolean | null }) {
  if (active === false) return <Badge tone="neutral" className="whitespace-nowrap">已停用</Badge>;
  return <Badge tone="success" className="whitespace-nowrap">启用中</Badge>;
}

export function TrendSparkline({
  title,
  seriesLabel,
  points,
  valueOf,
  formatValue,
  emptyText,
  color,
}: {
  title: string;
  seriesLabel: string;
  points: AthleteTrendPoint[];
  valueOf: (point: AthleteTrendPoint) => number | null;
  formatValue: (value: number) => string;
  emptyText: string;
  color: string;
}) {
  const series: { point: AthleteTrendPoint; value: number }[] = [];
  for (const point of points) {
    const value = valueOf(point);
    if (typeof value === 'number' && Number.isFinite(value)) series.push({ point, value });
  }

  if (series.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-tactical-border p-4">
        <h3 className="text-base font-bold text-tactical-ink">{title}</h3>
        <p className="mt-1 text-sm leading-6 text-tactical-muted">{emptyText}</p>
      </div>
    );
  }

  const width = 360;
  const height = 110;
  const padX = 16;
  const padY = 14;
  const values = series.map((entry) => entry.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const low = span === 0 ? Math.max(0, min - 1) : min - span * 0.1;
  const high = span === 0 ? max + 1 : max + span * 0.1;
  const xOf = (index: number) =>
    series.length === 1 ? width / 2 : padX + (index * (width - padX * 2)) / (series.length - 1);
  const yOf = (value: number) => height - padY - ((value - low) / (high - low)) * (height - padY * 2);
  const polyline = series
    .map((entry, index) => `${xOf(index).toFixed(1)},${yOf(entry.value).toFixed(1)}`)
    .join(' ');
  const latest = series[series.length - 1].value;

  return (
    <div className="rounded-xl border border-tactical-divider tac-glass-nested p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-bold text-tactical-ink">{title}</h3>
        <span className="text-xs text-tactical-muted tabular-nums">
          最新 {formatValue(latest)}
        </span>
      </div>
      <svg
        role="img"
        aria-label={`${title}折线图，共 ${series.length} 场`}
        viewBox={`0 0 ${width} ${height}`}
        className="mt-2 h-28 w-full"
      >
        <line
          x1={padX}
          y1={padY}
          x2={width - padX}
          y2={padY}
          stroke="var(--tactical-border)"
          strokeDasharray="2 4"
        />
        <line
          x1={padX}
          y1={height - padY}
          x2={width - padX}
          y2={height - padY}
          stroke="var(--tactical-border)"
          strokeDasharray="2 4"
        />
        {series.length > 1 ? (
          <polyline
            points={polyline}
            fill="none"
            stroke={color}
            strokeWidth={2.1}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
        {series.map((entry, index) => (
          <circle
            key={entry.point.key}
            cx={xOf(index)}
            cy={yOf(entry.value)}
            r={series.length > 1 ? 3 : 4.5}
            fill={color}
          >
            <title>{`${entry.point.label} · ${formatValue(entry.value)}`}</title>
          </circle>
        ))}
      </svg>
      <div className="mt-1 flex items-center justify-between gap-2 text-xs text-tactical-muted tabular-nums">
        <span>最小 {formatValue(min)}</span>
        <span>
          {seriesLabel} · {series.length} 场
        </span>
        <span>最大 {formatValue(max)}</span>
      </div>
    </div>
  );
}

export function recordSourcePath(athleteId: number, record: AthleteRunSummary): string | null {
  if (
    typeof athleteId !== 'number' ||
    !Number.isInteger(athleteId) ||
    athleteId <= 0 ||
    typeof record.id !== 'number' ||
    !Number.isInteger(record.id) ||
    record.id <= 0
  ) {
    return null;
  }
  if (record.kind !== 'RACE' && record.kind !== 'TRAINING') return null;
  return athleteRecordDetailPath(athleteId, record.kind, record.id);
}

export function AthleteRecordRow({
  athleteId,
  record,
  historyGroup,
  distanceM,
}: {
  athleteId: number;
  record: AthleteRunSummary;
  historyGroup: string | null | undefined;
  distanceM: number | null | undefined;
}) {
  const status = classifyAthleteRecord(record);
  const kindMeta = ATHLETE_KIND_META[record.kind];
  const durationMs = effectiveDurationMs(record);
  const pace = computePaceSecPerKm(durationMs, distanceM);
  const trackMeta = TRACK_STATUS_META[record.track_status ?? 'NONE'];
  const timestamp = recordTimestamp(record);
  const group = record.group_name_snapshot ?? historyGroup ?? null;
  const sourcePath = recordSourcePath(athleteId, record);

  return (
    <tr
      data-athlete-run={`${record.kind}-${record.id}`}
      data-athlete-outcome={status.key}
      className="border-b border-tactical-divider last:border-b-0"
    >
      <td className="py-3 pr-4 align-top">
        <Badge tone="neutral" className="whitespace-nowrap">{kindMeta.label}</Badge>
      </td>
      <th scope="row" className="py-3 pr-4 text-left align-top">
        {sourcePath ? (
          <Link
            to={sourcePath}
            className="block text-base font-bold text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
          >
            {record.event_name}
          </Link>
        ) : (
          <span className="block text-base font-bold">{record.event_name}</span>
        )}
        <span className="mt-0.5 block text-xs font-normal text-tactical-muted">
          {record.kind === 'RACE' && record.bib ? `参赛号 ${record.bib}` : `记录 #${record.id}`}
        </span>
      </th>
      <td className="py-3 pr-4 align-top">{formatTimestamp(timestamp)}</td>
      <td className="py-3 pr-4 align-top whitespace-nowrap">
        <EntryModeBadge mode={record.entry_mode} />
      </td>
      <td className="py-3 pr-4 align-top">{group ?? '—'}</td>
      <td className="py-3 pr-4 align-top">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={status.tone} className="whitespace-nowrap">{status.label}</Badge>
          {status.provisional ? <Badge tone="warning" className="whitespace-nowrap">暂定</Badge> : null}
          {status.clockHidden ? <Badge tone="warning" className="whitespace-nowrap">核时隐藏</Badge> : null}
          {status.expired ? <span className="text-xs text-tactical-muted">未交卷/不计入有效统计</span> : null}
        </div>
      </td>
      <td className="py-3 pr-4 align-top tabular-nums">{record.rank ?? '—'}</td>
      <td className="py-3 pr-4 align-top tabular-nums">
        {status.clockHidden ? '—' : formatDurationMs(durationMs)}
      </td>
      <td className="py-3 pr-4 align-top tabular-nums">{formatPace(pace)}</td>
      <td className="py-3 pr-4 align-top">
        <Badge tone={trackMeta.tone} className="whitespace-nowrap">{trackMeta.label}</Badge>
      </td>
    </tr>
  );
}

export function AthleteRecordsTable({
  athleteId,
  items,
  historyGroup,
  distances,
}: {
  athleteId: number;
  items: readonly AthleteRunSummary[];
  historyGroup: string | null | undefined;
  distances: Record<number, number | null>;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              类型
            </th>
            <th scope="col" className="py-2 pr-4">
              赛事 / 训练来源
            </th>
            <th scope="col" className="py-2 pr-4">
              时间
            </th>
            <th scope="col" className="py-2 pr-4">
              模式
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
              配速
            </th>
            <th scope="col" className="py-2 pr-4">
              轨迹
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((record) => (
            <AthleteRecordRow
              key={`${record.kind}-${record.id}`}
              athleteId={athleteId}
              record={record}
              historyGroup={historyGroup}
              distanceM={distances[record.event_id]}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AthleteHistoryPage() {
  const params = useParams();
  const reportFailure = useAdminFailure();
  const [history, setHistory] = useState<AthleteHistory | null>(null);
  const [distances, setDistances] = useState<Record<number, number | null>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [kindFilter, setKindFilter] = useState<AthleteKindFilter>('ALL');
  const [timeRange, setTimeRange] = useState<TimeRangeSelection>(DEFAULT_ATHLETE_TIME_RANGE);
  const [calendarYear, setCalendarYear] = useState<number | null>(null);
  const [leaderboardEntry, setLeaderboardEntry] = useState<LeaderboardEntryData | null>(null);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deletePasswordError, setDeletePasswordError] = useState('');
  const [deleting, setDeleting] = useState(false);

  const athleteId =
    params.athleteId && /^\d+$/.test(params.athleteId) ? Number(params.athleteId) : null;

  const load = useCallback(async () => {
    if (athleteId === null) {
      setError('队员 ID 无效。');
      setHistory(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const response = await getAdminAthleteHistory(athleteId);
      setHistory(response);
      const items = response.items ?? [];
      const eventIds = Array.from(new Set(items.map((item) => item.event_id)));
      const nextDistances: Record<number, number | null> = {};
      if (eventIds.length > 0) {
        const results = await Promise.allSettled(eventIds.map((eventId) => getAdminEvent(eventId)));
        results.forEach((result, index) => {
          const eventId = eventIds[index];
          if (result.status === 'fulfilled') {
            nextDistances[eventId] = result.value.total_distance_m ?? null;
          } else {
            nextDistances[eventId] = null;
            if (isUnauthorized(result.reason)) reportFailure(result.reason);
          }
        });
      }
      setDistances(nextDistances);
    } catch (err) {
      setHistory(null);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [athleteId, reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (athleteId === null) {
      setLeaderboardEntry(null);
      return;
    }
    const controller = new AbortController();
    setLeaderboardLoading(true);
    getAthletesLeaderboard({}, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setLeaderboardEntry(
          (response.entries ?? []).find((entry) => entry.athlete_id === athleteId) ?? null,
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setLeaderboardEntry(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLeaderboardLoading(false);
      });
    return () => controller.abort();
  }, [athleteId]);

  const allItems = useMemo(() => history?.items ?? [], [history]);
  const resolvedTimeRange = useMemo(
    () =>
      isCustomRangeInverted(timeRange)
        ? { start: null, end: null }
        : resolveTimeRange(timeRange),
    [timeRange],
  );
  const timeFilteredItems = useMemo(
    () =>
      allItems.filter((item) =>
        withinTimeRange(recordTimestamp(item), resolvedTimeRange),
      ),
    [allItems, resolvedTimeRange],
  );
  const summary = useMemo(() => summarizeAthleteRecords(timeFilteredItems), [timeFilteredItems]);
  const filteredItems = useMemo(
    () => filterAthleteRecords(timeFilteredItems, kindFilter),
    [timeFilteredItems, kindFilter],
  );
  const monthGroups = useMemo(
    () =>
      groupByMonth(filteredItems, (item) => recordTimestamp(item), {
        unscheduledLabel: '时间缺失',
      }),
    [filteredItems],
  );
  const yearOptions = useMemo(() => {
    const options = buildActivityCalendarYearOptions(allItems);
    return options.length > 0 ? options : [currentShanghaiYear()];
  }, [allItems]);
  const activeYear =
    calendarYear !== null && yearOptions.includes(calendarYear) ? calendarYear : yearOptions[0];
  const selectedCalendarDate =
    timeRange.preset === 'CUSTOM' && timeRange.customStart && timeRange.customEnd === timeRange.customStart
      ? timeRange.customStart
      : null;
  const trendPoints = useMemo(
    () => buildTrendPoints(filteredItems, distances),
    [filteredItems, distances],
  );
  const filterCounts: Record<AthleteKindFilter, number> = {
    ALL: summary.total,
    RACE: summary.race,
    TRAINING: summary.training,
  };

  const handleDeleteTracks = useCallback(async () => {
    if (!history || deleting) return;
    const pwd = deletePassword.trim();
    if (!pwd) {
      setDeletePasswordError('请输入管理员密码以确认删除。');
      return;
    }
    setDeleting(true);
    setError('');
    setDeletePasswordError('');
    setNotice('');
    try {
      const result = await deleteAdminAthleteTracks(history.athlete_id, pwd);
      setNotice(`已删除该队员的个人轨迹分段 ${result.deleted_segments} 段，成绩与打卡原片保持不变。`);
      setDeletePassword('');
      setDeleteDialogOpen(false);
      await load();
    } catch (err) {
      const message = reportFailure(err);
      setDeletePasswordError(message);
    } finally {
      setDeleting(false);
    }
  }, [deletePassword, deleting, history, load, reportFailure]);

  return (
    <AdminLayout
      title={history ? `${history.name} · 战绩趋势` : '队员战绩趋势'}
      description="汇总单人正式赛与赛后训练历次记录：模式徽章、暂定/过期/核时隐藏状态、用时与配速趋势，并可清理该队员的个人连续轨迹。"
      actions={
        <Button
          variant="secondary"
          className="min-h-11 px-3 py-1.5 text-sm"
          disabled={loading || deleting}
          onClick={() => void load()}
        >
          <RefreshCw size={16} aria-hidden="true" />
          刷新
        </Button>
      }
    >
      <MotionGrid className="grid gap-4">
        <MotionGridItem>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={WEB_ROUTES.ATHLETES}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-tactical-border px-3 py-1.5 text-sm font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            >
              <ArrowLeft size={16} aria-hidden="true" />
              返回队员列表
            </Link>
            {history ? (
              <>
                <span className="rounded-lg border border-tactical-border tac-control-surface px-2.5 py-1 text-xs font-bold tracking-wide text-tactical-ink">
                  {history.member_code}
                </span>
                <AthleteActiveBadge active={history.is_active} />
              </>
            ) : null}
          </div>
        </MotionGridItem>

        {error ? (
          <MotionGridItem>
            <p
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-tactical-danger tac-control-surface p-3 text-sm font-bold text-tactical-danger"
            >
              <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              {error}
            </p>
          </MotionGridItem>
        ) : null}
        {notice ? (
          <MotionGridItem>
            <p
              role="status"
              className="rounded-xl border border-tactical-border-strong tac-control-surface px-4 py-3 text-sm font-bold text-tactical-accent"
            >
              {notice}
            </p>
          </MotionGridItem>
        ) : null}

        {loading ? (
          <MotionGridItem>
            <Card aria-busy="true">
              <p className="text-sm leading-6 text-tactical-muted">正在加载队员战绩...</p>
            </Card>
          </MotionGridItem>
        ) : history ? (
          <>
            <MotionGridItem>
              <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
                <MetricTile label="正式赛记录" value={summary.race} unit="场" tone="default" />
                <MetricTile label="赛后训练" value={summary.training} unit="次" tone="magenta" />
                <MetricTile
                  label="有效记录"
                  value={summary.valid}
                  unit="条"
                  hint={`组别：${history.group_name ?? '未分组'}`}
                  tone="green"
                />
                <MetricTile
                  label="暂定 / 已过期"
                  value={`${summary.provisional} / ${summary.expired}`}
                  hint={`核时隐藏 ${summary.clockHidden} 条`}
                  tone="amber"
                />
              </div>
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="athlete-history-filter-title">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 id="athlete-history-filter-title" className="text-lg font-bold">
                      记录模式筛选
                    </h2>
                    <p className="mt-1 text-sm leading-6 text-tactical-muted">
                      同时展示正式赛与赛后训练记录；筛选仅影响下方趋势与明细展示，不改变服务端统计口径。
                    </p>
                  </div>
                  <div role="group" aria-label="记录模式筛选" className="flex flex-wrap items-center gap-2">
                    {ATHLETE_KIND_FILTERS.map(({ value, label }) => (
                      <Button
                        key={value}
                        variant={kindFilter === value ? 'primary' : 'secondary'}
                        aria-pressed={kindFilter === value}
                        className="min-h-10 px-3 py-1.5 text-sm"
                        onClick={() => setKindFilter(value)}
                      >
                        {label} ({filterCounts[value]})
                      </Button>
                    ))}
                  </div>
                </div>
              </Card>
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="athlete-calendar-title">
                <div>
                  <h2 id="athlete-calendar-title" className="text-lg font-bold">
                    年度参赛与训练热力日历
                  </h2>
                  <p className="mt-1 text-sm leading-6 text-tactical-muted">
                    按 Asia/Shanghai 自然日聚合正式赛与赛后训练记录；点击有记录的日期可联动时间筛选，再次点击同一日期取消。
                  </p>
                </div>
                <ActivityHeatCalendar
                  items={allItems}
                  year={activeYear}
                  years={yearOptions}
                  selectedDate={selectedCalendarDate}
                  onYearChange={setCalendarYear}
                  onSelectDate={(date) => {
                    setTimeRange((current) =>
                      current.preset === 'CUSTOM' &&
                      current.customStart === date &&
                      current.customEnd === date
                        ? DEFAULT_ATHLETE_TIME_RANGE
                        : {
                            preset: 'CUSTOM',
                            basis: 'time',
                            customStart: date,
                            customEnd: date,
                          },
                    );
                  }}
                />
                <TimeRangeFilter
                  value={timeRange}
                  onChange={setTimeRange}
                  basisOptions={ATHLETE_TIME_BASIS_OPTIONS}
                  hits={timeFilteredItems.length}
                  total={allItems.length}
                  unit="条记录"
                  disabled={loading}
                />
              </Card>
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-2" aria-labelledby="athlete-honor-title">
                <div className="flex items-center gap-2">
                  <Award size={20} className="text-tactical-amber" aria-hidden="true" />
                  <h2 id="athlete-honor-title" className="text-lg font-bold">
                    荣誉勋章与战术风格画像
                  </h2>
                </div>
                <AthleteHonorPanel entry={leaderboardEntry} loading={leaderboardLoading} />
              </Card>
            </MotionGridItem>

            <MotionGridItem>
              <SpotlightCard interactive={false} className="grid gap-4 p-6">
                <div className="flex items-center gap-2">
                  <Activity size={20} className="text-tactical-accent" aria-hidden="true" />
                  <h2 className="text-lg font-bold">成绩与配速趋势</h2>
                </div>
                <p className="text-sm leading-6 text-tactical-muted">
                  按时间正序展示当前筛选下具有可见用时的记录；核时隐藏、未出分或已过期未交卷的记录不计入趋势。配速依据赛事路线总长换算，缺少路线距离的记录显示「—」。
                </p>
                <div className="grid gap-3 lg:grid-cols-2">
                  <TrendSparkline
                    title="用时趋势"
                    seriesLabel="用时"
                    points={trendPoints}
                    valueOf={(point) => point.durationMs}
                    formatValue={(value) => formatDurationMs(value)}
                    emptyText="当前筛选下暂无可用于趋势的用时记录。"
                    color="var(--tactical-accent)"
                  />
                  <TrendSparkline
                    title="配速趋势"
                    seriesLabel="配速"
                    points={trendPoints}
                    valueOf={(point) => point.paceSecPerKm}
                    formatValue={(value) => formatPace(value)}
                    emptyText="暂无可计算配速的记录（需要有效用时与赛事路线距离）。"
                    color="var(--tactical-accent-iof)"
                  />
                </div>
              </SpotlightCard>
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="athlete-records-title">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 id="athlete-records-title" className="text-lg font-bold">
                    历次战绩明细
                  </h2>
                  <span className="text-xs text-tactical-muted tabular-nums">
                    当前显示 {filteredItems.length} / {allItems.length} 条
                  </span>
                </div>
                {filteredItems.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                    {allItems.length === 0
                      ? '该队员暂无正式赛或赛后训练记录。'
                      : '当前筛选下没有记录。'}
                  </p>
                ) : (
                  <MonthGroupSection
                    groups={monthGroups}
                    countUnit="条"
                    renderItem={() => null}
                    renderGroupBody={(items) => (
                      <AthleteRecordsTable
                        athleteId={history.athlete_id}
                        items={items}
                        historyGroup={history.group_name}
                        distances={distances}
                      />
                    )}
                  />
                )}
              </Card>
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="athlete-track-maintenance-title">
                <div>
                  <h2 id="athlete-track-maintenance-title" className="text-lg font-bold">
                    个人轨迹管理
                  </h2>
                  <p className="mt-1 text-sm leading-6 text-tactical-muted">
                    删除该队员名下全部正式赛与赛后训练的连续轨迹分段；成绩、名次、打卡原片与赛事记录保持不变，受影响场次的轨迹状态重置为「无轨迹」。操作不可恢复，重复点击不会产生额外影响。
                  </p>
                </div>
                <div>
                  <Button
                    variant="danger"
                    disabled={loading || deleting || !history}
                    onClick={() => {
                      setDeletePassword('');
                      setDeletePasswordError('');
                      setDeleteDialogOpen(true);
                    }}
                  >
                    <Trash2 size={16} aria-hidden="true" />
                    删除个人轨迹
                  </Button>
                </div>
              </Card>
            </MotionGridItem>
          </>
        ) : null}
      </MotionGrid>

      <Dialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (!deleting) {
            setDeleteDialogOpen(open);
            if (!open) {
              setDeletePassword('');
              setDeletePasswordError('');
            }
          }
        }}
        title={history ? `确认删除「${history.name}」的全部个人轨迹？` : '确认删除个人轨迹？'}
        description="将永久删除该队员名下全部正式赛与赛后训练的连续轨迹分段，操作不可恢复；成绩、名次、打卡原片与赛事记录不受影响。"
        initialFocusCancel
        actions={
          <Button
            variant="danger"
            disabled={deleting || !deletePassword.trim()}
            onClick={() => void handleDeleteTracks()}
          >
            <Trash2 size={16} aria-hidden="true" />
            {deleting ? '正在删除…' : '确认删除个人轨迹'}
          </Button>
        }
      >
        <div className="grid gap-3">
          <p className="text-sm leading-6 text-tactical-muted">
            删除后受影响场次的轨迹状态重置为「无轨迹」，重复点击不会产生额外影响。请输入管理员密码确认此危险操作：
          </p>
          <label className="grid gap-1.5 text-sm font-bold text-tactical-ink">
            管理员密码
            <Input
              type="password"
              autoComplete="current-password"
              placeholder="请输入管理端登录密码"
              value={deletePassword}
              disabled={deleting}
              aria-invalid={deletePasswordError ? true : undefined}
              onChange={(event) => {
                setDeletePassword(event.target.value);
                if (deletePasswordError) setDeletePasswordError('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && deletePassword.trim() && !deleting) {
                  void handleDeleteTracks();
                }
              }}
            />
          </label>
          {deletePasswordError ? (
            <p role="alert" className="text-sm font-bold text-tactical-danger">
              {deletePasswordError}
            </p>
          ) : null}
        </div>
      </Dialog>
    </AdminLayout>
  );
}
