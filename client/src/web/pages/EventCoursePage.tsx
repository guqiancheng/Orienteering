import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Info, Save } from 'lucide-react';
import { Button } from '../../shared/ui';
import { SpotlightCard, TopoBeamsBackground } from '../ui';
import type { CourseInput, CourseMetrics } from '../course-editor';
import { WEB_ROUTES, eventDetailPath, eventMapStudioPath } from '../routes';
import {
  clearAdminToken,
  clearImageDraftIntent,
  getAdminEvent,
  hasValidAdminToken,
  isDraftEventStatus,
  readImageDraftIntent,
  updateEventCourse,
  type AdminEventDetail,
} from './adminApi';
import { checkpointsToCourseInput, courseCenter } from './courseInput';
import { useAdminFailure } from './useAdminFailure';
import { formatMeters } from './view';

// AMap and the picture editor live in separate chunks: an IMAGE-mode event
// never downloads the AMap editor, and an ONLINE event keeps the M2-4 flow.
const AmapCourseEditor = lazy(() =>
  import('../course-editor').then((module) => ({ default: module.CourseEditor })),
);
const ImageCourseEditor = lazy(() =>
  import('../image-editor').then((module) => ({ default: module.ImageCourseEditor })),
);

export function EventCourseHeaderActions({ event }: { event: AdminEventDetail }) {
  const navigate = useNavigate();
  return (
    <>
      {isDraftEventStatus(event.status) ? (
        <Button variant="secondary" onClick={() => navigate(eventMapStudioPath(event.id))}>
          Web 制图工作台
        </Button>
      ) : null}
      <Button variant="secondary" onClick={() => navigate(eventDetailPath(event.id))}>
        返回赛事详情
      </Button>
    </>
  );
}

