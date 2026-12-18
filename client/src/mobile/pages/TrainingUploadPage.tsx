import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CheckCircle2,
  CloudUpload,
  Flag,
  RefreshCw,
  ShieldAlert,
  Timer,
} from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { MOBILE_ROUTES } from '../paths';
import {
  applyTrainingSeal,
  cleanupTrainingLocal,
  createTrainingExitGate,
  createTrainingSubmissionApi,
  describeTrainingError,
  ensureTrainingFinishRequest,
  formatTrainingDateTime,
  formatTrainingDuration,
  loadResumableTrainingState,
  saveTrainingState,
  syncTrainingSubmissionOnce,
  type TrainingSubmissionApi,
  type TrainingSubmissionDeps,
  type TrainingState,
} from '../training';
import { stopAndSealTrainingTrackRecording } from '../race/trackRecorder';
import TrainingExitButton from './TrainingExitButton';

export interface TrainingUploadPageProps {
  initialState?: TrainingState | null;
  api?: TrainingSubmissionApi;
  reseal?: TrainingSubmissionDeps['reseal'];
  readText?: TrainingSubmissionDeps['readText'];
  readLastStop?: TrainingSubmissionDeps['readLastStop'];
  deleteFile?: TrainingSubmissionDeps['deleteFile'];
  saveState?: (state: TrainingState) => Promise<void>;
  now?: () => number;
}

function outcomeLabel(outcome: string | null | undefined): string {
  if (outcome === 'VALID') return '训练有效';
  if (outcome === 'INVALID') return '训练无效';
  if (outcome === 'ABANDONED') return '训练已放弃';
  return '待服务器评分';
}

