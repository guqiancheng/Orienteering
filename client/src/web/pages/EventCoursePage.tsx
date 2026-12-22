import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Info, Moon, Save, Sun } from 'lucide-react';
import { Button } from '../../shared/ui';
import { cn, SpotlightCard, TacticalCanvasField } from '../ui';
import type { CourseInput, CourseMetrics } from '../course-editor';
import { WEB_ROUTES, eventDetailPath } from '../paths';
import { useWebTheme } from '../theme';

const focusRing =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus';
import {
  clearAdminToken,
  getAdminEvent,
  hasValidAdminToken,
  updateEventCourse,
  type AdminEventDetail,
} from './adminApi';
import {
  fetchCheckpointFriction,
  summarizeCheckpointFriction,
  type CheckpointFrictionState,
} from '../course-editor/checkpointFriction';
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
    <Button variant="secondary" onClick={() => navigate(eventDetailPath(event.id))}>
      返回赛事详情
    </Button>
  );
}

export function EventCoursePage() {
  const { eventId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const { theme, toggleTheme } = useWebTheme();
  const [event, setEvent] = useState<AdminEventDetail | null>(null);
  const [draft, setDraft] = useState<CourseInput>({ controls: [] });
  const [canSave, setCanSave] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [friction, setFriction] = useState<CheckpointFrictionState>({
    status: 'idle',
    response: null,
  });

  const numericId = Number(eventId);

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

  const loadedEventId = event?.id ?? null;
  const clonedFromEventId = event?.cloned_from_event_id ?? null;

  useEffect(() => {
    if (loadedEventId === null || clonedFromEventId === null) {
      setFriction((current) =>
        current.status === 'idle' ? current : { status: 'idle', response: null },
      );
      return undefined;
    }
    const controller = new AbortController();
    setFriction({ status: 'loading', response: null });
    fetchCheckpointFriction(loadedEventId, controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setFriction({ status: 'ready', response });
      })
      .catch(() => {
        if (!controller.signal.aborted) setFriction({ status: 'error', response: null });
      });
    return () => controller.abort();
  }, [loadedEventId, clonedFromEventId]);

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

  const isDraft = event?.status === 'DRAFT';
  const isImageMode = event?.map_mode === 'IMAGE';
  // Image drafts need an imported base picture before the unified editor can open.
  const editingDraft = Boolean(event && isDraft && (!isImageMode || event.image_meta));
  const frictionSummary = summarizeCheckpointFriction(
    friction.status === 'ready' ? friction.response : null,
  );

  const description = isImageMode
    ? '在图片底图上布点连线，并与手机采集点池联动完成真实坐标绑定。'
    : '在高德地图上直接选点，选点即得坐标并自动连线，保存后路线版本递增。';

  return (
    <div
      className={`web-tactical flex w-screen flex-col bg-tactical-bg text-tactical-ink ${
        editingDraft ? 'fixed inset-0 z-40 h-screen overflow-hidden' : 'min-h-screen'
      }`}
      data-bg-variant="xray"
      data-web-theme={theme}
    >
      <header className="relative z-20 flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-tactical-border bg-[var(--tactical-glass-strong,rgba(17,19,24,0.88))] px-4 py-2.5 backdrop-blur-xl sm:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {event ? (
            <button
              type="button"
              onClick={() => navigate(eventDetailPath(event.id))}
              title="返回赛事详情"
              aria-label="返回赛事详情"
              className={cn(
                'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-tactical-border tac-control-surface px-2.5 text-xs font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover',
                focusRing,
              )}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span className="hidden sm:inline">返回</span>
            </button>
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-base font-bold sm:text-lg">
                {event ? `路线编辑 · ${event.name}` : '路线编辑'}
              </h1>
              {event && editingDraft ? (
                <span className="inline-flex shrink-0 items-center rounded-md border border-tactical-border bg-tactical-surface-2 px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums text-tactical-muted">
                  v{event.course_revision}
                </span>
              ) : null}
              {event && editingDraft && !isImageMode && notice ? (
                <span role="status" className="text-xs font-bold text-tactical-green">
                  {notice}
                </span>
              ) : null}
              {event && editingDraft && !isImageMode && !canSave && !notice ? (
                <span className="hidden text-xs text-tactical-amber xl:inline">
                  至少需要 1 个打卡点且符号唯一才能保存
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 truncate text-xs leading-4 text-tactical-muted">
              {isImageMode && event && editingDraft ? (
                <>
                  <Info size={12} aria-hidden="true" className="mr-1 inline align-[-2px] text-tactical-accent" />
                  画布布点、圆心微调与坐标绑定在下方一体化编辑器完成；保存草稿允许未绑定点位，出图与发布前须全部绑定。
                </>
              ) : (
                description
              )}
            </p>
          </div>
        </div>
        <nav aria-label="主导航" className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-label="暗色 / 图纸白"
            aria-checked={theme === 'light'}
            data-theme-mode={theme}
            title={
              theme === 'light' ? '当前：瑞士图纸白，点击切换暗色' : '当前：暗色，点击切换瑞士图纸白'
            }
            className={cn('tac-theme-switch', focusRing)}
            onClick={toggleTheme}
          >
            <span className="tac-theme-switch__thumb" aria-hidden="true" />
            <span className="tac-theme-switch__slot tac-theme-switch__slot--dark" aria-hidden="true">
              <Moon size={15} strokeWidth={2.2} />
            </span>
            <span className="tac-theme-switch__slot tac-theme-switch__slot--light" aria-hidden="true">
              <Sun size={15} strokeWidth={2.2} />
            </span>
          </button>
          <span aria-hidden="true" className="hidden h-5 w-px bg-tactical-border sm:block" />
          <Button
            variant="secondary"
            className="!min-h-9 !px-3 !text-xs"
            onClick={() => navigate(WEB_ROUTES.EVENTS)}
          >
            赛事列表
          </Button>
          <Button
            variant="secondary"
            className="!min-h-9 !px-3 !text-xs"
            onClick={() => {
              clearAdminToken();
              navigate(WEB_ROUTES.LOGIN, { replace: true });
            }}
          >
            退出登录
          </Button>
          {event && editingDraft && !isImageMode ? (
            <Button
              disabled={!canSave || saving}
              title={!canSave ? '至少需要 1 个打卡点，且每个打卡点都要有唯一的两字符符号' : '保存当前路线并递增版本'}
              className="!min-h-9 !px-4 !text-xs"
              onClick={() => void save()}
            >
              <Save size={15} aria-hidden="true" />
              {saving ? '保存中…' : '保存路线'}
            </Button>
          ) : null}
        </nav>
      </header>

      {event && editingDraft ? (
        <>
          {clonedFromEventId !== null && frictionSummary.hasAttention ? (
            <p
              role="status"
              className={`relative z-10 shrink-0 border-b border-tactical-border tac-control-surface px-4 py-2 text-sm font-bold sm:px-6 ${
                frictionSummary.highCount > 0 ? 'text-tactical-danger' : 'text-tactical-amber'
              }`}
            >
              {frictionSummary.summaryText}，详见右侧「克隆源检查点摩擦度体检」。
            </p>
          ) : null}
          {error ? (
            <p
              role="alert"
              className="relative z-10 shrink-0 border-b border-tactical-border tac-control-surface px-4 py-2 text-sm font-bold text-tactical-danger sm:px-6"
            >
              {error}
            </p>
          ) : null}
          <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden" data-no-canvas-drag>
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
                  friction={friction}
                  onChange={onEditorChange}
                />
              )}
            </Suspense>
          </main>
        </>
      ) : (
        <main className="relative flex flex-1 items-center justify-center overflow-hidden px-4 py-10">
          <TacticalCanvasField variant="xray" />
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

            {event && isDraft && isImageMode && !event.image_meta ? (
              <>
                <h2 id="image-draft-guard-title" className="text-xl font-bold text-tactical-ink">
                  该赛事为图片底图模式，尚未导入底图
                </h2>
                <p className="text-sm leading-6">
                  请先到赛事详情导入 A 纯净底图或 B 成品图（支持本地上传或从线上底图库导入），再回到本页布点并绑定真实坐标。
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => navigate(eventDetailPath(event.id))}>
                    返回赛事详情导入底图
                  </Button>
                </div>
              </>
            ) : null}
            </div>
          </SpotlightCard>
        </main>
      )}
    </div>
  );
}
