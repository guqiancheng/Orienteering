import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Plus, RefreshCw } from 'lucide-react';
import { Button } from '../../shared/ui';
import { MetricTile, MotionGrid, MotionGridItem, SpotlightCard, StatusPulse, TacticalSelect } from '../ui';
import { WEB_ROUTES, eventDetailPath } from '../paths';
import { listAdminEvents, type AdminEventSummary, type EventStatus } from './adminApi';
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

export function EventListPage() {
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [status, setStatus] = useState<'' | EventStatus>('');
  const [events, setEvents] = useState<AdminEventSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(
    async (filter: '' | EventStatus) => {
      setLoading(true);
      setError('');
      try {
        setEvents(await listAdminEvents(filter || null));
      } catch (err) {
        setEvents([]);
        setError(reportFailure(err));
      } finally {
        setLoading(false);
      }
    },
    [reportFailure],
  );

  useEffect(() => {
    void load(status);
  }, [load, status]);

  const publishedCount = events.filter((event) => event.status === 'PUBLISHED').length;
  const draftCount = events.filter((event) => event.status === 'DRAFT').length;
  const totalRegistered = events.reduce((sum, event) => sum + event.registered_count, 0);
  const totalValid = events.reduce((sum, event) => sum + event.valid_count, 0);

  return (
    <AdminLayout
      title="赛事列表"
      description="草稿可继续选点与出图；已发布赛事在选手报名前可撤回。"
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
        <MotionGrid aria-label="赛事态势" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MotionGridItem>
            <button
              type="button"
              aria-pressed={status === ''}
              onClick={() => setStatus('')}
              className="block w-full rounded-[var(--tactical-radius-card,14px)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            >
              <MetricTile
                label="赛事总数"
                value={events.length}
                unit="场"
                hint={status === '' ? '当前：全部状态' : '点击切换为全部状态'}
                tone="magenta"
                interactive
                active={status === ''}
              />
            </button>
          </MotionGridItem>
          <MotionGridItem>
            <button
              type="button"
              aria-pressed={status === 'PUBLISHED'}
              onClick={() => setStatus('PUBLISHED')}
              className="block w-full rounded-[var(--tactical-radius-card,14px)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            >
              <MetricTile
                label="已发布"
                value={publishedCount}
                unit="场"
                hint={status === 'PUBLISHED' ? '当前筛选：已发布' : '点击仅查看已发布赛事'}
                tone="green"
                interactive
                active={status === 'PUBLISHED'}
              />
            </button>
          </MotionGridItem>
          <MotionGridItem>
            <button
              type="button"
              aria-pressed={status === 'DRAFT'}
              onClick={() => setStatus('DRAFT')}
              className="block w-full rounded-[var(--tactical-radius-card,14px)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            >
              <MetricTile
                label="草稿"
                value={draftCount}
                unit="场"
                hint={status === 'DRAFT' ? '当前筛选：草稿' : '点击仅查看草稿赛事'}
                tone="amber"
                interactive
                active={status === 'DRAFT'}
              />
            </button>
          </MotionGridItem>
          <MotionGridItem><MetricTile
            label="累计报名"
            value={totalRegistered}
            unit="人"
            hint={`有效成绩 ${totalValid} 人`}
            tone="default"
          /></MotionGridItem>
        </MotionGrid>

        <SpotlightCard interactive={false} className="p-4">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="grid gap-1 text-sm font-bold text-tactical-ink">
              <label htmlFor="event-status-filter">状态筛选</label>
              <TacticalSelect
                id="event-status-filter"
                aria-label="状态筛选"
                size="lg"
                className="min-w-[180px]"
                value={status}
                options={FILTERS.map((filter) => ({ value: filter.value, label: filter.label }))}
                onChange={(next) => setStatus(next as '' | EventStatus)}
              />
            </div>
            <Button variant="secondary" disabled={loading} onClick={() => void load(status)}>
              <RefreshCw size={18} aria-hidden="true" />
              刷新
            </Button>
          </div>
        </SpotlightCard>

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
        ) : events.length === 0 ? (
          <p className="rounded-xl border border-dashed border-tactical-border tac-glass p-6 text-sm leading-6 text-tactical-muted">
            当前筛选条件下没有赛事。可新建赛事，或切换状态筛选。
          </p>
        ) : (
          <MotionGrid as="ul" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {events.map((event) => (
              <MotionGridItem as="li" key={event.id}>
                <SpotlightCard className="tac-float-card flex h-full flex-col gap-4 p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <StatusPulse
                        label={STATUS_LABELS[event.status]}
                        tone={statusPulseTone(event.status)}
                      />
                      <h2 className="mt-2 text-lg font-bold leading-6">
                        <Link
                          className="break-words text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                          to={eventDetailPath(event.id)}
                        >
                          {event.name}
                        </Link>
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
                      <dd className="font-bold tabular-nums">
                        {formatMeters(event.total_distance_m)}
                      </dd>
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

                  <div className="mt-auto flex items-center justify-between gap-3 border-t border-tactical-divider pt-3 text-xs text-tactical-muted">
                    <span>创建于 {formatTimestamp(event.created_at)}</span>
                    <Link
                      className="inline-flex items-center gap-1 font-bold text-tactical-accent transition-colors hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                      to={eventDetailPath(event.id)}
                      aria-label={`查看 ${event.name} 详情`}
                    >
                      查看详情
                      <ArrowRight size={14} aria-hidden="true" />
                    </Link>
                  </div>
                </SpotlightCard>
              </MotionGridItem>
            ))}
          </MotionGrid>
        )}
      </div>
    </AdminLayout>
  );
}
