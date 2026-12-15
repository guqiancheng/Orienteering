import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, RefreshCw } from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { WEB_ROUTES, eventDetailPath } from '../routes';
import { listAdminEvents, type AdminEventSummary, type EventStatus } from './adminApi';
import { AdminLayout } from './AdminLayout';
import { useAdminFailure } from './useAdminFailure';
import { STATUS_LABELS, formatMeters, formatTimestamp, statusTone } from './view';

const FILTERS: Array<{ value: '' | EventStatus; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'DRAFT', label: STATUS_LABELS.DRAFT },
  { value: 'PUBLISHED', label: STATUS_LABELS.PUBLISHED },
  { value: 'ENDED', label: STATUS_LABELS.ENDED },
];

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

  return (
    <AdminLayout
      title="赛事列表"
      description="草稿可继续选点与出图；已发布赛事在选手报名前可撤回。"
      actions={
        <Button onClick={() => navigate(WEB_ROUTES.EVENT_NEW)}>
          <Plus size={18} aria-hidden="true" />
          新建赛事
        </Button>
      }
    >
      <Card className="grid gap-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <label className="grid gap-1 text-sm font-bold" htmlFor="event-status-filter">
            状态筛选
            <select
              id="event-status-filter"
              className="min-h-[48px] rounded-lg border border-[#71867C] bg-white px-3 text-base text-[#172E2A]"
              value={status}
              onChange={(event) => setStatus(event.target.value as '' | EventStatus)}
            >
              {FILTERS.map((filter) => (
                <option key={filter.value} value={filter.value}>
                  {filter.label}
                </option>
              ))}
            </select>
          </label>
          <Button variant="secondary" disabled={loading} onClick={() => void load(status)}>
            <RefreshCw size={18} aria-hidden="true" />
            刷新
          </Button>
        </div>

        {error ? (
          <p role="alert" className="text-sm font-bold text-[#A22D25]">
            {error}
          </p>
        ) : null}

        {loading ? (
          <p className="text-sm leading-6 text-[#465F59]">正在加载赛事…</p>
        ) : events.length === 0 ? (
          <p className="rounded-lg border border-dashed border-[#9AAA9F] p-4 text-sm leading-6 text-[#465F59]">
            当前筛选条件下没有赛事。可新建赛事，或切换状态筛选。
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#C9D4CB] text-[#465F59]">
                  <th scope="col" className="py-2 pr-4">
                    赛事名称
                  </th>
                  <th scope="col" className="py-2 pr-4">
                    状态
                  </th>
                  <th scope="col" className="py-2 pr-4">
                    打卡点
                  </th>
                  <th scope="col" className="py-2 pr-4">
                    路线总长
                  </th>
                  <th scope="col" className="py-2 pr-4">
                    累计报名 / 候赛取消 / 当前占位
                  </th>
                  <th scope="col" className="py-2 pr-4">
                    完赛 / 有效
                  </th>
                  <th scope="col" className="py-2 pr-4">
                    创建时间
                  </th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.id} className="border-b border-[#E7EEE8]">
                    <th scope="row" className="py-3 pr-4 text-base font-bold">
                      <Link className="text-[#185B48] underline" to={eventDetailPath(event.id)}>
                        {event.name}
                      </Link>
                    </th>
                    <td className="py-3 pr-4">
                      <Badge tone={statusTone(event.status)}>{STATUS_LABELS[event.status]}</Badge>
                    </td>
                    <td className="py-3 pr-4 tabular-nums">{event.control_count}</td>
                    <td className="py-3 pr-4 tabular-nums">{formatMeters(event.total_distance_m)}</td>
                    <td className="py-3 pr-4 tabular-nums">
                      {event.registered_count} / {event.registration_cancelled_count} / {event.occupied_count}
                    </td>
                    <td className="py-3 pr-4 tabular-nums">
                      {event.finished_count} / {event.valid_count}
                    </td>
                    <td className="py-3 pr-4">{formatTimestamp(event.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </AdminLayout>
  );
}
