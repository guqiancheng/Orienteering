import { useCallback, useEffect, useRef, useState } from 'react';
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
import { isApiClientError } from '../../../shared/api/client';
import type { components } from '../../../shared/api/schema';
import { MOBILE_ROUTES } from '../../routes';
import { AdminShell } from './AdminShell';
import { describeAdminError, endEvent, fetchEndEventPreview } from './api';
import {
  CLOCK_REVIEW_LABELS,
  PHASE_LABELS,
  UPLOAD_STATE_LABELS,
  formatDateTime,
  formatTime,
  outcomeText,
} from './format';
import {
  EMPTY_CONFIRMATIONS,
  buildEndEventRequest,
  canSubmit,
  needsForPreview,
  needsFromSnapshot,
  sameSnapshot,
  snapshotOf,
  validateForceConfirmations,
  type ForceConfirmations,
  type PreviewSnapshot,
} from './endEventConfirmation';
import { adminPath, parseEventIdParam } from './paths';
import { useAdminSession } from './useAdminSession';

type EndPreview = components['schemas']['EndEventPreviewResponse'];
type EndPreviewRunner = components['schemas']['EndPreviewRunner'];
type EndResult = components['schemas']['EndEventResponse'];
type EndMode = components['schemas']['EndEventMode'];

function RunnerList({ items }: { items: EndPreviewRunner[] | undefined }) {
  if (!items || items.length === 0) {
    return <p className="mt-2 text-sm text-mobile-muted">暂无记录</p>;
  }
  return (
    <ul className="mt-2 grid gap-1 text-sm">
      {items.map((item) => (
        <li key={item.run_id} className="flex flex-wrap items-center gap-2">
          <span className="font-bold">
            {item.player_name} · 参赛号 {item.bib}
          </span>
          <span className="text-mobile-muted">
            {PHASE_LABELS[item.phase]} / {UPLOAD_STATE_LABELS[item.upload_state]} / {outcomeText(item.outcome)}
          </span>
          <span className="text-mobile-muted">
            {item.uploaded_count}/{item.expected_count} 张
          </span>
          {item.clock_review_state === 'PENDING' ? (
            <Badge tone="warning">{CLOCK_REVIEW_LABELS.PENDING}</Badge>
          ) : null}
          {item.appeal_state === 'APPEALED' ? <Badge tone="danger">待处理申诉</Badge> : null}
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
  // 对话框绑定的预览快照：提交体与校验都基于此快照，不随 live preview 漂移。
  const [dialogSnapshot, setDialogSnapshot] = useState<PreviewSnapshot | null>(null);
  const [confirmations, setConfirmations] = useState<ForceConfirmations>(EMPTY_CONFIRMATIONS);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // 最近一次刷新失败：当前 preview 可能已过期，禁止继续关赛，必须刷新成功后再操作。
  const [previewStale, setPreviewStale] = useState(false);
  // 手动刷新反馈：完成与失败都要留下可见文字，便于现场确认数据是否更新。
  const [refreshState, setRefreshState] = useState<'idle' | 'refreshing' | 'done' | 'failed'>('idle');
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  // 连点会并发多次刷新，只有最后一次尝试的结果可以决定状态条。
  const refreshTokenRef = useRef(0);

  // load 请求令牌：晚到的旧响应不得覆盖较新的预览。
  const loadTokenRef = useRef(0);
  const loadingRef = useRef(true);
  const staleRef = useRef(false);
  const previewRef = useRef<EndPreview | null>(null);
  const confirmationRef = useRef<PreviewSnapshot | null>(null);
  // 重复提交硬闸门，避免按钮禁用前的连点触发多次请求。
  const submittingRef = useRef(false);
  // 成功关赛后赛事已是 ENDED，预览接口会返回 EVENT_NOT_PUBLISHED；用此闸门阻止再刷新。
  const endedRef = useRef(false);

  const closeAndClearConfirmation = useCallback((notice?: string) => {
    confirmationRef.current = null;
    setDialogMode(null);
    setDialogSnapshot(null);
    setConfirmations(EMPTY_CONFIRMATIONS);
    setDialogError(null);
    if (notice) setMessage(notice);
  }, []);

  const load = useCallback(async () => {
    if (sessionState.status !== 'ready' || eventId === null) return false;
    // 已成功关赛：赛事为 ENDED，预览接口不可用，避免误报失败。
    if (endedRef.current) return false;
    const requestToken = ++loadTokenRef.current;
    loadingRef.current = true;
    closeAndClearConfirmation();
    setLoading(true);
    try {
      const response = await fetchEndEventPreview(eventId, sessionState.session.adminToken);
      // 过期响应直接丢弃；已成功关赛后晚到的响应同样丢弃，避免误报或快照重现。
      if (loadTokenRef.current !== requestToken || endedRef.current) return false;
      previewRef.current = response;
      staleRef.current = false;
      setPreview(response);
      setError(null);
      setPreviewStale(false);
      return true;
    } catch (loadError) {
      if (loadTokenRef.current !== requestToken || endedRef.current) return false;
      setError(describeAdminError(loadError));
      staleRef.current = true;
      setPreviewStale(true);
      // 刷新失败：当前 preview 不可信，作废已打开的确认。
      closeAndClearConfirmation('关赛预览刷新失败，已作废当前确认，请刷新成功后重新核对名单。');
      return false;
    } finally {
      if (loadTokenRef.current === requestToken) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [eventId, sessionState, closeAndClearConfirmation]);

  // 手动刷新：按钮文案、状态条与错误提示共同反馈进行中、完成与失败。
  const manualRefresh = async () => {
    if (endedRef.current) return;
    const token = ++refreshTokenRef.current;
    setRefreshState('refreshing');
    const ok = await load();
    // 已被更新的刷新取代，或关赛在途/已完成时不再声称刷新失败，结果由已结束卡片说明。
    if (refreshTokenRef.current !== token) return;
    if (endedRef.current) {
      setRefreshState('idle');
      return;
    }
    setRefreshState(ok ? 'done' : 'failed');
    setRefreshedAt(Date.now());
  };

  useEffect(() => {
    void load();
  }, [load]);

  // 对话框打开期间，若 live 预览快照与绑定时不一致（刷新或冲突后更新），立即作废确认。
  useEffect(() => {
    if (!preview || !dialogSnapshot) return;
    if (!sameSnapshot(dialogSnapshot, snapshotOf(preview))) {
      closeAndClearConfirmation('关赛预览已更新，请核对新名单后重新打开确认。');
    }
  }, [preview, dialogSnapshot, closeAndClearConfirmation]);

  if (eventId === null) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-4">
        <p role="alert" className="text-base font-bold text-mobile-danger">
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
        <p className="text-base text-mobile-muted">正在检查管理员登录状态…</p>
      </main>
    );
  }

  if (sessionState.status === 'missing') {
    return <Navigate to={MOBILE_ROUTES.ADMIN_LOGIN} replace />;
  }

  const token = sessionState.session.adminToken;
  const verificationPending =
    (preview?.verifying?.length ?? 0) > 0 || (preview?.pending_reruns ?? 0) > 0;
  const needs = preview ? needsForPreview(preview) : null;
  // 对话框内的名单计数与“是否需要确认”一律取绑定快照，防止显示新名单却提交旧勾选。
  const dialogNeeds = dialogSnapshot ? needsFromSnapshot(dialogSnapshot) : needs;

  const openDialog = (mode: EndMode) => {
    if (!preview || loadingRef.current || staleRef.current || submittingRef.current) return;
    setDialogError(null);
    setMessage(null);
    setConfirmations(EMPTY_CONFIRMATIONS);
    const snapshot = snapshotOf(preview);
    confirmationRef.current = snapshot;
    setDialogSnapshot(snapshot);
    setDialogMode(mode);
  };

  const submit = async () => {
    if (!canSubmit({ submitting: submittingRef.current, snapshot: dialogSnapshot, mode: dialogMode })) {
      return;
    }
    if (loadingRef.current || staleRef.current || !previewRef.current || !dialogSnapshot || !dialogMode) return;
    if (confirmationRef.current !== dialogSnapshot ||
        !sameSnapshot(dialogSnapshot, snapshotOf(previewRef.current))) {
      closeAndClearConfirmation('关赛预览已更新，请核对新名单后重新打开确认。');
      return;
    }
    // 确认校验与提交体统一使用已复查有效的绑定快照。
    const validationError =
      dialogMode === 'FORCE' ? validateForceConfirmations(dialogSnapshot, confirmations) : null;
    if (validationError) {
      setDialogError(validationError);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setDialogError(null);
    try {
      const response = await endEvent(
        eventId,
        token,
        buildEndEventRequest({ snapshot: dialogSnapshot, mode: dialogMode, confirmations }),
      );
      setResult(response);
      setMessage('赛事已结束，排行榜已锁定。');
      setError(null);
      closeAndClearConfirmation();
      // 成功后赛事已是 ENDED，预览刷新只会返回 EVENT_NOT_PUBLISHED。
      // 这里不再刷新预览并作废当前快照：避免成功与失败提示同屏，也避免继续误关赛。
      endedRef.current = true;
      previewRef.current = null;
      staleRef.current = false;
      setPreview(null);
      setPreviewStale(false);
    } catch (submitError) {
      // 提交失败（含 409 版本冲突）：关闭对话框并清空确认，刷新后要求重新核对。
      if (isApiClientError(submitError) && submitError.status === 409 && submitError.code !== 'EVENT_ENDED') {
        setError(null);
        closeAndClearConfirmation(
          submitError.code === 'VERIFICATION_IN_PROGRESS'
            ? describeAdminError(submitError)
            : '关赛未完成。请核对刷新后的名单，再重新确认。',
        );
      } else {
        setError(describeAdminError(submitError));
        closeAndClearConfirmation();
      }
      await load();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <AdminShell
      session={sessionState.session}
      active="end"
      title="关赛"
      description="关赛后排行榜锁定，无法撤销。请先核对下方名单。候赛取消的记录不占位、不计入未完成名单，也不阻塞关赛。核验或点标符号重新识别（补跑 OCR）未完成时无法关赛。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void manualRefresh()}
          disabled={loading || result !== null}
          aria-label="刷新关赛预览"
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
            正在刷新关赛预览…
          </p>
        ) : refreshState === 'done' && refreshedAt !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm font-bold text-mobile-success-ink">
            <CheckCircle2 size={18} className="shrink-0" aria-hidden="true" />
            关赛预览刷新完成 · {formatTime(refreshedAt)}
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

      {previewStale && preview ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-6 text-mobile-warning"
        >
          <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p>关赛预览刷新失败，当前展示的名单可能已过期。请先点“刷新”成功后再进行关赛操作。</p>
        </div>
      ) : null}

      {result ? (
        <Card className="p-4">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={20} className="text-mobile-primary" aria-hidden="true" />
            <h2 className="text-lg font-bold">已结束</h2>
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-mobile-surface-2 p-3 text-sm">
            <div>
              <dt className="text-mobile-muted">结束时间</dt>
              <dd className="mt-0.5 font-bold">{formatDateTime(result.ended_at)}</dd>
            </div>
            <div>
              <dt className="text-mobile-muted">状态版本</dt>
              <dd className="mt-0.5 font-bold">{result.state_version}</dd>
            </div>
            <div>
              <dt className="text-mobile-muted">未完赛</dt>
              <dd className="mt-0.5 font-bold">{result.dnf_count}</dd>
            </div>
            <div>
              <dt className="text-mobile-muted">照片未传齐</dt>
              <dd className="mt-0.5 font-bold">{result.incomplete_upload_count}</dd>
            </div>
            <div>
              <dt className="text-mobile-muted">驳回核时</dt>
              <dd className="mt-0.5 font-bold">{result.rejected_clock_review_count}</dd>
            </div>
            <div>
              <dt className="text-mobile-muted">自动锁定</dt>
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
          <p className="text-sm text-mobile-muted">正在读取关赛预览…</p>
        </Card>
      ) : preview ? (
        <>
          {verificationPending ? (
            <div className="flex items-start gap-2 rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-6 text-mobile-warning">
              <Timer size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              <p>
                仍有记录在核验或等待补跑 OCR（待补跑 {preview.pending_reruns} 次）。
                暂时不能正常或强制关赛。请稍后刷新关赛预览。
              </p>
            </div>
          ) : null}

          <Card className="p-4">
            <div className="flex items-start justify-between gap-2">
              <h2 className="text-lg font-bold">关赛预览</h2>
              <Badge tone={preview.status === 'ENDED' ? 'neutral' : 'success'}>
                {preview.status === 'ENDED' ? '已结束' : '进行中'}
              </Badge>
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-mobile-surface-2 p-3 text-sm">
              <div>
                <dt className="text-mobile-muted">状态版本</dt>
                <dd className="mt-0.5 font-bold tabular-nums">{preview.state_version}</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">待补跑 OCR</dt>
                <dd className="mt-0.5 font-bold tabular-nums">{preview.pending_reruns}</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">查看与申诉时限</dt>
                <dd className="mt-0.5 font-bold">{preview.review_window_seconds} 秒</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">正常关赛条件</dt>
                <dd className="mt-0.5 font-bold">
                  {preview.can_normal_end ? '已满足' : '未满足'}
                </dd>
              </div>
            </dl>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <Button
                onClick={() => openDialog('NORMAL')}
                disabled={loading || submitting || !preview.can_normal_end || verificationPending || previewStale}
              >
                <CheckCircle2 size={18} aria-hidden="true" />
                正常关赛
              </Button>
              <Button
                variant="danger"
                onClick={() => openDialog('FORCE')}
                disabled={loading || submitting || !preview.can_force_end || previewStale}
              >
                <Siren size={18} aria-hidden="true" />
                强制关赛
              </Button>
            </div>
            {!preview.can_normal_end ? (
              <p className="mt-2 text-sm leading-5 text-mobile-muted">
                正常关赛前，须收齐停表回执和照片，完成核时和申诉处理，并等查看与申诉时限结束。若要强制关赛，请逐项确认处理结果。
              </p>
            ) : null}
          </Card>

          <Section title="未收到停表回执 · 强制关赛记为未完赛" items={preview.not_finished} />
          <Section title="已停表但照片未传齐" items={preview.incomplete_upload} />
          <Section title="核验中 · 暂不可关赛" items={preview.verifying} />
          <Section title="待核时 · 强制关赛需统一驳回" items={preview.pending_clock_reviews} />
          <Section title="待处理申诉 · 强制关赛维持原判" items={preview.pending_appeals} />
          <Section title="仍在查看与申诉期内" items={preview.in_review_window} />
        </>
      ) : null}

      <Dialog
        open={dialogMode !== null}
        onOpenChange={(open) => {
          if (!open) closeAndClearConfirmation();
        }}
        title={dialogMode === 'FORCE' ? '强制关赛确认' : '正常关赛确认'}
        description={
          dialogMode === 'FORCE'
            ? '强制关赛将锁定排行榜，不能撤销。选手将无法上传照片、确认成绩或申诉。请逐项确认。如需核对姓名和参赛号，请点“取消”返回名单。'
            : '系统将再次核对关赛条件。确认关赛后排行榜锁定，无法撤销。'
        }
        cancelLabel="取消"
        actions={
          <Button
            variant={dialogMode === 'FORCE' ? 'danger' : 'primary'}
            onClick={() => void submit()}
            disabled={submitting || loading || previewStale}
          >
            {submitting ? '提交中…' : dialogMode === 'FORCE' ? '确认强制关赛' : '确认正常关赛'}
          </Button>
        }
      >
        <div className="grid gap-3">
          {preview && dialogMode === 'FORCE' && dialogNeeds ? (
            <>
              {dialogNeeds.dnf ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.dnf}
                    disabled={submitting}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, dnf: event.target.checked })
                    }
                  />
                  <span>
                    未收到停表回执的 {dialogSnapshot?.dnf.length ?? 0} 名选手记为未完赛。
                  </span>
                </label>
              ) : null}
              {dialogNeeds.incomplete ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.incomplete}
                    disabled={submitting}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, incomplete: event.target.checked })
                    }
                  />
                  <span>
                    已停表的 {dialogSnapshot?.incomplete.length ?? 0} 名选手记为照片未传齐，
                    保留停表回执和原因，不计入排名。
                  </span>
                </label>
              ) : null}
              {dialogNeeds.appeals ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.appeals}
                    disabled={submitting}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, appeals: event.target.checked })
                    }
                  />
                  <span>
                    驳回 {dialogSnapshot?.appeals.length ?? 0} 条待处理申诉，维持原判。
                  </span>
                </label>
              ) : null}
              {dialogNeeds.reviewWindow ? (
                <label className="flex items-start gap-2 text-sm leading-5">
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5"
                    checked={confirmations.reviewWindow}
                    disabled={submitting}
                    onChange={(event) =>
                      setConfirmations({ ...confirmations, reviewWindow: event.target.checked })
                    }
                  />
                  <span>
                    提前锁定 {dialogSnapshot?.reviewWindow.length ?? 0} 条记录，选手不能再确认成绩或申诉。
                  </span>
                </label>
              ) : null}
              {dialogNeeds.rejectClock ? (
                <>
                  <label className="flex items-start gap-2 text-sm leading-5">
                    <input
                      type="checkbox"
                      className="mt-1 h-5 w-5"
                      checked={confirmations.rejectClock}
                      disabled={submitting}
                      onChange={(event) =>
                        setConfirmations({ ...confirmations, rejectClock: event.target.checked })
                      }
                    />
                    <span>
                      统一驳回 {dialogSnapshot?.rejectClock.length ?? 0} 条待核时记录，成绩无效并移出排行榜，选手不能申诉。
                    </span>
                  </label>
                  <div className="grid gap-2">
                    <label htmlFor="reject-clock-note" className="text-sm font-bold">
                      驳回说明
                    </label>
                    <textarea
                      id="reject-clock-note"
                      value={confirmations.rejectNote}
                      disabled={submitting}
                      onChange={(event) =>
                        setConfirmations({
                          ...confirmations,
                          rejectNote: event.target.value,
                        })
                      }
                      className="min-h-16 w-full rounded-lg border border-mobile-border bg-mobile-surface p-3 text-sm text-mobile-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mobile-focus disabled:opacity-60"
                      maxLength={500}
                      placeholder="例如：赛事结束前无法完成核时，统一驳回并移出榜单。"
                    />
                  </div>
                </>
              ) : null}
              {!dialogNeeds.dnf &&
              !dialogNeeds.incomplete &&
              !dialogNeeds.appeals &&
              !dialogNeeds.reviewWindow &&
              !dialogNeeds.rejectClock ? (
                <p className="flex items-start gap-2 text-sm leading-5 text-mobile-warning">
                  <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                  当前没有需要单独处理的记录。确认后将立即关赛。
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-base leading-6 text-mobile-muted">
              关赛后选手不能再上传照片、确认成绩或申诉。
            </p>
          )}
          {dialogError ? (
            <p role="alert" className="text-sm font-bold text-mobile-danger">
              {dialogError}
            </p>
          ) : null}
        </div>
      </Dialog>
    </AdminShell>
  );
}
