import { useEffect, useState } from 'react';
import { useNavigate, Navigate } from 'react-router-dom';
import {
  ArrowLeft,
  CalendarClock,
  ChevronRight,
  Dumbbell,
  Flag,
  MapPinned,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { apiClient } from '../../shared/api';
import { Badge, Button, Card } from '../../shared/ui';
import { MOBILE_ROUTES } from '../paths';
import BatteryOptimizationCard from '../components/BatteryOptimizationCard';
import { getRaceStore } from '../race';
import { getOrCreateDeviceId, loadPlayerSession } from '../session/playerSession';
import {
  loadActiveAthleteSession,
  type AthleteSession,
} from '../session/athleteSession';
import {
  clearTrainingPrepareDraft,
  cleanupTrainingLocal,
  createTrainingStateFromPrepare,
  describeTrainingError,
  isTrainingConflictError,
  isTrainingWindowClosedError,
  listTrainingCourses,
  loadActiveTrainingState,
  loadTrainingPrepareDraft,
  prepareTrainingRun,
  resolveTrainingPrepareDraft,
  saveTrainingPrepareDraft,
  saveTrainingState,
  trainingPrepareBlockMessage,
  trainingResumeRoute,
  type TrainingCourseItem,
  type TrainingIdentity,
  type TrainingPrepareRequest,
  type TrainingPrepareResponse,
  type TrainingState,
} from '../training';

export interface TrainingCoursesPageProps {
  initialSession?: AthleteSession | null;
  initialCourses?: TrainingCourseItem[] | null;
  initialActiveTraining?: TrainingState | null;
  loadCourses?: (session: AthleteSession) => Promise<TrainingCourseItem[]>;
  prepare?: (
    body: TrainingPrepareRequest,
    token: string,
  ) => Promise<TrainingPrepareResponse>;
  saveState?: (state: TrainingState) => Promise<void>;
  now?: () => number;
}

function formatCourseTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Shanghai',
  }).format(new Date(ms));
}

function courseRuleLabel(item: TrainingCourseItem): string {
  return item.rule_version === 'RETAKE_V2' ? '支持同点补打' : '旧版顺序规则';
}

