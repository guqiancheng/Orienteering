import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Flag,
  LocateFixed,
  MapPin,
  MapPinned,
  ShieldAlert,
} from 'lucide-react';
import { Badge, Button, Card, HoldButton } from '../../shared/ui';
import { readClockSnapshot, type ClockSnapshot } from '../native/clock';
import {
  createLocationWatchSession,
  effectiveFixTimeMs,
  getBestRecentFix,
  type GeoFix,
} from '../native/location';
import { MOBILE_ROUTES } from '../paths';
import {
  ensureTrainingTrackRecording,
  prepareNewTrainingTrackRecording,
  stopAndSealTrainingTrackRecording,
  trainingTrackDirectoryOwner,
  type TrainingTrackSealResult,
} from '../race/trackRecorder';
import {
  applyTrainingSeal,
  createTrainingExitGate,
  ensureTrainingFinishRequest,
  finishTrainingLocally,
  formatTrainingElapsed,
  formatTrainingWindowRemaining,
  isTrainingRecordError,
  loadResumableTrainingState,
  recordTrainingPunch,
  saveTrainingState,
  setTrainingCurrentSeq,
  startTrainingRun,
  trainingResumeRoute,
  type TrainingGpsSnapshot,
  type TrainingState,
} from '../training';
import TrainingExitButton from './TrainingExitButton';

export interface TrainingRunPageProps {
  initialState?: TrainingState | null;
  readClock?: () => Promise<ClockSnapshot>;
  readGps?: () => Promise<TrainingGpsSnapshot | null>;
  prepareRecorder?: (state: TrainingState) => Promise<void>;
  ensureRecorder?: (state: TrainingState) => Promise<boolean>;
  stopAndSeal?: (state: TrainingState) => Promise<TrainingTrackSealResult>;
  saveState?: (state: TrainingState) => Promise<void>;
  now?: () => number;
}

async function readTrainingGps(): Promise<TrainingGpsSnapshot | null> {
  const fix = await getBestRecentFix();
  if (!fix) return null;
  return {
    lngWgs84: fix.lng,
    latWgs84: fix.lat,
    accuracyM: fix.accuracy,
    gpsFixAgeMs: Math.max(0, Date.now() - effectiveFixTimeMs(fix)),
    gpsProvider: fix.provider,
    isMockLocation: fix.provider === 'mock',
  };
}

function describeRecordError(error: unknown): string {
  if (isTrainingRecordError(error)) {
    switch (error.code) {
      case 'SEQ_LOCKED':
        return '该点位尚未解锁，请先按顺序完成前面的点位。';
      case 'SEQ_INVALID':
        return '打卡点序号无效。';
      case 'NOT_STARTED':
        return '训练尚未开始计时，请稍候重试。';
      case 'ALREADY_STOPPED':
        return '训练已停表，不能继续打卡。';
      case 'NO_CONTROLS':
        return '本课程没有需要打卡的点位。';
      default:
        return '打卡操作未成功，请重试。';
    }
  }
  if (error instanceof Error && error.message) return error.message;
  return '打卡操作未成功，请重试。';
}

function describePunchResult(seq: number, gps: TrainingGpsSnapshot | null): {
  tone: 'success' | 'warning';
  text: string;
} {
  if (!gps || gps.lngWgs84 === null || gps.latWgs84 === null) {
    return {
      tone: 'warning',
      text: `第 ${seq} 点已记录，但未获取到有效定位，本次打卡将记为未通过；可补打本点。`,
    };
  }
  if (gps.isMockLocation) {
    return {
      tone: 'warning',
      text: `第 ${seq} 点已记录，但检测到模拟定位，本次打卡将记为未通过；关闭模拟定位后可补打。`,
    };
  }
  if (gps.accuracyM !== null && gps.accuracyM > 50) {
    return {
      tone: 'warning',
      text: `第 ${seq} 点已记录，但定位精度 ${Math.round(gps.accuracyM)} m 超过 50 m，本次打卡将记为未通过；可稍后补打。`,
    };
  }
  return {
    tone: 'success',
    text: `第 ${seq} 点 GPS 打卡已记录${gps.accuracyM !== null ? `（精度 ${Math.round(gps.accuracyM)} m）` : ''}。`,
  };
}

