import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Map as MapIcon, Trash2 } from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import { MetricTile, MotionGrid, MotionGridItem, SpotlightCard, StatusPulse } from '../ui';
import { TelemetryBento } from './TelemetryBento';
import { RoutePreview } from './RoutePreview';
import { WEB_ROUTES, eventCoachAnalysisPath, eventCoursePath, eventMapStudioPath } from '../paths';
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

export function EventDetailActions({ event }: { event: AdminEventDetail }) {
  const navigate = useNavigate();
  if (!isDraftEventStatus(event.status)) return null;
  return (
    <Button onClick={() => navigate(eventCoursePath(event.id))}>
      <MapIcon size={18} aria-hidden="true" />
      {event.map_mode === 'IMAGE' ? '进入布点与坐标关联' : '编辑路线'}
    </Button>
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
  const [pendingAppealsCount, setPendingAppealsCount] = useState<number | null | undefined>(undefined);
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

  const watchingPublishedEvent = event?.id === numericId && event.status === 'PUBLISHED';
  useEffect(() => {
    if (!watchingPublishedEvent) return;
    const controller = new AbortController();
    let timer: number;
    async function checkForEnd() {
      if (!document.hidden) {
        try {
          const detail = await getAdminEvent(numericId, controller.signal);
          if (controller.signal.aborted) return;
          if (detail.status === 'ENDED') {
            setEvent((current) => current?.id === detail.id ? detail : current);
            return;
          }
        } catch {
          // Keep the last view until a background check succeeds.
        }
      }
      if (!controller.signal.aborted) timer = window.setTimeout(checkForEnd, 7000);
    }
    timer = window.setTimeout(checkForEnd, 7000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [numericId, watchingPublishedEvent]);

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
      backgroundVariant="compass"
    >
      {loading ? <p className="text-sm leading-6 text-tactical-muted">正在加载赛事…</p> : null}
      {error ? (
        <p
          role="alert"
          className="rounded-xl border border-tactical-danger tac-control-surface px-4 py-3 text-sm font-bold text-tactical-danger"
        >
          {error}
        </p>
      ) : null}

      {event ? (
        <div className="grid items-start gap-6 lg:grid-cols-12">
          <SpotlightCard interactive={false} className="p-5 lg:col-span-8"><RoutePreview event={event} /></SpotlightCard>
          <SpotlightCard interactive={false} className="p-5 lg:col-span-4">
            <h2 className="text-xl font-bold">关键进度与待处理事项</h2>
            <dl className="mt-4 grid gap-3 text-sm">
              <div>
                <dt className="text-tactical-muted">待核申诉</dt>
                <dd className="font-bold tabular-nums">
                  {pendingAppealsCount === undefined
                    ? '加载中…'
                    : pendingAppealsCount === null
                      ? '暂不可用'
                      : `${pendingAppealsCount} 条`}
                </dd>
              </div>
              <div>
                <dt className="text-tactical-muted">产物就绪状态</dt>
                <dd className="tabular-nums">
                  {event.artifact_revision == null
                    ? '尚未出图'
                    : event.artifact_revision === event.course_revision
                      ? '已出图且与路线版本一致'
                      : '需重新出图'}
                </dd>
              </div>
            </dl>
            <div className="mt-4 grid gap-2">{isDraft && <EventDetailActions event={event} />}{isDraft && <Button variant="secondary" onClick={() => navigate(eventMapStudioPath(event.id))}>进入制图台</Button>}</div>
          </SpotlightCard>
          <TelemetryBento
            key={event.id}
            eventId={event.id}
            onPendingAppealsChange={setPendingAppealsCount}
          />
          <MotionGrid aria-label="赛事指标" className="grid grid-cols-2 gap-2.5 sm:gap-4 xl:grid-cols-4 lg:col-span-12">
            <MotionGridItem><MetricTile label="累计报名" value={event.registered_count} unit="人" /></MotionGridItem>
            <MotionGridItem><MetricTile label="当前占位" value={event.occupied_count} unit="人" /></MotionGridItem>
            <MotionGridItem><MetricTile label="打卡点" value={controlCount} unit="个" /></MotionGridItem>
            <MotionGridItem><MetricTile label="路线总长" value={formatMeters(event.total_distance_m)} /></MotionGridItem>
            <MotionGridItem><MetricTile label="赛事状态" value={STATUS_LABELS[event.status]} /></MotionGridItem>
            <MotionGridItem><MetricTile label="参赛容量" value={event.max_runners} unit="人" /></MotionGridItem>
            <MotionGridItem><MetricTile label="候赛取消" value={event.registration_cancelled_count} unit="人" /></MotionGridItem>
            <MotionGridItem><MetricTile label="路线版本" value={event.course_revision} /></MotionGridItem>
            <MotionGridItem><MetricTile label="赛事编号" value={event.id} /></MotionGridItem>
            <MotionGridItem><MetricTile label="地图模式" value={event.map_mode === 'IMAGE' ? '图片' : '在线'} /></MotionGridItem>
            <MotionGridItem><MetricTile label="GPS 容许半径" value={event.gps_radius_m} unit="m" /></MotionGridItem>
            <MotionGridItem><MetricTile label="产物版本" value={event.artifact_revision ?? '未出图'} /></MotionGridItem>
          </MotionGrid>
          <div className="grid gap-6 lg:col-span-8">
            <Card className="grid gap-4" aria-labelledby="event-summary-title">
              <div className="flex flex-wrap items-center gap-3">
                <h2 id="event-summary-title" className="text-xl font-bold">
                  赛事信息
                </h2>
                <Badge tone={statusTone(event.status)}>{STATUS_LABELS[event.status]}</Badge>
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:gap-x-8">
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
                  <dd>{event.map_mode === 'IMAGE' ? '图片底图模式' : '在线高德'}</dd>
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
              <p className="rounded-xl border border-tactical-border tac-glass-nested px-4 py-3 text-sm leading-6 text-tactical-muted">
                赛事已发布或已结束，设置与路线已锁定。
              </p>
            )}

            {event.status === 'ENDED' ? (
              <Card className="grid gap-3" aria-labelledby="event-ended-history-title">
                <h2 id="event-ended-history-title" className="text-xl font-bold">
                  赛后历史与复用设置
                </h2>
                <p className="text-sm leading-6 text-tactical-muted">
                  赛事已结束，可前往历史详情查看全员明细、导出 CSV 与战报长图、设置赛后复用训练或清理本场全部原片。
                </p>
                <div>
                  <Button
                    variant="secondary"
                    onClick={() =>
                      navigate(WEB_ROUTES.HISTORY_DETAIL.replace(':eventId', String(event.id)))
                    }
                  >
                    查看历史详情
                  </Button>
                </div>
              </Card>
            ) : null}

            {event.status !== 'DRAFT' ? (
              <Card className="grid gap-3" aria-labelledby="event-coach-analysis-title">
                <h2 id="event-coach-analysis-title" className="text-xl font-bold">
                  教练分析台
                </h2>
                <p className="text-sm leading-6 text-tactical-muted">
                  查看正式赛/训练/对比轨迹热力叠图、IMAGE 配准精度、分段绕行系数与停顿热点，并按需懒加载完整分段回放。
                </p>
                <div>
                  <Button
                    variant="secondary"
                    data-testid="event-coach-analysis-entry"
                    onClick={() => navigate(eventCoachAnalysisPath(event.id))}
                  >
                    进入教练分析台
                  </Button>
                </div>
              </Card>
            ) : null}

            {event.map_mode === 'IMAGE' ? (
              <ImageMaterialsPanel
                event={event}
                isDraft={isDraft}
                initialRenderMode={initialRenderMode}
                onChanged={reload}
              />
            ) : null}

            <Card className="grid gap-4" aria-labelledby="event-course-title">
              <h2 id="event-course-title" className="text-xl font-bold">
                路线与点位
              </h2>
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
                            {checkpoint.lng_gcj02 != null
                              ? checkpoint.lng_gcj02.toFixed(6)
                              : '待绑定'}
                          </td>
                          <td className="py-2 pr-4 tabular-nums">
                            {checkpoint.lat_gcj02 != null
                              ? checkpoint.lat_gcj02.toFixed(6)
                              : '待绑定'}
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
                {!isDraft && (
                  <p className="rounded-lg border border-tactical-border tac-glass-nested px-3 py-2 text-xs leading-5 text-tactical-muted">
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
              <p className="rounded-xl border border-tactical-border tac-glass-nested px-4 py-3 text-xs leading-5 text-tactical-muted">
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
