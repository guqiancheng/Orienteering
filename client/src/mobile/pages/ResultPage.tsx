import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Image as ImageIcon,
  MapPin,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldAlert,
  Timer,
  XCircle,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { Badge, Button, Card, Dialog, HoldButton } from '../../shared/ui';
import { MOBILE_ROUTES } from '../paths';
import { EXIT_LOCAL_CLEANUP_ERROR_MESSAGE, getRaceStore } from '../race';
import {
  clearActiveRunCredentials,
  loadActiveAthleteSession,
  type AthleteSession,
} from '../session/athleteSession';
import { fetchPhotoBlob } from '../session/media';
import { loadPlayerSession, type PlayerSession } from '../session/playerSession';
import { ExitRunDialog } from './ExitRunDialog';
import { returnToMemberHub } from './exitFlow';
import { useExitFlow } from './useExitFlow';

type RunResult = components['schemas']['RunResultResponse'];
type ControlResult = components['schemas']['ControlResultItem'];
type AttemptSummary = components['schemas']['AttemptSummary'];
type Outcome = components['schemas']['RunOutcome'];

export function formatDuration(ms: number | null | undefined): string {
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

function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function outcomeText(outcome: Outcome | null | undefined): string {
  if (outcome === 'VALID') return '成绩有效';
  if (outcome === 'INVALID') return '成绩无效';
  if (outcome === 'ABANDONED') return '已弃权';
  if (outcome === 'DNF') return '未完赛';
  if (outcome === 'INCOMPLETE_UPLOAD') return '照片未传齐';
  return '尚未出分';
}

function outcomeTone(
  outcome: Outcome | null | undefined,
): 'success' | 'warning' | 'danger' | 'neutral' {
  if (outcome === 'VALID') return 'success';
  if (outcome === 'INVALID') return 'danger';
  if (outcome === 'ABANDONED' || outcome === 'DNF' || outcome === 'INCOMPLETE_UPLOAD') {
    return 'warning';
  }
  return 'neutral';
}

function uploadStateText(state: RunResult['upload_state']): string {
  if (state === 'NONE') return '未收到停表回执';
  if (state === 'FINISHING') return '已收到停表回执';
  if (state === 'UPLOADING') return '照片上传中';
  if (state === 'VERIFYING') return '核验中';
  return '已出分';
}

function failureText(reason: ControlResult['failure_reason']): string {
  if (reason === 'MISSING') return '漏点：未收到该点照片';
  if (reason === 'NOT_PASSED') return '定位和点标符号均未通过核验';
  if (reason === 'OUT_OF_ORDER') return '打卡顺序有误，无法按顺序匹配各点记录';
  return '未通过';
}

function describeGps(attempt: AttemptSummary): string {
  const distance =
    attempt.distance_m === null || attempt.distance_m === undefined
      ? null
      : `${attempt.distance_m.toFixed(1)} m`;
  if (attempt.gps_pass) {
    return distance ? `通过（偏差 ${distance}）` : '通过';
  }
  return distance ? `未通过（偏差 ${distance}）` : '无有效定位';
}

function describeOcr(attempt: AttemptSummary): string {
  if (attempt.ocr_status === 'SKIPPED_GPS_PASS') {
    return 'GPS 已通过，未执行 OCR';
  }
  if (attempt.ocr_status === 'PENDING') {
    return 'OCR 识别中';
  }
  if (attempt.ocr_status === 'FAILED') {
    return '点标符号识别失败';
  }
  if (attempt.ocr_status === 'DONE') {
    if (attempt.ocr_pass) {
      return attempt.ocr_code ? `识别通过（${attempt.ocr_code}）` : '识别通过';
    }
    return attempt.ocr_code ? `未匹配到正确符号（识别为 ${attempt.ocr_code}）` : '未匹配到正确符号';
  }
  return '—';
}

function primaryTime(result: RunResult): { value: string; label: string } {
  if (result.clock_review_state === 'PENDING') {
    return { value: '等待核时', label: '请等待管理员核对比赛用时' };
  }
  if (result.clock_review_state === 'REJECTED') {
    return { value: '最终驳回', label: '核时驳回，成绩无效并移出榜单' };
  }
  if (result.outcome === 'ABANDONED') {
    return { value: '弃权', label: '主动弃权，不计入排名' };
  }
  if (result.outcome === 'DNF') {
    return { value: '未完赛', label: '关赛前未收到停表回执' };
  }
  if (result.outcome === 'INCOMPLETE_UPLOAD') {
    return { value: '照片未传齐', label: '停表回执已保留，照片未收齐' };
  }
  if (result.clock_review_state === 'APPROVED') {
    return {
      value: formatDuration(result.approved_duration_ms ?? result.duration_ms),
      label: '核准用时',
    };
  }
  if (result.outcome === 'VALID') {
    return { value: formatDuration(result.duration_ms), label: '比赛用时' };
  }
  if (result.outcome === 'INVALID') {
    return { value: formatDuration(result.duration_ms), label: '比赛用时（不计入排名）' };
  }
  return { value: '—', label: '尚未出分' };
}

function appealStateText(result: RunResult): string | null {
  if (result.appeal_state === 'CONFIRMED') return '已确认成绩，不可撤销。';
  if (result.appeal_state === 'APPEALED') {
    return result.appeal_reason
      ? `申诉已提交，等待管理员处理。理由：${result.appeal_reason}`
      : '申诉已提交，等待管理员处理。';
  }
  if (result.appeal_state === 'ACCEPTED') return '申诉已成立，成绩按仲裁结果处理。';
  if (result.appeal_state === 'REJECTED') {
    return result.resolve_note ? `申诉已驳回：${result.resolve_note}` : '申诉已驳回。';
  }
  if (result.appeal_state === 'AUTO_LOCKED') return '关赛后已自动锁定。';
  return null;
}

function describeResultError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.status === 404) return '未找到本机参赛记录，请返回加入页重新报名。';
    if (error.status === 401 || error.status === 403) {
      return '参赛凭证已失效。请联系现场管理员，换机后需在“设置”中领用取回码。';
    }
    if (error.status === 410 || error.code === 'EVENT_ENDED') {
      return '赛事已结束，无法读取最新成绩；如本机已有结果会继续显示。';
    }
    return '读取成绩失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

