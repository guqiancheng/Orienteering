import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  CalendarDays,
  Copy,
  LayoutGrid,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows3,
} from 'lucide-react';
import { Badge, Button } from '../../shared/ui';
import {
  CommandPalette,
  FormatTagBadge,
  MetricTile,
  MonthGroupSection,
  MotionGrid,
  MotionGridItem,
  SpotlightCard,
  StatusPulse,
  TacticalSelect,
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
import { WEB_ROUTES, eventDetailPath } from '../paths';
import {
  cloneAdminEvent,
  listAdminEventsResponse,
  restoreAdminEvent,
  type AdminEventSummary,
  type EventStatus,
  type EventStatusCounts,
} from './adminApi';
import { AdminLayout } from './AdminLayout';
import { useAdminFailure } from './useAdminFailure';
import {
  STATUS_LABELS,
  formatMeters,
  formatTimestamp,
  statusPulseTone,
} from './view';

const FILTERS: Array<{ value: '' | EventStatus; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'DRAFT', label: STATUS_LABELS.DRAFT },
  { value: 'PUBLISHED', label: STATUS_LABELS.PUBLISHED },
  { value: 'ENDED', label: STATUS_LABELS.ENDED },
];

export type EventListView = 'cards' | 'table' | 'calendar';

const VIEW_OPTIONS: readonly { value: EventListView; label: string; icon: typeof LayoutGrid }[] = [
  { value: 'cards', label: '分组卡片', icon: LayoutGrid },
  { value: 'table', label: '紧凑表格', icon: Rows3 },
  { value: 'calendar', label: '月历', icon: CalendarDays },
];

const EVENT_BASIS_OPTIONS: readonly TimeRangeBasisOption[] = [
  { value: 'created', label: '创建时间' },
  { value: 'published', label: '发布时间' },
  { value: 'ended', label: '结束时间' },
];

const DEFAULT_EVENT_TIME_RANGE: TimeRangeSelection = {
  preset: 'ALL',
  basis: 'created',
  customStart: '',
  customEnd: '',
};

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const EMPTY_COUNTS: EventStatusCounts = {
  active_total: 0,
  published: 0,
  draft: 0,
  ended: 0,
  deleted: 0,
};

async function loadEventSearchItems() {
  const response = await listAdminEventsResponse();
  return buildEventCommandItems(response.items);
}

export function eventBasisTimestamp(
  event: Pick<AdminEventSummary, 'created_at' | 'published_at' | 'ended_at'>,
  basis: string,
): number | null {
  if (basis === 'published') return event.published_at ?? null;
  if (basis === 'ended') return event.ended_at ?? null;
  return event.created_at;
}

export function filterEventsByTimeRange(
  events: readonly AdminEventSummary[],
  selection: TimeRangeSelection,
  nowMs: number = Date.now(),
): AdminEventSummary[] {
  const range = resolveTimeRange(selection, nowMs);
  return events.filter((event) =>
    withinTimeRange(eventBasisTimestamp(event, selection.basis), range),
  );
}

export function buildEventMonthGroups(
  events: readonly AdminEventSummary[],
  basis: string,
): Array<MonthGroup<AdminEventSummary>> {
  return groupByMonth(events, (event) => eventBasisTimestamp(event, basis), {
    unscheduledLabel: '未排期草稿',
  });
}

export interface EventCalendarCell {
  day: number | null;
  events: AdminEventSummary[];
}

export interface EventCalendarMonth {
  key: string;
  label: string;
  year: number;
  month: number;
  cells: EventCalendarCell[];
}

export function buildEventCalendarMonths(
  groups: readonly MonthGroup<AdminEventSummary>[],
  basis: string,
): EventCalendarMonth[] {
  const months: EventCalendarMonth[] = [];
  for (const group of groups) {
    if (group.key === 'unscheduled') continue;
    const match = /^(\d{4})-(\d{2})$/.exec(group.key);
    if (!match) continue;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const leading = (firstWeekday + 6) % 7;
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const byDay = new Map<number, AdminEventSummary[]>();
    for (const event of group.items) {
      const timestamp = eventBasisTimestamp(event, basis);
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) continue;
      const day = new Date(timestamp + SHANGHAI_OFFSET_MS).getUTCDate();
      const bucket = byDay.get(day);
      if (bucket) bucket.push(event);
      else byDay.set(day, [event]);
    }
    const totalCells = Math.ceil((leading + daysInMonth) / 7) * 7;
    const cells: EventCalendarCell[] = Array.from({ length: totalCells }, (_, index) => {
      const day = index - leading + 1;
      if (day < 1 || day > daysInMonth) return { day: null, events: [] };
      return { day, events: byDay.get(day) ?? [] };
    });
    months.push({ key: group.key, label: group.label, year, month, cells });
  }
  return months;
}

