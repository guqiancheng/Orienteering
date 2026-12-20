import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Award,
  CheckCircle2,
  ImageDown,
  RefreshCw,
  ShieldAlert,
  Timer,
} from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { MOBILE_ROUTES } from '../paths';
import { loadActiveAthleteSession, type AthleteSession } from '../session/athleteSession';
import {
  applyTrainingDetail,
  createTrainingExitGate,
  describeTrainingError,
  fetchTrainingPoster,
  formatTrainingDateTime,
  formatTrainingDuration,
  getTrainingRun,
  loadResumableTrainingState,
  saveTrainingState,
  type TrainingPunchResultItem,
  type TrainingRunResponse,
  type TrainingState,
} from '../training';
import TrainingExitButton from './TrainingExitButton';

export interface TrainingResultPageProps {
  initialState?: TrainingState | null;
  initialSession?: AthleteSession | null;
  loadDetail?: (runId: number, token: string) => Promise<TrainingRunResponse>;
  loadPoster?: (runId: number, token: string) => Promise<Blob>;
  saveState?: (state: TrainingState) => Promise<void>;
  now?: () => number;
}

function outcomeText(outcome: string | null | undefined): string {
  if (outcome === 'VALID') return '训练有效';
  if (outcome === 'INVALID') return '训练无效';
  if (outcome === 'ABANDONED') return '训练已放弃';
  return '待评分';
}

function outcomeTone(outcome: string | null | undefined): 'success' | 'danger' | 'warning' | 'neutral' {
  if (outcome === 'VALID') return 'success';
  if (outcome === 'INVALID') return 'danger';
  if (outcome === 'ABANDONED') return 'warning';
  return 'neutral';
}

function trackStatusText(status: string | null | undefined): string {
  if (status === 'UPLOADED') return '轨迹已上传';
  if (status === 'PARTIAL') return '轨迹部分上传';
  if (status === 'RECORDING') return '轨迹记录中';
  if (status === 'FAILED') return '轨迹上传失败';
  return '无轨迹';
}

function failureText(item: TrainingPunchResultItem): string {
  if (item.passed) return '通过';
  if (item.failure_reason === 'MISSING') return '缺件';
  if (item.failure_reason === 'OUT_OF_ORDER') return '顺序错误';
  if (item.failure_reason === 'NOT_PASSED') return 'GPS 未通过';
  return '未通过';
}

