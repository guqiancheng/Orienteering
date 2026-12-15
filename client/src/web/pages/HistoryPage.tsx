import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, History, RefreshCw, ShieldAlert, Trophy } from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { formatLeaderboardName } from '../../shared/time';
import { WEB_ROUTES } from '../routes';
import { AdminLayout } from './AdminLayout';
import { useAdminFailure } from './useAdminFailure';
import { STATUS_LABELS, formatMeters, formatTimestamp, statusTone } from './view';

type AdminEventSummary = components['schemas']['AdminEventSummary'];
type EventHistory = components['schemas']['EventHistoryResponse'];
type LeaderboardEntry = components['schemas']['LeaderboardEntry'];

function historyDetailPath(eventId: number): string {
  return WEB_ROUTES.HISTORY_DETAIL.replace(':eventId', String(eventId));
}

function formatEntryDuration(entry: LeaderboardEntry): string {
  const ms = entry.effective_duration_ms;
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalTenths = Math.round(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const body = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
  return hours > 0 ? `${hours}:${body}` : body;
}

/**
 * 网页历史仅提供只读赛事列表与最终排行榜摘要，不展示照片、逐点定位或仲裁操作；
 * 现场仲裁在 App 管理员端完成。
 */
export function HistoryPage() {
  const reportFailure = useAdminFailure();
  const [events, setEvents] = useState<AdminEventSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await apiClient.request('get', '/api/v1/admin/events', {
        query: { status: 'ENDED' },
      });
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

  return (
    <AdminLayout
      title="历史赛事"
      description="仅展示已结束赛事与最终排行榜摘要，供赛后只读参考。"
      actions={
        <Button variant="secondary" disabled={loading} onClick={() => void load()}>
          <RefreshCw size={18} aria-hidden="true" />
          刷新
        </Button>
      }
    >
      <Card className="grid gap-4">
        <div className="flex items-start gap-2 rounded-lg bg-[#F4F6EF] p-3 text-sm leading-6 text-[#465F59]">
          <History size={18} className="mt-0.5 shrink-0 text-[#185B48]" aria-hidden="true" />
          <p>
            网页历史为只读聚合视图：不提供照片、逐点定位与仲裁入口；赛后照片与定位由管理员按清理时限删除。
          </p>
        </div>

        {error ? (
          <p role="alert" className="text-sm font-bold text-[#A22D25]">
            {error}
          </p>
        ) : null}

        {loading ? (
          <p className="text-sm leading-6 text-[#465F59]">正在加载历史赛事…</p>
        ) : events.length === 0 ? (
          <p className="rounded-lg border border-dashed border-[#9AAA9F] p-4 text-sm leading-6 text-[#465F59]">
            暂无已结束赛事。赛事关赛后会自动出现在此列表。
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
                    结束时间
                  </th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.id} className="border-b border-[#E7EEE8]">
                    <th scope="row" className="py-3 pr-4 text-base font-bold">
                      <Link className="text-[#185B48] underline" to={historyDetailPath(event.id)}>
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
                    <td className="py-3 pr-4">{formatTimestamp(event.ended_at)}</td>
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

export function HistoryDetailPage() {
  const params = useParams();
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [history, setHistory] = useState<EventHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const eventId = params.eventId && /^\d+$/.test(params.eventId) ? Number(params.eventId) : null;

  const load = useCallback(async () => {
    if (eventId === null) {
      setError('赛事 ID 无效。');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const response = await apiClient.request('get', '/api/v1/admin/events/{id}/history', {
        pathParams: { id: eventId },
      });
      setHistory(response);
    } catch (err) {
      setHistory(null);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [eventId, reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  const entries: LeaderboardEntry[] = history?.leaderboard ?? [];

  return (
    <AdminLayout
      title={history ? history.name : '历史赛事榜单'}
      description="只读最终排行榜摘要；核时驳回、无效、弃权与未完赛记录不进入榜单。"
      actions={
        <Button variant="secondary" disabled={loading} onClick={() => void load()}>
          <RefreshCw size={18} aria-hidden="true" />
          刷新
        </Button>
      }
    >
      <div className="grid gap-4">
        <Button
          variant="secondary"
          className="w-fit"
          onClick={() => navigate(WEB_ROUTES.HISTORY)}
        >
          <ArrowLeft size={18} aria-hidden="true" />
          返回历史列表
        </Button>

        {error ? (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-[#E3B4AC] bg-[#FBE5E0] p-3 text-sm font-bold text-[#8B251E]"
          >
            <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        ) : null}

        {loading ? (
          <Card>
            <p className="text-sm leading-6 text-[#465F59]">正在加载榜单摘要…</p>
          </Card>
        ) : history ? (
          <>
            <Card className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Trophy size={20} className="text-[#185B48]" aria-hidden="true" />
                  <h2 className="text-lg font-bold">赛事摘要</h2>
                </div>
                <Badge tone={statusTone(history.status)}>{STATUS_LABELS[history.status]}</Badge>
              </div>
              <dl className="grid grid-cols-2 gap-3 rounded-lg bg-[#F4F6EF] p-3 text-sm sm:grid-cols-4">
                <div>
                  <dt className="text-[#465F59]">打卡点</dt>
                  <dd className="mt-0.5 text-lg font-bold tabular-nums">{history.control_count}</dd>
                </div>
                <div>
                  <dt className="text-[#465F59]">路线总长</dt>
                  <dd className="mt-0.5 text-lg font-bold tabular-nums">
                    {formatMeters(history.total_distance_m)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#465F59]">累计报名</dt>
                  <dd className="mt-0.5 text-lg font-bold tabular-nums">
                    {history.registered_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#465F59]">候赛取消</dt>
                  <dd className="mt-0.5 text-lg font-bold tabular-nums">
                    {history.registration_cancelled_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#465F59]">当前占位</dt>
                  <dd className="mt-0.5 text-lg font-bold tabular-nums">
                    {history.occupied_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#465F59]">完赛 / 有效</dt>
                  <dd className="mt-0.5 text-lg font-bold tabular-nums">
                    {history.finished_count} / {history.valid_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#465F59]">发布时间</dt>
                  <dd className="mt-0.5 font-bold">{formatTimestamp(history.published_at)}</dd>
                </div>
                <div>
                  <dt className="text-[#465F59]">结束时间</dt>
                  <dd className="mt-0.5 font-bold">{formatTimestamp(history.ended_at)}</dd>
                </div>
              </dl>
            </Card>

            <Card>
              <h2 className="text-lg font-bold">最终排行榜</h2>
              {entries.length === 0 ? (
                <p className="mt-3 rounded-lg border border-dashed border-[#9AAA9F] p-4 text-sm leading-6 text-[#465F59]">
                  本赛事没有可计入榜单的有效成绩。
                </p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-[#C9D4CB] text-[#465F59]">
                        <th scope="col" className="py-2 pr-4">
                          名次
                        </th>
                        <th scope="col" className="py-2 pr-4">
                          选手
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
                      {entries.map((entry) => (
                        <tr key={entry.run_id} className="border-b border-[#E7EEE8]">
                          <td className="py-3 pr-4 text-base font-bold tabular-nums">
                            {entry.rank}
                          </td>
                          <th scope="row" className="py-3 pr-4 text-base font-bold">
                            {formatLeaderboardName(entry)}
                          </th>
                          <td className="py-3 pr-4 tabular-nums">{entry.bib}</td>
                          <td className="py-3 pr-4 font-bold tabular-nums">
                            {formatEntryDuration(entry)}
                          </td>
                          <td className="py-3 pr-4">
                            {entry.tied ? <Badge tone="warning">并列</Badge> : '—'}
                            {entry.clock_review_state === 'APPROVED' ? (
                              <span className="ml-2 text-xs text-[#465F59]">已核准用时</span>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </>
        ) : null}
      </div>
    </AdminLayout>
  );
}