export function EventCoursePage() {
  const { eventId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [event, setEvent] = useState<AdminEventDetail | null>(null);
  const [draft, setDraft] = useState<CourseInput>({ controls: [] });
  const [canSave, setCanSave] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [onlineOverride, setOnlineOverride] = useState(false);

  const numericId = Number(eventId);

  useEffect(() => {
    setOnlineOverride(false);
  }, [numericId]);

  const load = useCallback(async () => {
    if (!Number.isInteger(numericId) || numericId <= 0) {
      setEvent(null);
      setError('赛事编号无效。');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      setEvent(await getAdminEvent(numericId));
    } catch (err) {
      setEvent(null);
      setError(reportFailure(err));
    } finally {
      setLoading(false);
    }
  }, [numericId, reportFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  const onEditorChange = useCallback((course: CourseInput, metrics: CourseMetrics) => {
    setDraft(course);
    setCanSave(metrics.canSave);
  }, []);

  const save = async () => {
    if (!event) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await updateEventCourse(event.id, {
        start: draft.start ?? null,
        controls: draft.controls ?? [],
        finish: draft.finish ?? null,
      });
      setNotice(
        `已保存路线：${response.control_count} 个打卡点，总长 ${formatMeters(
          response.total_distance_m,
        )}，路线版本 ${response.course_revision}。`,
      );
      await load();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setSaving(false);
    }
  };

  if (!hasValidAdminToken()) {
    return <Navigate to={WEB_ROUTES.LOGIN} replace state={{ from: location.pathname }} />;
  }

  const isDraft = isDraftEventStatus(event?.status);
  const isImageMode = event?.map_mode === 'IMAGE';
  // An IMAGE choice made at creation stays pending until the base picture is
  // uploaded; do not let the AMap editor silently take over that draft.
  const pendingImageDraft =
    isDraft &&
    !isImageMode &&
    !onlineOverride &&
    event !== null &&
    readImageDraftIntent(event.id) !== null;
  const editingDraft = Boolean(event && isDraft && !pendingImageDraft);

  const description = isImageMode
    ? '在图片底图上标注每个点位的圆心、载入采集集合并配置分段距离样式。'
    : pendingImageDraft
      ? '创建时选择了图片制图：上传底图后进入图片编辑器。'
      : '按经过顺序放置起点、打卡点与终点，保存后路线版本递增。';

  return (
    <div
      className={`web-tactical flex w-screen flex-col bg-tactical-bg text-tactical-ink ${
        editingDraft ? 'fixed inset-0 z-40 h-screen overflow-hidden' : 'min-h-screen'
      }`}
    >
      <header className="relative z-20 flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-tactical-border bg-[var(--tactical-glass-strong,rgba(17,19,24,0.88))] px-4 py-3 backdrop-blur-xl sm:px-6">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold uppercase tracking-widest text-tactical-muted">
            Orienteering · 网页制图端
          </p>
          <h1 className="mt-0.5 truncate text-lg font-bold sm:text-xl">
            {event ? `路线编辑 · ${event.name}` : '路线编辑'}
          </h1>
          <p className="mt-0.5 text-xs leading-5 text-tactical-muted sm:text-sm">{description}</p>
        </div>
        <nav aria-label="主导航" className="flex flex-wrap items-center gap-2">
          {event ? <EventCourseHeaderActions event={event} /> : null}
          <Button variant="secondary" onClick={() => navigate(WEB_ROUTES.EVENTS)}>
            赛事列表
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              clearAdminToken();
              navigate(WEB_ROUTES.LOGIN, { replace: true });
            }}
          >
            退出登录
          </Button>
        </nav>
      </header>

      {event && isDraft && !pendingImageDraft ? (
        <>
          <div className="relative z-10 flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-tactical-border bg-[var(--tactical-glass-strong,rgba(17,19,24,0.88))] px-4 py-2 text-xs leading-5 backdrop-blur-xl sm:px-6">
            {isImageMode ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Info size={16} aria-hidden="true" className="text-tactical-accent" />
                  <p className="text-tactical-ink">
                    当前路线版本{' '}
                    <strong className="font-mono tabular-nums">{event.course_revision}</strong>
                    。图片制图的圆心、分段样式与采集载入会在操作时立即保存并递增版本，无需再点“保存路线”。
                  </p>
                </div>
                <p className="text-tactical-amber">
                  图片模式不使用「保存路线」按钮：直接保存路线会清空圆心与采集点位 ID。请在本页标注或载入集合。
                </p>
              </>
            ) : (
              <>
                <p className="text-tactical-ink">
                  当前路线版本{' '}
                  <strong className="font-mono tabular-nums">{event.course_revision}</strong>
                  ，保存后需重新出图才能发布。
                </p>
                <Button disabled={!canSave || saving} onClick={() => void save()}>
                  <Save size={18} aria-hidden="true" />
                  {saving ? '正在保存…' : '保存路线'}
                </Button>
                {!canSave ? (
                  <p className="text-tactical-amber">
                    至少需要 1 个打卡点，且每个打卡点都要有唯一的两字符符号，才能保存。
                  </p>
                ) : null}
                {notice ? (
                  <p role="status" className="text-sm font-bold text-tactical-green">
                    {notice}
                  </p>
                ) : null}
              </>
            )}
          </div>
          {error ? (
            <p
              role="alert"
              className="relative z-10 shrink-0 border-b border-tactical-border bg-tactical-surface-2 px-4 py-2 text-sm font-bold text-tactical-danger sm:px-6"
            >
              {error}
            </p>
          ) : null}
          <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            <Suspense
              fallback={
                <p role="status" className="p-6 text-sm leading-6 text-tactical-muted">
                  正在加载路线编辑器…
                </p>
              }
            >
              {isImageMode ? (
                <ImageCourseEditor event={event} onChanged={load} />
              ) : (
                <AmapCourseEditor
                  key={`${event.id}:${event.course_revision}`}
                  initialCourse={checkpointsToCourseInput(event.checkpoints)}
                  gpsRadiusM={event.gps_radius_m}
                  defaultCenter={courseCenter(event.checkpoints)}
                  courseRevision={event.course_revision}
                  onChange={onEditorChange}
                />
              )}
            </Suspense>
          </main>
        </>
      ) : (
        <main className="relative flex flex-1 items-center justify-center overflow-hidden px-4 py-10">
          <TopoBeamsBackground />
          <SpotlightCard interactive={false} className="relative z-10 w-full max-w-xl p-6">
            <div className="grid gap-4">
            {loading ? (
              <p role="status" className="text-sm leading-6 text-tactical-muted">
                正在加载赛事…
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm font-bold text-tactical-danger">
                {error}
              </p>
            ) : null}

            {event && !isDraft ? (
              <>
                <p className="text-sm leading-6">
                  赛事已发布或已结束，路线已锁定，不能再修改点位。
                </p>
                <div>
                  <Button variant="secondary" onClick={() => navigate(eventDetailPath(event.id))}>
                    返回赛事详情
                  </Button>
                </div>
              </>
            ) : null}

            {event && isDraft && pendingImageDraft ? (
              <>
                <h2 id="image-draft-guard-title" className="text-xl font-bold text-tactical-ink">
                  该赛事创建时选择了图片制图
                </h2>
                <p className="text-sm leading-6">
                  尚未上传底图，图片编辑器暂不可用，本页也不会加载高德编辑器。请到赛事详情上传
                  JPG/PNG 底图；上传后赛事切换为图片制图，再回到本页标注圆心。
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => navigate(eventDetailPath(event.id))}>
                    返回赛事详情上传底图
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => navigate(eventMapStudioPath(event.id))}
                  >
                    用 Web 制图工作台制作底图
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      clearImageDraftIntent(event.id);
                      setOnlineOverride(true);
                    }}
                  >
                    改用在线高德
                  </Button>
                </div>
                <p className="text-xs leading-5 text-tactical-muted">
                  「改用在线高德」会清除创建时的图片制图选择，之后按在线流程选点；仍可随时在详情页上传底图切换为图片制图。
                </p>
              </>
            ) : null}
            </div>
          </SpotlightCard>
        </main>
      )}
    </div>
  );
}