export default function TrainingResultPage({
  initialState,
  initialSession,
  loadDetail,
  loadPoster,
  saveState = saveTrainingState,
  now = Date.now,
}: TrainingResultPageProps = {}) {
  const navigate = useNavigate();
  const [state, setState] = useState<TrainingState | null>(initialState ?? null);
  const [session, setSession] = useState<AthleteSession | null>(initialSession ?? null);
  const [loaded, setLoaded] = useState(
    initialState !== undefined && initialSession !== undefined,
  );
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [posterLoading, setPosterLoading] = useState(false);
  const [posterError, setPosterError] = useState<string | null>(null);
  const posterUrlRef = useRef<string | null>(null);
  const saveRef = useRef(saveState);
  const nowRef = useRef(now);
  const exitGateRef = useRef(createTrainingExitGate());

  const revokePoster = useCallback(() => {
    if (posterUrlRef.current) {
      URL.revokeObjectURL(posterUrlRef.current);
      posterUrlRef.current = null;
    }
    setPosterUrl(null);
  }, []);

  useEffect(() => {
    return () => {
      void exitGateRef.current.freeze();
      if (posterUrlRef.current) {
        URL.revokeObjectURL(posterUrlRef.current);
        posterUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (initialState !== undefined && initialSession !== undefined) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const active = initialSession !== undefined
          ? initialSession
          : await loadActiveAthleteSession(nowRef.current());
        if (cancelled) return;
        setSession(active);
        const persisted = initialState !== undefined
          ? initialState
          : await loadResumableTrainingState();
        if (cancelled) return;
        if (!persisted) {
          setState(null);
          setLoaded(true);
          return;
        }
        if (persisted.phase === 'run' && !persisted.localStopped) {
          navigate(MOBILE_ROUTES.TRAINING_RUN, { replace: true });
          return;
        }
        if (persisted.phase === 'upload' && !persisted.trackUploadComplete) {
          navigate(MOBILE_ROUTES.TRAINING_UPLOAD, { replace: true });
          return;
        }
        setState(persisted);
        setLoaded(true);
      } catch {
        if (!cancelled) {
          setDetailError('读取训练结果失败，请返回队员主页。');
          setLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialSession, initialState, navigate]);

  const refreshDetail = async (activeSession = session) => {
    const current = state;
    if (!current || !activeSession || exitGateRef.current.isExited()) return;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const loader =
        loadDetail ??
        ((runId: number, token: string) => getTrainingRun(runId, token));
      const detail = await loader(current.trainingRunId, activeSession.token);
      if (exitGateRef.current.isExited()) return;
      const next = applyTrainingDetail(current, detail, nowRef.current());
      setState(next);
      await exitGateRef.current
        .write(async () => {
          await saveRef.current(next);
        })
        .catch(() => undefined);
    } catch (error) {
      if (!exitGateRef.current.isExited()) {
        setDetailError(describeTrainingError(error, '刷新训练结果失败，请稍后重试。'));
      }
    } finally {
      if (!exitGateRef.current.isExited()) setDetailLoading(false);
    }
  };

  const firstLoadKeyRef = useRef<number | null>(null);
  useEffect(() => {
    if (!loaded || !state || !session) return;
    if (firstLoadKeyRef.current === state.trainingRunId) return;
    firstLoadKeyRef.current = state.trainingRunId;
    void refreshDetail(session);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, session, state?.trainingRunId]);

  const handlePoster = async () => {
    const current = state;
    const activeSession = session;
    if (!current || !activeSession || exitGateRef.current.isExited()) return;
    setPosterLoading(true);
    setPosterError(null);
    try {
      const loader =
        loadPoster ??
        ((runId: number, token: string) => fetchTrainingPoster(runId, token));
      const blob = await loader(current.trainingRunId, activeSession.token);
      revokePoster();
      const url = URL.createObjectURL(blob);
      posterUrlRef.current = url;
      setPosterUrl(url);
    } catch (error) {
      setPosterError(describeTrainingError(error, '生成个人训练战报失败，请稍后重试。'));
    } finally {
      setPosterLoading(false);
    }
  };

  if (!loaded) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center bg-mobile-bg px-4 text-mobile-ink">
        <p className="text-base text-mobile-muted">正在读取训练结果…</p>
      </main>
    );
  }

  if (!state) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <Card className="p-4">
          <h1 className="text-xl font-bold">未找到本机训练结果</h1>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            训练结果只在提交完成后保留在本机，退出或超期清理后需在个人历史中查看摘要。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.HUB)}>返回队员主页</Button>
            <Button
              variant="secondary"
              onClick={() => navigate(MOBILE_ROUTES.TRAINING_COURSES)}
            >
              前往训练库
            </Button>
          </div>
        </Card>
      </main>
    );
  }

  const result = state.detail ?? state.finishResponse;
  const outcome = result?.outcome ?? null;
  const punchDetail = result?.punch_detail ?? [];
  const controlCount = result?.control_count ?? state.controlCount;
  const clockAnomaly = result?.clock_anomaly ?? false;
  const durationMs = result?.duration_ms ?? null;
  const trackStatus = result?.track_status ?? 'NONE';

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="mobile-topo-banner -mx-4 -mt-6 flex items-center justify-between gap-3 px-4 pb-5 pt-6">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-11 w-11 items-center justify-center rounded-full border-2 border-mobile-telemetry-accent text-mobile-telemetry-accent"
          >
            <Award size={22} />
          </span>
          <div>
            <p className="text-xs font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              TRAINING RESULT
            </p>
            <h1 className="text-xl font-bold leading-tight text-mobile-telemetry-ink">
              训练结果
            </h1>
          </div>
        </div>
        <Badge tone={outcomeTone(outcome)} className="shrink-0 whitespace-nowrap">{outcomeText(outcome)}</Badge>
      </header>

      <Card className="p-4">
        <p className="text-xs font-semibold tracking-wide text-mobile-muted">训练课程</p>
        <h2 className="mt-1 text-xl font-bold leading-tight">
          {state.eventName || result?.event_name || '赛后训练'}
        </h2>
        <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3 text-sm">
          <div>
            <dt className="text-mobile-muted">结果</dt>
            <dd className="mt-0.5 text-lg font-bold">{outcomeText(outcome)}</dd>
          </div>
          <div>
            <dt className="text-mobile-muted">训练用时</dt>
            <dd className="mt-0.5 font-mono text-lg font-bold tabular-nums">
              {clockAnomaly ? '跨开机周期' : formatTrainingDuration(durationMs)}
            </dd>
          </div>
          <div>
            <dt className="text-mobile-muted">打卡点</dt>
            <dd className="mt-0.5 font-semibold">{controlCount} 个</dd>
          </div>
          <div>
            <dt className="text-mobile-muted">轨迹</dt>
            <dd className="mt-0.5 font-semibold">{trackStatusText(trackStatus)}</dd>
          </div>
        </dl>
        <p className="mt-2 text-xs leading-5 text-mobile-muted">
          停表 {formatTrainingDateTime(result?.finished_at_device ?? state.finishSnapshot?.wallClockMs)} ·
          提交于 {formatTrainingDateTime(state.finishResponse?.finished_received_at)} · 规则{' '}
          {state.ruleVersion === 'RETAKE_V2' ? '支持同点补打' : '旧版顺序规则'}
        </p>
        {clockAnomaly ? (
          <p className="mt-2 rounded-lg bg-mobile-warning-surface p-2 text-sm leading-6 text-mobile-warning">
            本次训练跨设备开机周期，服务器未计算有效用时，打卡与顺序结果仍按规则判定。
          </p>
        ) : null}
        {result?.expired ? (
          <p className="mt-2 rounded-lg bg-mobile-warning-surface p-2 text-sm leading-6 text-mobile-warning">
            该训练记录在服务器侧标记为已超期。
          </p>
        ) : null}
      </Card>

      {!session ? (
        <div
          role="status"
          className="rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-base leading-6 text-mobile-warning"
        >
          队员登录已过期或已退出，结果仍保留在本机；重新登录后可刷新逐点判定并生成个人训练战报。
        </div>
      ) : null}

      {detailError ? (
        <div
          role="alert"
          className="rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-base leading-6 text-mobile-warning"
        >
          <div className="flex items-start gap-2">
            <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p>{detailError}</p>
          </div>
        </div>
      ) : null}

      <Card className="p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-bold">逐点判定</h2>
          <Button
            variant="secondary"
            className="h-10 px-3"
            onClick={() => void refreshDetail()}
            disabled={detailLoading || !session}
          >
            <RefreshCw size={16} aria-hidden="true" />
            {detailLoading ? '刷新中…' : '刷新'}
          </Button>
        </div>
        {punchDetail.length > 0 ? (
          <ul className="mt-3 grid gap-2">
            {punchDetail.map((item) => (
              <li
                key={item.seq}
                className="flex items-center justify-between gap-2 rounded-lg border border-mobile-divider bg-mobile-surface-2 px-3 py-2"
              >
                <div>
                  <p className="font-semibold">
                    第 {item.seq} 点{item.expected_code ? ` · ${item.expected_code}` : ''}
                  </p>
                  <p className="text-xs text-mobile-muted">
                    打卡尝试 {item.attempts?.length ?? 0} 次
                    {item.adopted_attempt_seq != null
                      ? ` · 采纳第 ${item.adopted_attempt_seq} 次`
                      : ''}
                  </p>
                </div>
                <Badge tone={item.passed ? 'success' : 'danger'}>{failureText(item)}</Badge>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-base leading-6 text-mobile-muted">
            正在等待服务器返回逐点判定，请点击刷新。
          </p>
        )}
      </Card>

      <Card className="p-4">
        <div className="flex items-start gap-3">
          <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
          <div>
            <h2 className="text-base font-bold">纯纸质图 GPS 训练</h2>
            <p className="mt-1 text-sm leading-6 text-mobile-muted">
              本场训练仅记录 GPS 打卡与分段轨迹，全程无电子底图展示、无拍照、无 OCR、无原片写入。
            </p>
          </div>
        </div>
        <p className="mt-3 flex items-center gap-1 text-xs text-mobile-muted">
          <Timer size={14} aria-hidden="true" />
          准备 {formatTrainingDateTime(state.preparedAt)} · 截止{' '}
          {formatTrainingDateTime(state.expiresAt)}
        </p>
      </Card>

      <Card className="p-4">
        <h2 className="text-lg font-bold">个人训练战报</h2>
        <p className="mt-1 text-sm leading-6 text-mobile-muted">
          按需由服务器即时生成个人训练海报，仅在本机预览，不写入服务器媒体目录。
        </p>
        <Button
          className="mt-3 w-full"
          onClick={() => void handlePoster()}
          disabled={posterLoading || !session}
        >
          <ImageDown size={18} aria-hidden="true" />
          {posterLoading ? '正在生成…' : posterUrl ? '重新生成个人训练战报' : '生成个人训练战报'}
        </Button>
        {posterError ? (
          <p role="alert" className="mt-3 text-sm font-bold text-mobile-danger">
            {posterError}
          </p>
        ) : null}
        {posterUrl ? (
          <figure className="mt-3 grid gap-2">
            <img
              src={posterUrl}
              alt="个人训练战报"
              className="w-full rounded-xl border border-mobile-divider"
            />
            <figcaption className="text-xs text-mobile-muted">
              个人训练战报仅在本机预览。
            </figcaption>
          </figure>
        ) : null}
      </Card>

      <TrainingExitButton
        className="w-full"
        label="返回队员主页并清理本机"
        disabled={posterLoading || detailLoading}
        beforeExit={() => exitGateRef.current.freeze()}
      />
    </main>
  );
}
