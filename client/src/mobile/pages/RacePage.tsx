import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Flag,
  MapPin,
  RotateCcw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Badge, Button, Card, HoldButton } from '../../shared/ui';
import { CompassCard, CompassFullscreen, useRaceCompass } from '../compass';
import { captureCheckpointPhoto } from '../native/camera';
import { readClockSnapshot, type ClockSnapshot } from '../native/clock';
import { getPhotoWebPath } from '../native/files';
import { createLocationWatchSession, getBestRecentFix } from '../native/location';
import {
  attemptsForSeq,
  beginCapture,
  cancelPendingCapture,
  canFinishRun,
  confirmPendingCapture,
  ensureMemberTrackRecording,
  getRaceStore,
  latestAttempt,
  pickRaceData,
  RaceStoreError,
  stopAndSealMemberTrackRecording,
  type AttemptGps,
  type FinishType,
  type RaceStoreHandle,
} from '../race';
import { MOBILE_ROUTES } from '../paths';

export interface RacePageProps {
  store?: RaceStoreHandle;
  readClock?: () => Promise<ClockSnapshot>;
  /** Best recent fix read when the runner taps Confirm; null leaves OCR as the only check. */
  readGps?: () => Promise<AttemptGps | null>;
  capturePhoto?: (attemptId: string) => Promise<{ photoFile: string; mimeType: string }>;
  resolvePhotoUrl?: (photoFile: string) => Promise<string>;
}

/** 顶部遥测计时条的显示格式；仅为界面展示，停表时间仍在长按满 3 秒后由系统时钟读取。 */
export function formatElapsedClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00.0';
  const totalTenths = Math.floor(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const body = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
  return hours > 0 ? `${hours}:${body}` : body;
}

async function readBestAttemptGps(): Promise<AttemptGps | null> {
  const fix = await getBestRecentFix();
  if (!fix) {
    return null;
  }
  const fixTime =
    typeof fix.receivedAt === 'number' && fix.receivedAt > 0 ? fix.receivedAt : fix.timestamp;
  return {
    lng: fix.lng,
    lat: fix.lat,
    accuracy: fix.accuracy,
    fixAgeMs: Math.max(0, Date.now() - fixTime),
    provider: fix.provider,
  };
}

function describeRaceError(error: unknown): string {
  if (error instanceof RaceStoreError) {
    switch (error.code) {
      case 'SEQ_LOCKED':
        return '该点位尚未解锁，请先按顺序完成前面的点位。';
      case 'PENDING_CAPTURE_ACTIVE':
        return '已有待确认的照片，请先确认、重拍或取消。';
      case 'ALREADY_FINISHED':
        return '本机已停表，无法继续打卡。';
      case 'RUN_NOT_STARTED':
        return '尚未起表，请先在候赛页开始比赛。';
      case 'NO_RUN':
        return '本机还没有参赛记录。';
      case 'PHOTO_NOT_PERSISTED':
        return '照片尚未保存到本机，请重拍。';
      case 'NO_PENDING_CAPTURE':
        return '没有待确认的照片。';
      case 'FINISHED_REQUIRES_ALL_CONTROLS':
        return '还有点位未打卡，暂时不能停表。';
      default:
        return '操作未成功，请重试。';
    }
  }
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('CAMERA_PERMISSION_DENIED')) {
    return '相机权限被拒绝，请在系统设置中允许后重试。';
  }
  if (/cancel/i.test(text)) {
    return '已取消拍照，停留在当前点位。';
  }
  return '操作未成功，请检查相机与存储空间后重试。';
}

/**
 * 顺序打卡页（docs/PRD.md §3、docs/TECH_PLAN.md §4.5）。
 * 相机拉起、落盘、确认采定位与解锁全部走 M3-2 引擎，本页只负责界面与交互。
 */
