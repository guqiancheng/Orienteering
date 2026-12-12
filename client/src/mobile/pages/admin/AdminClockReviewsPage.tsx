import { useCallback, useEffect, useState } from 'react';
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

interface DecisionDraft {
  run: ClockReviewItem;
  decision: Decision;
  durationInput: string;
  note: string;
  error: string | null;
  submitting: boolean;
}

export default function AdminClockReviewsPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const sessionState = useAdminSession(eventId);
  const [items, setItems] = useState<ClockReviewItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<DecisionDraft | null>(null);

  const load = useCallback(async () => {
    if (sessionState.status !== 'ready' || eventId === null) return;
    setLoading(true);
    try {
      const response = await fetchClockReviews(eventId, sessionState.session.adminToken);
      setItems(response.items ?? []);
      setError(null);
    } catch (loadError) {
      setError(describeAdminError(loadError));
    } finally {
      setLoading(false);
    }
  }, [eventId, sessionState]);

  useEffect(() => {
    void load();
  }, [load]);

  if (eventId === null) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-4">
        <p role="alert" className="text-base font-bold text-[#A22D25]">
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
        <p className="text-base text-[#465F59]">正在读取管理员会话…</p>
      </main>
    );
  }

  if (sessionState.status === 'missing') {
    return <Navigate to={MOBILE_ROUTES.ADMIN_LOGIN} replace />;
  }

  const token = sessionState.session.adminToken;

  const openDraft = (run: ClockReviewItem, decision: Decision) => {
    setMessage(null);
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
    if (!draft || eventId === null) return;
    if (draft.decision === 'APPROVED') {
      const approvedMs = parseDurationSecondsToMs(draft.durationInput);
      if (approvedMs === null) {
        setDraft({ ...draft, error: '请输入大于 0 的核准用时（秒，可保留 1 位小数）。' });
        return;
      }
      setDraft({ ...draft, submitting: true, error: null });
      try {
        await submitClockReview(draft.run.run_id, token, {
          decision: 'APPROVED',
          approved_duration_ms: approvedMs,
          clock_review_note: draft.note.trim() || null,
          reviewed_by: 'App 现场管理员',
        });
        setDraft(null);
        setMessage(`已核准 ${draft.run.player_name} 的用时 ${formatDurationMs(approvedMs)}。`);
        await load();
      } catch (submitError) {
        setDraft({
          ...draft,
          submitting: false,
          error: describeAdminError(submitError),
        });
      }
      return;
    }

    const note = draft.note.trim();
    if (!note) {
      setDraft({ ...draft, error: '核时驳回必须填写原因。' });
      return;
    }
    setDraft({ ...draft, submitting: true, error: null });
    try {
      await submitClockReview(draft.run.run_id, token, {
        decision: 'REJECTED',
        clock_review_note: note,
        reviewed_by: 'App 现场管理员',
      });
      setDraft(null);
      setMessage(`已驳回 ${draft.run.player_name} 的核时记录，成绩标记无效并移出榜单。`);
      await load();
    } catch (submitError) {
      setDraft({ ...draft, submitting: false, error: describeAdminError(submitError) });
    }
  };

  return (
    <AdminShell
      session={sessionState.session}
      active="clock"
      title="待核时"
      description="VALID 且存在时钟异常的记录会直接进入本列表；核时驳回为最终裁决，不再进入普通申诉。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void load()}
          disabled={loading}
          aria-label="刷新待核时列表"
        >
          <RefreshCw
            size={18}
            className={loading ? 'animate-spin motion-reduce:animate-none' : undefined}
            aria-hidden="true"
          />
          刷新
        </Button>
      }
    >
      {message ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-xl border border-[#B7D8C6] bg-[#D9EEE3] p-3 text-sm font-bold text-[#14513C]"
        >
          <CheckCircle2 size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          {message}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[#E3B4AC] bg-[#FBE5E0] p-3 text-sm leading-5 text-[#8B251E]"
        >
          <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p>{error}</p>
        </div>
      ) : null}

      {loading && items.length === 0 ? (
        <Card className="p-4">
          <p className="text-sm text-[#465F59]">正在读取待核时记录…</p>
        </Card>
      ) : items.length === 0 ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">暂无待核时记录</h2>
          <p className="mt-2 text-base leading-6 text-[#465F59]">
            时钟异常记录出分后会进入本列表。核时完成前选手无法确认成绩，也不展示排名用时。
          </p>
        </Card>
      ) : (
        items.map((run) => (
          <Card key={run.run_id} className="p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold tracking-wide text-[#465F59]">
                  #{run.run_id}
                </p>
                <p className="mt-0.5 text-lg font-bold leading-tight">
                  {run.player_name} · {run.bib}
                </p>
              </div>
              <Badge tone="warning">{CLOCK_REVIEW_LABELS[run.clock_review_state]}</Badge>
            </div>

            <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-[#F4F6EF] p-3 text-sm">
              <div>
                <dt className="text-[#465F59]">比赛用时</dt>
                <dd className="mt-0.5 text-lg font-bold tabular-nums">
                  {formatDurationMs(run.duration_ms)}
                </dd>
              </div>
              <div>
                <dt className="text-[#465F59]">时钟异常</dt>
                <dd className="mt-0.5 font-bold">{run.clock_anomaly ? '是' : '否'}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">起表（设备）</dt>
                <dd className="mt-0.5 font-bold">{formatTime(run.started_at_device)}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">停表（设备）</dt>
                <dd className="mt-0.5 font-bold">{formatTime(run.finished_at_device)}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">起表开机标识</dt>
                <dd className="mt-0.5 font-bold">{shortenBootId(run.started_boot_id)}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">停表开机标识</dt>
                <dd className="mt-0.5 font-bold">{shortenBootId(run.finished_boot_id)}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">服务器起表</dt>
                <dd className="mt-0.5 font-bold">{formatDateTime(run.server_started_at)}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">停表回执</dt>
                <dd className="mt-0.5 font-bold">{formatDateTime(run.finish_received_at)}</dd>
              </div>
            </dl>

            <p className="mt-2 flex items-start gap-2 text-sm leading-5 text-[#744400]">
              <Timer size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
              跨开机周期或单调时间异常时不得直接用墙钟排名，请结合实际用时核准或驳回。
            </p>

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <Button onClick={() => openDraft(run, 'APPROVED')}>
                <CheckCircle2 size={18} aria-hidden="true" />
                批准核时
              </Button>
              <Button variant="danger" onClick={() => openDraft(run, 'REJECTED')}>
                <XCircle size={18} aria-hidden="true" />
                驳回并判无效
              </Button>
            </div>
          </Card>
        ))
      )}

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open) setDraft(null);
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
            ? '核准后保留 VALID 并采用该用时参与排名；选手仍可主动确认成绩。'
            : '驳回为最终裁决：成绩标记无效、关闭记录并移出榜单，不再进入普通申诉。请写明原因。'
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
                  className="min-h-24 w-full rounded-lg border border-[#71867C] bg-white p-3 text-[#172E2A] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#AD5B00]"
                  aria-invalid={draft.error ? true : undefined}
                  aria-describedby={draft.error ? 'clock-reject-error' : undefined}
                  maxLength={500}
                  placeholder="例如：设备重启导致计时中断，无法确认有效用时。"
                />
                {draft.error ? (
                  <p
                    id="clock-reject-error"
                    role="alert"
                    className="text-sm font-bold text-[#A22D25]"
                  >
                    {draft.error}
                  </p>
                ) : null}
              </div>
            )}
            {draft.decision === 'APPROVED' && draft.error ? (
              <p className="flex items-start gap-2 text-sm font-bold text-[#A22D25]">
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
                  className="min-h-16 w-full rounded-lg border border-[#71867C] bg-white p-3 text-[#172E2A] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#AD5B00]"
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
