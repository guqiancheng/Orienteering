import { useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { useStore } from 'zustand';
import { apiClient } from '../shared/api';
import type { components } from '../shared/api/schema';
import { readClockSnapshot } from './native/clock';
import JoinPage, { applyStoredServerUrl, type PlayerSession } from './pages/JoinPage';
import LobbyPage from './pages/LobbyPage';
import RacePage from './pages/RacePage';
import ResultPage from './pages/ResultPage';
import SettingsPage from './pages/SettingsPage';
import UploadPage from './pages/UploadPage';
import AdminAppealsPage from './pages/admin/AdminAppealsPage';
import AdminClockReviewsPage from './pages/admin/AdminClockReviewsPage';
import AdminEndEventPage from './pages/admin/AdminEndEventPage';
import AdminLeaderboardPage from './pages/admin/AdminLeaderboardPage';
import AdminLoginPage from './pages/admin/AdminLoginPage';
import AdminMonitorPage from './pages/admin/AdminMonitorPage';
import AdminRunReviewPage from './pages/admin/AdminRunReviewPage';
import {
  createRaceApi,
  createUploadQueue,
  getRaceStore,
  installRaceCameraRecovery,
  type RaceApi,
  type RaceStoreHandle,
  type UploadQueue,
} from './race';

/**
 * Frozen Mobile App route table established in M1-1.
 * M3-3 wires the player pages into these paths; M4-2 later takes over the admin routes
 * without registering duplicate route trees.
 */
export const MOBILE_ROUTES = {
  JOIN: '/join',
  LOBBY: '/lobby',
  RACE: '/race',
  UPLOAD: '/upload',
  RESULT: '/result',
  SETTINGS: '/settings',
  ADMIN_LOGIN: '/admin/login',
  ADMIN_MONITOR: '/admin/events/:eventId/monitor',
  ADMIN_CLOCK_REVIEWS: '/admin/events/:eventId/clock-reviews',
  ADMIN_APPEALS: '/admin/events/:eventId/appeals',
  ADMIN_RUN_REVIEW: '/admin/events/:eventId/runs/:runId/review',
  ADMIN_END_EVENT: '/admin/events/:eventId/end',
  ADMIN_LEADERBOARD: '/admin/events/:eventId/leaderboard',
} as const;

export interface MobileRouteElements {
  join?: ReactNode;
  lobby?: ReactNode;
  race?: ReactNode;
  upload?: ReactNode;
  result?: ReactNode;
  settings?: ReactNode;
  adminLogin?: ReactNode;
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
        Orienteering Mobile · {owner}
      </p>
      <h1 className="mt-2 text-2xl font-bold text-slate-900">{title}</h1>
      <p className="mt-2 text-sm text-slate-600">
        当前移动端路由已由 M1-1 冻结（<code>{route}</code>），页面实现将在 {owner} 接入。
      </p>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Player runtime (M3-2 engine + M3-1A contract)
// ---------------------------------------------------------------------------

type StartRunResponse = components['schemas']['StartRunResponse'];
type FinishIntentResponse = components['schemas']['FinishIntentResponse'];
type UploadAttemptResponse = components['schemas']['UploadAttemptResponse'];

function isMockPlayerApiEnabled(): boolean {
  return import.meta.env.VITE_PLAYER_API_MOCK === 'true';
}

/**
 * M3-1A 选手端接口尚未合入时的过渡实现。请求与 2xx 响应严格按冻结的
 * schema.d.ts 构造，不新增字段，也不模拟契约之外的状态码。
 */
function createMockRaceApi(): RaceApi {
  const startedAt = new Map<number, number>();
  const receivedAt = new Map<number, number>();
  const manifests = new Map<number, string[]>();
  const uploaded = new Map<number, Set<string>>();

  const missingFor = (runId: number): string[] => {
    const have = uploaded.get(runId) ?? new Set<string>();
    return (manifests.get(runId) ?? []).filter((id) => !have.has(id));
  };

  return {
    async start(runId): Promise<StartRunResponse> {
      const serverStartedAt = startedAt.get(runId) ?? Date.now();
      startedAt.set(runId, serverStartedAt);
      return { run_id: runId, phase: 'RUNNING', server_started_at: serverStartedAt };
    },

    async finishIntent(runId, _token, body): Promise<FinishIntentResponse> {
      const finishReceivedAt = receivedAt.get(runId) ?? Date.now();
      receivedAt.set(runId, finishReceivedAt);
      manifests.set(runId, [...body.expected_attempt_ids]);
      const missing = missingFor(runId);
      const emptyAbandon = body.type === 'ABANDONED' && body.expected_attempt_ids.length === 0;
      const have = uploaded.get(runId);
      return {
        run_id: runId,
        phase: emptyAbandon ? 'SUBMITTED' : 'FINISHING',
        finish_type: body.type,
        finish_received_at: finishReceivedAt,
        upload_state: emptyAbandon
          ? 'READY'
          : missing.length === 0
            ? 'VERIFYING'
            : have && have.size > 0
              ? 'UPLOADING'
              : 'FINISHING',
        missing,
        outcome: emptyAbandon ? 'ABANDONED' : null,
      };
    },

    async uploadAttempt(
      runId,
      _token,
      attemptId,
    ): Promise<Pick<UploadAttemptResponse, 'upload_state' | 'missing'>> {
      const have = uploaded.get(runId) ?? new Set<string>();
      have.add(attemptId);
      uploaded.set(runId, have);
      const missing = missingFor(runId);
      return {
        upload_state: missing.length === 0 ? 'VERIFYING' : 'UPLOADING',
        missing,
      };
    },
  };
}

export interface PlayerRuntime {
  store: RaceStoreHandle;
  queue: UploadQueue | null;
  /** Hydration or bootstrap failure; the app stays read-only and shows the reason. */
  startupError: unknown | null;
}

let runtimePromise: Promise<PlayerRuntime> | null = null;

async function createPlayerRuntime(): Promise<PlayerRuntime> {
  const store = getRaceStore();
  await applyStoredServerUrl();

  let startupError: unknown = null;
  try {
    await store.ready;
  } catch (error) {
    startupError = error ?? new Error('RACE_STORE_HYDRATION_FAILED');
  }
  if (startupError !== null) {
    return { store, queue: null, startupError };
  }

  const api = isMockPlayerApiEnabled() ? createMockRaceApi() : createRaceApi(apiClient);
  const queue = createUploadQueue({ store: store.store, api, ready: store.ready });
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

  return { store, queue, startupError: null };
}

function getPlayerRuntime(): Promise<PlayerRuntime> {
  if (!runtimePromise) {
    runtimePromise = createPlayerRuntime();
  }
  return runtimePromise;
}

function usePlayerRuntime(): PlayerRuntime | null {
  const [runtime, setRuntime] = useState<PlayerRuntime | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getPlayerRuntime()
      .then((value) => {
        if (!cancelled) setRuntime(value);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setRuntime({ store: getRaceStore(), queue: null, startupError: error });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return runtime;
}

/**
 * 起表入口：把 M3-4 会话写入 M3-2 raceStore，读取原子时钟快照后本地起表，
 * 随后交给队列静默上报 `POST /runs/{id}/start`。已起表时保持幂等，不重复生成快照。
 */
async function startRunWithRuntime(runtime: PlayerRuntime, session: PlayerSession): Promise<void> {
  const { store } = runtime;
  store.store.getState().applyJoinResult({
    event: {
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
  await store.flush();

  void runtime.queue?.start().catch(() => undefined);
}

function PlayerHomeRedirect({ runtime }: { runtime: PlayerRuntime }) {
  const view = useStore(runtime.store.store, (state) => state.view);
  const target =
    view === 'race' || view === 'confirm'
      ? MOBILE_ROUTES.RACE
      : view === 'upload'
        ? MOBILE_ROUTES.UPLOAD
        : view === 'result'
          ? MOBILE_ROUTES.RESULT
          : MOBILE_ROUTES.JOIN;
  return <Navigate to={target} replace />;
}

function MobileBootScreen({ message, tone }: { message: string; tone: 'info' | 'error' }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-5 py-10">
      <p className="text-xs font-semibold uppercase tracking-widest text-slate-500">
        Orienteering Mobile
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

export function MobileRoutes({ elements = {} }: { elements?: MobileRouteElements }) {
  const runtime = usePlayerRuntime();

  if (!runtime) {
    return <MobileBootScreen tone="info" message="正在读取本机参赛记录…" />;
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
    lobby: (
      <LobbyPage startRun={(session) => startRunWithRuntime(runtime, session)} />
    ),
    race: <RacePage store={runtime.store} />,
    upload: <UploadPage store={runtime.store} queue={runtime.queue ?? undefined} />,
    result: <ResultPage />,
    settings: <SettingsPage />,
    adminLogin: <AdminLoginPage />,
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
      <Route path={MOBILE_ROUTES.LOBBY} element={wired.lobby} />
      <Route path={MOBILE_ROUTES.RACE} element={wired.race} />
      <Route path={MOBILE_ROUTES.UPLOAD} element={wired.upload} />
      <Route path={MOBILE_ROUTES.RESULT} element={wired.result} />
      <Route path={MOBILE_ROUTES.SETTINGS} element={wired.settings} />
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
              title="结束比赛与受影响名单确认"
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

export default function MobileRouter({ elements }: { elements?: MobileRouteElements }) {
  return (
    <BrowserRouter>
      <MobileRoutes elements={elements} />
    </BrowserRouter>
  );
}
