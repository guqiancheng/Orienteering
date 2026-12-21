import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Activity, ArrowLeft, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { Badge, Button, Card, Dialog, Input } from '../../shared/ui';
import { MetricTile, MotionGrid, MotionGridItem, SpotlightCard } from '../ui';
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
import { formatTimestamp } from './view';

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

export function AthleteHistoryPage() {
  const params = useParams();
  const reportFailure = useAdminFailure();
  const [history, setHistory] = useState<AthleteHistory | null>(null);
  const [distances, setDistances] = useState<Record<number, number | null>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [kindFilter, setKindFilter] = useState<AthleteKindFilter>('ALL');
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

  const allItems = useMemo(() => history?.items ?? [], [history]);
  const summary = useMemo(() => summarizeAthleteRecords(allItems), [allItems]);
  const filteredItems = useMemo(
    () => filterAthleteRecords(allItems, kindFilter),
    [allItems, kindFilter],
  );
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
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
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
                        {filteredItems.map((record) => (
                          <AthleteRecordRow
                            key={`${record.kind}-${record.id}`}
                            athleteId={history.athlete_id}
                            record={record}
                            historyGroup={history.group_name}
                            distanceM={distances[record.event_id]}
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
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
