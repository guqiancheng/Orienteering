import { useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { useStore } from 'zustand';
import { apiClient } from '../shared/api';
import {
  PendingCleanupBlockedError,
  resumePendingCleanup,
  setExitNavigator,
} from './race/exitRun';
import { startPendingExitNotifyScheduler } from './race/exitNotifyScheduler';
import { loadPlayerSession } from './session/playerSession';
import { readClockSnapshot } from './native/clock';
import { prepareNewMemberTrackRecording, trackDirectoryOwner } from './race/trackRecorder';
import { getSessionGeneration } from './race/session';
import AthleteHubPage from './pages/AthleteHubPage';
import AthleteLoginPage from './pages/AthleteLoginPage';
import JoinPage, { applyStoredServerUrl, type PlayerSession } from './pages/JoinPage';
import LobbyPage from './pages/LobbyPage';
import RacePage from './pages/RacePage';
import ResultPage from './pages/ResultPage';
import SettingsPage from './pages/SettingsPage';
import TrainingCoursesPage from './pages/TrainingCoursesPage';
import TrainingResultPage from './pages/TrainingResultPage';
import TrainingRunPage from './pages/TrainingRunPage';
import TrainingUploadPage from './pages/TrainingUploadPage';
import { MobileThemeProvider } from './pages/mobileTheme';
import UploadPage from './pages/UploadPage';
import AdminAppealsPage from './pages/admin/AdminAppealsPage';
import AdminClockReviewsPage from './pages/admin/AdminClockReviewsPage';
import AdminEndEventPage from './pages/admin/AdminEndEventPage';
import AdminLeaderboardPage from './pages/admin/AdminLeaderboardPage';
import AdminLoginPage from './pages/admin/AdminLoginPage';
import AdminMonitorPage from './pages/admin/AdminMonitorPage';
import AdminRunReviewPage from './pages/admin/AdminRunReviewPage';
import AdminSurveyPage from './pages/admin/AdminSurveyPage';
import {
  createRaceApi,
  createTrackUploadQueue,
  createUploadQueue,
  ensureMemberTrackRecording,
  getRaceStore,
  installRaceCameraRecovery,
  type RaceStoreHandle,
  type TrackUploadQueue,
  type UploadQueue,
} from './race';
import { MOBILE_ROUTES } from './paths';
import { loadActiveAthleteSession } from './session/athleteSession';
import { loadActiveTrainingResumeTarget, loadActiveTrainingState } from './training';
import type { RaceView } from './race';

export { MOBILE_ROUTES } from './paths';

export interface MobileRouteElements {
  join?: ReactNode;
  athleteLogin?: ReactNode;
  hub?: ReactNode;
  lobby?: ReactNode;
  race?: ReactNode;
  upload?: ReactNode;
  result?: ReactNode;
  settings?: ReactNode;
  trainingCourses?: ReactNode;
  trainingRun?: ReactNode;
  trainingUpload?: ReactNode;
  trainingResult?: ReactNode;
  adminLogin?: ReactNode;
  adminSurvey?: ReactNode;
  adminMonitor?: ReactNode;
  adminClockReviews?: ReactNode;
  adminAppeals?: ReactNode;
  adminRunReview?: ReactNode;
  adminEndEvent?: ReactNode;
  adminLeaderboard?: ReactNode;
}

function MobileRoutePlaceholder({
  title,
  route,
  owner,
}: {
  title: string;
  route: string;
  owner: string;
}) {
  return (
    <main
      data-route={route}
      className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-5 py-10"
    >
      <p className="text-xs font-semibold uppercase tracking-widest text-slate-500">
        校园定向 · 现场管理
      </p>
      <h1 className="mt-2 text-2xl font-bold text-slate-900">{title}</h1>
      <p className="mt-2 text-sm text-slate-600">
        此页面暂不可用。请联系现场管理员，并提供页面路径（<code>{route}</code>）和编号 {owner}。
      </p>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Player runtime (M3-2 engine + M3-1A contract)
// ---------------------------------------------------------------------------

interface PlayerRuntime {
  store: RaceStoreHandle;
  queue: UploadQueue | null;
  trackQueue?: TrackUploadQueue | null;
  /** Hydration or bootstrap failure; the app stays read-only and shows the reason. */
  startupError: unknown | null;
  /** Fail-closed gate: pending_cleanup could not finish; old session must not revive. */
  cleanupError: unknown | null;
}

let runtimePromise: Promise<PlayerRuntime> | null = null;

async function createPlayerRuntime(): Promise<PlayerRuntime> {
  const store = getRaceStore();
  await applyStoredServerUrl();

  // Crash-recovery (fail-closed): never swallow a cleanup failure; the router
  // keeps the retry screen mounted and the old session cannot be revived.
  try {
    await resumePendingCleanup({ handle: store });
  } catch (error) {
    throw new PendingCleanupBlockedError(error);
  }
  startPendingExitNotifyScheduler();

  let startupError: unknown = null;
  try {
    await store.ready;
  } catch (error) {
    startupError = error ?? new Error('RACE_STORE_HYDRATION_FAILED');
  }
  if (startupError !== null) {
    return { store, queue: null, trackQueue: null, startupError, cleanupError: null };
  }

  const api = createRaceApi(apiClient);
  const queue = createUploadQueue({ store: store.store, api, ready: store.ready });
  const trackQueue = createTrackUploadQueue({
    store: store.store,
    api,
    ready: store.ready,
    flush: store.flush,
  });
  const recovery = await installRaceCameraRecovery({
    store: store.store,
    flush: store.flush,
    ready: store.ready,
  });
  await recovery.reconcileDangling();

  const state = store.store.getState();
  if (state.run && ((state.startSnapshot && !state.startReported) || state.localStopped)) {
    void queue.start().catch(() => undefined);
  }
  const trackHasPendingWork =
    state.pendingTrackFiles.length > 0 ||
    state.pendingTrackCleanupFiles.length > 0 ||
    state.trackSealPending;
  if (
    state.run &&
    state.entryMode === 'MEMBER' &&
    state.localStopped &&
    state.receipt &&
    (trackHasPendingWork || !state.trackUploadComplete)
  ) {
    void trackQueue.start().catch(() => undefined);
  } else if (
    state.run &&
    state.entryMode === 'MEMBER' &&
    !state.localStopped &&
    state.startSnapshot !== null &&
    state.trackUploadStatus !== 'window_closed' &&
    state.trackUploadStatus !== 'auth_failed' &&
    state.trackUploadStatus !== 'conflict'
  ) {
    void trackQueue.start().catch(() => undefined);
  }

  return { store, queue, trackQueue, startupError: null, cleanupError: null };
}

function getPlayerRuntime(): Promise<PlayerRuntime> {
  if (!runtimePromise) {
    runtimePromise = createPlayerRuntime();
  }
  return runtimePromise;
}

export function retryPlayerRuntimeCleanup(): Promise<PlayerRuntime> {
  runtimePromise = null;
  return getPlayerRuntime();
}

function usePlayerRuntime(): [PlayerRuntime | null, () => void] {
  const [runtime, setRuntime] = useState<PlayerRuntime | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void getPlayerRuntime()
      .then((value) => {
        if (!cancelled) setRuntime(value);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof PendingCleanupBlockedError) {
          setRuntime({
            store: getRaceStore(),
            queue: null,
            startupError: null,
            cleanupError: error,
          });
          return;
        }
        setRuntime({
          store: getRaceStore(),
          queue: null,
          startupError: error,
          cleanupError: null,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const retry = () => {
    setRuntime(null);
    retryPlayerRuntimeCleanup();
    setAttempt((value) => value + 1);
  };

  return [runtime, retry];
}

/**
 * 起表入口：把 M3-4 会话写入 M3-2 raceStore，读取原子时钟快照后本地起表，
 * 随后交给队列静默上报 `POST /runs/{id}/start`。已起表时保持幂等，不重复生成快照。
 */
async function startRunWithRuntime(runtime: PlayerRuntime, session: PlayerSession): Promise<void> {
  const { store } = runtime;
  if (session.entryMode === 'MEMBER' && !session.started &&
      store.store.getState().run?.runId !== session.runId) {
    const athleteSession = await loadActiveAthleteSession().catch(() => null);
    const activeTraining = await loadActiveTrainingState(athleteSession).catch(() => null);
    if (activeTraining) {
      throw new Error('当前有进行中的赛后训练，请先完成或退出训练后再开始正式赛。');
    }
  }
  if (session.entryMode === 'MEMBER' && !session.started &&
      store.store.getState().run?.runId !== session.runId) {
    const generation = getSessionGeneration();
    await prepareNewMemberTrackRecording(trackDirectoryOwner(session));
    if (generation !== getSessionGeneration()) throw new Error('TRACK_EXIT_PENDING');
  }
  store.store.getState().applyJoinResult({
    entryMode: session.entryMode,
    event: {
      ruleVersion: session.ruleVersion,
      eventId: session.eventId,
      name: session.eventName,
      controlCount: session.n,
    },
    run: {
      runId: session.runId,
      runToken: session.runToken,
      playerName: session.playerName,
      bib: session.bib,
      n: session.n,
    },
    joinRequestId: `session-${session.runId}`,
  });

  if (!store.store.getState().startSnapshot) {
    const snapshot = await readClockSnapshot();
    store.store.getState().startRun(snapshot);
  }
  if (session.entryMode === 'MEMBER') {
    await ensureMemberTrackRecording(session.entryMode, store.store);
  }
  await store.flush();

  void runtime.queue?.start().catch(() => undefined);
  void runtime.trackQueue?.start().catch(() => undefined);
}

/**
 * 启动/回主页的恢复目标（全槽位互斥）：
 * 1. 正式赛活动场次（race/confirm/upload/result）优先；
 * 2. 在途赛后训练槽位（run/upload/result）恢复到对应训练页面；
 * 3. 存在未清空的本地 PlayerSession（候赛槽位）进入 /lobby；
 * 4. 无活动场次且存在有效队员会话时进入队员主页 /hub；
 * 5. 否则回到轻量模式初始页 /join。
 */
export function resolvePlayerHomeTarget(
  view: RaceView,
  hasActiveAthleteSession: boolean,
  hasActivePlayerSession: boolean = false,
  activeTrainingTarget: string | null = null,
): string {
  if (view === 'race' || view === 'confirm') return MOBILE_ROUTES.RACE;
  if (view === 'upload') return MOBILE_ROUTES.UPLOAD;
  if (view === 'result') return MOBILE_ROUTES.RESULT;
  if (activeTrainingTarget) return activeTrainingTarget;
  if (hasActivePlayerSession) return MOBILE_ROUTES.LOBBY;
  return hasActiveAthleteSession ? MOBILE_ROUTES.HUB : MOBILE_ROUTES.JOIN;
}

function PlayerHomeRedirect({ runtime }: { runtime: PlayerRuntime }) {
  const view = useStore(runtime.store.store, (state) => state.view);
  const needsSessionCheck = view === 'join';
  const [sessionCheckDone, setSessionCheckDone] = useState(!needsSessionCheck);
  const [hasActiveAthleteSession, setHasActiveAthleteSession] = useState(false);
  const [hasActivePlayerSession, setHasActivePlayerSession] = useState(false);
  const [activeTrainingTarget, setActiveTrainingTarget] = useState<string | null>(null);

  useEffect(() => {
    if (!needsSessionCheck) {
      setSessionCheckDone(true);
      return undefined;
    }
    let cancelled = false;
    setSessionCheckDone(false);
    void Promise.all([loadActiveAthleteSession(), loadPlayerSession()])
      .then(async ([athleteSession, playerSession]) => {
        const trainingTarget = athleteSession
          ? await loadActiveTrainingResumeTarget(athleteSession).catch(() => null)
          : null;
        if (cancelled) return;
        setHasActiveAthleteSession(Boolean(athleteSession));
        setHasActivePlayerSession(Boolean(playerSession));
        setActiveTrainingTarget(trainingTarget);
        setSessionCheckDone(true);
      })
      .catch(() => {
        if (cancelled) return;
        setHasActiveAthleteSession(false);
        setHasActivePlayerSession(false);
        setActiveTrainingTarget(null);
        setSessionCheckDone(true);
      });
    return () => {
      cancelled = true;
    };
  }, [needsSessionCheck]);

  if (!sessionCheckDone) {
    return <MobileBootScreen tone="info" message="正在检查队员登录状态…" />;
  }
  return (
    <Navigate
      to={resolvePlayerHomeTarget(
        view,
        hasActiveAthleteSession,
        hasActivePlayerSession,
        activeTrainingTarget,
      )}
      replace
    />
  );
}

export function PendingCleanupRetryScreen({
  onRetry,
  error,
}: {
  onRetry: () => void;
  error?: unknown;
}) {
  return (
    <main
      data-route="pending-cleanup-retry"
      className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-5 py-10"
    >
      <p className="text-xs font-semibold uppercase tracking-widest text-slate-500">校园定向</p>
      <h1 role="alert" className="text-lg font-bold text-[#A22D25]">
        本机参赛记录清理未完成
      </h1>
      <p className="text-sm text-slate-600">
        为避免旧场次记录重新出现，请重试清理。清理完成前不会进入任何比赛页面或展示旧成绩。
      </p>
      {error ? (
        <p className="text-xs text-slate-500" data-cleanup-error="true">
          清理仍未完成，请检查本机存储空间后重试。
        </p>
      ) : null}
      <button
        type="button"
        onClick={onRetry}
        className="rounded-xl bg-slate-900 px-4 py-3 text-sm font-semibold text-white"
      >
        重试清理
      </button>
    </main>
  );
}

function MobileBootScreen({ message, tone }: { message: string; tone: 'info' | 'error' }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-5 py-10">
      <p className="text-xs font-semibold uppercase tracking-widest text-slate-500">
        校园定向
      </p>
      <p
        role={tone === 'error' ? 'alert' : 'status'}
        className={tone === 'error' ? 'text-base font-bold text-[#A22D25]' : 'text-base text-slate-600'}
      >
        {message}
      </p>
    </main>
  );
}

function MobileRoutes({ elements = {} }: { elements?: MobileRouteElements }) {
  const [runtime, retryCleanup] = usePlayerRuntime();

  if (!runtime) {
    return <MobileBootScreen tone="info" message="正在读取本机参赛记录…" />;
  }
  if (runtime.cleanupError) {
    return <PendingCleanupRetryScreen onRetry={retryCleanup} error={runtime.cleanupError} />;
  }
  if (runtime.startupError) {
    return (
      <MobileBootScreen
        tone="error"
        message="本机参赛记录读取失败。为避免覆盖已有记录，本次不写入任何数据。请重启 App，仍失败请联系工作人员。"
      />
    );
  }

  const wired: MobileRouteElements = {
    join: <JoinPage />,
    athleteLogin: <AthleteLoginPage />,
    hub: <AthleteHubPage />,
    lobby: (
      <LobbyPage startRun={(session) => startRunWithRuntime(runtime, session)} />
    ),
    race: <RacePage store={runtime.store} />,
    upload: (
      <UploadPage
        store={runtime.store}
        queue={runtime.queue ?? undefined}
        trackQueue={runtime.trackQueue ?? undefined}
      />
    ),
    result: <ResultPage />,
    settings: <SettingsPage />,
    trainingCourses: <TrainingCoursesPage />,
    trainingRun: <TrainingRunPage />,
    trainingUpload: <TrainingUploadPage />,
    trainingResult: <TrainingResultPage />,
    adminLogin: <AdminLoginPage />,
    adminSurvey: <AdminSurveyPage />,
    adminMonitor: <AdminMonitorPage />,
    adminClockReviews: <AdminClockReviewsPage />,
    adminAppeals: <AdminAppealsPage />,
    adminRunReview: <AdminRunReviewPage />,
    adminEndEvent: <AdminEndEventPage />,
    adminLeaderboard: <AdminLeaderboardPage />,
    ...elements,
  };

  return (
    <Routes>
      <Route path="/" element={<PlayerHomeRedirect runtime={runtime} />} />
      <Route path={MOBILE_ROUTES.JOIN} element={wired.join} />
      <Route path={MOBILE_ROUTES.ATHLETE_LOGIN} element={wired.athleteLogin} />
      <Route path={MOBILE_ROUTES.HUB} element={wired.hub} />
      <Route path={MOBILE_ROUTES.LOBBY} element={wired.lobby} />
      <Route path={MOBILE_ROUTES.RACE} element={wired.race} />
      <Route path={MOBILE_ROUTES.UPLOAD} element={wired.upload} />
      <Route path={MOBILE_ROUTES.RESULT} element={wired.result} />
      <Route path={MOBILE_ROUTES.SETTINGS} element={wired.settings} />
      <Route path={MOBILE_ROUTES.TRAINING_COURSES} element={wired.trainingCourses} />
      <Route path={MOBILE_ROUTES.TRAINING_RUN} element={wired.trainingRun} />
      <Route path={MOBILE_ROUTES.TRAINING_UPLOAD} element={wired.trainingUpload} />
      <Route path={MOBILE_ROUTES.TRAINING_RESULT} element={wired.trainingResult} />
      <Route
        path={MOBILE_ROUTES.ADMIN_LOGIN}
        element={
          wired.adminLogin ?? (
            <MobileRoutePlaceholder
              title="现场管理员 PIN 登录"
              route={MOBILE_ROUTES.ADMIN_LOGIN}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_SURVEY}
        element={
          wired.adminSurvey ?? (
            <MobileRoutePlaceholder
              title="离线采集点位"
              route={MOBILE_ROUTES.ADMIN_SURVEY}
              owner="IMG-3"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_MONITOR}
        element={
          wired.adminMonitor ?? (
            <MobileRoutePlaceholder
              title="现场赛事看板"
              route={MOBILE_ROUTES.ADMIN_MONITOR}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_CLOCK_REVIEWS}
        element={
          wired.adminClockReviews ?? (
            <MobileRoutePlaceholder
              title="待核时列表"
              route={MOBILE_ROUTES.ADMIN_CLOCK_REVIEWS}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_APPEALS}
        element={
          wired.adminAppeals ?? (
            <MobileRoutePlaceholder
              title="待处理申诉列表"
              route={MOBILE_ROUTES.ADMIN_APPEALS}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_RUN_REVIEW}
        element={
          wired.adminRunReview ?? (
            <MobileRoutePlaceholder
              title="成绩仲裁与补跑 OCR"
              route={MOBILE_ROUTES.ADMIN_RUN_REVIEW}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_END_EVENT}
        element={
          wired.adminEndEvent ?? (
            <MobileRoutePlaceholder
              title="关赛与名单确认"
              route={MOBILE_ROUTES.ADMIN_END_EVENT}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_LEADERBOARD}
        element={
          wired.adminLeaderboard ?? (
            <MobileRoutePlaceholder
              title="赛事排行榜"
              route={MOBILE_ROUTES.ADMIN_LEADERBOARD}
              owner="M4-2"
            />
          )
        }
      />
      <Route path="*" element={<PlayerHomeRedirect runtime={runtime} />} />
    </Routes>
  );
}

function ExitNavigatorBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    setExitNavigator((to, options) => navigate(to, options));
    return () => setExitNavigator(null);
  }, [navigate]);
  return null;
}

export default function MobileRouter({ elements }: { elements?: MobileRouteElements }) {
  return (
    <BrowserRouter>
      <MobileThemeProvider>
        <ExitNavigatorBridge />
        <MobileRoutes elements={elements} />
      </MobileThemeProvider>
    </BrowserRouter>
  );
}
