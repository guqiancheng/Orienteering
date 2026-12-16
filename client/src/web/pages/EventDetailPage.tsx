import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Map as MapIcon, Trash2 } from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import { SpotlightCard, StatusPulse } from '../ui';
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
import {
  STATUS_LABELS,
  formatMeters,
  formatTimestamp,
  statusPulseTone,
  statusTone,
} from './view';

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
  const controlCount = checkpoints.filter((checkpoint) => checkpoint.kind === 'CONTROL').length;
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
    >
      {loading ? <p className="text-sm leading-6 text-tactical-muted">正在加载赛事…</p> : null}
      {error ? (
        <p
          role="alert"
          className="rounded-xl border border-tactical-danger bg-tactical-surface-2 px-4 py-3 text-sm font-bold text-tactical-danger"
        >
          {error}
        </p>
      ) : null}

      {event ? (
        <div className="grid items-start gap-6 lg:grid-cols-12">
          <div className="grid gap-6 lg:col-span-8">
            <Card className="grid gap-4" aria-labelledby="event-summary-title">
              <div className="flex flex-wrap items-center gap-3">
                <h2 id="event-summary-title" className="text-xl font-bold">
                  赛事信息
                </h2>
                <Badge tone={statusTone(event.status)}>{STATUS_LABELS[event.status]}</Badge>
              </div>
              <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-tactical-muted">赛事编号</dt>
                  <dd className="tabular-nums">{event.id}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">赛事码</dt>
                  <dd className="tracking-[0.2em]">{event.join_code ?? '发布后生成'}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">地图模式</dt>
                  <dd>{event.map_mode === 'IMAGE' ? '图片制图' : '在线高德'}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">GPS 容许误差半径</dt>
                  <dd className="tabular-nums">{event.gps_radius_m} m</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">参赛容量 / 当前占位</dt>
                  <dd className="tabular-nums">
                    {event.max_runners} / {event.occupied_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">累计报名 / 候赛取消</dt>
                  <dd className="tabular-nums">
                    {event.registered_count} / {event.registration_cancelled_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">打卡点数</dt>
                  <dd className="tabular-nums">{controlCount}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">路线总长</dt>
                  <dd className="tabular-nums">{formatMeters(event.total_distance_m)}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">创建时间</dt>
                  <dd>{formatTimestamp(event.created_at)}</dd>
                </div>
                <div>
                  <dt className="text-tactical-muted">发布时间</dt>
                  <dd>{formatTimestamp(event.published_at)}</dd>
                </div>
              </dl>
            </Card>

            {isDraft ? (
              <EventSettingsForm event={event} onSaved={reload} />
            ) : (
              <p className="rounded-xl border border-tactical-border bg-tactical-surface-2 px-4 py-3 text-sm leading-6 text-tactical-muted">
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
                <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                  还没有点位。草稿赛事可在路线编辑器中按顺序放置起点、打卡点与终点。
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-sm">
                    <thead>
                      <tr className="border-b border-tactical-border text-tactical-muted">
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
                        <tr key={checkpoint.id} className="border-b border-tactical-divider">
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
                <p className="text-sm leading-6 text-tactical-muted">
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
          </div>

          <aside className="lg:col-span-4" aria-label="赛事操作舱">
            <div className="grid gap-4 lg:sticky lg:top-20">
              <SpotlightCard
                interactive={false}
                className="grid gap-4 p-5"
                aria-labelledby="event-action-pod-title"
              >
                <div className="flex items-center justify-between gap-3">
                  <h2 id="event-action-pod-title" className="text-base font-bold">
                    操作舱
                  </h2>
                  <StatusPulse
                    label={STATUS_LABELS[event.status]}
                    tone={statusPulseTone(event.status)}
                  />
                </div>
                {isDraft ? (
                  <div className="grid gap-2 [&>button]:w-full">
                    <EventDetailActions event={event} initialRenderMode={initialRenderMode} />
                  </div>
                ) : (
                  <p className="rounded-lg border border-tactical-border bg-tactical-surface-2 px-3 py-2 text-xs leading-5 text-tactical-muted">
                    当前赛事已锁定，可查看信息与产物下载；需要修改路线请先撤回发布。
                  </p>
                )}
                <dl className="grid grid-cols-2 gap-3 border-t border-tactical-divider pt-3 text-sm">
                  <div>
                    <dt className="text-tactical-muted">赛事码</dt>
                    <dd className="tracking-[0.18em] text-tactical-accent">
                      {event.join_code ?? '发布后生成'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-tactical-muted">打卡点</dt>
                    <dd className="font-bold tabular-nums">{controlCount}</dd>
                  </div>
                  <div>
                    <dt className="text-tactical-muted">路线总长</dt>
                    <dd className="font-bold tabular-nums">{formatMeters(event.total_distance_m)}</dd>
                  </div>
                  <div>
                    <dt className="text-tactical-muted">占位 / 容量</dt>
                    <dd className="font-bold tabular-nums">
                      {event.occupied_count} / {event.max_runners}
                    </dd>
                  </div>
                </dl>
                <Button variant="secondary" onClick={() => navigate(WEB_ROUTES.EVENTS)}>
                  返回赛事列表
                </Button>
              </SpotlightCard>
              <p className="rounded-xl border border-tactical-border bg-tactical-surface px-4 py-3 text-xs leading-5 text-tactical-muted">
                路线版本 <strong className="tabular-nums text-tactical-ink">{event.course_revision}</strong>
                {' · '}
                产物版本{' '}
                <strong className="tabular-nums text-tactical-ink">
                  {event.artifact_revision ?? '未出图'}
                </strong>
                {' · '}
                创建于 {formatTimestamp(event.created_at)}
              </p>
            </div>
          </aside>

        </div>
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
    </AdminLayout>
  );
}