function describeLiveFix(fix: GeoFix | null): {
  tone: 'success' | 'warning' | 'neutral';
  text: string;
} {
  if (!fix) {
    return { tone: 'neutral', text: '等待 GPS 定位…' };
  }
  if (fix.provider === 'mock') {
    return { tone: 'warning', text: '检测到模拟定位，打卡将记为未通过。' };
  }
  if (fix.accuracy > 50) {
    return {
      tone: 'warning',
      text: `当前定位精度 ${Math.round(fix.accuracy)} m（需 ≤ 50 m），可稍候再打卡。`,
    };
  }
  return {
    tone: 'success',
    text: `定位正常，精度 ${Math.round(fix.accuracy)} m。`,
  };
}

export default function TrainingRunPage({
  initialState,
  readClock = readClockSnapshot,
  readGps = readTrainingGps,
  prepareRecorder = (state) =>
    prepareNewTrainingTrackRecording(trainingTrackDirectoryOwner(state)),
  ensureRecorder = () => ensureTrainingTrackRecording(),
  stopAndSeal = (state) => stopAndSealTrainingTrackRecording(state.deviceId),
  saveState = saveTrainingState,
  now = Date.now,
}: TrainingRunPageProps = {}) {
  const navigate = useNavigate();
  const [state, setState] = useState<TrainingState | null>(initialState ?? null);
  const stateRef = useRef<TrainingState | null>(initialState ?? null);
  const [loaded, setLoaded] = useState(initialState !== undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    tone: 'success' | 'warning' | 'error';
    text: string;
  } | null>(null);
  const [trackWarning, setTrackWarning] = useState<string | null>(null);
  const [liveFix, setLiveFix] = useState<GeoFix | null>(null);
  const [holdResetKey, setHoldResetKey] = useState(0);
  const [nowMs, setNowMs] = useState(now);
  const startPendingRef = useRef(false);
  const recorderKeyRef = useRef<string | null>(null);
  const exitGateRef = useRef(createTrainingExitGate());

  const persist = async (next: TrainingState) => {
    if (exitGateRef.current.isExited()) throw new Error('TRAINING_EXITED');
    await exitGateRef.current.write(async () => {
      await saveState(next);
    });
    if (exitGateRef.current.isExited()) throw new Error('TRAINING_EXITED');
    stateRef.current = next;
    setState(next);
  };

  useEffect(() => {
    return () => {
      void exitGateRef.current.freeze();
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
        if (active.phase === 'result') {
          navigate(MOBILE_ROUTES.TRAINING_RESULT, { replace: true });
          return;
        }
        if (active.phase === 'upload' || active.localStopped) {
          navigate(MOBILE_ROUTES.TRAINING_UPLOAD, { replace: true });
          return;
        }
        stateRef.current = active;
        setState(active);
        setLoaded(true);
      } catch {
        if (!cancelled) {
          setLoadError('读取本机训练状态失败，请返回队员主页重试。');
          setLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialState, navigate, now]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(now()), 500);
    return () => clearInterval(timer);
  }, [now]);

  const startRecorder = async (target: TrainingState) => {
    try {
      await prepareRecorder(target);
      const started = await ensureRecorder(target);
      if (!started) {
        setTrackWarning(
          '轨迹记录服务未启动（请检查精细定位与通知权限），仍可继续 GPS 打卡；停表后将尽力提交。',
        );
      } else {
        setTrackWarning(null);
      }
    } catch {
      setTrackWarning('轨迹记录服务启动失败，仍可继续 GPS 打卡；停表后将尽力提交。');
    }
  };

  useEffect(() => {
    if (!state || state.phase !== 'run' || state.localStopped) return;
    if (!state.startSnapshot) {
      if (startPendingRef.current) return;
      startPendingRef.current = true;
      void (async () => {
        try {
          const snapshot = await readClock();
          const current = stateRef.current;
          if (!current || current.startSnapshot || current.localStopped) return;
          const next = startTrainingRun(current, snapshot, now());
          await persist(next);
          recorderKeyRef.current = `${next.trainingRunId}:${snapshot.bootId}:${snapshot.elapsedMs}`;
          await startRecorder(next);
        } catch (error) {
          setMessage({ tone: 'error', text: describeRecordError(error) });
        } finally {
          startPendingRef.current = false;
        }
      })();
      return;
    }
    const key = `${state.trainingRunId}:${state.startSnapshot.bootId}:${state.startSnapshot.elapsedMs}`;
    if (recorderKeyRef.current !== key) {
      recorderKeyRef.current = key;
      void startRecorder(state);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, readClock, now]);

  useEffect(() => {
    if (!state?.startSnapshot || state.localStopped) return undefined;
    const watch = createLocationWatchSession((fix) => setLiveFix(fix));
    void watch.start();
    return () => {
      void watch.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    state?.trainingRunId,
    state?.startSnapshot?.bootId,
    state?.startSnapshot?.elapsedMs,
    state?.localStopped,
  ]);

  const current = state;
  const started = Boolean(current?.startSnapshot);
  const seq = current?.currentSeq ?? 0;
  const n = current?.controlCount ?? 0;
  const unlockedThrough = current?.unlockedThrough ?? 0;
  const attempts = current?.attempts ?? [];
  const attemptsHere = attempts.filter((attempt) => attempt.seq === seq);
  const covered = new Set(attempts.map((attempt) => attempt.seq)).size;
  const missing = Math.max(0, n - covered);
  const canPrev = !busy && seq > 1;
  const canNext = !busy && seq < unlockedThrough;
  const canPunch =
    Boolean(current) &&
    started &&
    !current?.localStopped &&
    current?.phase === 'run' &&
    n > 0 &&
    !busy;
  const canFinish = Boolean(current) && started && !current?.localStopped && !busy;
  const liveStatus = describeLiveFix(liveFix);
  const elapsedMs = (() => {
    if (!current?.startSnapshot) return 0;
    const endElapsed =
      current.localStopped && current.finishSnapshot
        ? current.finishSnapshot.elapsedMs
        : current.startSnapshot.elapsedMs + (nowMs - current.startSnapshot.wallClockMs);
    return Math.max(0, endElapsed - current.startSnapshot.elapsedMs);
  })();

  const handleSelectSeq = async (target: number) => {
    const latest = stateRef.current;
    if (!latest || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await persist(setTrainingCurrentSeq(latest, target));
    } catch (error) {
      setMessage({ tone: 'error', text: describeRecordError(error) });
    } finally {
      setBusy(false);
    }
  };

  const handlePunch = async () => {
    const latest = stateRef.current;
    if (!latest || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const [snapshot, gps] = await Promise.all([readClock(), readGps()]);
      const currentState = stateRef.current ?? latest;
      const targetSeq = currentState.currentSeq;
      const next = recordTrainingPunch(currentState, {
        seq: targetSeq,
        snapshot,
        gps,
        nowMs: now(),
      });
      await persist(next);
      setMessage(describePunchResult(targetSeq, gps));
      if (gps && gps.lngWgs84 !== null && gps.latWgs84 !== null) {
        setLiveFix({
          lng: gps.lngWgs84,
          lat: gps.latWgs84,
          accuracy: gps.accuracyM ?? 0,
          timestamp: snapshot.wallClockMs,
          receivedAt: snapshot.wallClockMs,
          provider: gps.isMockLocation ? 'mock' : 'gps',
        });
      }
    } catch (error) {
      setMessage({ tone: 'error', text: describeRecordError(error) });
    } finally {
      setBusy(false);
    }
  };

  const handleFinish = async () => {
    const latest = stateRef.current;
    if (!latest || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const snapshot = await readClock();
      const latestState = stateRef.current ?? latest;
      let next = finishTrainingLocally(latestState, snapshot, now());
      await persist(next);
      let seal: TrainingTrackSealResult;
      try {
        seal = await stopAndSeal(next);
      } catch (error) {
        seal = {
          files: [],
          keys: [],
          sealPending: true,
          sealError: error instanceof Error ? error.message : String(error),
          unpublishedFiles: [],
        };
      }
      next = applyTrainingSeal(next, seal, now());
      next = ensureTrainingFinishRequest(next, now());
      await persist(next);
      navigate(MOBILE_ROUTES.TRAINING_UPLOAD, { replace: true });
    } catch (error) {
      setMessage({ tone: 'error', text: describeRecordError(error) });
      setHoldResetKey((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };

  if (!loaded) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center bg-mobile-bg px-4 text-mobile-ink">
        <p className="text-base text-mobile-muted">正在读取本机训练状态…</p>
      </main>
    );
  }

  if (loadError) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <Card className="p-4">
          <div role="alert" className="flex items-start gap-2 text-mobile-danger-ink">
            <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p className="text-base leading-6">{loadError}</p>
          </div>
          <Button className="mt-4 w-full" onClick={() => navigate(MOBILE_ROUTES.HUB)}>
            返回队员主页
          </Button>
        </Card>
      </main>
    );
  }

  if (!current) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <div>
          <p className="text-sm font-semibold text-mobile-primary">赛后训练 · GPS 打卡</p>
          <h1 className="mt-1 text-2xl font-bold leading-tight">本机没有进行中的训练</h1>
        </div>
        <Card className="p-4">
          <p className="text-base leading-6 text-mobile-muted">
            请先从训练库选择一门已结束赛事课程，系统将固化 72 小时训练窗口并开始记录。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.TRAINING_COURSES)}>
              前往训练库
            </Button>
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.HUB)}>
              返回队员主页
            </Button>
          </div>
        </Card>
      </main>
    );
  }

  if (current.phase !== 'run' || current.localStopped) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <Card className="p-4">
          <h1 className="text-xl font-bold">本场训练已停表</h1>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            本机训练记录正在等待提交或已生成结果。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(trainingResumeRoute(current), { replace: true })}>
              继续处理提交
            </Button>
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
      <section
        className="mobile-telemetry-bar sticky top-0 z-20 -mx-4 -mt-6 px-4 pb-3 pt-4"
        aria-label="训练遥测计时条"
      >
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              TRAINING TELEMETRY
            </p>
            <p
              className="mt-1 font-mono text-4xl font-extrabold leading-none tabular-nums text-mobile-telemetry-ink"
              data-testid="training-elapsed"
            >
              {started ? formatTrainingElapsed(elapsedMs) : '--:--.-'}
            </p>
            <p className="mt-1 truncate text-xs text-mobile-telemetry-muted">
              {current.eventName || '赛后训练'}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-[11px] font-semibold tracking-wide text-mobile-telemetry-muted">
              当前点位
            </p>
            <p className="mt-0.5 font-mono text-2xl font-bold leading-none tabular-nums text-mobile-telemetry-accent">
              {n > 0 ? seq : 0}
              <span className="text-sm text-mobile-telemetry-muted"> / {n}</span>
            </p>
            <p className="mt-1 text-xs text-mobile-telemetry-muted">
              已打 {covered}/{n}
            </p>
          </div>
        </div>
        {n > 0 ? (
          <div
            className="mt-3"
            role="progressbar"
            aria-label="训练点标进度条"
            aria-valuemin={0}
            aria-valuemax={n}
            aria-valuenow={covered}
            aria-valuetext={`已打 ${covered} / ${n} 个点位`}
          >
            <div className="flex gap-1">
              {Array.from({ length: n }, (_, index) => index + 1).map((item) => {
                const done = attempts.some((attempt) => attempt.seq === item);
                const active = item === seq;
                return (
                  <span
                    key={item}
                    className={`h-1.5 flex-1 rounded-full ${
                      done
                        ? 'bg-mobile-telemetry-accent'
                        : active
                          ? 'bg-mobile-telemetry-amber'
                          : 'bg-white/15'
                    }`}
                  />
                );
              })}
            </div>
          </div>
        ) : null}
      </section>

      <header className="flex items-center justify-between gap-3">
        <Button
          variant="secondary"
          className="h-12 px-3"
          aria-label="上一个打卡点"
          disabled={!canPrev}
          onClick={() => void handleSelectSeq(seq - 1)}
        >
          <ChevronLeft size={20} aria-hidden="true" />
          上一个
        </Button>
        <div className="text-center">
          <p className="text-xs font-semibold tracking-[0.18em] text-mobile-muted">训练点位</p>
          <p className="text-2xl font-bold leading-tight">
            {n > 0 ? seq : 0}{' '}
            <span className="text-base font-semibold text-mobile-muted">/ {n}</span>
          </p>
        </div>
        <Button
          variant="secondary"
          className="h-12 px-3"
          aria-label="下一个打卡点"
          disabled={!canNext}
          onClick={() => void handleSelectSeq(seq + 1)}
        >
          下一个
          <ChevronRight size={20} aria-hidden="true" />
        </Button>
      </header>

      {message ? (
        <div
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-xl border p-3 text-base leading-6 ${
            message.tone === 'error'
              ? 'border-mobile-danger-border bg-mobile-danger-surface text-mobile-danger-ink'
              : message.tone === 'warning'
                ? 'border-mobile-warning-border bg-mobile-warning-surface text-mobile-warning'
                : 'border-mobile-success-border bg-mobile-success-surface text-mobile-success-ink'
          }`}
        >
          <div className="flex items-start gap-2">
            {message.tone === 'error' ? (
              <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            )}
            <p>{message.text}</p>
          </div>
        </div>
      ) : null}

      {trackWarning ? (
        <div
          role="status"
          className="rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-6 text-mobile-warning"
        >
          {trackWarning}
        </div>
      ) : null}

      <Card className="p-4">
        <div className="flex items-start gap-3">
          <MapPinned size={22} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
          <div>
            <h2 className="text-lg font-bold">纯纸质图训练</h2>
            <p className="mt-1 text-sm leading-6 text-mobile-muted">
              请仅依据纸质地图寻找点位。本页不展示电子底图、不调用相机、不做 OCR、不写入原片；仅按 1 到 {n}{' '}
              顺序采集 GPS 打卡并记录分段轨迹。
            </p>
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3 text-sm">
          <div>
            <dt className="text-mobile-muted">提交截止</dt>
            <dd className="mt-0.5 font-semibold">
              {new Intl.DateTimeFormat('zh-CN', {
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
                timeZone: 'Asia/Shanghai',
              }).format(new Date(current.expiresAt))}
            </dd>
          </div>
          <div>
            <dt className="text-mobile-muted">规则</dt>
            <dd className="mt-0.5 font-semibold">
              {current.ruleVersion === 'RETAKE_V2' ? '支持同点补打' : '旧版顺序规则'}
            </dd>
          </div>
        </dl>
        <p className="mt-2 text-xs leading-5 text-mobile-muted">
          {formatTrainingWindowRemaining(current.expiresAt, nowMs)}
        </p>
        <div
          className={`mt-3 flex items-start gap-2 rounded-lg border p-3 text-sm leading-6 ${
            liveStatus.tone === 'success'
              ? 'border-mobile-success-border bg-mobile-success-surface text-mobile-success-ink'
              : liveStatus.tone === 'warning'
                ? 'border-mobile-warning-border bg-mobile-warning-surface text-mobile-warning'
                : 'border-mobile-divider bg-mobile-surface-2 text-mobile-muted'
          }`}
        >
          <MapPin size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p>{liveStatus.text}</p>
        </div>
      </Card>

      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold tracking-wide text-mobile-muted">当前点位</p>
            <h1 className="mt-1 text-xl font-bold leading-tight">
              {n > 0 ? `第 ${seq} 点` : '无打卡点'}
            </h1>
            <p className="mt-1 text-sm text-mobile-muted">
              {attemptsHere.length > 0 ? `已打卡 ${attemptsHere.length} 次` : '尚未打卡'}
            </p>
          </div>
          <Badge tone={attemptsHere.length > 0 ? 'success' : 'neutral'}>
            {attemptsHere.length > 0 ? '已打卡' : '待打卡'}
          </Badge>
        </div>
        <Button
          className="mt-4 w-full"
          onClick={() => void handlePunch()}
          disabled={!canPunch}
        >
          <LocateFixed size={18} aria-hidden="true" />
          {busy
            ? '处理中…'
            : attemptsHere.length > 0
              ? 'GPS 补打本点'
              : 'GPS 打卡'}
        </Button>
        <p className="mt-3 text-sm leading-6 text-mobile-muted">
          无定位、模拟定位或定位精度超过 50 m 时仍可记录，但该次打卡会标记为 GPS 未通过；可停留后补打本点。停表后不能补打。
        </p>
      </Card>

      <Card className="p-4">
        <h2 className="text-lg font-bold">打卡进度</h2>
        <p className="mt-1 text-sm text-mobile-muted">
          已打 {covered} / {n} 个点位，最多解锁到第 {unlockedThrough} 点。
        </p>
        {n > 0 ? (
          <ol className="mt-3 grid grid-cols-5 gap-2" aria-label="点位状态">
            {Array.from({ length: n }, (_, index) => index + 1).map((item) => {
              const done = attempts.some((attempt) => attempt.seq === item);
              const unlocked = item <= unlockedThrough;
              return (
                <li
                  key={item}
                  aria-current={item === seq ? 'step' : undefined}
                  className={`rounded-lg border px-2 py-2 text-center text-sm ${
                    item === seq
                      ? 'border-mobile-primary bg-mobile-success-surface font-bold text-mobile-success-ink'
                      : done
                        ? 'border-mobile-divider bg-mobile-surface text-mobile-ink'
                        : unlocked
                          ? 'border-mobile-divider bg-mobile-surface-2 text-mobile-muted'
                          : 'border-dashed border-mobile-divider bg-mobile-surface-2 text-mobile-muted opacity-70'
                  }`}
                >
                  <span className="block text-base font-bold">{item}</span>
                  <span className="block text-xs">
                    {done ? '已打' : unlocked ? '可打' : '未解锁'}
                  </span>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="mt-3 text-sm leading-6 text-mobile-muted">
            本课程没有点位，可直接停表并提交。
          </p>
        )}
      </Card>

      <Card className="p-4">
        <h2 className="text-lg font-bold">停表与退出训练</h2>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          停表时间在长按满 3 秒后读取；停表后不能补打，上传时间不计入训练用时。
          {missing > 0 ? ` 当前仍有 ${missing} 个点位未打卡，仍可停表，结果将记为训练无效。` : ''}
        </p>
        <div className="mt-4 grid gap-2">
          <HoldButton
            className="mobile-hold-scan w-full"
            duration={3000}
            disabled={!canFinish}
            resetKey={`${current.trainingRunId}:${holdResetKey}`}
            onComplete={() => void handleFinish()}
          >
            <Flag size={18} aria-hidden="true" />
            完成训练并停表（长按 3 秒）
          </HoldButton>
          <TrainingExitButton
            className="w-full"
            disabled={busy}
            beforeExit={() => exitGateRef.current.freeze()}
          />
        </div>
        <p className="mt-3 text-xs leading-5 text-mobile-muted">
          长按期间请勿松开或移出按钮；松开、滑出或切到后台都会取消。退出训练会停止轨迹服务并清理本机未上传记录。
        </p>
      </Card>
    </main>
  );
}