export default function TrainingCoursesPage({
  initialSession,
  initialCourses,
  initialActiveTraining,
  loadCourses,
  prepare,
  saveState,
  now = Date.now,
}: TrainingCoursesPageProps = {}) {
  const navigate = useNavigate();
  const [session, setSession] = useState<AthleteSession | null>(initialSession ?? null);
  const [sessionLoaded, setSessionLoaded] = useState(initialSession !== undefined);
  const [courses, setCourses] = useState<TrainingCourseItem[] | null>(
    initialCourses ?? null,
  );
  const [activeTraining, setActiveTraining] = useState<TrainingState | null>(
    initialActiveTraining ?? null,
  );
  const [loading, setLoading] = useState(initialCourses === undefined);
  const [error, setError] = useState<string | null>(null);
  const [startingEventId, setStartingEventId] = useState<number | null>(null);

  useEffect(() => {
    if (initialSession !== undefined) return undefined;
    let cancelled = false;
    void loadActiveAthleteSession(now())
      .then((active) => {
        if (cancelled) return;
        setSession(active);
        setSessionLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setSession(null);
        setSessionLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [initialSession, now]);

  const reload = async (target: AthleteSession, showSpinner = true) => {
    if (showSpinner) setLoading(true);
    setError(null);
    try {
      const loader =
        loadCourses ??
        ((current: AthleteSession) =>
          listTrainingCourses(apiClient, current.token).then((response) => response.items ?? []));
      const items = await loader(target);
      setCourses(items);
      const currentState = await loadActiveTrainingState(target, now()).catch(() => null);
      setActiveTraining(currentState);
    } catch (loadError) {
      setError(describeTrainingError(loadError, '加载训练课程失败，请检查网络后重试。'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!session) return undefined;
    if (initialCourses !== undefined) return undefined;
    let cancelled = false;
    void loadActiveTrainingState(session, now())
      .then((state) => {
        if (!cancelled) setActiveTraining(state);
      })
      .catch(() => undefined);
    void reload(session, true);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCourses, session]);

  const handleStart = async (course: TrainingCourseItem) => {
    if (!session || startingEventId !== null) return;
    setStartingEventId(course.event_id);
    setError(null);
    try {
      const existing = await loadActiveTrainingState(session, now()).catch(() => null);
      if (existing) {
        navigate(trainingResumeRoute(existing), { replace: true });
        return;
      }
      const raceHandle = getRaceStore();
      await raceHandle.ready.catch(() => undefined);
      const formalState = raceHandle.store.getState();
      const playerSession = await loadPlayerSession().catch(() => null);
      const formalActive =
        Boolean(formalState.run) || formalState.view !== 'join' || playerSession !== null;
      const blocked = trainingPrepareBlockMessage({ hasFormalRun: formalActive });
      if (blocked) {
        setError(blocked);
        return;
      }

      const identity: TrainingIdentity = {
        serverInstanceId: session.serverInstanceId,
        serverBaseUrl: session.serverBaseUrl,
        athleteId: session.athlete.id,
      };
      const existingDraft = await loadTrainingPrepareDraft().catch(() => null);
      const { draft } = resolveTrainingPrepareDraft({
        existing: existingDraft,
        identity,
        eventId: course.event_id,
        nowMs: now(),
      });
      await saveTrainingPrepareDraft(draft);
      const prepareCall =
        prepare ??
        ((body: TrainingPrepareRequest, token: string) =>
          prepareTrainingRun(body, apiClient, token));
      const prepared = await prepareCall(
        { event_id: course.event_id, client_training_id: draft.clientTrainingId },
        session.token,
      );
      const deviceId = await getOrCreateDeviceId();
      const nextState = createTrainingStateFromPrepare({
        prepared,
        identity,
        clientTrainingId: draft.clientTrainingId,
        deviceId,
        nowMs: now(),
      });
      const persist = saveState ?? saveTrainingState;
      await persist(nextState);
      await clearTrainingPrepareDraft().catch(() => undefined);
      navigate(MOBILE_ROUTES.TRAINING_RUN, { replace: true });
    } catch (startError) {
      if (isTrainingWindowClosedError(startError)) {
        try {
          await cleanupTrainingLocal();
          navigate(MOBILE_ROUTES.HUB, { replace: true });
        } catch {
          setError('训练窗口已关闭，本机训练记录清理未完成，请重试。');
        }
        return;
      }
      if (isTrainingConflictError(startError)) {
        await clearTrainingPrepareDraft().catch(() => undefined);
      }
      setError(describeTrainingError(startError, '联网准备训练失败，请检查网络后重试。'));
    } finally {
      setStartingEventId(null);
    }
  };

  if (!sessionLoaded) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center bg-mobile-bg px-4 text-mobile-ink">
        <p className="text-base text-mobile-muted">正在读取队员会话与训练课程…</p>
      </main>
    );
  }

  if (!session) {
    return <Navigate to={MOBILE_ROUTES.ATHLETE_LOGIN} replace />;
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="mobile-topo-banner -mx-4 -mt-6 flex items-center justify-between gap-3 px-4 pb-5 pt-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            variant="secondary"
            className="h-12 w-12 shrink-0 px-0"
            aria-label="返回队员主页"
            onClick={() => navigate(MOBILE_ROUTES.HUB)}
          >
            <ArrowLeft size={22} aria-hidden="true" />
          </Button>
          <span
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 border-mobile-telemetry-accent text-mobile-telemetry-accent"
          >
            <Dumbbell size={20} />
          </span>
          <div className="min-w-0">
            <p className="text-xs font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              POST-EVENT TRAINING
            </p>
            <h1 className="text-xl font-bold leading-tight text-mobile-telemetry-ink">
              赛后复用训练
            </h1>
          </div>
        </div>
        <Button
          variant="secondary"
          className="h-11 px-3"
          aria-label="刷新训练课程"
          onClick={() => void reload(session)}
          disabled={loading || startingEventId !== null}
        >
          <RefreshCw size={18} aria-hidden="true" />
        </Button>
      </header>

      <BatteryOptimizationCard />

      <Card className="p-4">
        <div className="flex items-start gap-3">
          <MapPinned size={20} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
          <div>
            <h2 className="text-base font-bold">纯纸质图训练</h2>
            <p className="mt-1 text-sm leading-6 text-mobile-muted">
              复用已结束赛事的点位与纸质地图，按顺序完成 GPS 打卡。训练中不展示电子底图、不拍照，仅记录 GPS 打卡与轨迹。
            </p>
          </div>
        </div>
        <p className="mt-3 text-xs leading-5 text-mobile-muted">
          点击开始后须在 72 小时内完成提交；超时将自动清理本机训练记录并返回队员主页。
        </p>
      </Card>

      {activeTraining ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">本机进行中</p>
              <p className="mt-1 text-lg font-bold">{activeTraining.eventName || '赛后训练'}</p>
              <p className="mt-1 text-sm text-mobile-muted">
                准备时间 {formatCourseTime(activeTraining.preparedAt)} · 截止{' '}
                {formatCourseTime(activeTraining.expiresAt)}
              </p>
            </div>
            <Badge tone="warning">可恢复</Badge>
          </div>
          <Button
            className="mt-3 w-full"
            onClick={() => navigate(trainingResumeRoute(activeTraining))}
          >
            <Flag size={18} aria-hidden="true" />
            继续上次训练
          </Button>
        </Card>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
        >
          <div className="flex items-start gap-2">
            <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p>{error}</p>
          </div>
        </div>
      ) : null}

      <section aria-label="训练课程列表" className="grid gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold">可选训练课程</h2>
          <span className="text-xs text-mobile-muted">
            {courses ? `${courses.length} 门` : '加载中'}
          </span>
        </div>

        {loading && !courses ? (
          <Card className="p-4">
            <p className="text-base text-mobile-muted">正在加载已结束赛事…</p>
          </Card>
        ) : null}

        {!loading && courses && courses.length === 0 ? (
          <Card className="p-4">
            <p className="text-base leading-6 text-mobile-muted">
              暂无已结束且开放赛后训练的课程。请等待管理员结束赛事并开放训练，或返回队员主页查看历史摘要。
            </p>
          </Card>
        ) : null}

        {courses?.map((course) => {
          const starting = startingEventId === course.event_id;
          return (
            <Card key={course.event_id} className="p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone="success">已结束</Badge>
                    <Badge tone="neutral">{courseRuleLabel(course)}</Badge>
                  </div>
                  <h3 className="mt-2 text-lg font-bold leading-tight">{course.name}</h3>
                  <dl className="mt-2 grid grid-cols-2 gap-2 text-sm text-mobile-muted">
                    <div>
                      <dt>打卡点</dt>
                      <dd className="font-semibold text-mobile-ink">{course.control_count} 个</dd>
                    </div>
                    <div>
                      <dt>路线距离</dt>
                      <dd className="font-semibold text-mobile-ink">
                        {course.total_distance_m != null
                          ? `${(course.total_distance_m / 1000).toFixed(2)} km`
                          : '—'}
                      </dd>
                    </div>
                  </dl>
                  <p className="mt-2 flex items-center gap-1 text-xs text-mobile-muted">
                    <CalendarClock size={14} aria-hidden="true" />
                    结束时间 {formatCourseTime(course.ended_at)}
                  </p>
                </div>
                <ChevronRight size={20} className="mt-1 shrink-0 text-mobile-muted" aria-hidden="true" />
              </div>
              <Button
                className="mt-4 w-full"
                onClick={() => void handleStart(course)}
                disabled={startingEventId !== null}
              >
                <Flag size={18} aria-hidden="true" />
                {starting ? '正在准备训练…' : '开始训练'}
              </Button>
            </Card>
          );
        })}
      </section>

      <Button variant="secondary" className="w-full" onClick={() => navigate(MOBILE_ROUTES.HUB)}>
        返回队员主页
      </Button>
    </main>
  );
}
