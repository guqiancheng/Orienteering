import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Map as MapIcon, Trash2 } from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import { WEB_ROUTES, eventCoursePath, eventMapStudioPath } from '../routes';
import {
  clearImageDraftIntent,
  deleteAdminEvent,
  getAdminEvent,
  isDraftEventStatus,
  readImageDraftIntent,
  type AdminEventDetail,
} from './adminApi';
import { AdminLayout } from './AdminLayout';
import { ArtifactPanel } from './ArtifactPanel';
import { EventSettingsForm } from './EventSettingsForm';
import { ImageMaterialsPanel } from './ImageMaterialsPanel';
import { useAdminFailure } from './useAdminFailure';
import { STATUS_LABELS, formatMeters, formatTimestamp, statusTone } from './view';

const KIND_LABELS = { START: '起点', CONTROL: '打卡点', FINISH: '终点' } as const;

export function EventDetailActions({
  event,
  initialRenderMode,
}: {
  event: AdminEventDetail;
  initialRenderMode: 'BASE_MAP' | 'FINISHED_MAP';
}) {
  const navigate = useNavigate();
  if (!isDraftEventStatus(event.status)) return null;
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => navigate(eventMapStudioPath(event.id, initialRenderMode))}
      >
        Web 制图工作台
      </Button>
      <Button onClick={() => navigate(eventCoursePath(event.id))}>
        <MapIcon size={18} aria-hidden="true" />
        编辑路线
      </Button>
    </>
  );
}