function seededPoints(seed: number, count: number): Array<{ x: number; y: number }> {
  let state = ((seed * 9301 + 49297) % 233280 + 233280) % 233280;
  const next = () => {
    state = (state * 9301 + 49297) % 233280;
    return state / 233280;
  };
  return Array.from({ length: count }, (_, index) => {
    const angle = (index / count) * Math.PI * 2 - Math.PI / 2;
    const rx = 38 + next() * 22;
    const ry = 24 + next() * 14;
    return {
      x: 140 + Math.cos(angle) * rx + (next() - 0.5) * 8,
      y: 48 + Math.sin(angle) * ry + (next() - 0.5) * 6,
    };
  });
}

/** 迷你路线拓扑示意：仅用于列表卡片的视觉预览，不代表真实地图几何。 */
function MiniRouteTopology({
  eventId,
  controlCount,
}: {
  eventId: number;
  controlCount: number;
}) {
  const controlsShown = Math.min(Math.max(controlCount, 0), 7);
  const points = seededPoints(eventId, controlsShown + 2);
  const start = points[0];
  const finish = points[points.length - 1];
  const controls = points.slice(1, -1);
  const line = points.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ');
  return (
    <svg
      viewBox="0 0 280 96"
      role="img"
      aria-label={`路线拓扑示意（非真实地图，${controlCount} 个打卡点）`}
      className="h-40 w-full rounded-lg border border-tactical-border tac-glass-nested"
    >
      <defs>
        <pattern id={`route-grid-${eventId}`} width="16" height="16" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.8" fill="var(--tactical-grid-dot)" />
        </pattern>
      </defs>
      <rect width="280" height="96" fill={`url(#route-grid-${eventId})`} />
      <polyline
        points={line}
        fill="none"
        stroke="var(--tactical-accent-iof)"
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <polygon
        points={`${start.x.toFixed(1)},${(start.y - 5).toFixed(1)} ${(start.x - 4.5).toFixed(1)},${(start.y + 3.5).toFixed(1)} ${(start.x + 4.5).toFixed(1)},${(start.y + 3.5).toFixed(1)}`}
        fill="none"
        stroke="var(--tactical-accent-iof)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      {controls.map((point, index) => (
        <g key={index}>
          <circle
            cx={point.x.toFixed(1)}
            cy={point.y.toFixed(1)}
            r="5"
            fill="var(--tactical-surface)"
            stroke="var(--tactical-accent-iof)"
            strokeWidth="2"
          />
          <text
            x={(point.x + 7).toFixed(1)}
            y={(point.y - 5).toFixed(1)}
            fontSize="8"
            fontWeight="700"
            fill="var(--tactical-ink-muted)"
          >
            {index + 1}
          </text>
        </g>
      ))}
      <circle
        cx={finish.x.toFixed(1)}
        cy={finish.y.toFixed(1)}
        r="5"
        fill="none"
        stroke="var(--tactical-accent-iof)"
        strokeWidth="2"
      />
      <circle
        cx={finish.x.toFixed(1)}
        cy={finish.y.toFixed(1)}
        r="2.4"
        fill="none"
        stroke="var(--tactical-accent-iof)"
        strokeWidth="2"
      />
    </svg>
  );
}

const ACTION_BUTTON_CLASS = 'min-h-8 px-2 py-1 text-xs';