function describeActionError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.code === 'CLOCK_REVIEW_PENDING') {
      return '管理员正在核时，暂时不能确认成绩。请等待核时完成。';
    }
    if (error.status === 410 || error.code === 'EVENT_ENDED') {
      return '赛事已结束，无法再修改成绩状态。';
    }
    if (error.status === 409) {
      return '当前成绩状态不允许该操作，请刷新后重试。';
    }
    return '操作失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

function AttemptBlock({
  label,
  attempt,
  photoLoading,
  onViewPhoto,
}: {
  label: string;
  attempt: AttemptSummary | null | undefined;
  photoLoading: string | null;
  onViewPhoto: (attempt: AttemptSummary) => void;
}) {
  if (!attempt) {
    return (
      <div className="rounded-lg border border-dashed border-mobile-divider p-3 text-sm text-mobile-muted">
        <p className="font-bold text-mobile-ink">{label}</p>
        <p className="mt-1">未采用任何尝试</p>
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-mobile-divider p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-bold">{label}</p>
        <span className="text-xs text-mobile-muted">第 {attempt.attempt_seq} 次</span>
      </div>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-mobile-muted">拍摄时间</dt>
        <dd>{formatTime(attempt.captured_at_device)}</dd>
        <dt className="text-mobile-muted">GPS</dt>
        <dd>{describeGps(attempt)}</dd>
        <dt className="text-mobile-muted">OCR</dt>
        <dd>{describeOcr(attempt)}</dd>
      </dl>
      {attempt.photo_url ? (
        <Button
          variant="secondary"
          className="mt-3 w-full"
          onClick={() => onViewPhoto(attempt)}
          disabled={photoLoading === attempt.client_attempt_id}
        >
          <ImageIcon size={18} aria-hidden="true" />
          {photoLoading === attempt.client_attempt_id ? '读取照片…' : '查看照片'}
        </Button>
      ) : null}
    </div>
  );
}

export interface ResultPageProps {
  initialSession?: PlayerSession | null;
  initialResult?: RunResult | null;
}

export default function ResultPage({
  initialSession,
  initialResult,
}: ResultPageProps = {}) {
  const navigate = useNavigate();
  const [session, setSession] = useState<PlayerSession | null>(initialSession ?? null);
  const [sessionLoading, setSessionLoading] = useState(initialSession === undefined);
  const [result, setResult] = useState<RunResult | null>(initialResult ?? null);
  const [loading, setLoading] = useState(initialResult === undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [appealOpen, setAppealOpen] = useState(false);
  const [appealReason, setAppealReason] = useState('');
  const [appealError, setAppealError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [photo, setPhoto] = useState<{ url: string; title: string } | null>(null);
  const [photoLoading, setPhotoLoading] = useState<string | null>(null);
  const [memberSession, setMemberSession] = useState<AthleteSession | null>(null);
  const [returningHome, setReturningHome] = useState(false);
  const [returnHomeError, setReturnHomeError] = useState<string | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const posterRef = useRef<HTMLElement | null>(null);
  const posterCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const posterGlareRef = useRef<HTMLDivElement | null>(null);
  const exitFlow = useExitFlow({ session, scene: 'result' });

  useEffect(() => {
    if (!result) return undefined;
    const card = posterRef.current;
    const canvas = posterCanvasRef.current;
    const glare = posterGlareRef.current;
    if (!card || !canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const state = { w: 360, h: 220, px: 180, py: 110, bw: 0, bh: 0 };
    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    let reduced = mediaQuery?.matches ?? false;
    let rafId: number | null = null;
    let last = 0;
    let t = 0;

    const fit = () => {
      const rect = card.getBoundingClientRect();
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
      for (let r = 0; r < 11; r += 1) {
        const y0 = (state.h / 10) * r;
        ctx.beginPath();
        for (let x = 0; x <= state.w; x += 16) {
          let y = y0 + Math.cos(x * 0.02 + t * 0.8 + r * 0.7) * 9;
          const d = Math.hypot(x - state.px, y - state.py);
          if (d < 95) y += (1 - d / 95) * 14;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle =
          r % 3 === 0 ? 'rgba(192,38,211,0.28)' : 'rgba(148,226,213,0.12)';
        ctx.lineWidth = 1;
        ctx.stroke();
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

    const resetTilt = () => {
      card.style.transform = '';
      if (glare) glare.style.background = '';
    };

    const handlePointerMove = (event: PointerEvent) => {
      const rect = card.getBoundingClientRect();
      state.px = event.clientX - rect.left;
      state.py = event.clientY - rect.top;
      if (reduced || rect.width <= 0 || rect.height <= 0) return;
      const px = state.px / rect.width;
      const py = state.py / rect.height;
      card.style.transform = `perspective(700px) rotateX(${((0.5 - py) * 7).toFixed(2)}deg) rotateY(${((px - 0.5) * 7).toFixed(2)}deg)`;
      if (glare) {
        glare.style.background = `radial-gradient(200px circle at ${(px * 100).toFixed(1)}% ${(py * 100).toFixed(1)}%, rgba(52,211,153,0.18), transparent 70%)`;
      }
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
        resetTilt();
        renderFrame();
      } else {
        startLoop();
      }
    };

    card.addEventListener('pointermove', handlePointerMove);
    card.addEventListener('pointerleave', resetTilt);
    card.addEventListener('pointercancel', resetTilt);
    document.addEventListener('visibilitychange', handleVisibility);
    mediaQuery?.addEventListener?.('change', handleMotionChange);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        fit();
        if (reduced) renderFrame();
      });
      resizeObserver.observe(card);
    } else {
      window.addEventListener('resize', fit);
    }

    renderFrame();
    startLoop();

    return () => {
      stopLoop();
      resetTilt();
      card.removeEventListener('pointermove', handlePointerMove);
      card.removeEventListener('pointerleave', resetTilt);
      card.removeEventListener('pointercancel', resetTilt);
      document.removeEventListener('visibilitychange', handleVisibility);
      mediaQuery?.removeEventListener?.('change', handleMotionChange);
      if (resizeObserver) {
        resizeObserver.disconnect();
      } else {
        window.removeEventListener('resize', fit);
      }
    };
  }, [result]);

  useEffect(() => {
    let cancelled = false;
    void loadActiveAthleteSession()
      .then((stored) => {
        if (!cancelled) setMemberSession(stored);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (initialSession !== undefined) return;
    let cancelled = false;
    void loadPlayerSession().then((stored) => {
      if (cancelled) return;
      setSession(stored);
      setSessionLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [initialSession]);

  const clearMemberCredentialsIfAny = useCallback(() => {
    const serverInstanceId = session?.serverInstanceId ?? memberSession?.serverInstanceId;
    const athleteId = session?.athleteId ?? memberSession?.athlete.id;
    if (serverInstanceId && athleteId) {
      void clearActiveRunCredentials(serverInstanceId, athleteId).catch(() => undefined);
    }
  }, [memberSession, session]);

  const isMemberRun = Boolean(memberSession || session?.entryMode === 'MEMBER');

  const handleReturnToMemberHub = async () => {
    if (!session) return;
    setReturningHome(true);
    setReturnHomeError(null);
    try {
      const closed =
        result?.phase === 'CLOSED' ||
        result?.appeal_state === 'CONFIRMED' ||
        result?.appeal_state === 'AUTO_LOCKED';
      await returnToMemberHub({
        session,
        memberSession,
        handle: getRaceStore(),
        runClosed: closed,
        navigate: (to, options) => navigate(to, options),
      });
      setSession(null);
    } catch {
      setReturnHomeError(EXIT_LOCAL_CLEANUP_ERROR_MESSAGE);
    } finally {
      setReturningHome(false);
    }
  };

  const loadResult = useCallback(
    async (mode: 'initial' | 'refresh' = 'refresh') => {
      if (!session) return;
      if (mode === 'initial') setLoading(true);
      else setRefreshing(true);
      setError(null);
      try {
        const data = await apiClient.request('get', '/api/v1/runs/{id}/result', {
          pathParams: { id: session.runId },
          token: session.runToken,
        });
        setResult(data);
        if (
          data.phase === 'CLOSED' ||
          data.appeal_state === 'CONFIRMED' ||
          data.appeal_state === 'AUTO_LOCKED'
        ) {
          clearMemberCredentialsIfAny();
        }
      } catch (loadError) {
        if (
          isApiClientError(loadError) &&
          (loadError.status === 410 || loadError.code === 'EVENT_ENDED')
        ) {
          clearMemberCredentialsIfAny();
        }
        setError(describeResultError(loadError));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [clearMemberCredentialsIfAny, session],
  );

  useEffect(() => {
    if (initialResult !== undefined || !session) return;
    void loadResult('initial');
  }, [initialResult, loadResult, session]);

  useEffect(() => {
    if (!session || !result) return;
    const settled =
      result.phase === 'SUBMITTED' || result.phase === 'CLOSED' || result.upload_state === 'READY';
    const waiting =
      result.clock_review_state === 'PENDING' || result.appeal_state === 'APPEALED';
    if (settled && !waiting) return;
    const interval = waiting ? 15000 : 5000;
    const timer = window.setInterval(() => {
      void loadResult('refresh');
    }, interval);
    return () => window.clearInterval(timer);
  }, [loadResult, result, session]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  const closePhoto = () => {
    setPhoto(null);
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  };

  const openPhoto = async (attempt: AttemptSummary, seq: number) => {
    if (!session) return;
    setPhotoLoading(attempt.client_attempt_id);
    setActionError(null);
    try {
      const blob = await fetchPhotoBlob(attempt.photo_url, session.runToken);
      const url = URL.createObjectURL(blob);
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = url;
      setPhoto({ url, title: `第 ${seq} 点 · 第 ${attempt.attempt_seq} 次尝试` });
    } catch (photoError) {
      setActionError(
        photoError instanceof Error ? photoError.message : '照片读取失败，请稍后重试。',
      );
    } finally {
      setPhotoLoading(null);
    }
  };

  const handleConfirm = async () => {
    if (!session) return;
    setSubmitting(true);
    setActionError(null);
    try {
      const response = await apiClient.request('post', '/api/v1/runs/{id}/confirm', {
        pathParams: { id: session.runId },
        token: session.runToken,
      });
      setConfirmOpen(false);
      if (response.phase === 'CLOSED' || response.appeal_state === 'CONFIRMED') {
        clearMemberCredentialsIfAny();
      }
      setResult((previous) =>
        previous
          ? {
              ...previous,
              phase: response.phase,
              outcome: response.outcome ?? previous.outcome,
              appeal_state: response.appeal_state,
            }
          : previous,
      );
      await loadResult('refresh');
    } catch (confirmError) {
      setConfirmOpen(false);
      setActionError(describeActionError(confirmError));
      if (isApiClientError(confirmError) && confirmError.code === 'CLOCK_REVIEW_PENDING') {
        await loadResult('refresh');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleAppeal = async () => {
    if (!session) return;
    const reason = appealReason.trim();
    if (!reason) {
      setAppealError('请填写申诉理由。');
      return;
    }
    if (reason.length > 1000) {
      setAppealError('申诉理由请控制在 1000 字以内。');
      return;
    }
    setSubmitting(true);
    setAppealError(null);
    setActionError(null);
    try {
      await apiClient.request('post', '/api/v1/runs/{id}/appeal', {
        pathParams: { id: session.runId },
        token: session.runToken,
        body: { reason },
      });
      setAppealOpen(false);
      setAppealReason('');
      await loadResult('refresh');
    } catch (appealRequestError) {
      setAppealError(describeActionError(appealRequestError));
    } finally {
      setSubmitting(false);
    }
  };

  const resultReady = result
    ? result.phase === 'SUBMITTED' || result.phase === 'CLOSED' || result.upload_state === 'READY'
    : false;
  const pendingClock = result?.clock_review_state === 'PENDING';
  const canConfirm =
    Boolean(result) &&
    result?.phase === 'SUBMITTED' &&
    result?.appeal_state === 'NONE' &&
    !pendingClock;
  const canAppeal =
    Boolean(result) &&
    result?.phase === 'SUBMITTED' &&
    result?.outcome === 'INVALID' &&
    result?.appeal_state === 'NONE' &&
    !pendingClock &&
    result?.clock_review_state !== 'REJECTED';
  const appealNotice = result ? appealStateText(result) : null;
  const controls = result?.controls ?? [];
  const missingCount = result?.missing?.length ?? 0;
  const time = result ? primaryTime(result) : null;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="flex items-center justify-between gap-2">
        <Button
          variant="secondary"
          className="h-12 w-12 px-0"
          aria-label="返回候赛"
          onClick={() => navigate(MOBILE_ROUTES.LOBBY)}
        >
          <ArrowLeft size={22} aria-hidden="true" />
        </Button>
        <div className="flex items-center gap-2">
          <MapPin size={18} className="text-mobile-primary" aria-hidden="true" />
          <p className="text-sm font-bold">成绩对照</p>
        </div>
        <Button
          variant="secondary"
          className="h-12 w-12 px-0"
          aria-label="打开设置"
          onClick={() => navigate(MOBILE_ROUTES.SETTINGS)}
        >
          <SettingsIcon size={22} aria-hidden="true" />
        </Button>
      </header>

      <div>
        <p className="text-sm font-semibold text-mobile-primary">选手端 · 结果</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">
          {session?.eventName ?? '成绩对照'}
        </h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          请核对各点的判分记录和最近一次拍摄。定位（GPS）通过时，默认跳过点标符号识别（OCR）。
        </p>
      </div>

      {sessionLoading ? (
        <Card className="p-4">
          <p className="text-sm text-mobile-muted">正在读取本机参赛记录…</p>
        </Card>
      ) : !session ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">未找到本机参赛记录</h2>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            请先加入比赛。若已换机，请在设置页使用管理员签发的 6 位取回码领用。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.JOIN)}>去报名</Button>
            {memberSession ? (
              <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.HUB)}>
                返回队员主页
              </Button>
            ) : null}
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.SETTINGS)}>
              打开设置
            </Button>
          </div>
        </Card>
      ) : loading && !result ? (
        <Card className="p-4">
          <div className="flex items-center gap-2 text-sm text-mobile-muted">
            <RefreshCw
              size={18}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            正在读取成绩…
          </div>
        </Card>
      ) : error && !result ? (
        <Card className="p-4">
          <div className="flex items-start gap-2 text-base leading-6 text-mobile-danger-ink">
            <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p>{error}</p>
          </div>
          <Button
            variant="secondary"
            className="mt-3 w-full"
            onClick={() => void loadResult('initial')}
          >
            <RefreshCw size={18} aria-hidden="true" />
            重新读取成绩
          </Button>
        </Card>
      ) : result ? (
        <>
          <section
            ref={posterRef}
            className="mobile-poster mobile-poster-tilt p-5"
            aria-label="暗黑战绩海报卡"
          >
            <canvas
              ref={posterCanvasRef}
              aria-hidden="true"
              data-testid="result-poster-canvas"
              className="pointer-events-none absolute inset-0 h-full w-full"
            />
            <div
              ref={posterGlareRef}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
            />
            <div className="relative z-10">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold tracking-[0.22em] text-mobile-telemetry-accent">
                    <span aria-hidden="true" style={{ color: 'var(--mobile-north)' }}>
                      ●{' '}
                    </span>
                    CAMPUS ORIENTEERING · RACE REPORT
                  </p>
                  <h2 className="mt-2 text-lg font-bold leading-tight text-mobile-telemetry-ink">
                    {session?.eventName ?? '校园定向'}
                  </h2>
                  <p className="mt-1 text-sm text-mobile-telemetry-muted">
                    {result.player_name || '未命名选手'} · 参赛号{' '}
                    <span className="font-mono font-bold tabular-nums text-mobile-telemetry-ink">
                      {result.bib || '—'}
                    </span>
                  </p>
                </div>
                <span className="shrink-0 rounded-full border border-mobile-telemetry-accent px-2.5 py-1 text-xs font-bold text-mobile-telemetry-accent">
                  {outcomeText(result.outcome)}
                </span>
              </div>
              <div className="mt-5">
                <p className="text-[11px] font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
                  {time?.label}
                </p>
                <p className="mt-1 font-mono text-4xl font-extrabold leading-none tabular-nums text-mobile-telemetry-ink">
                  {time?.value}
                </p>
              </div>
              <dl className="mobile-poster-rule mt-5 grid grid-cols-3 gap-3 pt-4 text-xs">
                <div>
                  <dt className="text-mobile-telemetry-muted">通过点位</dt>
                  <dd className="mt-1 text-base font-bold tabular-nums text-mobile-telemetry-ink">
                    {controls.filter((control) => control.passed).length} / {controls.length}
                  </dd>
                </div>
                <div>
                  <dt className="text-mobile-telemetry-muted">照片</dt>
                  <dd className="mt-1 text-base font-bold tabular-nums text-mobile-telemetry-ink">
                    {result.uploaded_count} / {result.expected_count}
                  </dd>
                </div>
                <div>
                  <dt className="text-mobile-telemetry-muted">记录状态</dt>
                  <dd className="mt-1 text-base font-bold text-mobile-telemetry-ink">
                    {uploadStateText(result.upload_state)}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <Card className="p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                  {result.player_name} · 参赛号 {result.bib}
                </p>
                <p className="mt-2 text-3xl font-bold tabular-nums">{time?.value}</p>
                <p className="mt-1 text-sm text-mobile-muted">{time?.label}</p>
              </div>
              <Badge tone={outcomeTone(result.outcome)} className="shrink-0 whitespace-nowrap">{outcomeText(result.outcome)}</Badge>
            </div>

            <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-mobile-surface-2 p-3 text-sm">
              <div>
                <dt className="text-mobile-muted">服务器记录</dt>
                <dd className="mt-0.5 font-bold">{uploadStateText(result.upload_state)}</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">已上传</dt>
                <dd className="mt-0.5 font-bold">
                  {result.uploaded_count} / {result.expected_count} 张
                </dd>
              </div>
            </dl>

            <Button
              variant="secondary"
              className="mt-3 w-full"
              onClick={() => void loadResult('refresh')}
              disabled={refreshing}
            >
              <RefreshCw
                size={18}
                className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
                aria-hidden="true"
              />
              {refreshing ? '刷新中…' : '刷新成绩'}
            </Button>

            {pendingClock ? (
              <div className="mt-3 flex items-start gap-2 rounded-lg bg-mobile-warning-surface p-3 text-base leading-6 text-mobile-warning">
                <Timer size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                <p>等待管理员核时。核准用时前暂不排名，也不能确认成绩。</p>
              </div>
            ) : null}

            {result.clock_review_state === 'REJECTED' ? (
              <div className="mt-3 flex items-start gap-2 rounded-lg bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink">
                <XCircle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                <p>
                  核时驳回为最终裁决，成绩无效并移出榜单。
                  {result.clock_review_note ? `说明：${result.clock_review_note}` : ''}
                </p>
              </div>
            ) : null}

            {result.clock_anomaly &&
            result.clock_review_state !== 'PENDING' &&
            result.clock_review_state !== 'REJECTED' ? (
              <div className="mt-3 flex items-start gap-2 rounded-lg bg-mobile-warning-surface p-3 text-base leading-6 text-mobile-warning">
                <AlertTriangle size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                <p>系统检测到时钟异常，已记录；如影响排名将转为待核时。</p>
              </div>
            ) : null}

            {result.incomplete_upload_reason ? (
              <p className="mt-3 text-base leading-6 text-mobile-muted">
                照片未传齐的原因：{result.incomplete_upload_reason}
              </p>
            ) : null}
          </Card>

          {actionError ? (
            <p
              role="alert"
              className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-sm font-bold text-mobile-danger-ink"
            >
              {actionError}
            </p>
          ) : null}

          {!resultReady ? (
            <Card className="p-4">
              <h2 className="text-lg font-bold">照片上传进度</h2>
              <p className="mt-3 text-base leading-6 text-mobile-muted">
                已上传 {result.uploaded_count} / {result.expected_count} 张
                {missingCount > 0 ? `，待补传 ${missingCount} 张。` : '，请查看上方服务器记录。'}
              </p>
              <p className="mt-1 text-xs leading-5 text-mobile-muted">
                页面每 5 秒自动刷新。上传耗时不计入比赛用时。
              </p>
            </Card>
          ) : null}

          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-sm font-bold text-mobile-danger-ink"
            >
              刷新失败：{error}
            </p>
          ) : null}

          {appealNotice ? (
            <div className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-base leading-6 text-mobile-muted">
              <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
              <p>{appealNotice}</p>
            </div>
          ) : null}

          <section className="grid gap-3" aria-labelledby="controls-heading">
            <div className="flex items-end justify-between gap-2">
              <h2 id="controls-heading" className="text-lg font-bold">
                逐点对照
              </h2>
              <p className="text-sm text-mobile-muted">共 {controls.length} 个点</p>
            </div>
            {controls.length === 0 ? (
              <Card className="p-4">
                <p className="text-base leading-6 text-mobile-muted">
                  暂无逐点记录。出分后可刷新成绩，查看各点判分情况。
                </p>
              </Card>
            ) : (
              controls.map((control) => {
                const adopted = control.adopted_attempt ?? null;
                const latest = control.latest_attempt ?? null;
                const sameAttempt =
                  adopted && latest && adopted.attempt_id === latest.attempt_id;
                return (
                  <Card key={control.seq} className="p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                          第 {control.seq} 点
                        </p>
                        <p className="mt-0.5 text-lg font-bold">
                          {control.expected_code ?? '—'}
                        </p>
                      </div>
                      <Badge tone={control.passed ? 'success' : 'danger'}>
                        {control.passed ? '通过' : '未通过'}
                      </Badge>
                    </div>
                    {control.failure_reason ? (
                      <p className="mt-2 text-sm font-semibold text-mobile-danger-ink">
                        {failureText(control.failure_reason)}
                      </p>
                    ) : null}
                    {control.first_attempt ? (
                      <p className="mt-2 text-sm leading-6 text-mobile-muted">
                        首次到访：第 {control.first_attempt.attempt_seq} 次尝试。
                        {adopted && adopted.attempt_id !== control.first_attempt.attempt_id
                          ? '本点采用补拍核验结果，不改变其他点的到访顺序。'
                          : '到访顺序按首次确认拍摄记录判定。'}
                      </p>
                    ) : null}
                    <div className="mt-3 grid gap-2">
                      <AttemptBlock
                        label="判分采用的尝试"
                        attempt={adopted}
                        photoLoading={photoLoading}
                        onViewPhoto={(attempt) => void openPhoto(attempt, control.seq)}
                      />
                      {latest && !sameAttempt ? (
                        <AttemptBlock
                          label="最后一次重拍记录"
                          attempt={latest}
                          photoLoading={photoLoading}
                          onViewPhoto={(attempt) => void openPhoto(attempt, control.seq)}
                        />
                      ) : (
                        <p className="text-xs leading-5 text-mobile-muted">
                          {adopted ? '采用尝试即最后一次重拍记录。' : '本点暂无通过核验且可采用的尝试。'}
                        </p>
                      )}
                    </div>
                    {control.status_text ? (
                      <p className="mt-2 text-xs leading-5 text-mobile-muted">
                        {control.status_text}
                      </p>
                    ) : null}
                  </Card>
                );
              })
            )}
          </section>

          <Card className="p-4">
            <h2 className="text-lg font-bold">成绩操作</h2>
            {pendingClock ? (
              <p className="mt-2 text-base leading-6 text-mobile-warning">
                核准后可确认成绩。若核时驳回，成绩无效且不能申诉。
              </p>
            ) : null}
            {appealNotice ? null : (
              <p className="mt-2 text-base leading-6 text-mobile-muted">
                确认成绩后不能撤销或申诉。仅打卡判分无效时可申诉，核时驳回为最终裁决。
              </p>
            )}
            <div className="mt-3 grid gap-2">
              {canConfirm ? (
                <Button onClick={() => setConfirmOpen(true)} disabled={submitting}>
                  <CheckCircle2 size={18} aria-hidden="true" />
                  确认成绩
                </Button>
              ) : null}
              {canAppeal ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setAppealError(null);
                    setAppealOpen(true);
                  }}
                  disabled={submitting}
                >
                  <AlertTriangle size={18} aria-hidden="true" />
                  提交申诉
                </Button>
              ) : null}
              {!canConfirm && !canAppeal && !pendingClock && !appealNotice ? (
                <p className="text-base leading-6 text-mobile-muted">
                  暂时无法确认成绩或申诉，请刷新成绩查看最新状态。
                </p>
              ) : null}
            </div>
          </Card>

          {isMemberRun ? (
            <Card className="p-4">
              <h2 className="text-lg font-bold">返回队员主页</h2>
              <p className="mt-2 text-base leading-6 text-mobile-muted">
                {result.phase === 'CLOSED' ||
                result.appeal_state === 'CONFIRMED' ||
                result.appeal_state === 'AUTO_LOCKED'
                  ? '本场记录已关闭或确认锁定，返回队员主页时会同时清理本机凭证。'
                  : '赛事关赛前返回队员主页不会退赛，本机将保留本场参赛凭证，可随时回到结果页确认成绩或提交申诉。'}
              </p>
              {returnHomeError ? (
                <p role="alert" className="mt-3 text-sm font-bold text-mobile-danger">
                  {returnHomeError}
                </p>
              ) : null}
              <Button
                variant="secondary"
                className="mt-3 w-full"
                onClick={() => void handleReturnToMemberHub()}
                disabled={returningHome || exitFlow.busy}
              >
                {returningHome ? '正在返回队员主页…' : '返回队员主页'}
              </Button>
            </Card>
          ) : null}

          <Card className="p-4">
            <h2 className="text-lg font-bold">重跑或退出比赛</h2>
            <p className="mt-2 text-base leading-6 text-mobile-muted">
              {exitFlow.copy.level === 'strong'
                ? (exitFlow.copy.warning ??
                  '本机仍有未上传完成的比赛记录或照片。继续退出会永久删除本机未上传资料；服务器已收到的记录将按实际状态保留。')
                : '退出后会清空本机当前记录与照片缓存，回到空白报名页；已提交的成绩会保留在服务器。'}
            </p>
            {exitFlow.error ? (
              <div
                role="alert"
                className="mt-3 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <p>{exitFlow.error}</p>
                </div>
                <Button
                  variant="secondary"
                  className="mt-3 w-full"
                  onClick={exitFlow.retry}
                  disabled={exitFlow.busy}
                >
                  {exitFlow.busy ? '正在清理本机…' : '重试清理'}
                </Button>
              </div>
            ) : null}
            <Button
              variant={exitFlow.copy.level === 'strong' ? 'danger' : 'secondary'}
              className="mt-3 w-full"
              onClick={exitFlow.openDialog}
              disabled={exitFlow.busy}
            >
              {exitFlow.copy.openButtonLabel}
            </Button>
            <p className="mt-3 text-xs leading-5 text-mobile-muted">{exitFlow.copy.privacy}</p>
          </Card>
        </>
      ) : (
        <Card className="p-4">
          <p className="text-sm text-mobile-muted">暂无成绩，请稍后再查看。</p>
        </Card>
      )}

      <Dialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`确认成绩 · ${result?.player_name || '未命名选手'} · 参赛号 ${result?.bib || '—'}`}
        description="确认后将关闭这条参赛记录，不能撤销或再提交申诉。请长按 3 秒确认。"
        initialFocusCancel
        actions={
          <HoldButton
            duration={3000}
            disabled={submitting}
            resetKey={`confirm:${session?.runId ?? ''}:${confirmOpen ? 'open' : 'closed'}`}
            onComplete={() => void handleConfirm()}
          >
            {submitting ? '提交中…' : '确认成绩（长按 3 秒）'}
          </HoldButton>
        }
        cancelLabel="取消"
      >
        <p className="text-base leading-6 text-mobile-muted">请先核对各点判分和比赛用时。</p>
      </Dialog>

      <ExitRunDialog
        open={exitFlow.open}
        onOpenChange={exitFlow.setOpen}
        copy={exitFlow.copy}
        busy={exitFlow.busy}
        resetKey={exitFlow.resetKey}
        onConfirm={() => void exitFlow.confirm()}
      />

      <Dialog
        open={appealOpen}
        onOpenChange={setAppealOpen}
        title={`提交成绩申诉 · ${result?.player_name || '未命名选手'} · 参赛号 ${result?.bib || '—'}`}
        description="仅打卡判分无效时可申诉。请写明有异议的打卡点和原因，供管理员核对。核时驳回后不能申诉。"
        actions={
          <Button onClick={() => void handleAppeal()} disabled={submitting}>
            {submitting ? '提交中…' : '提交申诉'}
          </Button>
        }
        cancelLabel="取消"
      >
        <div className="grid gap-2">
          <label htmlFor="appeal-reason" className="text-sm font-bold">
            申诉理由
          </label>
          <textarea
            id="appeal-reason"
            value={appealReason}
            onChange={(event) => {
              setAppealReason(event.target.value);
              setAppealError(null);
            }}
            className="min-h-24 w-full rounded-lg border border-mobile-border bg-mobile-surface p-3 text-mobile-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mobile-focus"
            aria-invalid={appealError ? true : undefined}
            aria-describedby={appealError ? 'appeal-reason-error' : 'appeal-reason-hint'}
            maxLength={1000}
            placeholder="例如：该点 GPS 漂移但照片中的点标符号清晰可见。"
          />
          <p id="appeal-reason-hint" className="text-xs leading-5 text-mobile-muted">
            提交后请等待管理员处理，刷新成绩可查看结果。
          </p>
          {appealError ? (
            <p id="appeal-reason-error" role="alert" className="text-sm font-bold text-mobile-danger">
              {appealError}
            </p>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={photo !== null}
        onOpenChange={(open) => {
          if (!open) closePhoto();
        }}
        title={photo?.title ?? '打卡照片'}
        description="照片仅在本人结果核对与管理员仲裁期间可查看，赛后按清理时限删除。"
        cancelLabel="关闭"
      >
        {photo ? (
          <img
            src={photo.url}
            alt={photo.title}
            className="w-full rounded-lg border border-mobile-divider"
          />
        ) : null}
      </Dialog>
    </main>
  );
}
