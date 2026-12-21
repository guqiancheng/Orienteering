import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Award,
  CalendarClock,
  ChevronRight,
  Dumbbell,
  MapPinned,
  KeyRound,
  LogOut,
  QrCode,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldCheck,
  Timer,
  UserRound,
} from 'lucide-react';
import { Navigate, useNavigate } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import { MOBILE_ROUTES } from '../paths';
import BatteryOptimizationCard from '../components/BatteryOptimizationCard';
import { getRaceStore } from '../race';
import {
  invalidateAthleteSessionIfCurrent,
  isSameAthleteSession,
  loadActiveAthleteSession,
  loadActiveRunCredentials,
  loadAthleteHistoryCache,
  saveAthleteHistoryCache,
  type ActiveRunCredentials,
  type AthleteHistoryCache,
  type AthleteRunSummary,
  type AthleteSession,
} from '../session/athleteSession';
import { savePlayerSession } from '../session/playerSession';
import {
  loadActiveTrainingState,
  trainingResumeRoute,
  type TrainingState,
} from '../training';
import { logoutMemberMode } from './exitFlow';

type AthleteRunDetail = components['schemas']['AthleteRunDetailResponse'];
type ControlResultItem = components['schemas']['ControlResultItem'];

export function formatSummaryDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const totalTenths = Math.round(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const body = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
  return hours > 0 ? `${hours}:${body}` : body;
}

export function formatSummaryTime(ms: number | null | undefined): string {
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

export function describeSummaryStatus(item: AthleteRunSummary): string {
  if (item.kind === 'TRAINING') {
    if (item.expired) return '已过期未交卷';
    if (item.training_status === 'IN_PROGRESS') return '训练进行中';
    if (item.training_status === 'ABANDONED') return '训练已放弃';
    if (item.outcome === 'VALID') return '训练有效';
    if (item.outcome === 'INVALID') return '训练无效';
    if (item.outcome === 'ABANDONED') return '训练已放弃';
    return '训练已提交';
  }
  if (item.outcome === 'VALID') return '成绩有效';
  if (item.outcome === 'INVALID') return '成绩无效';
  if (item.outcome === 'ABANDONED') return '已弃权';
  if (item.outcome === 'DNF') return '未完赛';
  if (item.outcome === 'INCOMPLETE_UPLOAD') return '照片未传齐';
  return '尚未出分';
}

function summaryStatusTone(item: AthleteRunSummary): 'success' | 'warning' | 'danger' | 'neutral' {
  const outcome = item.outcome;
  if (outcome === 'VALID') return 'success';
  if (outcome === 'INVALID') return 'danger';
  if (outcome === 'ABANDONED' || outcome === 'DNF' || outcome === 'INCOMPLETE_UPLOAD') {
    return 'warning';
  }
  if (item.kind === 'TRAINING' && item.expired) return 'warning';
  return 'neutral';
}

export function describeAthleteSyncError(error: unknown): string {
  if (!isApiClientError(error)) {
    return '暂时无法联网同步，当前显示本机已缓存的历史摘要。';
  }
  if (error.status === 401 || error.status === 403) {
    return '队员登录凭证已失效，请重新登录。';
  }
  return '暂时无法联网同步，当前显示本机已缓存的历史摘要。';
}

export function describeAthleteDetailError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.status === 403) return '该记录不属于当前登录队员账号。';
    if (error.status === 404) return '未找到该场次记录。';
    if (error.status === 401) return '登录凭证已失效，请重新登录。';
    return '读取单场详情失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

function formatControlStatus(control: ControlResultItem): string {
  if (control.passed) return '通过';
  if (control.failure_reason === 'MISSING') return '缺件';
  if (control.failure_reason === 'NOT_PASSED') return '未通过';
  if (control.failure_reason === 'OUT_OF_ORDER') return '顺序错误';
  return control.status_text || '未通过';
}

export interface AthleteHubPageProps {
  initialSession?: AthleteSession | null;
  initialCache?: AthleteHistoryCache | null;
  initialActiveCredentials?: ActiveRunCredentials | null;
}