export default function TrainingUploadPage({
  initialState,
  api,
  reseal,
  readText,
  readLastStop,
  deleteFile,
  saveState = saveTrainingState,
  now = Date.now,
}: TrainingUploadPageProps = {}) {
  const navigate = useNavigate();
  const [state, setState] = useState<TrainingState | null>(initialState ?? null);
  const stateRef = useRef<TrainingState | null>(initialState ?? null);
  const [loaded, setLoaded] = useState(initialState !== undefined);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupRequired, setCleanupRequired] = useState(false);
  const exitGateRef = useRef(createTrainingExitGate());
  const runningRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  const submissionApiRef = useRef<TrainingSubmissionApi | null>(api ?? null);
  const resealRef = useRef(
    reseal ?? ((current: TrainingState) => stopAndSealTrainingTrackRecording(current.deviceId)),
  );
  const saveRef = useRef(saveState);
  const nowRef = useRef(now);

  const isExited = () => exitGateRef.current.isExited();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void exitGateRef.current.freeze();
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (initialState !== undefined) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const active = await loadResumableTrainingState();
        if (cancelled) return;
        if (!active) {
          navigate(MOBILE_ROUTES.HUB, { replace: true });
          return;
        }
        if (active.phase === 'run' && !active.localStopped) {
          navigate(MOBILE_ROUTES.TRAINING_RUN, { replace: true });
          return;
        }
        if (active.phase === 'result' && active.trackUploadComplete) {
          navigate(MOBILE_ROUTES.TRAINING_RESULT, { replace: true });
          return;
        }
        stateRef.current = active;
        setState(active);
        setLoaded(true);
      } catch {
        if (!cancelled) {
          setError('读取本机训练状态失败，请返回队员主页。');
          setLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialState, navigate]);

  const persist = async (next: TrainingState) => {
    if (isExited()) throw new Error('TRAINING_EXITED');
    await exitGateRef.current.write(async () => {
      await saveRef.current(next);
    });
    if (isExited()) throw new Error('TRAINING_EXITED');
    stateRef.current = next;
    setState(next);
  };

  const clearRetryTimer = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const freezeSubmission = async () => {
    clearRetryTimer();
    await exitGateRef.current.freeze();
  };

  const performWindowCleanup = async () => {
    clearRetryTimer();
    const frozen = exitGateRef.current.freeze();
    setCleaning(true);
    setError(null);
    try {
      await frozen;
      await cleanupTrainingLocal();
      navigate(MOBILE_ROUTES.HUB, { replace: true });
    } catch {
      exitGateRef.current.unfreeze();
      setCleanupRequired(true);
      setError('训练窗口已关闭，本机记录清理未完成，请重试清理。');
    } finally {
      setCleaning(false);
    }
  };

  const runOnce = async (manual = false) => {
    if (runningRef.current || isExited()) return;
    const startingState = stateRef.current;
    if (!startingState) return;
    if (manual) {
      clearRetryTimer();
      attemptRef.current = 0;
    }
    runningRef.current = true;
    setSyncing(true);
    setError(null);
    try {
      let prepared = startingState;
      if (prepared.localStopped && !prepared.finishRequest) {
        try {
          const seal = await resealRef.current(prepared);
          prepared = applyTrainingSeal(prepared, seal, nowRef.current());
          prepared = ensureTrainingFinishRequest(prepared, nowRef.current());
          await persist(prepared);
        } catch (sealError) {
          setError(describeTrainingError(sealError, '轨迹封装未完成，将自动重试。'));
        }
      }
      const submissionApi =
        submissionApiRef.current ?? createTrainingSubmissionApi(prepared.serverBaseUrl);
      const result = await syncTrainingSubmissionOnce(prepared, {
        api: submissionApi,
        save: persist,
        reseal: (current) => resealRef.current(current),
        readText,
        readLastStop,
        deleteFile,
        now: () => nowRef.current(),
      });
      if (isExited()) return;
      if (result.outcome === 'complete') {
        navigate(MOBILE_ROUTES.TRAINING_RESULT, { replace: true });
        return;
      }
      if (result.outcome === 'window_closed') {
        await performWindowCleanup();
        return;
      }
      if (result.outcome === 'auth_failed' || result.outcome === 'conflict') {
        setError(result.message ?? '提交训练记录失败，请返回队员主页。');
        return;
      }
      setError(result.message ?? '提交尚未完成，将自动重试。');
      attemptRef.current += 1;
      if (!mountedRef.current || isExited()) return;
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attemptRef.current - 1, 5));
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void runOnce();
      }, delay);
    } catch (submitError) {
      if (isExited() || !mountedRef.current) return;
      setError(describeTrainingError(submitError, '提交训练记录失败，将自动重试。'));
      attemptRef.current += 1;
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attemptRef.current - 1, 5));
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void runOnce();
      }, delay);
    } finally {
      runningRef.current = false;
      if (mountedRef.current) setSyncing(false);
    }
  };

  useEffect(() => {
    if (!loaded || !state || isExited()) return;
    if (state.phase === 'result' && state.trackUploadComplete && !state.trackUploadError) {
      navigate(MOBILE_ROUTES.TRAINING_RESULT, { replace: true });
      return;
    }
    if (state.trackUploadStatus === 'window_closed' && !cleanupRequired) {
      void performWindowCleanup();
      return;
    }
    if (
      state.trackUploadStatus === 'auth_failed' ||
      state.trackUploadStatus === 'conflict' ||
      cleanupRequired
    ) {
      return;
    }
    void runOnce();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  const terminal =
    state?.trackUploadStatus === 'auth_failed' || state?.trackUploadStatus === 'conflict';
  const windowClosed = state?.trackUploadStatus === 'window_closed' || cleanupRequired;
  const pendingCount = state?.pendingTrackFiles.length ?? 0;
  const cleanupFileCount = state?.pendingTrackCleanupFiles.length ?? 0;
  const uploadedCount = state?.uploadedTrackKeys.length ?? 0;
  const trackTotal = uploadedCount + pendingCount;
  const finishSubmitted = Boolean(state?.finishResponse);
  const outcome = state?.finishResponse?.outcome ?? state?.detail?.outcome ?? null;
  const durationMs =
    state?.finishResponse?.duration_ms ?? state?.detail?.duration_ms ?? null;

  if (!loaded) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center bg-mobile-bg px-4 text-mobile-ink">
        <p className="text-base text-mobile-muted">正在读取本机训练提交…</p>
      </main>
    );
  }

  if (!state) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <Card className="p-4">
          <h1 className="text-xl font-bold">本机没有待提交的训练</h1>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            请前往训练库选择课程，或返回队员主页。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.TRAINING_COURSES)}>前往训练库</Button>
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.HUB)}>
              返回队员主页
            </Button>
          </div>
        </Card>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="mobile-topo-banner -mx-4 -mt-6 flex items-center justify-between gap-3 px-4 pb-5 pt-6">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-11 w-11 items-center justify-center rounded-full border-2 border-mobile-telemetry-accent text-mobile-telemetry-accent"
          >
            <CloudUpload size={22} />
          </span>
          <div>
            <p className="text-xs font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              TRAINING SUBMIT
            </p>
            <h1 className="text-xl font-bold leading-tight text-mobile-telemetry-ink">
              提交训练记录
            </h1>
          </div>
        </div>
        <Badge tone={finishSubmitted ? 'success' : 'warning'}>
          {finishSubmitted ? '已交卷' : '提交中'}
        </Badge>
      </header>

      <Card className="p-4">
        <p className="text-xs font-semibold tracking-wide text-mobile-muted">本场训练</p>
        <h2 className="mt-1 text-lg font-bold">{state.eventName || '赛后训练'}</h2>
        <p className="mt-1 text-sm text-mobile-muted">
          停表 {formatTrainingDateTime(state.finishSnapshot?.wallClockMs)} · 用时{' '}
          {formatTrainingDuration(durationMs)}
        </p>
        <p className="mt-1 text-xs leading-5 text-mobile-muted">
          提交窗口截止 {formatTrainingDateTime(state.expiresAt)}。两步提交均幂等：成绩与轨迹分段重试不会重复计分或重复写入。
        </p>
      </Card>

      <Card className="p-4">
        <h2 className="text-lg font-bold">提交进度</h2>
        <ol className="mt-3 grid gap-3">
          <li className="flex items-start justify-between gap-3 rounded-xl border border-mobile-divider bg-mobile-surface-2 p-3">
            <div className="flex items-start gap-2">
              <Flag size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
              <div>
                <p className="font-bold">第 1 步 · 提交成绩与 GPS 打卡</p>
                <p className="mt-1 text-sm text-mobile-muted">
                  {finishSubmitted
                    ? `${outcomeLabel(outcome)} · 打卡 ${state.attempts.length} 次`
                    : '正在固化 payload 摘要并提交，可自动重试。'}
                </p>
              </div>
            </div>
            <Badge tone={finishSubmitted ? 'success' : 'neutral'}>
              {finishSubmitted ? '完成' : '等待'}
            </Badge>
          </li>
          <li className="flex items-start justify-between gap-3 rounded-xl border border-mobile-divider bg-mobile-surface-2 p-3">
            <div className="flex items-start gap-2">
              <CloudUpload
                size={18}
                className="mt-0.5 shrink-0 text-mobile-primary"
                aria-hidden="true"
              />
              <div>
                <p className="font-bold">第 2 步 · 上传分段轨迹</p>
                <p className="mt-1 text-sm text-mobile-muted">
                  已上传 {uploadedCount} / {trackTotal} 段
                  {pendingCount > 0 ? ` · 待上传 ${pendingCount} 段` : ''}
                  {state.trackSealPending ? ' · 轨迹封装待重试' : ''}
                </p>
                <p className="mt-1 text-xs leading-5 text-mobile-muted">
                  轨迹状态：{state.detail?.track_status ?? state.finishResponse?.track_status ?? 'NONE'}
                  {cleanupFileCount > 0 ? ` · 待清理本机文件 ${cleanupFileCount} 个` : ''}
                </p>
              </div>
            </div>
            <Badge
              tone={
                state.trackUploadComplete
                  ? 'success'
                  : terminal
                    ? 'danger'
                    : 'warning'
              }
            >
              {state.trackUploadComplete
                ? '完成'
                : terminal
                  ? '需处理'
                  : syncing
                    ? '上传中'
                    : '重试中'}
            </Badge>
          </li>
        </ol>
        {state.trackUploadError ? (
          <p className="mt-3 text-sm leading-6 text-mobile-muted">
            最近一次状态：{state.trackUploadError}
          </p>
        ) : null}
      </Card>

      {windowClosed ? (
        <div
          role="alert"
          className="rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-base leading-6 text-mobile-warning"
        >
          <div className="flex items-start gap-2">
            <Timer size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p>超过 72 小时提交窗口，服务器已拒绝本次提交；需要清理本机训练记录并返回队员主页。</p>
          </div>
          <Button
            className="mt-3 w-full"
            onClick={() => void performWindowCleanup()}
            disabled={cleaning}
          >
            {cleaning ? '正在清理本机…' : '清理本机并返回队员主页'}
          </Button>
        </div>
      ) : null}

      {(error ?? state.trackUploadError) ? (
        <div
          role={terminal ? 'alert' : 'status'}
          className={`rounded-xl border p-3 text-base leading-6 ${
            terminal
              ? 'border-mobile-danger-border bg-mobile-danger-surface text-mobile-danger-ink'
              : 'border-mobile-warning-border bg-mobile-warning-surface text-mobile-warning'
          }`}
        >
          <div className="flex items-start gap-2">
            {terminal ? (
              <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            ) : (
              <Timer size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            )}
            <p>{error ?? state.trackUploadError}</p>
          </div>
        </div>
      ) : null}

      {!windowClosed && !terminal ? (
        <Card className="p-4">
          <div className="flex items-start gap-2 text-sm leading-6 text-mobile-muted">
            <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
            <p>
              {syncing
                ? '正在提交训练成绩或轨迹分段，请保持应用在前台与网络连接。'
                : '提交将在后台自动重试；也可立即重试。上传成功后自动进入训练结果页。'}
            </p>
          </div>
          <Button
            variant="secondary"
            className="mt-3 w-full"
            onClick={() => void runOnce(true)}
            disabled={syncing}
          >
            <RefreshCw size={18} aria-hidden="true" />
            {syncing ? '正在提交…' : '立即重试提交'}
          </Button>
        </Card>
      ) : null}

      <TrainingExitButton disabled={cleaning} beforeExit={freezeSubmission} />
      <p className="text-xs leading-5 text-mobile-muted">
        退出或超过 72 小时窗口会停止轨迹服务并清理本机训练态与未上传轨迹；已提交到服务器的成绩不受影响。
      </p>
    </main>
  );
}
