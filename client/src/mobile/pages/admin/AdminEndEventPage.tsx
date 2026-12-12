import { useCallback, useEffect, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import {
  CheckCircle2,
  ListOrdered,
  RefreshCw,
  ShieldAlert,
  Siren,
  Timer,
  TriangleAlert,
} from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../../shared/ui';
import type { components } from '../../../shared/api/schema';
import { MOBILE_ROUTES } from '../../routes';
import { AdminShell } from './AdminShell';
import { describeAdminError, endEvent, fetchEndEventPreview } from './api';
import {
  CLOCK_REVIEW_LABELS,
  UPLOAD_STATE_LABELS,
  formatDateTime,
  outcomeText,
} from './format';
import { adminPath, parseEventIdParam } from './paths';
import { useAdminSession } from './useAdminSession';

type EndPreview = components['schemas']['EndEventPreviewResponse'];
type EndPreviewRunner = components['schemas']['EndPreviewRunner'];
type EndResult = components['schemas']['EndEventResponse'];
type EndMode = components['schemas']['EndEventMode'];

interface ForceConfirmations {
  dnf: boolean;
  incomplete: boolean;
  appeals: boolean;
  reviewWindow: boolean;
  rejectClock: boolean;
  rejectNote: string;
}

const EMPTY_CONFIRMATIONS: ForceConfirmations = {
  dnf: false,
  incomplete: false,
  appeals: false,
  reviewWindow: false,
  rejectClock: false,
  rejectNote: '',
};

function idsOf(items: EndPreviewRunner[] | undefined): number[] {
  return (items ?? []).map((item) => item.run_id);
}

function RunnerList({ items }: { items: EndPreviewRunner[] | undefined }) {
  if (!items || items.length === 0) {
    return <p className="mt-2 text-sm text-[#465F59]">无</p>;
  }
  return (
    <ul className="mt-2 grid gap-1 text-sm">
      {items.map((item) => (
        <li key={item.run_id} className="flex flex-wrap items-center gap-2">
          <span className="font-bold">
            {item.player_name} · {item.bib}
          </span>
          <span className="text-[#465F59]">
            {item.phase} / {UPLOAD_STATE_LABELS[item.upload_state]} / {outcomeText(item.outcome)}
          </span>
          <span className="text-[#465F59]">
            {item.uploaded_count}/{item.expected_count} 张
          </span>
          {item.clock_review_state === 'PENDING' ? (
            <Badge tone="warning">{CLOCK_REVIEW_LABELS.PENDING}</Badge>
          ) : null}
          {item.appeal_state === 'APPEALED' ? <Badge tone="danger">待申诉</Badge> : null}
        </li>
      ))}
    </ul>
  );
}

function Section({ title, items }: { title: string; items: EndPreviewRunner[] | undefined }) {
  if (!items || items.length === 0) return null;
  return (
    <Card className="p-4">
      <h3 className="text-base font-bold">
        {title}（{items.length}）
      </h3>
      <RunnerList items={items} />
    </Card>
  );
}

export default function AdminEndEventPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const sessionState = useAdminSession(eventId);
  const [preview, setPreview] = useState<EndPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<EndResult | null>(null);
  const [dialogMode, setDialogMode] = useState<EndMode | null>(null);
  const [confirmations, setConfirmations] = useState<ForceConfirmations>(EMPTY_CONFIRMATIONS);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    if (sessionState.status !== 'ready' || eventId === null) return;
    setLoading(true);
    try {
      const response = await fetchEndEventPreview(eventId, sessionState.session.adminToken);
      setPreview(response);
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
          赛事 ID 无效，无法读取关赛预览。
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
  const verificationPending =
    (preview?.verifying?.length ?? 0) > 0 || (preview?.pending_reruns ?? 0) > 0;
  const needs = {
    dnf: (preview?.not_finished?.length ?? 0) > 0,
    incomplete: (preview?.incomplete_upload?.length ?? 0) > 0,
    appeals: (preview?.pending_appeals?.length ?? 0) > 0,
    reviewWindow: (preview?.in_review_window?.length ?? 0) > 0,
    rejectClock: (preview?.pending_clock_reviews?.length ?? 0) > 0,
  };

  const openDialog = (mode: EndMode) => {
    setDialogError(null);
    setConfirmations(EMPTY_CONFIRMATIONS);
    setDialogMode(mode);
  };

  const submit = async () => {
    if (!preview || !dialogMode) return;
    if (
      dialogMode === 'FORCE' &&
      ((needs.dnf && !confirmations.dnf) ||
        (needs.incomplete && !confirmations.incomplete) ||
        (needs.appeals && !confirmations.appeals) ||
        (needs.reviewWindow && !confirmations.reviewWindow) ||
        (needs.rejectClock && !confirmations.rejectClock))
    ) {
      setDialogError('请逐项确认受影响名单的处置后再提交强制关赛。');
      return;
    }
    if (dialogMode === 'FORCE' && needs.rejectClock && !confirmations.rejectNote.trim()) {
      setDialogError('统一驳回待核时名单必须填写驳回说明。');
      return;
    }
    setSubmitting(true);
    setDialogError(null);
    try {
      const response = await endEvent(eventId, token, {
        expected_state_version: preview.state_version,
        mode: dialogMode,
        confirm_dnf_run_ids: dialogMode === 'FORCE' ? idsOf(preview.not_finished) : undefined,
        confirm_incomplete_upload_run_ids:
          dialogMode === 'FORCE' ? idsOf(preview.incomplete_upload) : undefined,
        confirm_keep_appealed_run_ids:
          dialogMode === 'FORCE' ? idsOf(preview.pending_appeals) : undefined,
        confirm_in_review_window_run_ids:
          dialogMode === 'FORCE' ? idsOf(preview.in_review_window) : undefined,
        reject_pending_clock_reviews:
          dialogMode === 'FORCE' ? confirmations.rejectClock : false,
        reject_clock_review_note:
          dialogMode === 'FORCE' && confirmations.rejectClock
            ? confirmations.rejectNote.trim()
            : null,
      });
      setResult(response);
      setMessage('赛事已结束，排行榜已锁定。');
      setDialogMode(null);
      await load();
    } catch (submitError) {
      setDialogError(describeAdminError(submitError));
      await load();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AdminShell
      session={sessionState.session}
      active="end"
      title="结束比赛"
      description="关赛前核对受影响名单。存在核验中或待完成补跑 OCR 时，正常与强制关赛都会被拒绝。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void load()}
          disabled={loading}
          aria-label="刷新关赛预览"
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

      {result ? (
        <Card className="p-4">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={20} className="text-[#185B48]" aria-hidden="true" />
            <h2 className="text-lg font-bold">已结束</h2>
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-[#F4F6EF] p-3 text-sm">
            <div>
              <dt className="text-[#465F59]">结束时间</dt>
              <dd className="mt-0.5 font-bold">{formatDateTime(result.ended_at)}</dd>
            </div>
            <div>
              <dt className="text-[#465F59]">状态版本</dt>
              <dd className="mt-0.5 font-bold">{result.state_version}</dd>
            </div>
            <div>
              <dt className="text-[#465F59]">DNF</dt>
              <dd className="mt-0.5 font-bold">{result.dnf_count}</dd>
            </div>
            <div>
              <dt className="text-[#465F59]">缺件未完成</dt>
              <dd className="mt-0.5 font-bold">{result.incomplete_upload_count}</dd>
            </div>
            <div>
              <dt className="text-[#465F59]">驳回核时</dt>
              <dd className="mt-0.5 font-bold">{result.rejected_clock_review_count}</dd>
            </div>
            <div>
              <dt className="text-[#465F59]">自动锁定</dt>
              <dd className="mt-0.5 font-bold">{result.auto_locked_count}</dd>
            </div>
          </dl>
          <Button
            className="mt-3 w-full"
            onClick={() => navigate(adminPath(MOBILE_ROUTES.ADMIN_LEADERBOARD, { eventId }))}
          >
            <ListOrdered size={18} aria-hidden="true" />
            查看锁定排行榜
          </Button>
        </Card>
      ) : null}

      {loading && !preview ? (
        <Card className="p-4">
          <p className="text-sm text-[#465F59]">正在读取关赛预览…</p>
        </Card>
      ) : preview ? (
        <>
          {verificationPending ? (
            <div className="flex items-start gap-2 rounded-xl border border-[#E5C26A] bg-[#FFF0CB] p-3 text-sm leading-6 text-[#744400]">
              <Timer size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              <p>
                存在核验中记录或待完成的补跑 OCR（{preview.pending_reruns} 个），正常与强制关赛都会被拒绝（409
                VERIFICATION_IN_PROGRESS）。请等待后台完成后刷新。
              </p>
            </div>
          ) : null}

          <Card className="p-4">
            <div className="flex items-start justify-between gap-2">
              <h2 className="text-lg font-bold">关赛快照</h2>
              <Badge tone={preview.status === 'ENDED' ? 'neutral' : 'success'}>
                {preview.status === 'ENDED' ? '已结束' : '进行中'}
              </Badge>
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-[#F4F6EF] p-3 text-sm">
              <div>
                <dt className="text-[#465F59]">状态版本</dt>
                <dd className="mt-0.5 font-bold tabular-nums">{preview.state_version}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">待补跑 OCR</dt>
                <dd className="mt-0.5 font-bold tabular-nums">{preview.pending_reruns}</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">查看申诉窗口</dt>
                <dd className="mt-0.5 font-bold">{preview.review_window_seconds} 秒</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">正常关赛条件</dt>
                <dd className="mt-0.5 font-bold">
                  {preview.can_normal_end ? '已满足' : '未满足'}
                </dd>
              </div>
            </dl>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <Button
                onClick={() => openDialog('NORMAL')}
                disabled={!preview.can_normal_end || verificationPending}
              >
                <CheckCircle2 size={18} aria-hidden="true" />
                正常关赛
              </Button>
              <Button
                variant="danger"
                onClick={() => openDialog('FORCE')}
                disabled={!preview.can_force_end}
              >
                <Siren size={18} aria-hidden="true" />
                强制关赛
              </Button>
            </div>
            {!preview.can_normal_end ? (
              <p className="mt-2 text-sm leading-5 text-[#465F59]">
                正常关赛需等待缺件、待核时、待申诉与查看申诉窗口清零；也可在强制关赛中逐项确认处置。
              </p>
            ) : null}
          </Card>

          <Section title="未上报停表（将标记 DNF）" items={preview.not_finished} />
          <Section title="停表缺件（记 INCOMPLETE_UPLOAD）" items={preview.incomplete_upload} />
          <Section title="核验中（不可关赛）" items={preview.verifying} />
          <Section title="待核时（强制关赛需统一驳回）" items={preview.pending_clock_reviews} />
          <Section title="待申诉（需确认维持原判）" items={preview.pending_appeals} />
          <Section title="查看申诉窗口内" items={preview.in_review_window} />
        </>
      ) : null}

      <Dialog
        open={dialogMode !== null}
        onOpenChange={(open) => {
          if (!open) setDialogMode(null);
        }}
        title={dialogMode === 'FORCE' ? '强制关赛确认' : '正常关赛确认'}
        description={
          dialogMode === 'FORCE'
            ? '强制关赛会按下列处置写回记录并锁定榜单，请逐项核对受影响名单。'
            : '正常关赛会在同一事务复查缺件、待核时、待申诉与查看申诉窗口，任一未清零即拒绝。'
        }
        cancelLabel="取消"
        actions={
          <Button
            variant={dialogMode === 'FORCE' ? 'danger' : 'primary'}
            onClick={() => void submit()}
            disabled={submitting}
          >
            {submitting ? '提交中…' : dialogMode === 'FORCE' ? '确认强制关赛' : '确认关闭赛事'}
          </Button>
        }
      >
        <div className="grid gap-3">
          {preview && dialogMode === 'FORCE' ? (
            <>
              {needs.dnf ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.dnf}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, dnf: event.target.checked })
                    }
                  />
                  <span>
                    未上报停表的 {preview.not_finished?.length ?? 0} 名记录标记为 DNF。
                  </span>
                </label>
              ) : null}
              {needs.incomplete ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.incomplete}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, incomplete: event.target.checked })
                    }
                  />
                  <span>
                    停表缺件的 {preview.incomplete_upload?.length ?? 0} 名记录记为
                    INCOMPLETE_UPLOAD，保留回执与原因。
                  </span>
                </label>
              ) : null}
              {needs.appeals ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.appeals}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, appeals: event.target.checked })
                    }
                  />
                  <span>
                    待处理申诉 {preview.pending_appeals?.length ?? 0} 条按维持原判处置。
                  </span>
                </label>
              ) : null}
              {needs.reviewWindow ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.reviewWindow}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, reviewWindow: event.target.checked })
                    }
                  />
                  <span>
                    查看申诉窗口内的 {preview.in_review_window?.length ?? 0} 名记录提前锁定。
                  </span>
                </label>
              ) : null}
              {needs.rejectClock ? (
                <>
                  <label className="flex items-start gap-2 text-sm leading-5">
                    <input
                      type="checkbox"
                      className="mt-1 h-5 w-5"
                      checked={confirmations.rejectClock}
                      onChange={(event) =>
                        setConfirmations({ ...confirmations, rejectClock: event.target.checked })
                      }
                    />
                    <span>
                      统一驳回待核时名单 {preview.pending_clock_reviews?.length ?? 0} 条，标记无效并移出榜单。
                    </span>
                  </label>
                  <div className="grid gap-2">
                    <label htmlFor="reject-clock-note" className="text-sm font-bold">
                      驳回说明
                    </label>
                    <textarea
                      id="reject-clock-note"
                      value={confirmations.rejectNote}
                      onChange={(event) =>
                        setConfirmations({
                          ...confirmations,
                          rejectNote: event.target.value,
                        })
                      }
                      className="min-h-16 w-full rounded-lg border border-[#71867C] bg-white p-3 text-sm text-[#172E2A] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#AD5B00]"
                      maxLength={500}
                      placeholder="例如：赛事结束前无法完成核时，统一驳回并移出榜单。"
                    />
                  </div>
                </>
              ) : null}
              {!needs.dnf &&
              !needs.incomplete &&
              !needs.appeals &&
              !needs.reviewWindow &&
              !needs.rejectClock ? (
                <p className="flex items-start gap-2 text-sm leading-5 text-[#744400]">
                  <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                  当前没有受影响名单；仍可用强制关赛提前结束并锁定剩余记录。
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-base leading-6 text-[#465F59]">
              关闭后选手端写接口返回 410 EVENT_ENDED，榜单按核准用时或比赛用时锁定。
            </p>
          )}
          {dialogError ? (
            <p role="alert" className="text-sm font-bold text-[#A22D25]">
              {dialogError}
            </p>
          ) : null}
        </div>
      </Dialog>
    </AdminShell>
  );
}