export default function AthleteHubPage({
  initialSession,
  initialCache,
  initialActiveCredentials,
}: AthleteHubPageProps = {}) {
  const navigate = useNavigate();
  const [session, setSession] = useState<AthleteSession | null>(initialSession ?? null);
  const [sessionLoaded, setSessionLoaded] = useState(initialSession !== undefined);
  const [activeCredentials, setActiveCredentials] = useState<ActiveRunCredentials | null>(
    initialActiveCredentials ?? null,
  );
  const [items, setItems] = useState<AthleteRunSummary[]>(initialCache?.items ?? []);
  const [syncedAt, setSyncedAt] = useState<number | null>(initialCache?.syncedAt ?? null);
  const [syncState, setSyncState] = useState<'idle' | 'syncing' | 'synced' | 'offline' | 'auth-error'>(
    'idle',
  );
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [activeTraining, setActiveTraining] = useState<TrainingState | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailItem, setDetailItem] = useState<AthleteRunSummary | null>(null);
  const [detail, setDetail] = useState<AthleteRunDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [posterLoading, setPosterLoading] = useState(false);
  const [posterError, setPosterError] = useState<string | null>(null);
  const posterUrlRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  const syncAbortRef = useRef<AbortController | null>(null);
  const syncSequenceRef = useRef(0);
  const sessionIdentityRef = useRef<AthleteSession | null>(initialSession ?? null);
  const precheckCapsuleRef = useRef<HTMLElement | null>(null);
  const precheckCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!session) return undefined;
    const container = precheckCapsuleRef.current;
    const canvas = precheckCanvasRef.current;
    if (!container || !canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const state = { w: 360, h: 120, px: 180, py: 60, down: false, bw: 0, bh: 0 };
    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    let reduced = mediaQuery?.matches ?? false;
    let rafId: number | null = null;
    let last = 0;
    let t = 0;

    const fit = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const bw = Math.floor(rect.width * dpr);
      const bh = Math.floor(rect.height * dpr);
      state.w = rect.width;
      state.h = rect.height;
      if (bw !== state.bw || bh !== state.bh) {
        state.bw = bw;
        state.bh = bh;
        canvas.width = bw;
        canvas.height = bh;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    };

    const renderFrame = () => {
      fit();
      ctx.clearRect(0, 0, state.w, state.h);
      const gap = 30;
      for (let y = 16; y < state.h; y += gap) {
        for (let x = 16; x < state.w; x += gap) {
          const dx = state.px - x;
          const dy = state.py - y;
          const d = Math.hypot(dx, dy);
          let angle = -Math.PI / 2 + Math.sin(x * 0.03 + t) * 0.14;
          let energy = 0;
          if (d < 130) {
            energy = 1 - d / 130;
            angle = Math.atan2(dy, dx) + (state.down ? 1.1 : 0);
          }
          const nx = Math.cos(angle) * 8;
          const ny = Math.sin(angle) * 8;
          ctx.beginPath();
          ctx.moveTo(x - nx * 0.6, y - ny * 0.6);
          ctx.lineTo(x, y);
          ctx.strokeStyle = 'rgba(148,226,213,0.22)';
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x + nx, y + ny);
          ctx.strokeStyle =
            energy > 0.2
              ? `rgba(255,90,31,${(0.45 + energy * 0.55).toFixed(2)})`
              : 'rgba(255,90,31,0.3)';
          ctx.lineWidth = 1.2 + energy;
          ctx.stroke();
        }
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (now: number) => {
      if (reduced || document.visibilityState !== 'visible') {
        rafId = null;
        return;
      }
      rafId = window.requestAnimationFrame(tick);
      if (now - last < 33) return;
      last = now;
      t += 0.03;
      renderFrame();
    };

    const startLoop = () => {
      if (reduced || document.visibilityState !== 'visible' || rafId !== null) return;
      last = 0;
      rafId = window.requestAnimationFrame(tick);
    };

    const updatePointer = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      state.px = event.clientX - rect.left;
      state.py = event.clientY - rect.top;
    };

    const handlePointerDown = (event: PointerEvent) => {
      state.down = true;
      updatePointer(event);
      if (reduced) renderFrame();
    };
    const handlePointerMove = (event: PointerEvent) => {
      updatePointer(event);
    };
    const handlePointerUp = () => {
      state.down = false;
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        startLoop();
      } else {
        stopLoop();
      }
    };
    const handleMotionChange = (event: MediaQueryListEvent) => {
      reduced = event.matches;
      if (reduced) {
        stopLoop();
        renderFrame();
      } else {
        startLoop();
      }
    };

    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    document.addEventListener('visibilitychange', handleVisibility);
    mediaQuery?.addEventListener?.('change', handleMotionChange);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        fit();
        if (reduced) renderFrame();
      });
      resizeObserver.observe(container);
    } else {
      window.addEventListener('resize', fit);
    }

    renderFrame();
    startLoop();

    return () => {
      stopLoop();
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      document.removeEventListener('visibilitychange', handleVisibility);
      mediaQuery?.removeEventListener?.('change', handleMotionChange);
      if (resizeObserver) {
        resizeObserver.disconnect();
      } else {
        window.removeEventListener('resize', fit);
      }
    };
  }, [session]);

  const revokePoster = useCallback(() => {
    if (posterUrlRef.current) {
      URL.revokeObjectURL(posterUrlRef.current);
      posterUrlRef.current = null;
    }
    setPosterUrl(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      syncSequenceRef.current += 1;
      syncAbortRef.current?.abort();
      syncAbortRef.current = null;
      if (posterUrlRef.current) {
        URL.revokeObjectURL(posterUrlRef.current);
        posterUrlRef.current = null;
      }
    };
  }, []);

  const syncHistory = useCallback(async (target: AthleteSession) => {
    const sequence = (syncSequenceRef.current += 1);
    syncAbortRef.current?.abort();
    const controller = new AbortController();
    syncAbortRef.current = controller;
    const isStillCurrent = () =>
      mountedRef.current &&
      syncSequenceRef.current === sequence &&
      sessionIdentityRef.current !== null &&
      isSameAthleteSession(sessionIdentityRef.current, target);

    setSyncState('syncing');
    setSyncMessage(null);
    try {
      const response = await apiClient.request('get', '/api/v1/athlete/runs', {
        token: target.token,
        signal: controller.signal,
      });
      if (!isStillCurrent()) return;
      const next = response.items ?? [];
      const saved = await saveAthleteHistoryCache(
        target.serverInstanceId,
        target.athlete.id,
        next,
      );
      if (!isStillCurrent()) return;
      setItems(next);
      setSyncedAt(saved.syncedAt);
      setSyncState('synced');
    } catch (error) {
      if (!isStillCurrent()) return;
      if (isApiClientError(error) && (error.status === 401 || error.status === 403)) {
        const cleared = await invalidateAthleteSessionIfCurrent(
          target,
          isStillCurrent,
        ).catch(() => false);
        if (!isStillCurrent()) return;
        if (cleared) {
          sessionIdentityRef.current = null;
          setSession(null);
          setSyncState('auth-error');
        } else {
          setSyncState('offline');
          setSyncMessage('当前队员登录状态已变化，请重新进入队员主页。');
        }
        return;
      }
      setSyncState('offline');
      setSyncMessage(describeAthleteSyncError(error));
    } finally {
      if (syncAbortRef.current === controller) {
        syncAbortRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    if (initialSession !== undefined) {
      sessionIdentityRef.current = initialSession;
      if (initialSession && initialActiveCredentials === undefined) {
        let credsCancelled = false;
        void loadActiveRunCredentials(
          initialSession.serverInstanceId,
          initialSession.athlete.id,
        )
          .then((creds) => {
            if (!credsCancelled) setActiveCredentials(creds);
          })
          .catch(() => undefined);
        if (initialCache === undefined) {
          let cancelled = false;
          void loadAthleteHistoryCache(initialSession.serverInstanceId, initialSession.athlete.id)
            .then((cached) => {
              if (!cancelled && cached) {
                setItems(cached.items);
                setSyncedAt(cached.syncedAt);
              }
            })
            .catch(() => undefined);
          return () => {
            cancelled = true;
            credsCancelled = true;
          };
        }
        return () => {
          credsCancelled = true;
        };
      }
      if (initialSession && initialCache === undefined) {
        let cancelled = false;
        void loadAthleteHistoryCache(initialSession.serverInstanceId, initialSession.athlete.id)
          .then((cached) => {
            if (!cancelled && cached) {
              setItems(cached.items);
              setSyncedAt(cached.syncedAt);
            }
          })
          .catch(() => undefined);
        return () => {
          cancelled = true;
        };
      }
      return undefined;
    }

    let cancelled = false;
    void (async () => {
      const active = await loadActiveAthleteSession().catch(() => null);
      if (cancelled) return;
      if (!active) {
        sessionIdentityRef.current = null;
        setSession(null);
        setSessionLoaded(true);
        return;
      }
      sessionIdentityRef.current = active;
      setSession(active);
      const [cached, creds] = await Promise.all([
        loadAthleteHistoryCache(active.serverInstanceId, active.athlete.id).catch(() => null),
        loadActiveRunCredentials(active.serverInstanceId, active.athlete.id).catch(() => null),
      ]);
      if (cancelled) return;
      if (cached) {
        setItems(cached.items);
        setSyncedAt(cached.syncedAt);
      }
      setActiveCredentials(creds);
      setSessionLoaded(true);
      void syncHistory(active);
    })();
    return () => {
      cancelled = true;
    };
  }, [initialActiveCredentials, initialCache, initialSession, syncHistory]);

  const openRaceDetail = async (item: AthleteRunSummary) => {
    if (!session) return;
    setDetailOpen(true);
    setDetailItem(item);
    setDetail(null);
    setDetailError(null);
    setPosterError(null);
    revokePoster();
    setDetailLoading(true);
    try {
      const response = await apiClient.request('get', '/api/v1/athlete/runs/{run_id}', {
        pathParams: { run_id: item.id },
        token: session.token,
      });
      setDetail(response);
    } catch (error) {
      setDetailError(describeAthleteDetailError(error));
    } finally {
      setDetailLoading(false);
    }
  };

  const loadPoster = async (runId: number) => {
    if (!session) return;
    setPosterLoading(true);
    setPosterError(null);
    try {
      const blob = await apiClient.fetchBinary('/api/v1/athlete/runs/{run_id}/poster.png', {
        pathParams: { run_id: runId },
        token: session.token,
      });
      revokePoster();
      const url = URL.createObjectURL(blob);
      posterUrlRef.current = url;
      setPosterUrl(url);
    } catch (error) {
      setPosterError(
        isApiClientError(error) && error.status === 401
          ? '登录凭证已失效，请重新登录。'
          : '生成个人战报失败，请稍后重试。',
      );
    } finally {
      setPosterLoading(false);
    }
  };

  const confirmLogout = async () => {
    setLogoutBusy(true);
    setLogoutError(null);
    syncSequenceRef.current += 1;
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
    try {
      await logoutMemberMode({
        memberSession: session,
        handle: getRaceStore(),
        navigate: (to, options) => navigate(to, options),
      });
      sessionIdentityRef.current = null;
      setActiveCredentials(null);
      setLogoutOpen(false);
    } catch {
      setLogoutError('退出失败：无法清除本机队员会话，请重试。');
    } finally {
      setLogoutBusy(false);
    }
  };

  useEffect(() => {
    if (!session) {
      setActiveTraining(null);
      return undefined;
    }
    let cancelled = false;
    void loadActiveTrainingState(session)
      .then((state) => {
        if (!cancelled) setActiveTraining(state);
      })
      .catch(() => {
        if (!cancelled) setActiveTraining(null);
      });
    return () => {
      cancelled = true;
    };
  }, [session]);

  const resumeActiveRun = async () => {
    if (!activeCredentials) return;
    await savePlayerSession({
      ...activeCredentials.session,
      entryMode: 'MEMBER',
      athleteId: activeCredentials.athleteId,
      serverInstanceId: activeCredentials.serverInstanceId,
    });
    navigate(MOBILE_ROUTES.LOBBY);
  };

  if (!sessionLoaded) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 bg-mobile-bg text-mobile-ink">
        <p className="text-base text-mobile-muted">正在读取队员会话…</p>
      </main>
    );
  }

  if (!session) {
    return <Navigate to={MOBILE_ROUTES.JOIN} replace />;
  }

  const athlete = session.athlete;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="mobile-topo-banner -mx-4 -mt-6 flex items-center justify-between gap-3 px-4 pb-5 pt-6">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-11 w-11 items-center justify-center rounded-full border-2 border-mobile-telemetry-accent text-mobile-telemetry-accent"
          >
            <UserRound size={22} />
          </span>
          <div>
            <p className="text-xs font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              MEMBER MODE
            </p>
            <p className="text-lg font-bold leading-tight text-mobile-telemetry-ink">
              {athlete.name}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            className="h-12 w-12 px-0"
            aria-label="刷新个人历史"
            onClick={() => void syncHistory(session)}
            disabled={syncState === 'syncing'}
          >
            <RefreshCw size={20} aria-hidden="true" />
          </Button>
          <Button
            variant="secondary"
            className="h-12 w-12 px-0"
            aria-label="打开设置"
            onClick={() => navigate(MOBILE_ROUTES.SETTINGS)}
          >
            <SettingsIcon size={20} aria-hidden="true" />
          </Button>
        </div>
      </header>

      <section
        ref={precheckCapsuleRef}
        aria-label="赛前预检罗盘胶囊"
        className="mobile-precheck-capsule flex min-h-[120px] flex-col justify-between p-4"
      >
        <canvas
          ref={precheckCanvasRef}
          aria-hidden="true"
          data-testid="hub-compass-canvas"
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
        <div className="relative z-10 flex items-center justify-between gap-2 text-xs">
          <span className="font-bold" style={{ color: 'var(--mobile-north)' }}>
            ● 赛前罗盘预检
          </span>
          <span className="font-mono font-semibold text-mobile-telemetry-accent">
            {activeCredentials ? '有在途比赛' : activeTraining ? '有在途训练' : '待命就绪'}
          </span>
        </div>
        <div className="relative z-10 mt-3">
          <p className="font-mono text-lg font-extrabold tracking-tight text-mobile-telemetry-ink">
            {athlete.member_code}
            {athlete.group_name ? ` · ${athlete.group_name}` : ''}
          </p>
          <p className="mt-0.5 text-xs text-mobile-telemetry-muted">
            已同步 {items.length} 条记录 · 滑动可轻摆磁针阵列
          </p>
        </div>
      </section>

      <BatteryOptimizationCard />

      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-semibold tracking-wide text-mobile-muted">当前登录队员</p>
            <p className="mt-1 text-lg font-bold">{athlete.name}</p>
            <p className="mt-1 text-sm text-mobile-muted">
              队员编号 {athlete.member_code}
              {athlete.group_name ? ` · ${athlete.group_name}` : ''}
            </p>
          </div>
          <Badge tone={syncState === 'synced' ? 'success' : 'neutral'}>
            {syncState === 'syncing'
              ? '同步中'
              : syncState === 'synced'
                ? '已同步'
                : syncState === 'offline'
                  ? '离线缓存'
                  : '已登录'}
          </Badge>
        </div>
        <p className="mt-3 text-xs leading-5 text-mobile-muted">
          {syncedAt
            ? `最近同步：${formatSummaryTime(syncedAt)} · 历史摘要按「服务器 + 队员账号」隔离保存在本机。`
            : '尚未同步个人历史摘要；联网后会自动从服务器刷新。'}
        </p>
        {syncMessage ? (
          <p role="alert" className="mt-2 text-sm font-bold text-mobile-warning">
            {syncMessage}
          </p>
        ) : null}
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <Button
            variant="secondary"
            onClick={() => navigate(MOBILE_ROUTES.TRAINING_COURSES)}
          >
            <Dumbbell size={18} aria-hidden="true" />
            训练库
          </Button>
          <Button onClick={() => navigate(MOBILE_ROUTES.JOIN)}>
            <QrCode size={18} aria-hidden="true" />
            扫码参赛
          </Button>
        </div>
      </Card>

      {activeCredentials ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                进行中的参赛记录
              </p>
              <p className="mt-1 text-lg font-bold">
                {activeCredentials.session.eventName}
              </p>
              <p className="mt-1 text-sm text-mobile-muted">
                {activeCredentials.session.playerName || '未命名选手'} · 参赛号{' '}
                {activeCredentials.session.bib || '—'}
              </p>
            </div>
            <Badge tone="success">队员模式</Badge>
          </div>
          <Button className="mt-3 w-full" onClick={() => void resumeActiveRun()}>
            <Timer size={18} aria-hidden="true" />
            返回候赛继续参赛记录
          </Button>
        </Card>
      ) : null}

      {activeTraining ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                进行中的赛后训练
              </p>
              <p className="mt-1 text-lg font-bold">{activeTraining.eventName}</p>
              <p className="mt-1 text-sm text-mobile-muted">
                {activeTraining.phase === 'result'
                  ? '训练结果与个人海报'
                  : activeTraining.phase === 'upload'
                    ? '正在提交训练记录与轨迹'
                    : `纸质图 GPS 打卡 · 已记录 ${activeTraining.attempts.length} 次`}
              </p>
            </div>
            <Badge tone="warning">训练中</Badge>
          </div>
          <Button
            className="mt-3 w-full"
            onClick={() => navigate(trainingResumeRoute(activeTraining))}
          >
            <MapPinned size={18} aria-hidden="true" />
            继续训练
          </Button>
        </Card>
      ) : null}

      <Card className="p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Award size={20} className="text-mobile-primary" aria-hidden="true" />
            <h2 className="text-lg font-bold">个人历史摘要</h2>
          </div>
          <span className="text-xs text-mobile-muted">{items.length} 条</span>
        </div>

        {items.length === 0 ? (
          <p className="mt-3 text-base leading-6 text-mobile-muted">
            暂无正式赛或训练记录。联网同步后，个人成绩与训练摘要会显示在这里。
          </p>
        ) : (
          <ul className="mt-3 grid gap-3">
            {items.map((item) => (
              <li
                key={`${item.kind}-${item.id}`}
                className="rounded-xl border border-mobile-divider bg-mobile-surface-2 p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="neutral">{item.kind === 'RACE' ? '正式赛' : '训练'}</Badge>
                      <Badge tone={item.entry_mode === 'MEMBER' ? 'success' : 'neutral'}>
                        {item.entry_mode === 'MEMBER' ? '队员模式' : '轻量模式'}
                      </Badge>
                      {item.provisional ? <Badge tone="warning">暂定</Badge> : null}
                      {item.expired ? <Badge tone="warning">已过期</Badge> : null}
                    </div>
                    <p className="mt-1.5 font-bold leading-tight">{item.event_name}</p>
                    <p className="mt-1 text-sm text-mobile-muted">
                      {describeSummaryStatus(item)} · 用时 {formatSummaryDuration(item.effective_duration_ms ?? item.duration_ms)}
                      {item.kind === 'RACE' && item.rank ? ` · 第 ${item.rank} 名` : ''}
                    </p>
                    <p className="mt-1 flex items-center gap-1 text-xs text-mobile-muted">
                      <CalendarClock size={14} aria-hidden="true" />
                      {formatSummaryTime(
                        item.finished_at_device ??
                          item.result_ready_at ??
                          item.started_at_device ??
                          item.prepared_at,
                      )}
                    </p>
                  </div>
                  <Badge
                    tone={summaryStatusTone(item)}
                    className="shrink-0 whitespace-nowrap"
                  >
                    {describeSummaryStatus(item)}
                  </Badge>
                </div>
                {item.kind === 'RACE' ? (
                  <Button
                    variant="secondary"
                    className="mt-3 w-full"
                    onClick={() => void openRaceDetail(item)}
                  >
                    <Timer size={16} aria-hidden="true" />
                    查看单场详情与个人战报
                    <ChevronRight size={16} aria-hidden="true" />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-xs leading-5 text-mobile-muted">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        <p>
          本机只保存个人历史摘要，不保存照片或轨迹文件。切换服务器后历史缓存按服务器实例与队员账号分别隔离；轻量扫码报名不写入本机历史。
        </p>
      </div>

      <Button
        variant="secondary"
        onClick={() => {
          setLogoutError(null);
          setLogoutOpen(true);
        }}
      >
        <LogOut size={18} aria-hidden="true" />
        退出队员模式
      </Button>

      <Dialog
        open={logoutOpen}
        onOpenChange={(next) => {
          if (!logoutBusy) setLogoutOpen(next);
        }}
        title="退出队员模式"
        description="退出后将立即清除本机队员登录会话与未闭环参赛凭证，但保留已同步的个人历史摘要缓存与待发退出通知；需重新登录同一队员账号后才能再次查看。"
        cancelLabel="留在队员主页"
        actions={
          <Button variant="danger" onClick={() => void confirmLogout()} disabled={logoutBusy}>
            {logoutBusy ? '正在退出…' : '确认退出队员模式'}
          </Button>
        }
      >
        {logoutError ? (
          <p role="alert" className="text-sm font-bold text-mobile-danger">
            {logoutError}
          </p>
        ) : (
          <p className="text-sm leading-5 text-mobile-muted">
            轻量模式不保留本机历史记录，退出后将回到扫码报名页。
          </p>
        )}
      </Dialog>

      <Dialog
        open={detailOpen}
        onOpenChange={(next) => {
          if (!next) {
            setDetailOpen(false);
            revokePoster();
          }
        }}
        title={detailItem ? `${detailItem.event_name} · 单场详情` : '单场详情'}
        description="查看该场正式赛的得分点明细与个人战报。"
        cancelLabel="关闭"
        actions={
          detailItem ? (
            <Button
              onClick={() => void loadPoster(detailItem.id)}
              disabled={posterLoading}
            >
              {posterLoading ? '正在生成…' : '生成个人战报'}
            </Button>
          ) : undefined
        }
      >
        <div className="grid gap-3 text-sm">
          {detailLoading ? <p className="text-mobile-muted">正在读取单场详情…</p> : null}
          {detailError ? (
            <p role="alert" className="font-bold text-mobile-danger">
              {detailError}
            </p>
          ) : null}
          {detail ? (
            <div className="grid gap-2">
              <p className="text-base font-bold">
                {detail.event_name} · {detail.player_name}
                {detail.bib ? `（参赛号 ${detail.bib}）` : ''}
              </p>
              <p className="text-mobile-muted">
                结果：{describeSummaryStatus({ ...detailItem!, ...detail } as AthleteRunSummary)} · 用时{' '}
                {formatSummaryDuration(detail.approved_duration_ms ?? detail.duration_ms)}
              </p>
              <p className="text-mobile-muted">
                上传进度：已收 {detail.uploaded_count}/{detail.expected_count} 个打卡点
                {detail.missing && detail.missing.length > 0
                  ? ` · 缺件 ${detail.missing.length} 项`
                  : ''}
              </p>
              {detail.controls && detail.controls.length > 0 ? (
                <ul className="grid gap-1.5">
                  {detail.controls.map((control) => (
                    <li
                      key={control.seq}
                      className="flex items-center justify-between gap-2 rounded-lg border border-mobile-divider bg-mobile-surface-2 px-3 py-2"
                    >
                      <span className="font-semibold">
                        第 {control.seq} 点
                        {control.expected_code ? ` · ${control.expected_code}` : ''}
                      </span>
                      <Badge tone={control.passed ? 'success' : 'danger'}>
                        {formatControlStatus(control)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-mobile-muted">
                  {detail.outcome === 'VALID'
                    ? '逐点明细将在核验出分后显示。'
                    : '该场次尚未出分，暂无逐点结果。'}
                </p>
              )}
            </div>
          ) : null}
          {posterError ? (
            <p role="alert" className="font-bold text-mobile-danger">
              {posterError}
            </p>
          ) : null}
          {posterUrl ? (
            <figure className="grid gap-2">
              <img
                src={posterUrl}
                alt="个人战报"
                className="w-full rounded-xl border border-mobile-divider"
              />
              <figcaption className="text-xs text-mobile-muted">
                个人战报由服务器即时生成，仅在本机预览，不保存到服务器媒体目录。
              </figcaption>
            </figure>
          ) : null}
        </div>
      </Dialog>

      <div className="flex items-center gap-2 text-xs text-mobile-muted">
        <KeyRound size={16} aria-hidden="true" />
        <p>队员会话与登录时的服务器绑定；切换服务器需重新登录该服务器的队员账号。</p>
      </div>
    </main>
  );
}