export default function RacePage({
  store = getRaceStore(),
  readClock = readClockSnapshot,
  readGps = readBestAttemptGps,
  capturePhoto = captureCheckpointPhoto,
  resolvePhotoUrl = getPhotoWebPath,
}: RacePageProps = {}) {
  const navigate = useNavigate();
  const race = useStore(store.store);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'success' | 'warning' | 'error'; text: string } | null>(null);
  const [holdResetKey, setHoldResetKey] = useState(0);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [recoveryFailed, setRecoveryFailed] = useState(false);
  const [displayElapsedMs, setDisplayElapsedMs] = useState<number | null>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);

  const run = race.run;
  const runId = run?.runId ?? null;
  const pending = race.pendingCapture;
  const inConfirm = pending !== null;
  const seq = race.currentSeq;
  const n = run?.n ?? 0;
  const attemptsHere = attemptsForSeq(race, seq);
  const latest = latestAttempt(race, seq);
  const started = race.startSnapshot !== null;
  const canFinish = canFinishRun(race);
  const covered = new Set(race.attempts.map((attempt) => attempt.seq)).size;
  const canGoPrev = !inConfirm && !race.localStopped && seq > 1;
  const canGoNext = !inConfirm && !race.localStopped && seq < race.unlockedThrough;

  // The compass hook stays mounted for the whole page lifetime: hiding the card
  // while a photo is pending may only pause the sensors, never drop the lock.
  const compass = useRaceCompass({
    hasRun: run !== null,
    started,
    inConfirm,
    cameraBusy,
    recoveryFailed,
    dialogOpen: false,
    localStopped: race.localStopped,
    runKey: `${runId ?? ''}:${race.startSnapshot?.bootId ?? ''}:${race.startSnapshot?.elapsedMs ?? ''}`,
  });
  const { applyFix: applyCompassFix, dispatchLockEvent, dispatchUi } = compass;

  useEffect(() => {
    if (race.localStopped) {
      navigate(MOBILE_ROUTES.UPLOAD, { replace: true });
    }
  }, [navigate, race.localStopped]);

  // 顶部遥测计时条纯展示：以本地单调帧率推进 startSnapshot.elapsedMs 的显示值，
  // 不参与停表计时，停表仍由 handleStop 在长按满 3 秒后读取系统时钟快照。
  useEffect(() => {
    const startSnapshot = race.startSnapshot;
    if (!started || race.localStopped || !startSnapshot) {
      setDisplayElapsedMs(null);
      return;
    }
    const readPerf = () =>
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    const basePerf = readPerf();
    const update = () => {
      setDisplayElapsedMs(Math.max(0, startSnapshot.elapsedMs + (readPerf() - basePerf)));
    };
    update();
    const timer = window.setInterval(update, 100);
    return () => window.clearInterval(timer);
  }, [race.localStopped, race.startSnapshot, started]);

  const previewFile = pending?.photoFile ?? latest?.photoFile ?? null;
  useEffect(() => {
    if (!previewFile) {
      setPhotoUrl(null);
      return;
    }
    let cancelled = false;
    resolvePhotoUrl(previewFile)
      .then((url) => {
        if (!cancelled) setPhotoUrl(url);
      })
      .catch(() => {
        if (!cancelled) setPhotoUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [previewFile, resolvePhotoUrl]);

  // Resume/ensure the continuous track for MEMBER runs (start, takeover, cold restore).
  // Lightweight runs never touch the native TrackRecorderService (G04).
  useEffect(() => {
    if (race.entryMode !== 'MEMBER' || runId === null || !started || race.localStopped) {
      return;
    }
    void ensureMemberTrackRecording('MEMBER', store.store);
  }, [store, race.entryMode, runId, started, race.localStopped]);

  // Hold the foreground location listener for the whole active check-in flow:
  // ask on first use, then start once; release on leaving the page or stopping the run.
  useEffect(() => {
    if (runId === null || !started || race.localStopped) {
      return;
    }
    const session = createLocationWatchSession((fix) => {
      // A real fix arriving mid-race switches the compass to true north automatically.
      applyCompassFix(fix);
    });
    void session.start();
    return () => {
      void session.stop();
    };
  }, [runId, started, race.localStopped, applyCompassFix]);

  const runAction = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (error) {
      setMessage({ tone: 'error', text: describeRaceError(error) });
      if (error instanceof RaceStoreError && error.code === 'PHOTO_NOT_PERSISTED') {
        setRecoveryFailed(true);
      }
    } finally {
      setBusy(false);
    }
  }, []);

  const handleNavigate = (target: number) => {
    void runAction(async () => {
      store.store.getState().navigate(target);
      await store.flush();
      // Manually switching the control invalidates the locked direction.
      dispatchLockEvent('manual-navigate');
    });
  };

  const handleCapture = () => {
    void runAction(async () => {
      setRecoveryFailed(false);
      setCameraBusy(true);
      try {
        await beginCapture(seq, {
          store: store.store,
          readClock,
          capturePhoto,
          flush: store.flush,
        });
      } finally {
        setCameraBusy(false);
      }
    });
  };

  const handleConfirm = () => {
    void runAction(async () => {
      const confirmed = await confirmPendingCapture({
        store: store.store,
        readClock,
        readGps,
        flush: store.flush,
      });
      setMessage(confirmed.gps
        ? { tone: 'success', text: '照片已保存，定位及照片将在赛后核验。' }
        : { tone: 'warning', text: '无有效定位，已保留待核验记录并继续。赛后按照片核验，必要时可申诉。' });
      setRecoveryFailed(false);
      // Confirmed check-in (including the last point and single-point events) clears the lock.
      dispatchLockEvent('confirm-success');
    });
  };

  const handleRetake = () => {
    void runAction(async () => {
      setRecoveryFailed(false);
      await cancelPendingCapture({ store: store.store, flush: store.flush, reason: 'retake' });
      // A retake keeps the locked direction.
      dispatchLockEvent('retake');
      setCameraBusy(true);
      try {
        await beginCapture(seq, {
          store: store.store,
          readClock,
          capturePhoto,
          flush: store.flush,
        });
      } finally {
        setCameraBusy(false);
      }
    });
  };

  const handleCancelPending = () => {
    void runAction(async () => {
      await cancelPendingCapture({ store: store.store, flush: store.flush, reason: 'cancelled' });
      setRecoveryFailed(false);
      // Cancelling the photo keeps the locked direction.
      dispatchLockEvent('cancel-capture');
    });
  };

  // Stable identities: the fullscreen overlay must not re-bind its back-button
  // listener on every heading frame the page re-renders for.
  const handleCloseFullscreen = useCallback(() => {
    dispatchUi('close-fullscreen');
    // Closing the overlay keeps the locked direction.
    dispatchLockEvent('close-fullscreen');
    setTimeout(() => expandButtonRef.current?.focus(), 0);
  }, [dispatchUi, dispatchLockEvent]);

  const handleToggleKeepAwake = useCallback(() => {
    dispatchUi('toggle-keep-awake');
  }, [dispatchUi]);

  const handleStop = (type: FinishType) => {
    void (async () => {
      setBusy(true);
      setMessage(null);
      try {
        const before = pickRaceData(store.store.getState());
        // The clock snapshot is read only after the full 3-second hold completes.
        const snapshot = await readClock();
        if (store.store.getState().entryMode === 'MEMBER') {
          await stopAndSealMemberTrackRecording(store.store);
        }
        store.store.getState().markFinished(type, snapshot);
        try {
          await store.flush();
        } catch (error) {
          store.store.setState(before);
          await store.flush().catch(() => undefined);
          throw error;
        }
        navigate(MOBILE_ROUTES.UPLOAD, { replace: true });
      } catch (error) {
        setMessage({ tone: 'error', text: describeRaceError(error) });
        // HoldButton stays locked after completion; change resetKey so a retry starts fresh.
        setHoldResetKey((value) => value + 1);
      } finally {
        setBusy(false);
      }
    })();
  };

  if (!run) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <div>
          <p className="text-sm font-semibold text-mobile-primary">选手端 · 打卡</p>
          <h1 className="mt-1 text-2xl font-bold leading-tight">本机还没有参赛记录</h1>
        </div>
        <Card className="p-4">
          <p className="text-base leading-6 text-mobile-muted">
            请先扫描赛事二维码或输入赛事码报名，再开始比赛。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.JOIN)}>去报名</Button>
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.LOBBY)}>
              返回候赛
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
        aria-label="比赛遥测计时条"
      >
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              RACE TELEMETRY
            </p>
            <p
              className="mt-1 font-mono text-4xl font-extrabold leading-none tabular-nums text-mobile-telemetry-ink"
              data-testid="race-elapsed"
            >
              {started
                ? formatElapsedClock(displayElapsedMs ?? race.startSnapshot?.elapsedMs ?? 0)
                : '--:--.-'}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-[11px] font-semibold tracking-wide text-mobile-telemetry-muted">
              当前点位
            </p>
            <p className="mt-0.5 font-mono text-2xl font-bold leading-none tabular-nums text-mobile-telemetry-accent">
              {seq}
              <span className="text-sm text-mobile-telemetry-muted"> / {n}</span>
            </p>
            <p className="mt-1 text-xs text-mobile-telemetry-muted">
              已拍 {covered}/{n}
            </p>
          </div>
        </div>
        <div
          className="mt-3"
          role="progressbar"
          aria-label="点标进度条"
          aria-valuemin={0}
          aria-valuemax={n}
          aria-valuenow={covered}
          aria-valuetext={`已拍 ${covered} / ${n} 个点位`}
        >
          <div className="flex gap-1">
            {Array.from({ length: n }, (_, index) => index + 1).map((item) => {
              const done = race.attempts.some((attempt) => attempt.seq === item);
              const current = item === seq;
              return (
                <span
                  key={item}
                  className={`h-1.5 flex-1 rounded-full ${
                    done
                      ? 'bg-mobile-telemetry-accent'
                      : current
                        ? 'bg-mobile-telemetry-amber'
                        : 'bg-white/15'
                  }`}
                />
              );
            })}
          </div>
        </div>
      </section>

      <header className="flex items-center justify-between gap-3">
        <Button
          variant="secondary"
          className="h-12 px-3"
          aria-label="上一个打卡点"
          disabled={!canGoPrev || busy}
          onClick={() => handleNavigate(seq - 1)}
        >
          <ChevronLeft size={20} aria-hidden="true" />
          上一个
        </Button>
        <div className="text-center">
          <p className="text-xs font-semibold tracking-[0.18em] text-mobile-muted">打卡点</p>
          <p className="text-2xl font-bold leading-tight">
            {seq} <span className="text-base font-semibold text-mobile-muted">/ {n}</span>
          </p>
        </div>
        <Button
          variant="secondary"
          className="h-12 px-3"
          aria-label="下一个打卡点"
          disabled={!canGoNext || busy}
          onClick={() => handleNavigate(seq + 1)}
        >
          下一个
          <ChevronRight size={20} aria-hidden="true" />
        </Button>
      </header>

      <p className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-sm leading-6 text-mobile-muted">
        <MapPin size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        <span>{race.event?.ruleVersion === 'RETAKE_V2' ? '比赛中可返回已拍过的点位补拍，停表后不能补拍。' : '本赛事使用旧版顺序核验规则，补拍前请检查后续点位记录。'}</span>
      </p>

      {message ? (
        <div
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-xl border p-3 text-base leading-6 ${
            message.tone === 'error' ? 'border-mobile-danger-border bg-mobile-danger-surface text-mobile-danger-ink'
              : message.tone === 'warning' ? 'border-mobile-warning-border bg-mobile-warning-surface text-mobile-warning'
                : 'border-mobile-success-border bg-mobile-success-surface text-mobile-success-ink'
          }`}
        >
          <div className="flex items-start gap-2">
            {message.tone === 'error'
              ? <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              : <CheckCircle2 size={18} className="mt-0.5 shrink-0" aria-hidden="true" />}
            <p>{message.text}</p>
          </div>
        </div>
      ) : null}

      {compass.plan.card !== 'hidden' ? (
        <CompassCard
          mode={compass.plan.card === 'fullscreen' ? 'inline' : compass.plan.card}
          reading={compass.reading}
          availability={compass.availability}
          shownHeading={compass.shownHeading}
          shownLock={compass.shownLock}
          displayAngle={compass.displayAngle}
          guidance={compass.guidance}
          canLock={compass.canLock}
          keepAwake={compass.ui.keepAwake}
          interactionPaused={compass.plan.interactionPaused}
          onToggleLock={compass.toggleLock}
          onCollapse={() => {
            dispatchUi('collapse');
            dispatchLockEvent('collapse');
          }}
          onExpand={() => dispatchUi('expand')}
          onOpenFullscreen={() => dispatchUi('open-fullscreen')}
          onToggleKeepAwake={() => dispatchUi('toggle-keep-awake')}
          expandButtonRef={expandButtonRef}
        />
      ) : null}

      {compass.ui.fullscreen && compass.plan.card === 'fullscreen' ? (
        <CompassFullscreen
          reading={compass.reading}
          availability={compass.availability}
          shownHeading={compass.shownHeading}
          shownLock={compass.shownLock}
          displayAngle={compass.displayAngle}
          guidance={compass.guidance}
          canLock={compass.canLock}
          keepAwake={compass.ui.keepAwake}
          onToggleLock={compass.toggleLock}
          onToggleKeepAwake={handleToggleKeepAwake}
          onClose={handleCloseFullscreen}
        />
      ) : null}

      {!started ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">尚未起表</h2>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            打卡前需要先在候赛页点击“开始比赛”起表。
          </p>
          <Button className="mt-4 w-full" onClick={() => navigate(MOBILE_ROUTES.LOBBY)}>
            返回候赛
          </Button>
        </Card>
      ) : inConfirm && pending ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">待确认</p>
              <h1 className="mt-1 text-xl font-bold leading-tight">第 {pending.seq} 点照片</h1>
            </div>
            <Badge tone="warning">未确认</Badge>
          </div>

          {photoUrl ? (
            <img
              src={photoUrl}
              alt={`第 ${pending.seq} 点待确认照片`}
              className="mt-3 w-full rounded-lg border border-mobile-divider object-cover"
              onError={() => setPhotoUrl(null)}
            />
          ) : (
            <p className="mt-3 rounded-lg bg-mobile-surface-2 p-3 text-base leading-6 text-mobile-muted">
              {pending.photoFile
                ? '照片已保存到本机，正在生成预览。'
                : '照片还未保存到本机。请稍等，若仍无预览，可取消后重拍。'}
            </p>
          )}

          <p className="mt-3 text-sm leading-6 text-mobile-muted">
            确认打卡时会获取当前位置。定位异常或无有效定位也可确认并继续，记录保留待核验状态，赛后按照片核验；仍未通过可通过申诉处理。
          </p>

          <div className="mt-4 grid gap-2">
            <Button
              className="w-full"
              onClick={handleConfirm}
              disabled={busy || !pending.photoFile}
            >
              <CheckCircle2 size={18} aria-hidden="true" />
              {busy ? '处理中…' : '确认打卡'}
            </Button>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="secondary" onClick={handleRetake} disabled={busy}>
                <RotateCcw size={18} aria-hidden="true" />
                重拍
              </Button>
              <Button variant="secondary" onClick={handleCancelPending} disabled={busy}>
                <XCircle size={18} aria-hidden="true" />
                取消
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">当前点位</p>
              <h1 className="mt-1 text-xl font-bold leading-tight">第 {seq} 点</h1>
              <p className="mt-1 text-sm text-mobile-muted">
                {attemptsHere.length > 0 ? `已拍 ${attemptsHere.length} 次` : '尚未拍摄'}
              </p>
            </div>
            <Badge tone={attemptsHere.length > 0 ? 'success' : 'neutral'}>
              {attemptsHere.length > 0 ? '已拍' : '待拍'}
            </Badge>
          </div>

          {photoUrl ? (
            <img
              src={photoUrl}
              alt={`第 ${seq} 点最近一次照片`}
              className="mt-3 w-full rounded-lg border border-mobile-divider object-cover"
              onError={() => setPhotoUrl(null)}
            />
          ) : null}

          <Button className="mt-4 w-full" onClick={handleCapture} disabled={busy}>
            <Camera size={18} aria-hidden="true" />
            {busy ? '处理中…' : attemptsHere.length > 0 ? '重拍本点' : '拍照打卡'}
          </Button>
          <p className="mt-3 text-sm leading-6 text-mobile-muted">
            重拍会保留之前的打卡记录。若拍照失败，请检查相机权限和存储空间，再拍一次。
          </p>
        </Card>
      )}

      <Card className="p-4">
        <h2 className="text-lg font-bold">打卡进度</h2>
        <p className="mt-1 text-sm text-mobile-muted">
          已拍 {covered} / {n} 个点位，最多解锁到第 {race.unlockedThrough} 点。
        </p>
        <ol className="mt-3 grid grid-cols-5 gap-2" aria-label="点位状态">
          {Array.from({ length: n }, (_, index) => index + 1).map((item) => {
            const done = race.attempts.some((attempt) => attempt.seq === item);
            const unlocked = item <= race.unlockedThrough;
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
                <span className="block text-xs">{done ? '已拍' : unlocked ? '可拍' : '未解锁'}</span>
              </li>
            );
          })}
        </ol>
      </Card>

      <Card className="p-4">
        <h2 className="text-lg font-bold">停表与放弃比赛</h2>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          每个点至少确认一张照片才能正常停表。长按期间继续计时，停表时间在长按满 3 秒后读取；停表后不能重拍，上传时间不计入用时。
          长按“放弃比赛”满 3 秒会直接停表，无法撤销。
        </p>
        <div className="mt-4 grid gap-2">
          <HoldButton
            className="mobile-hold-scan w-full"
            duration={3000}
            disabled={busy || inConfirm || !canFinish}
            resetKey={`${runId ?? ''}:${holdResetKey}`}
            onComplete={() => handleStop('FINISHED')}
          >
            <Flag size={18} aria-hidden="true" />
            完成打卡并停表（长按 3 秒）
          </HoldButton>
          <HoldButton
            variant="danger"
            className="mobile-hold-scan w-full"
            duration={3000}
            disabled={busy || inConfirm}
            resetKey={`${runId ?? ''}:${holdResetKey}`}
            onComplete={() => handleStop('ABANDONED')}
          >
            放弃比赛（长按 3 秒）
          </HoldButton>
        </div>
        {inConfirm ? (
          <p className="mt-3 text-sm leading-6 text-mobile-muted">
            请先确认、重拍或取消待确认的照片，再停表或放弃比赛。
          </p>
        ) : null}
        <p className="mt-3 text-xs leading-5 text-mobile-muted">
          长按期间请勿松开或移出按钮；松开、滑出或切到后台都会取消。停表回执生成后可在上传页选择重跑或退出。
        </p>
      </Card>
    </main>
  );
}
