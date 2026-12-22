import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  Ban,
  CheckCircle2,
  Download,
  KeyRound,
  Pencil,
  RefreshCw,
  ShieldAlert,
  TrendingUp,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import { Badge, Button, Card, Dialog, Field, Input } from '../../shared/ui';
import {
  MetricTile,
  MotionGrid,
  MotionGridItem,
  PaginationBar,
  SpotlightCard,
  TacticalSelect,
  TimeRangeFilter,
  usePagination,
  type TimeRangeBasisOption,
  type TimeRangeSelection,
} from '../ui';
import { athleteHistoryPath } from '../paths';
import { AdminLayout } from './AdminLayout';
import {
  createAdminAthlete,
  importAdminAthletes,
  listAdminAthletes,
  updateAdminAthlete,
  type AdminAthlete,
  type AthleteImportResult,
  type AthleteImportRowStatus,
  type UpdateAthleteBody,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
import {
  getAthletesLeaderboard,
  toAnalysisTimeQuery,
  type AthleteLeaderboardResponse,
} from '../analysis';
import { formatPace } from './HistoryPage';
import { formatMeters, formatTimestamp } from './view';

export const MEMBER_CODE_PATTERN = /^[A-Z0-9_-]{1,64}$/;

export function normalizeMemberCode(value: string): string {
  return value.trim().toUpperCase();
}

export function isValidMemberCode(value: string): boolean {
  return MEMBER_CODE_PATTERN.test(normalizeMemberCode(value));
}

export interface AthleteCreateDraft {
  memberCode: string;
  name: string;
  groupName: string;
  pin: string;
}

export interface AthleteEditDraft {
  name: string;
  groupName: string;
}

export interface AthleteFormErrors {
  memberCode?: string;
  name?: string;
  groupName?: string;
  pin?: string;
}

export function validateAthleteCreateDraft(draft: AthleteCreateDraft): AthleteFormErrors {
  const errors: AthleteFormErrors = {};
  const code = normalizeMemberCode(draft.memberCode);
  if (!code) errors.memberCode = '请输入队员编号。';
  else if (!isValidMemberCode(code)) {
    errors.memberCode = '队员编号仅支持大写字母、数字、下划线与连字符，长度 1–64 位。';
  }
  const name = draft.name.trim();
  if (!name) errors.name = '请输入姓名。';
  else if (name.length > 100) errors.name = '姓名不能超过 100 个字符。';
  if (draft.groupName.trim().length > 64) errors.groupName = '组别不能超过 64 个字符。';
  if (draft.pin.length < 4 || draft.pin.length > 32) {
    errors.pin = '初始口令需为 4 到 32 个字符。';
  }
  return errors;
}

export function validateAthleteEditDraft(draft: AthleteEditDraft): AthleteFormErrors {
  const errors: AthleteFormErrors = {};
  const name = draft.name.trim();
  if (!name) errors.name = '请输入姓名。';
  else if (name.length > 100) errors.name = '姓名不能超过 100 个字符。';
  if (draft.groupName.trim().length > 64) errors.groupName = '组别不能超过 64 个字符。';
  return errors;
}

export function validateAthletePin(pin: string): string | undefined {
  if (pin.length < 4 || pin.length > 32) return '新口令需为 4 到 32 个字符。';
  return undefined;
}

/** Only sends fields that actually changed; clearing the group sends an explicit null. */
export function buildAthleteUpdatePayload(
  athlete: Pick<AdminAthlete, 'name' | 'group_name'>,
  draft: AthleteEditDraft,
): UpdateAthleteBody | null {
  const payload: UpdateAthleteBody = {};
  const name = draft.name.trim();
  const group = draft.groupName.trim();
  if (name !== athlete.name) payload.name = name;
  if ((group || null) !== (athlete.group_name ?? null)) payload.group_name = group || null;
  return Object.keys(payload).length > 0 ? payload : null;
}

export const IMPORT_STATUS_META: Record<
  AthleteImportRowStatus,
  { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }
> = {
  CREATED: { label: '已创建', tone: 'success' },
  UPDATED: { label: '已更新', tone: 'neutral' },
  SKIPPED: { label: '已跳过', tone: 'warning' },
  ERROR: { label: '错误', tone: 'danger' },
};

export interface AthleteSummary {
  total: number;
  active: number;
  inactive: number;
  groups: number;
}

export function summarizeAthletes(athletes: AdminAthlete[]): AthleteSummary {
  const groups = new Set<string>();
  let active = 0;
  for (const athlete of athletes) {
    if (athlete.is_active) active += 1;
    if (athlete.group_name) groups.add(athlete.group_name);
  }
  return { total: athletes.length, active, inactive: athletes.length - active, groups: groups.size };
}

export function AthleteStatusBadge({ athlete }: { athlete: Pick<AdminAthlete, 'is_active'> }) {
  return athlete.is_active ? (
    <Badge tone="success">启用中</Badge>
  ) : (
    <Badge tone="neutral">已停用</Badge>
  );
}

export function ImportResultPanel({ result }: { result: AthleteImportResult }) {
  const rows = result.rows ?? [];
  return (
    <div className="grid gap-3" aria-live="polite">
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
        <MetricTile label="总行数" value={result.total_rows} unit="行" tone="default" />
        <MetricTile label="已创建" value={result.created_count} unit="人" tone="green" />
        <MetricTile label="已跳过" value={result.skipped_count} unit="行" tone="amber" />
        <MetricTile label="错误" value={result.error_count} unit="行" tone="danger" />
      </div>
      {rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
          CSV 中没有数据行。
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-tactical-border text-tactical-muted">
                <th scope="col" className="py-2 pr-4">
                  行号
                </th>
                <th scope="col" className="py-2 pr-4">
                  队员编号
                </th>
                <th scope="col" className="py-2 pr-4">
                  姓名
                </th>
                <th scope="col" className="py-2 pr-4">
                  组别
                </th>
                <th scope="col" className="py-2 pr-4">
                  结果
                </th>
                <th scope="col" className="py-2 pr-4">
                  原因
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const meta = IMPORT_STATUS_META[row.status];
                return (
                  <tr
                    key={row.row}
                    data-import-status={row.status}
                    className="border-b border-tactical-divider last:border-b-0"
                  >
                    <td className="py-3 pr-4 align-top tabular-nums">{row.row}</td>
                    <td className="py-3 pr-4 align-top">{row.member_code ?? '—'}</td>
                    <td className="py-3 pr-4 align-top">{row.name ?? '—'}</td>
                    <td className="py-3 pr-4 align-top">{row.group_name ?? '—'}</td>
                    <td className="py-3 pr-4 align-top">
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                    </td>
                    <td className="py-3 pr-4 align-top">{row.message ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export type LeaderboardEntryData = NonNullable<AthleteLeaderboardResponse['entries']>[number];
export type AthletesViewMode = 'list' | 'leaderboard';

export const ATHLETES_SEASON_BASIS_OPTIONS: readonly TimeRangeBasisOption[] = [
  { value: 'ended', label: '赛事结束时间' },
];

export const DEFAULT_ATHLETES_SEASON_TIME_RANGE: TimeRangeSelection = {
  preset: 'ALL',
  basis: 'ended',
  customStart: '',
  customEnd: '',
};

export const LEADERBOARD_POINTS_NOTE =
  '积分规则：第 1 名 10 分、第 2 名 8 分、第 3 名 6 分、第 4 名 5 分、第 5 名 4 分、第 6 名 3 分、第 7 名 2 分、其余有效完赛 1 分；有效正式赛 ≥ 3 场自动颁发荣誉勋章与战术风格画像。';

export interface DuelMetricResult {
  key: string;
  label: string;
  leftValue: string;
  rightValue: string;
  leftPct: number;
  rightPct: number;
  leftBetter: boolean;
  rightBetter: boolean;
  higherIsBetter: boolean;
}

export interface DuelComparison {
  left: LeaderboardEntryData;
  right: LeaderboardEntryData;
  metrics: DuelMetricResult[];
  leftWins: number;
  rightWins: number;
  ties: number;
}

export function buildDuelComparison(
  left: LeaderboardEntryData,
  right: LeaderboardEntryData,
): DuelComparison {
  const specs: Array<{
    key: string;
    label: string;
    left: number | null;
    right: number | null;
    format: (value: number) => string;
    higherIsBetter: boolean;
  }> = [
    {
      key: 'score',
      label: '赛季积分',
      left: left.score,
      right: right.score,
      format: (value) => `${value} 分`,
      higherIsBetter: true,
    },
    {
      key: 'valid_race_count',
      label: '有效正式赛',
      left: left.valid_race_count,
      right: right.valid_race_count,
      format: (value) => `${value} 场`,
      higherIsBetter: true,
    },
    {
      key: 'avg_pace_sec_per_km',
      label: '平均配速',
      left: left.avg_pace_sec_per_km ?? null,
      right: right.avg_pace_sec_per_km ?? null,
      format: (value) => formatPace(value),
      higherIsBetter: false,
    },
    {
      key: 'top3_count',
      label: '前三次数',
      left: left.top3_count,
      right: right.top3_count,
      format: (value) => `${value} 次`,
      higherIsBetter: true,
    },
    {
      key: 'zero_mistake_streak',
      label: '零失误连胜',
      left: left.zero_mistake_streak,
      right: right.zero_mistake_streak,
      format: (value) => `${value} 场`,
      higherIsBetter: true,
    },
    {
      key: 'fastest_leg_count',
      label: '最快赛段次数',
      left: left.fastest_leg_count,
      right: right.fastest_leg_count,
      format: (value) => `${value} 次`,
      higherIsBetter: true,
    },
    {
      key: 'training_count',
      label: '赛后训练',
      left: left.training_count,
      right: right.training_count,
      format: (value) => `${value} 次`,
      higherIsBetter: true,
    },
    {
      key: 'total_distance_m',
      label: '总里程',
      left: left.total_distance_m,
      right: right.total_distance_m,
      format: (value) => formatMeters(value),
      higherIsBetter: true,
    },
  ];
  const metrics: DuelMetricResult[] = specs.map((spec) => {
    const leftNumber = spec.left ?? 0;
    const rightNumber = spec.right ?? 0;
    const scale = Math.max(leftNumber, rightNumber, 0);
    const leftPct = scale > 0 ? Math.max(0, Math.min(100, (leftNumber / scale) * 100)) : 0;
    const rightPct = scale > 0 ? Math.max(0, Math.min(100, (rightNumber / scale) * 100)) : 0;
    let winner: 'left' | 'right' | 'tie' = 'tie';
    if (spec.left === null && spec.right !== null) winner = 'right';
    else if (spec.right === null && spec.left !== null) winner = 'left';
    else if (spec.left !== null && spec.right !== null && spec.left !== spec.right) {
      winner = spec.higherIsBetter
        ? spec.left > spec.right
          ? 'left'
          : 'right'
        : spec.left < spec.right
          ? 'left'
          : 'right';
    }
    return {
      key: spec.key,
      label: spec.label,
      leftValue: spec.left === null ? '—' : spec.format(spec.left),
      rightValue: spec.right === null ? '—' : spec.format(spec.right),
      leftPct,
      rightPct,
      leftBetter: winner === 'left',
      rightBetter: winner === 'right',
      higherIsBetter: spec.higherIsBetter,
    };
  });
  return {
    left,
    right,
    metrics,
    leftWins: metrics.filter((metric) => metric.leftBetter).length,
    rightWins: metrics.filter((metric) => metric.rightBetter).length,
    ties: metrics.filter((metric) => !metric.leftBetter && !metric.rightBetter).length,
  };
}

export function AthletesDuelPanel({ entries }: { entries: readonly LeaderboardEntryData[] }) {
  const [leftId, setLeftId] = useState<number | null>(null);
  const [rightId, setRightId] = useState<number | null>(null);
  if (entries.length < 2) {
    return (
      <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        1v1 战术对决台至少需要 2 名队员的赛季统计数据。
      </p>
    );
  }
  const leftEntry = entries.find((entry) => entry.athlete_id === leftId) ?? entries[0];
  const rightEntry =
    entries.find(
      (entry) => entry.athlete_id === rightId && entry.athlete_id !== leftEntry.athlete_id,
    ) ??
    entries.find((entry) => entry.athlete_id !== leftEntry.athlete_id) ??
    entries[1];
  const comparison = buildDuelComparison(leftEntry, rightEntry);
  const options = entries.map((entry) => ({
    value: String(entry.athlete_id),
    label: `#${entry.rank} ${entry.name}（${entry.member_code}）`,
  }));
  return (
    <div className="grid gap-4" data-testid="athlete-duel-panel">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <label htmlFor="duel-left-athlete" className="text-xs font-bold text-tactical-muted">
            左侧选手
          </label>
          <TacticalSelect
            id="duel-left-athlete"
            aria-label="选择左侧对决选手"
            value={String(leftEntry.athlete_id)}
            options={options}
            onChange={(value) => setLeftId(Number(value))}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor="duel-right-athlete" className="text-xs font-bold text-tactical-muted">
            右侧选手
          </label>
          <TacticalSelect
            id="duel-right-athlete"
            aria-label="选择右侧对决选手"
            value={String(rightEntry.athlete_id)}
            options={options}
            onChange={(value) => setRightId(Number(value))}
          />
        </div>
      </div>
      <p className="text-sm text-tactical-muted">
        <strong className="text-tactical-ink">{comparison.left.name}</strong> 胜出{' '}
        <strong className="text-tactical-accent tabular-nums">{comparison.leftWins}</strong> 项 ·{' '}
        <strong className="text-tactical-ink">{comparison.right.name}</strong> 胜出{' '}
        <strong className="text-tactical-accent tabular-nums">{comparison.rightWins}</strong> 项 ·
        平局 <strong className="tabular-nums">{comparison.ties}</strong> 项
      </p>
      <div className="grid gap-2.5">
        {comparison.metrics.map((metric) => (
          <div
            key={metric.key}
            data-testid={`duel-metric-${metric.key}`}
            className="grid gap-1.5 rounded-xl border border-tactical-divider tac-glass-nested p-3"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span
                className={
                  metric.leftBetter ? 'font-bold text-tactical-green' : 'text-tactical-muted'
                }
              >
                {metric.leftValue}
              </span>
              <span className="font-bold text-tactical-muted">
                {metric.label}
                {metric.higherIsBetter ? '' : '（越低越好）'}
              </span>
              <span
                className={
                  metric.rightBetter ? 'font-bold text-tactical-green' : 'text-tactical-muted'
                }
              >
                {metric.rightValue}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="h-2 overflow-hidden rounded-full bg-tactical-surface-2">
                <div
                  className={`h-full rounded-full ${metric.leftBetter ? 'bg-tactical-green' : 'bg-tactical-accent/60'}`}
                  style={{ width: `${metric.leftPct}%` }}
                />
              </div>
              <div className="flex h-2 justify-end overflow-hidden rounded-full bg-tactical-surface-2">
                <div
                  className={`h-full rounded-full ${metric.rightBetter ? 'bg-tactical-green' : 'bg-tactical-accent/60'}`}
                  style={{ width: `${metric.rightPct}%` }}
                />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function SeasonLeaderboardTable({ entries }: { entries: readonly LeaderboardEntryData[] }) {
  if (entries.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        当前筛选条件下暂无队员赛季统计。
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table
        data-testid="season-leaderboard"
        className="w-full border-collapse text-left text-sm"
      >
        <thead>
          <tr className="border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              排名
            </th>
            <th scope="col" className="py-2 pr-4">
              队员
            </th>
            <th scope="col" className="py-2 pr-4">
              组别
            </th>
            <th scope="col" className="py-2 pr-4">
              积分
            </th>
            <th scope="col" className="py-2 pr-4">
              有效正式赛
            </th>
            <th scope="col" className="py-2 pr-4">
              赛后训练
            </th>
            <th scope="col" className="py-2 pr-4">
              总里程
            </th>
            <th scope="col" className="py-2 pr-4">
              均配速
            </th>
            <th scope="col" className="py-2 pr-4">
              前三
            </th>
            <th scope="col" className="py-2 pr-4">
              零失误连胜
            </th>
            <th scope="col" className="py-2 pr-4">
              最快赛段
            </th>
            <th scope="col" className="py-2 pr-4">
              勋章
            </th>
            <th scope="col" className="py-2 pr-4">
              战术风格
            </th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr
              key={entry.athlete_id}
              data-athlete-id={entry.athlete_id}
              data-rank={entry.rank}
              className="border-b border-tactical-divider align-top last:border-b-0"
            >
              <td className="py-3 pr-4 align-top tabular-nums font-bold">#{entry.rank}</td>
              <th scope="row" className="py-3 pr-4 text-left align-top">
                <Link
                  to={athleteHistoryPath(entry.athlete_id)}
                  className="font-bold text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                >
                  {entry.name}
                </Link>
                <span className="mt-0.5 block text-xs font-normal text-tactical-muted">
                  {entry.member_code}
                  {entry.is_active ? '' : ' · 已停用'}
                </span>
              </th>
              <td className="py-3 pr-4 align-top">{entry.group_name ?? '—'}</td>
              <td className="py-3 pr-4 align-top tabular-nums font-bold">{entry.score}</td>
              <td className="py-3 pr-4 align-top tabular-nums">{entry.valid_race_count}</td>
              <td className="py-3 pr-4 align-top tabular-nums">{entry.training_count}</td>
              <td className="py-3 pr-4 align-top tabular-nums">
                {formatMeters(entry.total_distance_m)}
              </td>
              <td className="py-3 pr-4 align-top tabular-nums">
                {formatPace(entry.avg_pace_sec_per_km)}
              </td>
              <td className="py-3 pr-4 align-top tabular-nums">{entry.top3_count}</td>
              <td className="py-3 pr-4 align-top tabular-nums">{entry.zero_mistake_streak}</td>
              <td className="py-3 pr-4 align-top tabular-nums">{entry.fastest_leg_count}</td>
              <td className="py-3 pr-4 align-top">
                <div className="flex flex-wrap gap-1">
                  {(entry.badges ?? []).length === 0 ? (
                    <span className="text-xs text-tactical-muted">
                      {entry.valid_race_count < 3 ? '有效正式赛 < 3' : '—'}
                    </span>
                  ) : (
                    (entry.badges ?? []).map((badge) => (
                      <Badge key={badge.code} tone="success" className="whitespace-nowrap">
                        {badge.label}
                      </Badge>
                    ))
                  )}
                </div>
              </td>
              <td className="py-3 pr-4 align-top">
                <span className="font-bold text-tactical-ink">{entry.style_label}</span>
                <span className="mt-0.5 block text-xs text-tactical-muted">
                  {entry.style_description}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const EMPTY_CREATE_DRAFT: AthleteCreateDraft = {
  memberCode: '',
  name: '',
  groupName: '',
  pin: '',
};

const EMPTY_EDIT_DRAFT: AthleteEditDraft = { name: '', groupName: '' };

export function AthletesPage() {
  const reportFailure = useAdminFailure();
  const [athletes, setAthletes] = useState<AdminAthlete[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [viewMode, setViewMode] = useState<AthletesViewMode>('list');
  const [seasonRange, setSeasonRange] = useState<TimeRangeSelection>(
    DEFAULT_ATHLETES_SEASON_TIME_RANGE,
  );
  const [leaderboard, setLeaderboard] = useState<AthleteLeaderboardResponse | null>(null);
  const [leaderboardLoading, setLeaderboardLoading] = useState(false);
  const [leaderboardError, setLeaderboardError] = useState('');
  const [leaderboardNonce, setLeaderboardNonce] = useState(0);
  const seasonTimeQuery = useMemo(() => toAnalysisTimeQuery(seasonRange), [seasonRange]);

  const [createDraft, setCreateDraft] = useState<AthleteCreateDraft>(EMPTY_CREATE_DRAFT);
  const [createErrors, setCreateErrors] = useState<AthleteFormErrors>({});
  const [creating, setCreating] = useState(false);

  const [importFile, setImportFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<AthleteImportResult | null>(null);

  const [editTarget, setEditTarget] = useState<AdminAthlete | null>(null);
  const [editDraft, setEditDraft] = useState<AthleteEditDraft>(EMPTY_EDIT_DRAFT);
  const [editErrors, setEditErrors] = useState<AthleteFormErrors>({});
  const [savingEdit, setSavingEdit] = useState(false);

  const [resetTarget, setResetTarget] = useState<AdminAthlete | null>(null);
  const [resetPin, setResetPin] = useState('');
  const [resetError, setResetError] = useState<string | undefined>(undefined);
  const [savingReset, setSavingReset] = useState(false);

  const [deactivateTarget, setDeactivateTarget] = useState<AdminAthlete | null>(null);
  const [rowBusyId, setRowBusyId] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState('ALL');
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setAthletes(await listAdminAthletes());
    } catch (err) {
      setAthletes([]);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (viewMode !== 'leaderboard') return;
    const controller = new AbortController();
    setLeaderboardLoading(true);
    setLeaderboardError('');
    const groupName =
      groupFilter !== 'ALL' && groupFilter !== '__NONE__' ? groupFilter : undefined;
    getAthletesLeaderboard(
      {
        startAt: seasonTimeQuery.startAt,
        endAt: seasonTimeQuery.endAt,
        groupName,
      },
      controller.signal,
    )
      .then((response) => {
        if (!controller.signal.aborted) setLeaderboard(response);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLeaderboard(null);
        setLeaderboardError(reportFailure(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLeaderboardLoading(false);
      });
    return () => controller.abort();
  }, [viewMode, groupFilter, seasonTimeQuery.startAt, seasonTimeQuery.endAt, leaderboardNonce, reportFailure]);

  const leaderboardEntries: LeaderboardEntryData[] = useMemo(
    () => leaderboard?.entries ?? [],
    [leaderboard],
  );
  const summary = useMemo(() => summarizeAthletes(athletes), [athletes]);
  const availableGroups = useMemo(() => {
    const groups = new Set<string>();
    for (const athlete of athletes) {
      if (athlete.group_name) groups.add(athlete.group_name);
    }
    return Array.from(groups).sort();
  }, [athletes]);
  const filteredAthletes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return athletes.filter((athlete) => {
      if (groupFilter !== 'ALL') {
        const g = athlete.group_name ?? '';
        if (groupFilter === '__NONE__' ? g !== '' : g !== groupFilter) return false;
      }
      if (!q) return true;
      return (
        athlete.member_code.toLowerCase().includes(q) ||
        athlete.name.toLowerCase().includes(q)
      );
    });
  }, [athletes, groupFilter, searchQuery]);
  const athletePagination = usePagination(filteredAthletes, 10);
  const handleDownloadCsvTemplate = useCallback(() => {
    const csv = '\uFEFFmember_code,name,group_name,pin\nA001,示例队员,男子组,1234\n';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'athletes-template.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, []);
  const dialogBusy = savingEdit || savingReset || rowBusyId !== null;

  const onCreateSubmit = useCallback(
    async (submitEvent: FormEvent) => {
      submitEvent.preventDefault();
      const errors = validateAthleteCreateDraft(createDraft);
      setCreateErrors(errors);
      setError('');
      setNotice('');
      if (Object.keys(errors).length > 0) return;
      setCreating(true);
      try {
        const created = await createAdminAthlete({
          member_code: normalizeMemberCode(createDraft.memberCode),
          name: createDraft.name.trim(),
          group_name: createDraft.groupName.trim() || null,
          pin: createDraft.pin,
        });
        setCreateDraft(EMPTY_CREATE_DRAFT);
        setCreateErrors({});
        setNotice(`已创建队员「${created.name}」（${created.member_code}）。`);
        await load();
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setCreating(false);
      }
    },
    [createDraft, load, reportFailure],
  );

  const onImportSubmit = useCallback(
    async (submitEvent: FormEvent) => {
      submitEvent.preventDefault();
      setError('');
      setNotice('');
      if (!importFile) {
        setError('请先选择要导入的 CSV 文件。');
        return;
      }
      setImporting(true);
      setImportResult(null);
      try {
        const result = await importAdminAthletes(importFile);
        setImportResult(result);
        setNotice(
          `CSV 导入完成：共 ${result.total_rows} 行，创建 ${result.created_count} 人，跳过 ${result.skipped_count} 行，错误 ${result.error_count} 行。`,
        );
        await load();
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setImporting(false);
      }
    },
    [importFile, load, reportFailure],
  );

  const openEditDialog = useCallback((athlete: AdminAthlete) => {
    setEditTarget(athlete);
    setEditDraft({ name: athlete.name, groupName: athlete.group_name ?? '' });
    setEditErrors({});
  }, []);

  const onEditSubmit = useCallback(async () => {
    if (!editTarget) return;
    const errors = validateAthleteEditDraft(editDraft);
    setEditErrors(errors);
    setError('');
    setNotice('');
    if (Object.keys(errors).length > 0) return;
    const payload = buildAthleteUpdatePayload(editTarget, editDraft);
    if (!payload) {
      setEditTarget(null);
      return;
    }
    setSavingEdit(true);
    try {
      const updated = await updateAdminAthlete(editTarget.id, payload);
      setEditTarget(null);
      setNotice(`已保存队员「${updated.name}」的资料。`);
      await load();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setSavingEdit(false);
    }
  }, [editDraft, editTarget, load, reportFailure]);

  const onResetSubmit = useCallback(async () => {
    if (!resetTarget) return;
    const pinError = validateAthletePin(resetPin);
    setResetError(pinError);
    setError('');
    setNotice('');
    if (pinError) return;
    setSavingReset(true);
    try {
      const updated = await updateAdminAthlete(resetTarget.id, { pin: resetPin });
      setResetTarget(null);
      setResetPin('');
      setNotice(`已重置「${updated.name}」的登录口令，旧登录会话已失效。`);
      await load();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setSavingReset(false);
    }
  }, [load, reportFailure, resetPin, resetTarget]);

  const onToggleActive = useCallback(
    async (athlete: AdminAthlete, nextActive: boolean) => {
      setError('');
      setNotice('');
      setRowBusyId(athlete.id);
      try {
        const updated = await updateAdminAthlete(athlete.id, { is_active: nextActive });
        setDeactivateTarget(null);
        setNotice(
          nextActive
            ? `已重新启用队员「${updated.name}」。`
            : `已停用队员「${updated.name}」，其登录会话已失效。`,
        );
        await load();
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setRowBusyId(null);
      }
    },
    [load, reportFailure],
  );

  return (
    <AdminLayout
      title="队员管理"
      description="维护队员模式账号：建档、编辑组别、停用/启用、重置口令与批量导入队员，并可进入单人历次战绩趋势页。"
      backgroundVariant="compass"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            className="min-h-11 px-3 py-1.5 text-sm"
            onClick={() => {
              setCreateOpen((open) => !open);
              setImportOpen(false);
            }}
          >
            <UserPlus size={16} aria-hidden="true" />
            新建队员
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            onClick={() => {
              setImportOpen((open) => !open);
              setCreateOpen(false);
            }}
          >
            <Upload size={16} aria-hidden="true" />
            批量导入队员
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3 py-1.5 text-sm"
            disabled={loading || leaderboardLoading}
            onClick={() => {
              void load();
              setLeaderboardNonce((nonce) => nonce + 1);
            }}
          >
            <RefreshCw size={16} aria-hidden="true" />
            刷新
          </Button>
        </div>
      }
    >
      <MotionGrid className="grid gap-4">
        <MotionGridItem>
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4">
            <MetricTile label="队员总数" value={summary.total} unit="人" tone="default" />
            <MetricTile label="启用中" value={summary.active} unit="人" tone="green" />
            <MetricTile label="已停用" value={summary.inactive} unit="人" tone="amber" />
            <MetricTile label="组别数" value={summary.groups} unit="个" tone="magenta" />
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

        {createOpen ? (
          <MotionGridItem>
            <SpotlightCard interactive={false} className="p-6">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <UserPlus size={20} className="text-tactical-accent" aria-hidden="true" />
                  <h2 className="text-lg font-bold">新建队员</h2>
                </div>
                <Button variant="secondary" className="min-h-9 px-2.5 py-1 text-xs" onClick={() => setCreateOpen(false)}>
                  收起
                </Button>
              </div>
              <p className="mt-1 text-sm leading-6 text-tactical-muted">
                队员使用「队员编号 + 口令」在 App 登录队员模式；编号会统一转为大写保存。
              </p>
              <form className="mt-4 grid items-start gap-4 md:grid-cols-2" onSubmit={onCreateSubmit}>
                <Field
                  id="athlete-member-code"
                  label="队员编号（登录账号） *"
                  required
                  containerClassName="content-start self-start"
                  value={createDraft.memberCode}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, memberCode: inputEvent.target.value }))
                  }
                  error={createErrors.memberCode}
                  hint="仅支持字母、数字、下划线与连字符，1–64 位。"
                />
                <Field
                  id="athlete-name"
                  label="姓名 *"
                  required
                  containerClassName="content-start self-start"
                  value={createDraft.name}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, name: inputEvent.target.value }))
                  }
                  error={createErrors.name}
                />
                <Field
                  id="athlete-group"
                  label="组别（可选）"
                  containerClassName="content-start self-start"
                  value={createDraft.groupName}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, groupName: inputEvent.target.value }))
                  }
                  error={createErrors.groupName}
                  hint="不超过 64 个字符。"
                />
                <Field
                  id="athlete-pin"
                  label="初始口令 *"
                  required
                  containerClassName="content-start self-start"
                  type="password"
                  autoComplete="new-password"
                  value={createDraft.pin}
                  onChange={(inputEvent) =>
                    setCreateDraft((current) => ({ ...current, pin: inputEvent.target.value }))
                  }
                  error={createErrors.pin}
                  hint="4–32 个字符，请线下告知队员。"
                />
                <div className="md:col-span-2">
                  <Button type="submit" disabled={creating}>
                    <UserPlus size={16} aria-hidden="true" />
                    {creating ? '正在创建…' : '创建队员'}
                  </Button>
                </div>
              </form>
            </SpotlightCard>
          </MotionGridItem>
        ) : null}

        {importOpen ? (
          <MotionGridItem>
            <SpotlightCard interactive={false} className="p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Upload size={20} className="text-tactical-accent" aria-hidden="true" />
                  <h2 className="text-lg font-bold">批量导入队员账号档案（CSV）</h2>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    className="min-h-9 px-2.5 py-1 text-xs"
                    onClick={handleDownloadCsvTemplate}
                  >
                    <Download size={14} aria-hidden="true" />
                    下载 CSV 模板
                  </Button>
                  <Button variant="secondary" className="min-h-9 px-2.5 py-1 text-xs" onClick={() => setImportOpen(false)}>
                    收起
                  </Button>
                </div>
              </div>
              <p className="mt-1 text-sm leading-6 text-tactical-muted">
                通过 CSV 文件批量导入队员账号档案，表头需包含 <code className="text-tactical-ink">member_code,name,group_name,pin</code>
                （顺序不限，UTF-8 或 GB18030）。逐行独立校验：新编号创建、已存在编号跳过、非法或重复行报错，合法行仍会导入。
              </p>
              <form className="mt-4 grid items-start gap-4" onSubmit={onImportSubmit}>
                <div className="grid gap-2">
                  <label htmlFor="athlete-csv-file" className="text-sm font-bold text-tactical-ink">
                    CSV 文件 *
                  </label>
                  <Input
                    id="athlete-csv-file"
                    type="file"
                    required
                    accept=".csv,text/csv"
                    onChange={(inputEvent) => {
                      setImportFile(inputEvent.target.files?.[0] ?? null);
                      setImportResult(null);
                    }}
                  />
                  {importFile ? (
                    <span className="text-xs leading-5 text-tactical-muted">
                      已选择：{importFile.name}
                    </span>
                  ) : null}
                </div>
                <div>
                  <Button type="submit" disabled={importing || !importFile}>
                    <Upload size={16} aria-hidden="true" />
                    {importing ? '正在导入…' : '开始导入'}
                  </Button>
                </div>
              </form>
            </SpotlightCard>
          </MotionGridItem>
        ) : null}

        {importResult ? (
          <MotionGridItem>
            <SpotlightCard interactive={false} className="p-6">
              <h2 className="text-lg font-bold">最近一次导入结果</h2>
              <p className="mt-1 text-sm leading-6 text-tactical-muted">
                行号为 CSV 数据行序号（不含表头），与上传文件中的记录顺序一致。
              </p>
              <div className="mt-4">
                <ImportResultPanel result={importResult} />
              </div>
            </SpotlightCard>
          </MotionGridItem>
        ) : null}

        <MotionGridItem>
          <div
            role="group"
            aria-label="队员视图切换"
            className="flex flex-wrap items-center gap-2"
          >
            <Button
              variant={viewMode === 'list' ? 'primary' : 'secondary'}
              aria-pressed={viewMode === 'list'}
              data-testid="athletes-view-list"
              className="min-h-10 px-3 py-1.5 text-sm"
              onClick={() => setViewMode('list')}
            >
              队员列表
            </Button>
            <Button
              variant={viewMode === 'leaderboard' ? 'primary' : 'secondary'}
              aria-pressed={viewMode === 'leaderboard'}
              data-testid="athletes-view-leaderboard"
              className="min-h-10 px-3 py-1.5 text-sm"
              onClick={() => setViewMode('leaderboard')}
            >
              赛季积分榜
            </Button>
            <span className="text-xs text-tactical-muted">
              赛季积分榜汇总正式赛积分、勋章、战术风格画像与 1v1 对决。
            </span>
          </div>
        </MotionGridItem>

        {viewMode === 'leaderboard' ? (
          <>
            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="athlete-leaderboard-title">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 id="athlete-leaderboard-title" className="text-lg font-bold">
                      赛季积分榜
                    </h2>
                    <p className="mt-1 text-xs leading-5 text-tactical-muted">
                      {LEADERBOARD_POINTS_NOTE}
                    </p>
                  </div>
                  <span className="text-xs text-tactical-muted tabular-nums">
                    共 {leaderboardEntries.length} 名队员
                  </span>
                </div>
                <TimeRangeFilter
                  value={seasonRange}
                  onChange={setSeasonRange}
                  basisOptions={ATHLETES_SEASON_BASIS_OPTIONS}
                  hits={leaderboardEntries.length}
                  total={leaderboardEntries.length}
                  unit="名队员"
                  disabled={leaderboardLoading}
                />
                {leaderboardError ? (
                  <p
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-tactical-danger tac-control-surface p-3 text-sm font-bold text-tactical-danger"
                  >
                    <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                    {leaderboardError}
                  </p>
                ) : leaderboardLoading ? (
                  <p className="text-sm leading-6 text-tactical-muted">正在加载赛季积分榜…</p>
                ) : (
                  <SeasonLeaderboardTable entries={leaderboardEntries} />
                )}
              </Card>
            </MotionGridItem>
            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="athlete-duel-title">
                <div>
                  <h2 id="athlete-duel-title" className="text-lg font-bold">
                    1v1 战术对决台
                  </h2>
                  <p className="mt-1 text-xs leading-5 text-tactical-muted">
                    选择两名队员按积分、配速、前三次数、零失误连胜、最快赛段、训练与里程等维度逐项对比（配速越低越好）。
                  </p>
                </div>
                {leaderboardLoading ? (
                  <p className="text-sm leading-6 text-tactical-muted">正在加载对决数据…</p>
                ) : (
                  <AthletesDuelPanel entries={leaderboardEntries} />
                )}
              </Card>
            </MotionGridItem>
          </>
        ) : null}

        {viewMode === 'list' ? (
        <MotionGridItem>
          <Card className="grid gap-4" aria-labelledby="athlete-list-title">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Users size={20} className="text-tactical-accent" aria-hidden="true" />
                <h2 id="athlete-list-title" className="text-lg font-bold">
                  队员列表
                </h2>
              </div>
              <span className="text-xs text-tactical-muted">
                显示 {filteredAthletes.length} / {athletes.length} 名队员
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Input
                id="athlete-search"
                type="search"
                aria-label="搜索队员编号或姓名"
                placeholder="搜索编号或姓名…"
                value={searchQuery}
                onChange={(inputEvent) => setSearchQuery(inputEvent.target.value)}
                className="max-w-xs"
              />
              <TacticalSelect
                aria-label="按组别筛选"
                className="min-w-[148px]"
                value={groupFilter}
                options={[
                  { value: 'ALL', label: '全部组别' },
                  ...availableGroups.map((group) => ({ value: group, label: group })),
                  { value: '__NONE__', label: '未分组' },
                ]}
                onChange={setGroupFilter}
              />
            </div>

            {loading ? (
              <p className="text-sm leading-6 text-tactical-muted">正在加载队员列表…</p>
            ) : filteredAthletes.length === 0 ? (
              <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                {athletes.length === 0
                  ? '暂无队员账号，请点击右上角「新建队员」或「批量导入队员」。'
                  : '没有匹配当前筛选条件的队员。'}
              </p>
            ) : (
              <>
                <div className="grid gap-3 md:hidden" data-testid="athlete-mobile-list">
                  {athletePagination.pageItems.map((athlete) => {
                    const busy = rowBusyId === athlete.id;
                    return (
                      <article
                        key={athlete.id}
                        data-athlete-card-id={athlete.id}
                        className="grid gap-2.5 rounded-xl border border-tactical-border tac-glass-nested p-3.5"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-sm font-bold tracking-wide text-tactical-ink">
                              {athlete.member_code}
                              <span className="ml-2 font-semibold">{athlete.name}</span>
                            </p>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-tactical-muted">
                              <span className="whitespace-nowrap">{athlete.group_name ?? '未分组'}</span>
                              <span aria-hidden="true">·</span>
                              <span className="whitespace-nowrap tabular-nums">v{athlete.token_version}</span>
                              <span aria-hidden="true">·</span>
                              <span className="whitespace-nowrap tabular-nums">{formatTimestamp(athlete.updated_at)}</span>
                            </div>
                          </div>
                          <span className="shrink-0 whitespace-nowrap [&>*]:whitespace-nowrap">
                            <AthleteStatusBadge athlete={athlete} />
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 border-t border-tactical-divider pt-2.5">
                          <Link
                            to={athleteHistoryPath(athlete.id)}
                            className="inline-flex min-h-10 w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-tactical-border px-3 py-1.5 text-xs font-bold text-tactical-accent transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                          >
                            <TrendingUp size={14} aria-hidden="true" />
                            查看战绩
                          </Link>
                          <Button
                            variant="secondary"
                            className="min-h-10 w-full justify-center whitespace-nowrap px-3 py-1.5 text-xs"
                            disabled={dialogBusy || busy}
                            onClick={() => openEditDialog(athlete)}
                          >
                            <Pencil size={14} aria-hidden="true" />
                            编辑
                          </Button>
                          <Button
                            variant="secondary"
                            className="min-h-10 w-full justify-center whitespace-nowrap px-3 py-1.5 text-xs"
                            disabled={dialogBusy || busy}
                            onClick={() => {
                              setResetTarget(athlete);
                              setResetPin('');
                              setResetError(undefined);
                            }}
                          >
                            <KeyRound size={14} aria-hidden="true" />
                            重置口令
                          </Button>
                          {athlete.is_active ? (
                            <Button
                              variant="danger"
                              className="min-h-10 w-full justify-center whitespace-nowrap px-3 py-1.5 text-xs"
                              disabled={dialogBusy || busy}
                              onClick={() => setDeactivateTarget(athlete)}
                            >
                              <Ban size={14} aria-hidden="true" />
                              停用
                            </Button>
                          ) : (
                            <Button
                              variant="secondary"
                              className="min-h-10 w-full justify-center whitespace-nowrap px-3 py-1.5 text-xs"
                              disabled={dialogBusy || busy}
                              onClick={() => void onToggleActive(athlete, true)}
                            >
                              <CheckCircle2 size={14} aria-hidden="true" />
                              {busy ? '正在启用…' : '启用'}
                            </Button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>

                <div className="hidden overflow-x-auto md:block">
                  <table className="w-full min-w-[820px] border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-tactical-border text-tactical-muted">
                        <th scope="col" className="w-[10%] whitespace-nowrap py-2.5 pr-4">
                          队员编号
                        </th>
                        <th scope="col" className="w-[11%] whitespace-nowrap py-2.5 pr-4">
                          姓名
                        </th>
                        <th scope="col" className="w-[14%] whitespace-nowrap py-2.5 pr-4">
                          组别
                        </th>
                        <th scope="col" className="w-[11%] whitespace-nowrap py-2.5 pr-4">
                          状态
                        </th>
                        <th
                          scope="col"
                          className="w-[9%] whitespace-nowrap py-2.5 pr-4 text-xs font-medium"
                          title="每次重置口令或停用账号时自动递增，用于使旧设备登录会话失效"
                        >
                          会话版本
                        </th>
                        <th scope="col" className="w-[19%] whitespace-nowrap py-2.5 pr-4">
                          更新时间
                        </th>
                        <th scope="col" className="whitespace-nowrap py-2.5 text-right">
                          操作
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {athletePagination.pageItems.map((athlete) => {
                        const busy = rowBusyId === athlete.id;
                        return (
                          <tr
                            key={athlete.id}
                            data-athlete-id={athlete.id}
                            className="border-b border-tactical-divider transition-colors last:border-b-0 hover:bg-tactical-surface-hover/50"
                          >
                            <th scope="row" className="whitespace-nowrap py-3 pr-4 text-left align-middle font-bold tracking-wide">
                              {athlete.member_code}
                            </th>
                            <td className="whitespace-nowrap py-3 pr-4 align-middle">{athlete.name}</td>
                            <td className="whitespace-nowrap py-3 pr-4 align-middle">{athlete.group_name ?? '—'}</td>
                            <td className="whitespace-nowrap py-3 pr-4 align-middle">
                              <AthleteStatusBadge athlete={athlete} />
                            </td>
                            <td className="whitespace-nowrap py-3 pr-4 align-middle">
                              <span
                                className="inline-block rounded bg-tactical-surface-muted/60 px-1.5 py-0.5 text-xs tabular-nums text-tactical-muted"
                                title="会话版本号（重置口令或停用后递增）"
                              >
                                v{athlete.token_version}
                              </span>
                            </td>
                            <td className="whitespace-nowrap py-3 pr-4 align-middle tabular-nums text-tactical-muted">
                              {formatTimestamp(athlete.updated_at)}
                            </td>
                            <td className="py-3 text-right align-middle">
                              <div className="flex flex-wrap items-center justify-end gap-2 lg:flex-nowrap">
                                <Link
                                  to={athleteHistoryPath(athlete.id)}
                                  className="inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-tactical-border px-2.5 py-1 text-xs font-bold text-tactical-accent transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                                >
                                  <TrendingUp size={14} aria-hidden="true" />
                                  查看战绩
                                </Link>
                                <Button
                                  variant="secondary"
                                  className="min-h-9 shrink-0 whitespace-nowrap px-2.5 py-1 text-xs"
                                  disabled={dialogBusy || busy}
                                  onClick={() => openEditDialog(athlete)}
                                >
                                  <Pencil size={14} aria-hidden="true" />
                                  编辑
                                </Button>
                                <Button
                                  variant="secondary"
                                  className="min-h-9 shrink-0 whitespace-nowrap px-2.5 py-1 text-xs"
                                  disabled={dialogBusy || busy}
                                  onClick={() => {
                                    setResetTarget(athlete);
                                    setResetPin('');
                                    setResetError(undefined);
                                  }}
                                >
                                  <KeyRound size={14} aria-hidden="true" />
                                  重置口令
                                </Button>
                                {athlete.is_active ? (
                                  <Button
                                    variant="danger"
                                    className="min-h-9 shrink-0 whitespace-nowrap px-2.5 py-1 text-xs"
                                    disabled={dialogBusy || busy}
                                    onClick={() => setDeactivateTarget(athlete)}
                                  >
                                    <Ban size={14} aria-hidden="true" />
                                    停用
                                  </Button>
                                ) : (
                                  <Button
                                    variant="secondary"
                                    className="min-h-9 shrink-0 whitespace-nowrap px-2.5 py-1 text-xs"
                                    disabled={dialogBusy || busy}
                                    onClick={() => void onToggleActive(athlete, true)}
                                  >
                                    <CheckCircle2 size={14} aria-hidden="true" />
                                    {busy ? '正在启用…' : '启用'}
                                  </Button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  page={athletePagination.page}
                  pageCount={athletePagination.pageCount}
                  total={athletePagination.total}
                  pageSize={10}
                  showAll={athletePagination.showAll}
                  unit="名队员"
                  onPageChange={athletePagination.setPage}
                  onToggleShowAll={athletePagination.toggleShowAll}
                />
              </>
            )}
          </Card>
        </MotionGridItem>
        ) : null}
      </MotionGrid>

      <Dialog
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!savingEdit && !open) setEditTarget(null);
        }}
        title={editTarget ? `编辑队员「${editTarget.member_code}」` : '编辑队员'}
        description="修改队员姓名与组别；编号不可修改。清空组别会移除该队员当前组别。"
        actions={
          <Button disabled={savingEdit} onClick={() => void onEditSubmit()}>
            {savingEdit ? '正在保存…' : '保存修改'}
          </Button>
        }
      >
        <div className="grid gap-4">
          <Field
            id="edit-athlete-name"
            label="姓名 *"
            required
            value={editDraft.name}
            onChange={(inputEvent) =>
              setEditDraft((current) => ({ ...current, name: inputEvent.target.value }))
            }
            error={editErrors.name}
          />
          <Field
            id="edit-athlete-group"
            label="组别"
            value={editDraft.groupName}
            onChange={(inputEvent) =>
              setEditDraft((current) => ({ ...current, groupName: inputEvent.target.value }))
            }
            error={editErrors.groupName}
            hint="留空表示不分组，不超过 64 个字符。"
          />
        </div>
      </Dialog>

      <Dialog
        open={resetTarget !== null}
        onOpenChange={(open) => {
          if (!savingReset && !open) setResetTarget(null);
        }}
        title={resetTarget ? `重置「${resetTarget.name}」的登录口令` : '重置登录口令'}
        description="重置后旧口令立即失效，已签发到旧手机的队员登录会话也将失效，需要使用新口令重新登录。"
        initialFocusCancel
        actions={
          <Button variant="danger" disabled={savingReset} onClick={() => void onResetSubmit()}>
            <KeyRound size={16} aria-hidden="true" />
            {savingReset ? '正在重置…' : '确认重置口令'}
          </Button>
        }
      >
        <Field
          id="reset-athlete-pin"
          label="新口令（4–32 个字符） *"
          required
          type="password"
          autoComplete="new-password"
          value={resetPin}
          onChange={(inputEvent) => setResetPin(inputEvent.target.value)}
          error={resetError}
        />
      </Dialog>

      <Dialog
        open={deactivateTarget !== null}
        onOpenChange={(open) => {
          if (!rowBusyId && !open) setDeactivateTarget(null);
        }}
        title={deactivateTarget ? `确认停用队员「${deactivateTarget.name}」？` : '确认停用队员？'}
        description="停用后该队员无法登录 App 队员模式，已签发的登录会话立即失效；历史成绩、训练记录与原片保留，可随时重新启用。"
        initialFocusCancel
        actions={
          <Button
            variant="danger"
            disabled={rowBusyId !== null}
            onClick={() => {
              if (deactivateTarget) void onToggleActive(deactivateTarget, false);
            }}
          >
            <Ban size={16} aria-hidden="true" />
            {rowBusyId !== null ? '正在停用…' : '确认停用'}
          </Button>
        }
      >
        <p className="text-sm leading-6 text-tactical-muted">
          停用会递增会话版本（token_version），不影响既有成绩与统计口径。
        </p>
      </Dialog>
    </AdminLayout>
  );
}
