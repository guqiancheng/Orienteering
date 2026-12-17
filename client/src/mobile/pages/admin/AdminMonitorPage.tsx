import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import {
  Activity,
  ArrowRightLeft,
  CheckCircle2,
  Gauge,
  ListOrdered,
  RefreshCw,
  ShieldAlert,
  Timer,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../../shared/ui';
import type { components } from '../../../shared/api/schema';
import { MOBILE_ROUTES } from '../../routes';
import { AdminShell } from './AdminShell';
import {
  describeAdminError,
  fetchEventMonitor,
  issueTakeoverCode,
} from './api';
import {
  CLOCK_REVIEW_LABELS,
  PHASE_LABELS,
  UPLOAD_STATE_LABELS,
  formatDateTime,
  formatPaceSecPerKm,
  formatTime,
  outcomeText,
  outcomeTone,
} from './format';
import { adminPath, parseEventIdParam } from './paths';
import { createRequestId } from './session';
import { useAdminSession } from './useAdminSession';
import { QrCodeView } from './QrCodeView';

type MonitorResponse = components['schemas']['EventMonitorResponse'];
type MonitorRunner = components['schemas']['MonitorRunnerItem'];
type TelemetrySummary = components['schemas']['TelemetrySummary'];
type TakeoverCodeResponse = components['schemas']['IssueTakeoverCodeResponse'];

const AUTO_REFRESH_MS = 5000;

// 手动刷新反馈状态机：仅手动操作写入状态条；自动轮询保持静默，
// 成功时只清除已被更新快照推翻的失败条。快照序号由 load 成功时递增。
export type RefreshFeedback = {
  state: 'idle' | 'refreshing' | 'done' | 'failed';
  at: number | null;
  /** 失败时，自该次尝试发起后显示内容是否确实未更新。 */
  contentStale: boolean;
  attempt: number;
};

export const INITIAL_REFRESH_FEEDBACK: RefreshFeedback = {
  state: 'idle',
  at: null,
  contentStale: false,
  attempt: 0,
};

export type RefreshFeedbackEvent =
  | { type: 'manualStart'; attempt: number }
  | {
      type: 'manualResult';
      attempt: number;
      ok: boolean;
      at: number;
      seqAtStart: number;
      seqNow: number;
    }
  | { type: 'autoSuccess' };

export function refreshFeedbackReducer(
  feedback: RefreshFeedback,
  event: RefreshFeedbackEvent,
): RefreshFeedback {
  switch (event.type) {
    case 'manualStart':
      return { state: 'refreshing', at: null, contentStale: false, attempt: event.attempt };
    case 'manualResult':
      // 连点会并发多次刷新，只有最后一次尝试的结果可以决定状态条。
      if (event.attempt !== feedback.attempt) return feedback;
      if (event.ok) return { ...feedback, state: 'done', at: event.at, contentStale: false };
      // 请求期间已有更新快照到达（自动轮询或先前请求）时，不能再声称内容未更新。
      return {
        ...feedback,
        state: 'failed',
        at: event.at,
        contentStale: event.seqNow === event.seqAtStart,
      };
    case 'autoSuccess':
      // 自动成功说明显示内容已更新：清除残留失败条，但不插入新状态条。
      return feedback.state === 'failed'
        ? { ...feedback, state: 'idle', at: null, contentStale: false }
        : feedback;
  }
}

// 数据采用判定：手动响应仅在仍为最后一次尝试时才写入名单/更新时间/错误与快照序号，
// 较早手动响应在数据与反馈两处一起丢弃，避免旧名单覆盖较新失败条造成数据与提示矛盾。
// 自动与初始加载始终采用，保持轮询静默恢复与 R1 两种请求顺序不变。
export function shouldApplyLoadResponse(
  mode: 'initial' | 'manual' | 'auto',
  attempt: number | undefined,
  latestAttempt: number,
): boolean {
  return mode !== 'manual' || attempt === latestAttempt;
}

function isActiveRun(run: MonitorRunner): boolean {
  return run.phase === 'REGISTERED' || run.phase === 'RUNNING' || run.phase === 'FINISHING';
}

function CountTile({ label, value, tone }: { label: string; value: number; tone?: 'warning' | 'danger' }) {
  const color =
    tone === 'danger' ? 'text-mobile-danger-ink' : tone === 'warning' ? 'text-mobile-warning' : 'text-mobile-ink';
  return (
    <div className="rounded-lg bg-mobile-surface-2 p-3">
      <p className="text-xs text-mobile-muted">{label}</p>
      <p className={`mt-1 text-xl font-bold tabular-nums ${color}`}>{value}</p>
    </div>
  );
}

function SummaryMetric({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: 'warning' | 'danger';
}) {
  const color =
    tone === 'danger' ? 'text-mobile-danger-ink' : tone === 'warning' ? 'text-mobile-warning' : 'text-mobile-ink';
  return (
    <div className="rounded-lg bg-mobile-surface-2 p-3">
      <p className="text-xs font-semibold text-mobile-muted">{label}</p>
      <p className={`mt-1 text-xl font-bold tabular-nums ${color}`}>{value}</p>
      {hint ? <p className="mt-0.5 text-xs leading-4 text-mobile-muted">{hint}</p> : null}
    </div>
  );
}

/** 顶部 3×2 实时态势摘要，数据直接取自现有 monitor 轮询响应。 */
export function RealtimeSummaryCard({ telemetry }: { telemetry: TelemetrySummary }) {
  const pendingAppeals = telemetry.pending_appeals_count;
  const pendingClock = telemetry.pending_clock_reviews_count;
  const pendingTone = pendingAppeals > 0 ? 'danger' : pendingClock > 0 ? 'warning' : undefined;
  const pendingHint =
    pendingAppeals > 0
      ? '存在待处理申诉'
      : pendingClock > 0
        ? '存在待核时记录'
        : '暂无待办';
  return (
    <Card className="p-4" aria-labelledby="realtime-summary-heading">
      <div className="flex items-center gap-2">
        <Activity size={20} className="text-mobile-primary" aria-hidden="true" />
        <h2 id="realtime-summary-heading" className="text-lg font-bold">
          实时态势
        </h2>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <SummaryMetric
          label="在途 / 总人数"
          value={`${telemetry.active_runners} / ${telemetry.total_runners}`}
          hint={`冲线率 ${(telemetry.finish_rate * 100).toFixed(1)}% · 冲线 ${telemetry.finished_runners}`}
        />
        <SummaryMetric
          label="最快配速"
          value={formatPaceSecPerKm(telemetry.fastest_pace_sec_per_km)}
          hint={
            telemetry.leader_bib
              ? `min/km · 领先 #${telemetry.leader_bib}`
              : '暂无有效成绩'
          }
        />
        <SummaryMetric
          label="近 10 分钟冲线"
          value={String(telemetry.recent_10m_finishes)}
          hint={`累计冲线 ${telemetry.finished_runners}`}
        />
        <SummaryMetric
          label="待办申诉 / 核时"
          value={`${pendingAppeals} / ${pendingClock}`}
          hint={pendingHint}
          tone={pendingTone}
        />
        <SummaryMetric
          label="核验完成"
          value={telemetry.verified_runners != null ? String(telemetry.verified_runners) : '—'}
          hint="已冲线且核验就绪"
        />
        <SummaryMetric
          label="成绩有效"
          value={telemetry.valid_runners != null ? String(telemetry.valid_runners) : '—'}
          hint="已核验且当前有效"
        />
      </div>
    </Card>
  );
}

export default function AdminMonitorPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const sessionState = useAdminSession(eventId);
  const [monitor, setMonitor] = useState<MonitorResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  // 仅手动刷新写入反馈；5 秒自动刷新保持静默，成功时只清除陈旧失败条。
  const [feedback, dispatchFeedback] = useReducer(refreshFeedbackReducer, INITIAL_REFRESH_FEEDBACK);
  // 连点会并发多次刷新，只有最后一次尝试的结果可以决定状态条。
  const refreshTokenRef = useRef(0);
  // 数据快照序号：每次 load 成功递增，用于判断显示内容是否已更新。
  const snapshotSeqRef = useRef(0);
  const [takeover, setTakeover] = useState<{
    run: MonitorRunner;
    requestId: string;
    data: TakeoverCodeResponse | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (mode: 'initial' | 'manual' | 'auto', attempt?: number) => {
      if (sessionState.status !== 'ready') return false;
      const token = sessionState.session.adminToken;
      if (mode === 'initial') setLoading(true);
      else setRefreshing(true);
      try {
        const response = await fetchEventMonitor(eventId as number, token);
        if (!mounted.current) return false;
        // 较早手动响应已被更新的尝试取代：数据不采用，快照序号不递增。
        if (!shouldApplyLoadResponse(mode, attempt, refreshTokenRef.current)) return false;
        setMonitor(response);
        setUpdatedAt(Date.now());
        setError(null);
        snapshotSeqRef.current += 1;
        if (mode === 'auto') dispatchFeedback({ type: 'autoSuccess' });
        return true;
      } catch (loadError) {
        if (!mounted.current) return false;
        // 较早手动失败同样丢弃，不覆盖较新尝试已应用的错误横幅与反馈。
        if (!shouldApplyLoadResponse(mode, attempt, refreshTokenRef.current)) return false;
        setError(describeAdminError(loadError));
        return false;
      } finally {
        if (!mounted.current) return;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [eventId, sessionState],
  );

  const manualRefresh = async () => {
    const attempt = ++refreshTokenRef.current;
    const seqAtStart = snapshotSeqRef.current;
    dispatchFeedback({ type: 'manualStart', attempt });
    const ok = (await load('manual', attempt)) === true;
    if (!mounted.current) return;
    dispatchFeedback({
      type: 'manualResult',
      attempt,
      ok,
      at: Date.now(),
      seqAtStart,
      seqNow: snapshotSeqRef.current,
    });
  };

  useEffect(() => {
    if (sessionState.status !== 'ready' || eventId === null) return;
    void load('initial');
    const timer = window.setInterval(() => {
      void load('auto');
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [eventId, load, sessionState.status]);

  const openTakeover = (run: MonitorRunner) => {
    setTakeover({ run, requestId: createRequestId(), data: null, loading: false, error: null });
  };

  const submitTakeover = async (requestId: string) => {
    if (!takeover || sessionState.status !== 'ready' || eventId === null) return;
    setTakeover((current) =>
      current ? { ...current, requestId, loading: true, error: null } : current,
    );
    try {
      const data = await issueTakeoverCode(
        eventId,
        takeover.run.run_id,
        sessionState.session.adminToken,
        requestId,
      );
      if (!mounted.current) return;
      setTakeover((current) => (current ? { ...current, data, loading: false } : current));
    } catch (takeoverError) {
      if (!mounted.current) return;
      setTakeover((current) =>
        current
          ? { ...current, loading: false, error: describeAdminError(takeoverError) }
          : current,
      );
    }
  };

  if (eventId === null) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-4">
        <p role="alert" className="text-base font-bold text-mobile-danger">
          赛事 ID 无效，无法进入现场看板。
        </p>
        <Button onClick={() => navigate(MOBILE_ROUTES.ADMIN_LOGIN, { replace: true })}>
          返回管理员登录
        </Button>
      </main>
    );
  }

  if (sessionState.status === 'loading') {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4">
        <p className="text-base text-mobile-muted">正在检查管理员登录状态…</p>
      </main>
    );
  }

  if (sessionState.status === 'missing') {
    return <Navigate to={MOBILE_ROUTES.ADMIN_LOGIN} replace />;
  }

  const counts = monitor?.counts;
  const runners = monitor?.runners ?? [];

  return (
    <AdminShell
      session={sessionState.session}
      active="monitor"
      title="现场看板"
      description="每 5 秒刷新一次。这里只显示服务器收到的记录，离线选手的起表或停表状态可能延迟更新。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void manualRefresh()}
          disabled={refreshing || loading}
          aria-label="立即刷新现场看板"
        >
          <RefreshCw
            size={18}
            className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined}
            aria-hidden="true"
          />
          {feedback.state === 'refreshing' ? '刷新中…' : '刷新'}
        </Button>
      }
    >
      <div role="status" aria-live="polite" className="contents">
        {feedback.state === 'refreshing' ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-sm font-bold text-mobile-ink">
            <RefreshCw
              size={18}
              className="shrink-0 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            正在刷新现场看板…
          </p>
        ) : feedback.state === 'done' && feedback.at !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm font-bold text-mobile-success-ink">
            <CheckCircle2 size={18} className="shrink-0" aria-hidden="true" />
            现场看板刷新完成 · {formatTime(feedback.at)}
          </p>
        ) : feedback.state === 'failed' && feedback.at !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm font-bold text-mobile-warning">
            <TriangleAlert size={18} className="shrink-0" aria-hidden="true" />
            刷新失败 · {formatTime(feedback.at)} ·{' '}
            {feedback.contentStale ? '当前显示内容未更新' : '显示内容已更新'}
          </p>
        ) : null}
      </div>

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-sm leading-5 text-mobile-danger-ink"
        >
          <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p>{error}</p>
        </div>
      ) : null}

      {loading && !monitor ? (
        <Card className="p-4">
          <p className="text-sm text-mobile-muted">正在读取现场状态…</p>
        </Card>
      ) : monitor ? (
        <>
          {monitor.telemetry ? <RealtimeSummaryCard telemetry={monitor.telemetry} /> : null}
          <Card className="p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <Gauge size={20} className="text-mobile-primary" aria-hidden="true" />
                <h2 className="text-lg font-bold">赛事进度</h2>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={monitor.status === 'PUBLISHED' ? 'success' : 'warning'}>
                  {monitor.status === 'PUBLISHED'
                    ? '进行中'
                    : monitor.status === 'ENDED'
                      ? '已结束'
                      : '草稿'}
                </Badge>
                <span className="text-xs text-mobile-muted">
                  {updatedAt ? `更新 ${formatTime(updatedAt)}` : '—'}
                </span>
              </div>
            </div>
            {counts ? (
              <div className="mt-3 grid grid-cols-2 gap-2">
                <CountTile label="累计报名" value={counts.registered} />
                <CountTile label="候赛取消" value={counts.registration_cancelled} />
                <CountTile label="当前占位" value={counts.occupied} />
                <CountTile label="已上报起表" value={counts.started_reported} />
                <CountTile label="停表待补传" value={counts.finishing_missing} tone="warning" />
                <CountTile label="核验中" value={counts.verifying} tone="warning" />
                <CountTile label="已出分" value={counts.ready} />
                <CountTile
                  label="待核时"
                  value={counts.pending_clock_reviews}
                  tone={counts.pending_clock_reviews > 0 ? 'warning' : undefined}
                />
                <CountTile
                  label="待处理申诉"
                  value={counts.pending_appeals}
                  tone={counts.pending_appeals > 0 ? 'danger' : undefined}
                />
                <CountTile label="状态版本" value={monitor.state_version} />
              </div>
            ) : null}
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <Button
                variant="secondary"
                onClick={() =>
                  navigate(adminPath(MOBILE_ROUTES.ADMIN_CLOCK_REVIEWS, { eventId }))
                }
              >
                <Timer size={18} aria-hidden="true" />
                核对用时{counts ? `（${counts.pending_clock_reviews}）` : ''}
              </Button>
              <Button
                variant="secondary"
                onClick={() => navigate(adminPath(MOBILE_ROUTES.ADMIN_APPEALS, { eventId }))}
              >
                <TriangleAlert size={18} aria-hidden="true" />
                处理申诉{counts ? `（${counts.pending_appeals}）` : ''}
              </Button>
              <Button
                variant="secondary"
                onClick={() => navigate(adminPath(MOBILE_ROUTES.ADMIN_END_EVENT, { eventId }))}
              >
                <ShieldAlert size={18} aria-hidden="true" />
                前往关赛
              </Button>
              <Button
                variant="secondary"
                onClick={() =>
                  navigate(adminPath(MOBILE_ROUTES.ADMIN_LEADERBOARD, { eventId }))
                }
              >
                <ListOrdered size={18} aria-hidden="true" />
                查看排行榜
              </Button>
            </div>
          </Card>

          <section className="grid gap-3" aria-labelledby="runner-list-heading">
            <div className="flex items-end justify-between gap-2">
              <h2 id="runner-list-heading" className="text-lg font-bold">
                参赛记录
              </h2>
              <p className="text-sm text-mobile-muted">共 {runners.length} 条</p>
            </div>

            {runners.length === 0 ? (
              <Card className="p-4">
                <p className="text-base leading-6 text-mobile-muted">
                  当前赛事还没有报名记录。请确认赛事已发布并已发放赛事码。
                </p>
              </Card>
            ) : (
              runners.map((run) => (
                <Card key={run.run_id} className="p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                        记录编号 {run.run_id}
                      </p>
                      <p className="mt-0.5 text-lg font-bold leading-tight">
                        {run.player_name} · 参赛号 {run.bib}
                      </p>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                      <Badge tone={run.phase === 'CLOSED' ? 'neutral' : 'success'}>
                        {PHASE_LABELS[run.phase]}
                      </Badge>
                      <Badge tone={outcomeTone(run.outcome)}>{outcomeText(run.outcome)}</Badge>
                    </div>
                  </div>

                  <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-mobile-surface-2 p-3 text-sm">
                    <div>
                      <dt className="text-mobile-muted">服务器记录</dt>
                      <dd className="mt-0.5 font-bold">{UPLOAD_STATE_LABELS[run.upload_state]}</dd>
                    </div>
                    <div>
                      <dt className="text-mobile-muted">已上传</dt>
                      <dd className="mt-0.5 font-bold">
                        {run.uploaded_count} / {run.expected_count}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-mobile-muted">最近联系</dt>
                      <dd className="mt-0.5 font-bold">{formatTime(run.last_contact_at)}</dd>
                    </div>
                    <div>
                      <dt className="text-mobile-muted">核时状态</dt>
                      <dd className="mt-0.5 font-bold">
                        {CLOCK_REVIEW_LABELS[run.clock_review_state]}
                      </dd>
                    </div>
                  </dl>

                  {run.clock_anomaly ? (
                    <p className="mt-2 flex items-start gap-2 text-sm leading-5 text-mobile-warning">
                      <Timer size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                      设备计时异常。若状态为“待核时”，请到“待核时”核对用时。
                    </p>
                  ) : null}

                  {run.appeal_state === 'APPEALED' ? (
                    <p className="mt-2 flex items-start gap-2 text-sm leading-5 text-mobile-danger-ink">
                      <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                      选手已提交申诉，等待仲裁。
                    </p>
                  ) : null}

                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    <Button
                      variant="secondary"
                      onClick={() =>
                        navigate(
                          adminPath(MOBILE_ROUTES.ADMIN_RUN_REVIEW, {
                            eventId,
                            runId: run.run_id,
                          }),
                        )
                      }
                    >
                      <CheckCircle2 size={18} aria-hidden="true" />
                      查看成绩与仲裁
                    </Button>
                    {isActiveRun(run) ? (
                      <Button variant="secondary" onClick={() => openTakeover(run)}>
                        <ArrowRightLeft size={18} aria-hidden="true" />
                        签发取回码
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        disabled
                        aria-label="这条记录已出分或关闭，不可签发取回码"
                      >
                        <XCircle size={18} aria-hidden="true" />
                        不可签发取回码
                      </Button>
                    )}
                  </div>
                </Card>
              ))
            )}
          </section>

          <p className="text-xs leading-5 text-mobile-muted">
            看板只显示服务器可证实的记录；上传耗时不计入比赛用时，核验完成后才会出分。
          </p>
        </>
      ) : null}

      <Dialog
        open={takeover !== null}
        onOpenChange={(open) => {
          if (!open) setTakeover(null);
        }}
        title={takeover ? `签发取回码 · ${takeover.run.player_name}（参赛号 ${takeover.run.bib}）` : '取回码'}
        description="请先核对姓名和参赛号。选手在新手机上领用后，旧手机的参赛凭证立即失效，未上传的照片无法转移。"
        cancelLabel="关闭"
        actions={
          takeover ? (
            <Button
              onClick={() => void submitTakeover(createRequestId())}
              disabled={takeover.loading}
            >
              {takeover.loading ? '签发中…' : takeover.data ? '重新签发' : '签发取回码'}
            </Button>
          ) : undefined
        }
      >
        {takeover ? (
          <div className="grid gap-3">
            {takeover.error ? (
              <p role="alert" className="text-sm font-bold text-mobile-danger">
                {takeover.error}
              </p>
            ) : null}
            {takeover.data ? (
              <>
                <QrCodeView
                  value={takeover.data.qr_payload}
                  label={`${takeover.run.player_name}（参赛号 ${takeover.run.bib}）的接管二维码`}
                />
                <div className="rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3 text-center">
                  <p className="text-xs font-semibold text-mobile-muted">6 位取回码</p>
                  <p className="mt-1 text-3xl font-bold tracking-[0.35em] tabular-nums">
                    {takeover.data.code}
                  </p>
                  <p className="mt-1 text-xs text-mobile-muted">
                    过期时间 {formatDateTime(takeover.data.expires_at)}（单次有效）
                  </p>
                </div>
                <p className="text-sm leading-6 text-mobile-warning">
                  请让选手当面在新手机的“设置”中扫描接管二维码或输入取回码，再点“领用参赛记录”。请勿转发。
                </p>
              </>
            ) : (
              <p className="text-base leading-6 text-mobile-muted">
                取回码只能用一次。请等选手准备好新手机后再签发。
              </p>
            )}
          </div>
        ) : null}
      </Dialog>
    </AdminShell>
  );
}
