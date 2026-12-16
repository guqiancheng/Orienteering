import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import {
  CheckCircle2,
  RefreshCw,
  ShieldAlert,
  Timer,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { Badge, Button, Card, Dialog, Field } from '../../../shared/ui';
import type { components } from '../../../shared/api/schema';
import { MOBILE_ROUTES } from '../../routes';
import { AdminShell } from './AdminShell';
import { describeAdminError, fetchClockReviews, submitClockReview } from './api';
import {
  CLOCK_REVIEW_LABELS,
  formatDateTime,
  formatDurationMs,
  formatMsForInput,
  formatTime,
  parseDurationSecondsToMs,
  shortenBootId,
} from './format';
import { parseEventIdParam } from './paths';
import { useAdminSession } from './useAdminSession';

type ClockReviewItem = components['schemas']['ClockReviewItem'];
type Decision = components['schemas']['ClockReviewDecision'];

interface ProcessedReview {
  decision: Decision;
  resultText: string;
}

interface ReviewEntry {
  run: ClockReviewItem;
  processed: ProcessedReview | null;
}

interface DecisionDraft {
  run: ClockReviewItem;
  decision: Decision;
  durationInput: string;
  note: string;
  error: string | null;
  submitting: boolean;
}

// 已处理记录留在原位，其余记录不因列表缩短而上移到原记录的位置。
function mergeEntries(previous: ReviewEntry[], fresh: ClockReviewItem[]): ReviewEntry[] {
  const latest = new Map(fresh.map((run) => [run.run_id, run]));
  const merged: ReviewEntry[] = [];
  for (const entry of previous) {
    if (entry.processed) {
      merged.push(entry);
      continue;
    }
    const run = latest.get(entry.run.run_id);
    if (run) merged.push({ run, processed: null });
  }
  const shown = new Set(merged.map((entry) => entry.run.run_id));
  for (const run of fresh) {
    if (!shown.has(run.run_id)) merged.push({ run, processed: null });
  }
  return merged;
}

function ProcessedReviewRow({ entry }: { entry: ReviewEntry }) {
  const approved = entry.processed?.decision === 'APPROVED';
  return (
    <Card
      className={`flex items-start gap-3 border-l-4 p-3 ${
        approved ? 'border-l-mobile-primary' : 'border-l-mobile-danger'
      }`}
    >
      {approved ? (
        <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
      ) : (
        <XCircle size={20} className="mt-0.5 shrink-0 text-mobile-danger" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold tracking-wide text-mobile-muted">已处理</p>
        <p className="mt-0.5 break-words text-lg font-bold leading-tight">
          {entry.run.player_name} · {entry.run.bib}
        </p>
        <p className="mt-0.5 text-sm leading-5 text-mobile-muted">{entry.processed?.resultText}</p>
      </div>
    </Card>
  );
}

export default function AdminClockReviewsPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const sessionState = useAdminSession(eventId);
  const [entries, setEntries] = useState<ReviewEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<DecisionDraft | null>(null);
  // 手动刷新反馈：进行中、完成与失败都给出可见文字。
  const [refreshState, setRefreshState] = useState<'idle' | 'refreshing' | 'done' | 'failed'>('idle');
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  // 连点会并发多次刷新，只有最后一次尝试的结果可以决定状态条。
  const refreshTokenRef = useRef(0);
  // 提交始终绑定打开对话框时的那条记录；异步回调按 run_id 回写，不改到其他记录。
  const draftRunRef = useRef<number | null>(null);
  const inFlightRef = useRef(new Set<number>());

  const load = useCallback(async () => {
    if (sessionState.status !== 'ready' || eventId === null) return false;
    setLoading(true);
    try {
      const response = await fetchClockReviews(eventId, sessionState.session.adminToken);
      setEntries((previous) => mergeEntries(previous, response.items ?? []));
      setError(null);
      return true;
    } catch (loadError) {
      setError(describeAdminError(loadError));
      return false;
    } finally {
      setLoading(false);
    }
  }, [eventId, sessionState]);

  const manualRefresh = async () => {
    const token = ++refreshTokenRef.current;
    setRefreshState('refreshing');
    const ok = await load();
    if (refreshTokenRef.current !== token) return;
    setRefreshState(ok ? 'done' : 'failed');
    setRefreshedAt(Date.now());
  };

  useEffect(() => {
    void load();
  }, [load]);

  if (eventId === null) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-4">
        <p role="alert" className="text-base font-bold text-mobile-danger">
          赛事 ID 无效，无法读取待核时列表。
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

  const token = sessionState.session.adminToken;

  const closeDraft = () => {
    draftRunRef.current = null;
    setDraft(null);
  };

  const openDraft = (run: ClockReviewItem, decision: Decision) => {
    setMessage(null);
    draftRunRef.current = run.run_id;
    setDraft({
      run,
      decision,
      durationInput: formatMsForInput(run.duration_ms),
      note: '',
      error: null,
      submitting: false,
    });
  };

  const submit = async () => {
    if (!draft || eventId === null || inFlightRef.current.has(draft.run.run_id)) return;
    const runId = draft.run.run_id;
    const who = `${draft.run.player_name}（${draft.run.bib}）`;
    let payload: components['schemas']['ClockReviewDecisionRequest'];
    let resultText: string;
    let doneMessage: string;
    if (draft.decision === 'APPROVED') {
      const approvedMs = parseDurationSecondsToMs(draft.durationInput);
      if (approvedMs === null) {
        setDraft({ ...draft, error: '请输入大于 0 的核准用时（秒，可保留 1 位小数）。' });
        return;
      }
      payload = {
        decision: 'APPROVED',
        approved_duration_ms: approvedMs,
        clock_review_note: draft.note.trim() || null,
        reviewed_by: 'App 现场管理员',
      };
      resultText = `已核准，用时 ${formatDurationMs(approvedMs)}`;
      doneMessage = `已核准 ${who} 的用时 ${formatDurationMs(approvedMs)}。`;
    } else {
      const note = draft.note.trim();
      if (!note) {
        setDraft({ ...draft, error: '核时驳回必须填写原因。' });
        return;
      }
      payload = {
        decision: 'REJECTED',
        clock_review_note: note,
        reviewed_by: 'App 现场管理员',
      };
      resultText = '已驳回，成绩标记无效并移出榜单';
      doneMessage = `已驳回 ${who} 的核时记录，成绩标记无效并移出榜单。`;
    }
    inFlightRef.current.add(runId);
    setDraft({ ...draft, submitting: true, error: null });
    try {
      await submitClockReview(runId, token, payload);
      if (draftRunRef.current === runId) closeDraft();
      setMessage(doneMessage);
      setEntries((current) =>
        current.map((entry) =>
          entry.run.run_id === runId
            ? { run: entry.run, processed: { decision: payload.decision, resultText } }
            : entry,
        ),
      );
      await load();
    } catch (submitError) {
      const failure = describeAdminError(submitError);
      if (draftRunRef.current === runId) {
        setDraft((current) =>
          current && current.run.run_id === runId
            ? { ...current, submitting: false, error: failure }
            : current,
        );
      } else {
        setError(failure);
      }
    } finally {
      inFlightRef.current.delete(runId);
    }
  };

  const pending = entries.filter((entry) => entry.processed === null);
  const processedCount = entries.length - pending.length;

  return (
    <AdminShell
      session={sessionState.session}
      active="clock"
      title="待核时"
      description="成绩有效但设备计时异常时，请核对比赛用时。核时驳回后成绩无效，选手不能再申诉。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void manualRefresh()}
          disabled={loading}
          aria-label="刷新待核时列表"
        >
          <RefreshCw
            size={18}
            className={loading ? 'animate-spin motion-reduce:animate-none' : undefined}
            aria-hidden="true"
          />
          {refreshState === 'refreshing' ? '刷新中…' : '刷新'}
        </Button>
      }
    >
      <div role="status" aria-live="polite" className="contents">
        {refreshState === 'refreshing' ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-sm font-bold text-mobile-ink">
            <RefreshCw
              size={18}
              className="shrink-0 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            正在刷新待核时列表…
          </p>
        ) : refreshState === 'done' && refreshedAt !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm font-bold text-mobile-success-ink">
            <CheckCircle2 size={18} className="shrink-0" aria-hidden="true" />
            待核时列表刷新完成 · {formatTime(refreshedAt)}
          </p>
        ) : refreshState === 'failed' && refreshedAt !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm font-bold text-mobile-warning">
            <TriangleAlert size={18} className="shrink-0" aria-hidden="true" />
            刷新失败 · {formatTime(refreshedAt)} · 当前显示内容未更新
          </p>
        ) : null}
      </div>

      {message ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm font-bold text-mobile-success-ink"
        >
          <CheckCircle2 size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          {message}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-sm leading-5 text-mobile-danger-ink"
        >
          <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p>{error}</p>
        </div>
      ) : null}

      {loading && entries.length === 0 ? (
        <Card className="p-4">
          <p className="text-sm text-mobile-muted">正在读取待核时记录…</p>
        </Card>
      ) : entries.length === 0 ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">暂无待核时记录</h2>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            成绩有效且需要核对用时的记录会显示在这里。核时完成前暂不排名，选手不能确认成绩。
          </p>
        </Card>
      ) : (
        <>
        {processedCount > 0 ? (
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-bold leading-5 text-mobile-muted">
              已处理 {processedCount} 条，摘要保留在原位置；处理前请在确认框核对姓名与参赛号。
            </p>
            <Button
              variant="secondary"
              className="h-12 shrink-0 px-3 text-sm"
              onClick={() => setEntries((current) => current.filter((entry) => !entry.processed))}
            >
              清除已处理摘要
            </Button>
          </div>
        ) : null}
        {entries.map((entry) =>
          entry.processed ? (
            <ProcessedReviewRow key={entry.run.run_id} entry={entry} />
          ) : (
            <Card key={entry.run.run_id} className="p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                    #{entry.run.run_id}
                  </p>
                  <p className="mt-0.5 text-lg font-bold leading-tight">
                    {entry.run.player_name} · {entry.run.bib}
                  </p>
                </div>
                <Badge tone="warning">{CLOCK_REVIEW_LABELS[entry.run.clock_review_state]}</Badge>
              </div>

              <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-mobile-surface-2 p-3 text-sm">
                <div>
                  <dt className="text-mobile-muted">比赛用时</dt>
                  <dd className="mt-0.5 text-lg font-bold tabular-nums">
                    {formatDurationMs(entry.run.duration_ms)}
                  </dd>
                </div>
                <div>
                  <dt className="text-mobile-muted">时钟异常</dt>
                  <dd className="mt-0.5 font-bold">{entry.run.clock_anomaly ? '是' : '否'}</dd>
                </div>
                <div>
                  <dt className="text-mobile-muted">起表（设备）</dt>
                  <dd className="mt-0.5 font-bold">{formatTime(entry.run.started_at_device)}</dd>
                </div>
                <div>
                  <dt className="text-mobile-muted">停表（设备）</dt>
                  <dd className="mt-0.5 font-bold">{formatTime(entry.run.finished_at_device)}</dd>
                </div>
                <div>
                  <dt className="text-mobile-muted">起表开机标识</dt>
                  <dd className="mt-0.5 font-bold">{shortenBootId(entry.run.started_boot_id)}</dd>
                </div>
                <div>
                  <dt className="text-mobile-muted">停表开机标识</dt>
                  <dd className="mt-0.5 font-bold">{shortenBootId(entry.run.finished_boot_id)}</dd>
                </div>
                <div>
                  <dt className="text-mobile-muted">服务器起表</dt>
                  <dd className="mt-0.5 font-bold">{formatDateTime(entry.run.server_started_at)}</dd>
                </div>
                <div>
                  <dt className="text-mobile-muted">停表回执</dt>
                  <dd className="mt-0.5 font-bold">{formatDateTime(entry.run.finish_received_at)}</dd>
                </div>
              </dl>

              <p className="mt-2 flex items-start gap-2 text-sm leading-5 text-mobile-warning">
                <Timer size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                手机重启或计时异常时，不能直接用起止时刻之差排名。请核对现场计时后再决定是否核准。
              </p>

              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <Button onClick={() => openDraft(entry.run, 'APPROVED')}>
                  <CheckCircle2 size={18} aria-hidden="true" />
                  批准核时
                </Button>
                <Button variant="danger" onClick={() => openDraft(entry.run, 'REJECTED')}>
                  <XCircle size={18} aria-hidden="true" />
                  驳回并判无效
                </Button>
              </div>
            </Card>
          ),
        )}
        {pending.length === 0 ? (
          <Card className="p-4">
            <h2 className="text-lg font-bold">暂无待核时记录</h2>
            <p className="mt-2 text-base leading-6 text-mobile-muted">
              成绩有效且需要核对用时的记录会显示在这里。核时完成前暂不排名，选手不能确认成绩。
            </p>
          </Card>
        ) : null}
        </>
      )}

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open) closeDraft();
        }}
        title={
          draft?.decision === 'APPROVED'
            ? `核准用时 · ${draft.run.player_name}`
            : draft
              ? `核时驳回 · ${draft.run.player_name}`
              : '核时处理'
        }
        description={
          draft?.decision === 'APPROVED'
            ? '成绩保持有效，按核准用时排名。请核对选手和用时，提交后不能在此修改。'
            : '驳回后成绩无效，记录关闭并移出排行榜。此裁决不可撤销，选手不能再申诉。请填写原因。'
        }
        cancelLabel="取消"
        actions={
          draft ? (
            <Button
              variant={draft.decision === 'APPROVED' ? 'primary' : 'danger'}
              onClick={() => void submit()}
              disabled={draft.submitting}
            >
              {draft.submitting
                ? '提交中…'
                : draft.decision === 'APPROVED'
                  ? '确认核准'
                  : '确认驳回'}
            </Button>
          ) : undefined
        }
      >
        {draft ? (
          <div className="grid gap-3">
            <div className="rounded-xl border-2 border-mobile-ink bg-mobile-surface-2 p-3">
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                本次处理的参赛者
              </p>
              <p className="mt-1 break-words text-2xl font-bold leading-tight">
                {draft.run.player_name}
              </p>
              <p className="mt-1 text-lg font-bold leading-tight">参赛号 {draft.run.bib}</p>
            </div>
            {draft.decision === 'APPROVED' ? (
              <Field
                id="clock-approve-duration"
                label="核准用时（秒）"
                value={draft.durationInput}
                onChange={(event) => {
                  setDraft({ ...draft, durationInput: event.target.value, error: null });
                }}
                hint="支持 125.3 或 2:05.3 两种写法；须大于 0。"
                inputMode="decimal"
                autoComplete="off"
                error={draft.error ?? undefined}
              />
            ) : (
              <div className="grid gap-2">
                <label htmlFor="clock-reject-note" className="text-sm font-bold">
                  驳回原因
                </label>
                <textarea
                  id="clock-reject-note"
                  value={draft.note}
                  onChange={(event) => {
                    setDraft({ ...draft, note: event.target.value, error: null });
                  }}
                  className="min-h-24 w-full rounded-lg border border-mobile-border bg-mobile-surface p-3 text-mobile-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mobile-focus"
                  aria-invalid={draft.error ? true : undefined}
                  aria-describedby={draft.error ? 'clock-reject-error' : undefined}
                  maxLength={500}
                  placeholder="例如：设备重启导致计时中断，无法确认有效用时。"
                />
                {draft.error ? (
                  <p
                    id="clock-reject-error"
                    role="alert"
                    className="text-sm font-bold text-mobile-danger"
                  >
                    {draft.error}
                  </p>
                ) : null}
              </div>
            )}
            {draft.decision === 'APPROVED' && draft.error ? (
              <p className="flex items-start gap-2 text-sm font-bold text-mobile-danger">
                <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                {draft.error}
              </p>
            ) : null}
            {draft.decision === 'APPROVED' ? (
              <div className="grid gap-2">
                <label htmlFor="clock-approve-note" className="text-sm font-bold">
                  核时说明（可选）
                </label>
                <textarea
                  id="clock-approve-note"
                  value={draft.note}
                  onChange={(event) => setDraft({ ...draft, note: event.target.value })}
                  className="min-h-16 w-full rounded-lg border border-mobile-border bg-mobile-surface p-3 text-mobile-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mobile-focus"
                  maxLength={500}
                  placeholder="例如：与现场人工计时核对一致。"
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </AdminShell>
  );
}