export function EventListPage() {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [status, setStatus] = useState<'' | EventStatus>('');
  const [deletedOnly, setDeletedOnly] = useState(false);
  const [view, setView] = useState<EventListView>('cards');
  const [timeRange, setTimeRange] = useState<TimeRangeSelection>(DEFAULT_EVENT_TIME_RANGE);
  const [events, setEvents] = useState<AdminEventSummary[]>([]);
  const [counts, setCounts] = useState<EventStatusCounts>(EMPTY_COUNTS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cloningId, setCloningId] = useState<number | null>(null);
  const [restoringId, setRestoringId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await listAdminEventsResponse({
        status: deletedOnly ? null : status || null,
        deletedOnly,
      });
      setEvents(response.items);
      setCounts(
        response.counts ?? {
          active_total: deletedOnly ? 0 : response.items.length,
          published: response.items.filter((item) => item.status === 'PUBLISHED').length,
          draft: response.items.filter((item) => item.status === 'DRAFT').length,
          ended: response.items.filter((item) => item.status === 'ENDED').length,
          deleted: deletedOnly ? response.items.length : 0,
        },
      );
    } catch (err) {
      setEvents([]);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [deletedOnly, status, reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredEvents = useMemo(
    () => filterEventsByTimeRange(events, timeRange),
    [events, timeRange],
  );
  const monthGroups = useMemo(
    () => buildEventMonthGroups(filteredEvents, timeRange.basis),
    [filteredEvents, timeRange.basis],
  );
  const calendarMonths = useMemo(
    () => buildEventCalendarMonths(monthGroups, timeRange.basis),
    [monthGroups, timeRange.basis],
  );
  const unscheduledGroup = monthGroups.find((group) => group.key === 'unscheduled');
  const basisLabel =
    EVENT_BASIS_OPTIONS.find((option) => option.value === timeRange.basis)?.label ?? '创建时间';

  const selectStatus = (next: '' | EventStatus) => {
    setDeletedOnly(false);
    setStatus(next);
    setNotice('');
  };

  const selectDeleted = () => {
    setStatus('');
    setDeletedOnly(true);
    setNotice('');
  };

  const handleClone = useCallback(
    async (event: AdminEventSummary) => {
      if (cloningId !== null) return;
      setCloningId(event.id);
      setError('');
      setNotice('');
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

  const handleRestore = useCallback(
    async (event: AdminEventSummary) => {
      if (restoringId !== null) return;
      setRestoringId(event.id);
      setError('');
      setNotice('');
      try {
        await restoreAdminEvent(event.id);
        setNotice(`已恢复草稿「${event.name}」，可在「全部状态」或「草稿」中查看。`);
        await load();
      } catch (err) {
        setError(reportFailure(err));
      } finally {
        setRestoringId(null);
      }
    },
    [load, reportFailure, restoringId],
  );

  const renderEventActions = (event: AdminEventSummary, isDeleted: boolean) => {
    if (isDeleted) {
      return (
        <Button
          variant="secondary"
          className={ACTION_BUTTON_CLASS}
          disabled={restoringId !== null}
          onClick={() => void handleRestore(event)}
        >
          <RotateCcw size={14} aria-hidden="true" />
          {restoringId === event.id ? '正在恢复…' : '恢复草稿'}
        </Button>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          className={ACTION_BUTTON_CLASS}
          disabled={cloningId !== null}
          onClick={() => void handleClone(event)}
        >
          <Copy size={14} aria-hidden="true" />
          {cloningId === event.id ? '正在克隆…' : '克隆为草稿'}
        </Button>
        <Link
          className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-tactical-border px-2 py-1 text-xs font-bold text-tactical-accent transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
          to={eventDetailPath(event.id)}
          aria-label={`查看 ${event.name} 详情`}
        >
          查看详情
          <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>
    );
  };

  const renderEventCard = (event: AdminEventSummary) => {
    const isDeleted = event.deleted_at != null;
    return (
      <SpotlightCard
        key={event.id}
        className={cn('tac-float-card flex h-full flex-col gap-4 p-5', isDeleted && 'opacity-90')}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {isDeleted ? (
                <Badge tone="danger">已删除草稿</Badge>
              ) : (
                <StatusPulse
                  label={STATUS_LABELS[event.status]}
                  tone={statusPulseTone(event.status)}
                />
              )}
              <FormatTagBadge tag={event.format_tag} />
              {event.cloned_from_event_id != null ? (
                <Badge tone="neutral">克隆自 #{event.cloned_from_event_id}</Badge>
              ) : null}
            </div>
            <h2 className="mt-2 text-lg font-bold leading-6">
              {isDeleted ? (
                <span className="break-words text-tactical-ink">{event.name}</span>
              ) : (
                <Link
                  className="break-words text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                  to={eventDetailPath(event.id)}
                >
                  {event.name}
                </Link>
              )}
            </h2>
          </div>
          <span className="shrink-0 rounded-md border border-tactical-border tac-control-surface px-2 py-1 font-mono text-xs tabular-nums text-tactical-muted">
            #{event.id}
          </span>
        </div>

        <MiniRouteTopology eventId={event.id} controlCount={event.control_count} />

        <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
          <div>
            <dt className="text-tactical-muted">打卡点</dt>
            <dd className="font-bold tabular-nums">{event.control_count}</dd>
          </div>
          <div>
            <dt className="text-tactical-muted">路线总长</dt>
            <dd className="font-bold tabular-nums">{formatMeters(event.total_distance_m)}</dd>
          </div>
          <div>
            <dt className="text-tactical-muted">累计报名 / 取消 / 占位</dt>
            <dd className="font-bold tabular-nums">
              {event.registered_count} / {event.registration_cancelled_count} /{' '}
              {event.occupied_count}
            </dd>
          </div>
          <div>
            <dt className="text-tactical-muted">完赛 / 有效</dt>
            <dd className="font-bold tabular-nums">
              {event.finished_count} / {event.valid_count}
            </dd>
          </div>
        </dl>

        <div className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-tactical-divider pt-3 text-xs text-tactical-muted">
          <span>
            {isDeleted
              ? `已删除于 ${formatTimestamp(event.deleted_at)}`
              : `创建于 ${formatTimestamp(event.created_at)}`}
          </span>
          {renderEventActions(event, isDeleted)}
        </div>
      </SpotlightCard>
    );
  };

  const renderEventTable = (items: readonly AdminEventSummary[]) => (
    <div className="w-full min-w-0 overflow-x-auto rounded-xl border border-tactical-divider tac-glass-nested">
      <table className="w-full min-w-[880px] border-collapse text-left text-sm">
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
              报名 / 完赛 / 有效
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
          {items.map((event) => {
            const isDeleted = event.deleted_at != null;
            return (
              <tr
                key={event.id}
                data-event-id={event.id}
                className="border-b border-tactical-divider last:border-b-0"
              >
                <th scope="row" className="px-3 py-3 pr-4 text-left align-top text-sm font-bold">
                  {isDeleted ? (
                    event.name
                  ) : (
                    <Link
                      className="text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                      to={eventDetailPath(event.id)}
                    >
                      {event.name}
                    </Link>
                  )}
                  <span className="ml-2 font-mono text-xs font-normal text-tactical-muted">
                    #{event.id}
                  </span>
                </th>
                <td className="px-3 py-3 pr-4 align-top">
                  {isDeleted ? (
                    <Badge tone="danger">已删除草稿</Badge>
                  ) : (
                    <Badge tone="neutral">{STATUS_LABELS[event.status]}</Badge>
                  )}
                </td>
                <td className="px-3 py-3 pr-4 align-top">
                  <FormatTagBadge tag={event.format_tag} />
                </td>
                <td className="px-3 py-3 pr-4 align-top tabular-nums">{event.control_count}</td>
                <td className="px-3 py-3 pr-4 align-top tabular-nums">
                  {formatMeters(event.total_distance_m)}
                </td>
                <td className="px-3 py-3 pr-4 align-top tabular-nums">
                  {event.registered_count} / {event.finished_count} / {event.valid_count}
                </td>
                <td className="px-3 py-3 pr-4 align-top tabular-nums">
                  {isDeleted
                    ? formatTimestamp(event.deleted_at)
                    : formatTimestamp(eventBasisTimestamp(event, timeRange.basis))}
                </td>
                <td className="px-3 py-3 pr-4 align-top">
                  {renderEventActions(event, isDeleted)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  const renderCalendar = () => (
    <div className="grid gap-6">
      {calendarMonths.map((month) => (
        <section
          key={month.key}
          data-calendar-month={month.key}
          aria-label={`${month.label}月历`}
          className="grid gap-3"
        >
          <header className="flex items-center gap-3">
            <h3 className="shrink-0 text-sm font-bold tracking-wide text-tactical-ink">
              {month.label}
            </h3>
            <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-tactical-divider" />
          </header>
          <div className="overflow-x-auto">
            <div className="grid min-w-[760px] grid-cols-7 gap-1.5">
              {WEEKDAY_LABELS.map((label) => (
                <div
                  key={label}
                  className="px-1 text-center text-xs font-bold text-tactical-muted"
                >
                  {label}
                </div>
              ))}
              {month.cells.map((cell, index) => (
                <div
                  key={index}
                  className={cn(
                    'min-h-[92px] rounded-lg border p-1.5',
                    cell.day === null
                      ? 'border-transparent'
                      : 'border-tactical-border tac-glass-nested',
                  )}
                >
                  {cell.day !== null ? (
                    <>
                      <span className="text-xs font-bold tabular-nums text-tactical-muted">
                        {cell.day}
                      </span>
                      <div className="mt-1 grid gap-1">
                        {cell.events.map((event) => {
                          const isDeleted = event.deleted_at != null;
                          const label = `${event.name}（${STATUS_LABELS[event.status]}）`;
                          const chipClass = cn(
                            'block truncate rounded-md border px-1.5 py-0.5 text-[11px] font-bold',
                            isDeleted
                              ? 'border-tactical-danger text-tactical-danger'
                              : event.status === 'PUBLISHED'
                                ? 'border-tactical-accent tac-control-surface text-tactical-accent'
                                : 'border-tactical-border tac-control-surface text-tactical-ink',
                          );
                          return isDeleted ? (
                            <span key={event.id} title={label} className={chipClass}>
                              {event.name}
                            </span>
                          ) : (
                            <Link
                              key={event.id}
                              to={eventDetailPath(event.id)}
                              title={label}
                              className={cn(
                                chipClass,
                                'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus',
                              )}
                            >
                              {event.name}
                            </Link>
                          );
                        })}
                      </div>
                    </>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        </section>
      ))}
      {unscheduledGroup ? (
        <MonthGroupSection
          groups={[unscheduledGroup]}
          countUnit="场"
          renderItem={renderEventCard}
          listClassName="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
        />
      ) : null}
    </div>
  );

  const showDeletedPanel = deletedOnly;
  const activeStatusFilter = deletedOnly ? '' : status;

  return (
    <>
      <AdminLayout
        title="赛事列表"
        description="草稿可继续选点与出图；已发布赛事在选手报名前可撤回；已删除草稿可在此恢复。"
        backgroundVariant="terrain3d"
        actions={
          <Button
            className="min-h-11 px-3 py-1.5 text-sm"
            onClick={() => navigate(WEB_ROUTES.EVENT_NEW)}
          >
            <Plus size={16} aria-hidden="true" />
            新建赛事
          </Button>
        }
      >
        <div className="grid gap-6">
          <MotionGrid aria-label="赛事态势" className="grid grid-cols-2 gap-2.5 sm:gap-4 xl:grid-cols-4">
            <MotionGridItem>
              <button
                type="button"
                aria-pressed={!showDeletedPanel && status === ''}
                onClick={() => selectStatus('')}
                className="block w-full rounded-[var(--tactical-radius-card,14px)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              >
                <MetricTile
                  label="赛事总数"
                  value={counts.active_total}
                  unit="场"
                  hint={
                    !showDeletedPanel && status === ''
                      ? '当前：全部状态（不含已删除）'
                      : '点击查看全部未删除赛事'
                  }
                  tone="magenta"
                  interactive
                  active={!showDeletedPanel && status === ''}
                />
              </button>
            </MotionGridItem>
            <MotionGridItem>
              <button
                type="button"
                aria-pressed={!showDeletedPanel && status === 'PUBLISHED'}
                onClick={() => selectStatus('PUBLISHED')}
                className="block w-full rounded-[var(--tactical-radius-card,14px)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              >
                <MetricTile
                  label="已发布"
                  value={counts.published}
                  unit="场"
                  hint={
                    !showDeletedPanel && status === 'PUBLISHED'
                      ? '当前筛选：已发布'
                      : '点击仅查看已发布赛事'
                  }
                  tone="green"
                  interactive
                  active={!showDeletedPanel && status === 'PUBLISHED'}
                />
              </button>
            </MotionGridItem>
            <MotionGridItem>
              <button
                type="button"
                aria-pressed={!showDeletedPanel && status === 'DRAFT'}
                onClick={() => selectStatus('DRAFT')}
                className="block w-full rounded-[var(--tactical-radius-card,14px)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              >
                <MetricTile
                  label="草稿"
                  value={counts.draft}
                  unit="场"
                  hint={
                    !showDeletedPanel && status === 'DRAFT'
                      ? '当前筛选：草稿'
                      : '点击仅查看草稿赛事'
                  }
                  tone="amber"
                  interactive
                  active={!showDeletedPanel && status === 'DRAFT'}
                />
              </button>
            </MotionGridItem>
            <MotionGridItem>
              <button
                type="button"
                aria-pressed={showDeletedPanel}
                onClick={selectDeleted}
                className="block w-full rounded-[var(--tactical-radius-card,14px)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              >
                <MetricTile
                  label="已删除"
                  value={counts.deleted}
                  unit="场"
                  hint={showDeletedPanel ? '当前：已删除草稿面板' : '点击查看已删除草稿并恢复'}
                  tone="danger"
                  interactive
                  active={showDeletedPanel}
                />
              </button>
            </MotionGridItem>
          </MotionGrid>

          <SpotlightCard interactive={false} className="p-4">
            <div className="grid min-w-0 gap-4">
            <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
              <div className="grid gap-1 text-sm font-bold text-tactical-ink">
                <label htmlFor="event-status-filter">状态筛选</label>
                <TacticalSelect
                  id="event-status-filter"
                  aria-label="状态筛选"
                  size="lg"
                  className="min-w-[180px]"
                  disabled={showDeletedPanel}
                  value={activeStatusFilter}
                  options={FILTERS.map((filter) => ({ value: filter.value, label: filter.label }))}
                  onChange={(next) => selectStatus(next as '' | EventStatus)}
                />
                {showDeletedPanel ? (
                  <button
                    type="button"
                    onClick={() => selectStatus('')}
                    className="w-fit text-xs font-bold text-tactical-accent underline decoration-tactical-border underline-offset-4 hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                  >
                    已删除草稿面板 · 点击返回全部赛事
                  </button>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div
                  role="group"
                  aria-label="赛事视图切换"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {VIEW_OPTIONS.map((option) => {
                    const active = view === option.value;
                    const Icon = option.icon;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setView(option.value)}
                        className={cn(
                          'inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus',
                          active
                            ? 'border-tactical-accent tac-control-surface text-tactical-accent'
                            : 'border-tactical-border tac-glass-nested text-tactical-muted hover:text-tactical-ink',
                        )}
                      >
                        <Icon size={14} aria-hidden="true" />
                        {option.label}
                      </button>
                    );
                  })}
                </div>
                <Button variant="secondary" disabled={loading} onClick={() => void load()}>
                  <RefreshCw size={18} aria-hidden="true" />
                  刷新
                </Button>
              </div>
            </div>
            <TimeRangeFilter
              value={timeRange}
              onChange={setTimeRange}
              basisOptions={EVENT_BASIS_OPTIONS}
              hits={filteredEvents.length}
              total={events.length}
              unit="场"
            />
            </div>
          </SpotlightCard>

          {notice ? (
            <p
              role="status"
              className="rounded-xl border border-tactical-border-strong tac-control-surface px-4 py-3 text-sm font-bold text-tactical-accent"
            >
              {notice}
            </p>
          ) : null}

          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-tactical-danger tac-control-surface px-4 py-3 text-sm font-bold text-tactical-danger"
            >
              {error}
            </p>
          ) : null}

          {loading ? (
            <div className="rounded-xl border border-tactical-border tac-glass p-5">
              <StatusPulse label="正在加载赛事…" tone="idle" />
            </div>
          ) : filteredEvents.length === 0 ? (
            <p className="rounded-xl border border-dashed border-tactical-border tac-glass p-6 text-sm leading-6 text-tactical-muted">
              {showDeletedPanel
                ? '当前没有已删除草稿。删除草稿赛事后会出现在此面板，可随时恢复。'
                : '当前筛选条件下没有赛事。可新建赛事，或切换状态与时间筛选。'}
            </p>
          ) : view === 'cards' ? (
            <MonthGroupSection
              groups={monthGroups}
              countUnit="场"
              renderItem={renderEventCard}
              listClassName="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
            />
          ) : view === 'table' ? (
            <MonthGroupSection
              groups={monthGroups}
              countUnit="场"
              renderItem={() => null}
              renderGroupBody={(items) => renderEventTable(items)}
            />
          ) : (
            renderCalendar()
          )}
        </div>
      </AdminLayout>
      <CommandPalette
        onNavigate={(path) => navigate(path)}
        loadSearchItems={loadEventSearchItems}
      />
    </>
  );
}