export function EventDetailPage() {
  const { eventId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const reportFailure = useAdminFailure();
  const [event, setEvent] = useState<AdminEventDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const numericId = Number(eventId);

  const load = useCallback(
    async (silent = false) => {
      if (!Number.isInteger(numericId) || numericId <= 0) {
        setEvent(null);
        setError('赛事编号无效。');
        setLoading(false);
        return;
      }
      if (!silent) setLoading(true);
      setError('');
      try {
        setEvent(await getAdminEvent(numericId));
      } catch (err) {
        setEvent(null);
        setError(reportFailure(err));
      } finally {
        setLoading(false);
      }
    },
    [numericId, reportFailure],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const reload = useCallback(() => load(true), [load]);

  const removeEvent = async () => {
    setDeleting(true);
    setError('');
    try {
      await deleteAdminEvent(numericId);
      clearImageDraftIntent(numericId);
      navigate(WEB_ROUTES.EVENTS, { replace: true });
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  const isDraft = isDraftEventStatus(event?.status);
  const checkpoints = event?.checkpoints ?? [];
  const urlRenderMode = searchParams.get('render_mode');
  const draftIntent = event ? readImageDraftIntent(event.id) : null;
  const initialRenderMode =
    event?.image_meta?.render_mode ??
    (urlRenderMode === 'FINISHED_MAP' || urlRenderMode === 'BASE_MAP'
      ? urlRenderMode
      : (draftIntent?.render_mode ?? 'BASE_MAP'));

  return (
    <AdminLayout
      title={event ? event.name : '赛事详情'}
      description="查看赛事信息、编辑路线、生成产物并发布。"
      actions={
        event ? <EventDetailActions event={event} initialRenderMode={initialRenderMode} /> : null
      }
    >
      {loading ? <p className="text-sm leading-6 text-[#465F59]">正在加载赛事…</p> : null}
      {error ? (
        <p role="alert" className="text-sm font-bold text-[#A22D25]">
          {error}
        </p>
      ) : null}

      {event ? (
        <div className="grid gap-6">
          <Card className="grid gap-4" aria-labelledby="event-summary-title">
            <div className="flex flex-wrap items-center gap-3">
              <h2 id="event-summary-title" className="text-xl font-bold">
                赛事信息
              </h2>
              <Badge tone={statusTone(event.status)}>{STATUS_LABELS[event.status]}</Badge>
            </div>
            <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-[#465F59]">赛事编号</dt>
                <dd className="tabular-nums">{event.id}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">赛事码</dt>
                <dd className="tracking-[0.2em]">{event.join_code ?? '发布后生成'}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">地图模式</dt>
                <dd>{event.map_mode === 'IMAGE' ? '图片制图' : '在线高德'}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">GPS 容许误差半径</dt>
                <dd className="tabular-nums">{event.gps_radius_m} m</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">参赛容量 / 当前占位</dt>
                <dd className="tabular-nums">
                  {event.max_runners} / {event.occupied_count}
                </dd>
              </div>
              <div>
                <dt className="text-[#465F59]">累计报名 / 候赛取消</dt>
                <dd className="tabular-nums">
                  {event.registered_count} / {event.registration_cancelled_count}
                </dd>
              </div>
              <div>
                <dt className="text-[#465F59]">打卡点数</dt>
                <dd className="tabular-nums">
                  {checkpoints.filter((checkpoint) => checkpoint.kind === 'CONTROL').length}
                </dd>
              </div>
              <div>
                <dt className="text-[#465F59]">路线总长</dt>
                <dd className="tabular-nums">{formatMeters(event.total_distance_m)}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">创建时间</dt>
                <dd>{formatTimestamp(event.created_at)}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">发布时间</dt>
                <dd>{formatTimestamp(event.published_at)}</dd>
              </div>
            </dl>
          </Card>

          {isDraft ? (
            <EventSettingsForm event={event} onSaved={reload} />
          ) : (
            <p className="rounded-lg bg-[#E7EEE8] px-4 py-3 text-sm leading-6">
              赛事已发布或已结束，设置与路线已锁定。
            </p>
          )}

          {isDraft || event.map_mode === 'IMAGE' ? (
            <ImageMaterialsPanel
              event={event}
              isDraft={isDraft}
              initialRenderMode={initialRenderMode}
              onChanged={reload}
            />
          ) : null}

          <Card className="grid gap-4" aria-labelledby="event-course-title">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="event-course-title" className="text-xl font-bold">
                路线与点位
              </h2>
              {isDraft ? (
                <Button variant="secondary" onClick={() => navigate(eventCoursePath(event.id))}>
                  <MapIcon size={18} aria-hidden="true" />
                  前往路线编辑器
                </Button>
              ) : null}
            </div>
            {checkpoints.length === 0 ? (
              <p className="rounded-lg border border-dashed border-[#9AAA9F] p-4 text-sm leading-6 text-[#465F59]">
                还没有点位。草稿赛事可在路线编辑器中按顺序放置起点、打卡点与终点。
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#C9D4CB] text-[#465F59]">
                      <th scope="col" className="py-2 pr-4">
                        序号
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        类型
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        符号
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        经度（GCJ-02）
                      </th>
                      <th scope="col" className="py-2 pr-4">
                        纬度（GCJ-02）
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {checkpoints.map((checkpoint) => (
                      <tr key={checkpoint.id} className="border-b border-[#E7EEE8]">
                        <td className="py-2 pr-4 tabular-nums">{checkpoint.seq}</td>
                        <td className="py-2 pr-4">{KIND_LABELS[checkpoint.kind]}</td>
                        <td className="py-2 pr-4 font-bold tracking-widest">
                          {checkpoint.code ?? '—'}
                        </td>
                        <td className="py-2 pr-4 tabular-nums">
                          {checkpoint.lng_gcj02.toFixed(6)}
                        </td>
                        <td className="py-2 pr-4 tabular-nums">
                          {checkpoint.lat_gcj02.toFixed(6)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <ArtifactPanel event={event} onChanged={reload} />

          {isDraft ? (
            <Card className="grid gap-3" aria-labelledby="event-danger-title">
              <h2 id="event-danger-title" className="text-xl font-bold">
                删除赛事
              </h2>
              <p className="text-sm leading-6 text-[#465F59]">
                仅草稿赛事可删除。删除后赛事、点位与已登记的产物一并移除，且无法恢复。
              </p>
              <div>
                <Button variant="danger" disabled={deleting} onClick={() => setConfirmDelete(true)}>
                  <Trash2 size={18} aria-hidden="true" />
                  删除草稿赛事
                </Button>
              </div>
            </Card>
          ) : null}

          <Dialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title="确认删除草稿赛事？"
            description="赛事、点位与已登记产物将被删除，且无法恢复。"
            actions={
              <Button variant="danger" disabled={deleting} onClick={() => void removeEvent()}>
                {deleting ? '正在删除…' : '确认删除'}
              </Button>
            }
          />
        </div>
      ) : null}
    </AdminLayout>
  );
}
