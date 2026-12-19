import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import {
  CheckCircle2,
  Image as ImageIcon,
  RefreshCw,
  ScanSearch,
  ShieldAlert,
  Timer,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { Badge, Button, Card, Dialog } from '../../../shared/ui';
import type { components } from '../../../shared/api/schema';
import { MOBILE_ROUTES } from '../../paths';
import { fetchPhotoBlob } from '../../session/media';
import { AdminShell } from './AdminShell';
import TrackReferenceCard from './TrackReferenceCard';
import {
  describeAdminError,
  fetchRunReview,
  rerunAttemptOcr,
  resolveRunAppeal,
} from './api';
import {
  APPEAL_STATE_LABELS,
  CLOCK_REVIEW_LABELS,
  PHASE_LABELS,
  UPLOAD_STATE_LABELS,
  describeFailure,
  describeGps,
  describeOcr,
  formatDateTime,
  formatDurationMs,
  formatTime,
  outcomeText,
  outcomeTone,
  shortenBootId,
} from './format';
import { parseEventIdParam, parseRunIdParam } from './paths';
import { useAdminSession } from './useAdminSession';

type RunReview = components['schemas']['RunReviewResponse'];
type ReviewAttempt = components['schemas']['ReviewAttemptDetail'];
type ControlResult = components['schemas']['ControlResultItem'];
type AppealDecision = components['schemas']['AppealDecision'];

function AttemptFacts({ attempt }: { attempt: ReviewAttempt }) {
  return (
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      <dt className="text-mobile-muted">拍摄时间</dt>
      <dd>{formatTime(attempt.captured_at_device)}</dd>
      <dt className="text-mobile-muted">GPS</dt>
      <dd>{describeGps(attempt)}</dd>
      <dt className="text-mobile-muted">OCR</dt>
      <dd>{describeOcr(attempt)}</dd>
      <dt className="text-mobile-muted">定位精度</dt>
      <dd>{attempt.accuracy_m === null || attempt.accuracy_m === undefined ? '—' : `${attempt.accuracy_m.toFixed(1)} m`}</dd>
      <dt className="text-mobile-muted">开机标识</dt>
      <dd>{shortenBootId(attempt.captured_boot_id)}</dd>
    </dl>
  );
}

export default function AdminRunReviewPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const runId = parseRunIdParam(params.runId);
  const sessionState = useAdminSession(eventId);
  const [review, setReview] = useState<RunReview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rerunning, setRerunning] = useState<number | null>(null);
  const [photoLoading, setPhotoLoading] = useState<number | null>(null);
  const [photo, setPhoto] = useState<{ url: string; title: string } | null>(null);
  const [resolveDraft, setResolveDraft] = useState<AppealDecision | null>(null);
  const [resolveNote, setResolveNote] = useState('');
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // 刷新仲裁详情时同步重新读取只读轨迹辅助参考。
  const [referenceRefreshKey, setReferenceRefreshKey] = useState(0);
  const objectUrlRef = useRef<string | null>(null);

  const load = useCallback(
    async (mode: 'initial' | 'refresh' = 'refresh') => {
      if (sessionState.status !== 'ready' || eventId === null || runId === null) return;
      if (mode === 'initial') setLoading(true);
      try {
        const response = await fetchRunReview(eventId, runId, sessionState.session.adminToken);
        setReview(response);
        setReferenceRefreshKey((value) => value + 1);
        setError(null);
      } catch (loadError) {
        setError(describeAdminError(loadError));
      } finally {
        setLoading(false);
      }
    },
    [eventId, runId, sessionState],
  );

  useEffect(() => {
    void load('initial');
  }, [load]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  if (eventId === null || runId === null) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 px-4">
        <p role="alert" className="text-base font-bold text-mobile-danger">
          赛事或参赛记录 ID 无效，无法打开仲裁页。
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

  const closePhoto = () => {
    setPhoto(null);
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  };

  const openPhoto = async (attempt: ReviewAttempt, seq: number) => {
    setPhotoLoading(attempt.attempt_id);
    setActionError(null);
    try {
      const blob = await fetchPhotoBlob(attempt.photo_url, token);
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

  const rerun = async (attempt: ReviewAttempt) => {
    setRerunning(attempt.attempt_id);
    setActionError(null);
    setMessage(null);
    try {
      await rerunAttemptOcr(eventId, runId, attempt.attempt_id, token);
      setMessage(`已提交第 ${attempt.seq} 点第 ${attempt.attempt_seq} 次尝试的补跑 OCR，等待后台完成。`);
      await load('refresh');
    } catch (rerunError) {
      setActionError(describeAdminError(rerunError));
    } finally {
      setRerunning(null);
    }
  };

  const submitResolve = async () => {
    if (!review || !resolveDraft) return;
    const note = resolveNote.trim();
    if (!note) {
      setResolveError('仲裁必须填写说明，便于选手查看与赛后核对。');
      return;
    }
    setSubmitting(true);
    setResolveError(null);
    try {
      await resolveRunAppeal(eventId, runId, token, { decision: resolveDraft, note });
      setResolveDraft(null);
      setResolveNote('');
      setMessage(
        resolveDraft === 'ACCEPT'
          ? '申诉成立，成绩已改为有效。请核对核时状态。'
          : '申诉已驳回，成绩维持无效。',
      );
      await load('refresh');
    } catch (resolveRequestError) {
      setResolveError(describeAdminError(resolveRequestError));
    } finally {
      setSubmitting(false);
    }
  };

  const controls: ControlResult[] = review?.controls ?? [];
  const attempts: ReviewAttempt[] = review?.attempts ?? [];
  const pendingOcr = attempts.some((attempt) => attempt.ocr_status === 'PENDING');

  return (
    <AdminShell
      session={sessionState.session}
      active="appeals"
      title={review ? `${review.player_name} · 参赛号 ${review.bib}` : '成绩仲裁'}
      description="请核对各点原图、定位（GPS）和点标符号识别（OCR）结果。需要重新识别时，点“补跑 OCR”，完成后刷新查看。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void load('refresh')}
          aria-label="刷新仲裁详情"
        >
          <RefreshCw size={18} aria-hidden="true" />
          刷新
        </Button>
      }
    >
      <Button
        variant="secondary"
        className="w-full"
        onClick={() => navigate(MOBILE_ROUTES.ADMIN_APPEALS.replace(':eventId', String(eventId)))}
      >
        返回申诉列表
      </Button>

      {message ? (
        <p
          role="status"
          className="flex items-start gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm font-bold text-mobile-success-ink"
        >
          <CheckCircle2 size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          {message}
        </p>
      ) : null}

      {actionError ? (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-sm font-bold text-mobile-danger-ink"
        >
          <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          {actionError}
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

      {loading && !review ? (
        <Card className="p-4">
          <p className="text-sm text-mobile-muted">正在读取仲裁详情…</p>
        </Card>
      ) : review ? (
        <>
          <Card className="p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                  #{review.run_id}
                </p>
                <p className="mt-1 text-3xl font-bold tabular-nums">
                  {formatDurationMs(review.approved_duration_ms ?? review.duration_ms)}
                </p>
                <p className="mt-1 text-sm text-mobile-muted">
                  {review.clock_review_state === 'APPROVED' ? '核准用时' : '比赛用时'}
                </p>
              </div>
              <div className="flex flex-col items-end gap-1">
                <Badge tone={outcomeTone(review.outcome)}>{outcomeText(review.outcome)}</Badge>
                <Badge tone={review.appeal_state === 'APPEALED' ? 'danger' : 'neutral'}>
                  申诉：{APPEAL_STATE_LABELS[review.appeal_state]}
                </Badge>
              </div>
            </div>

            <dl className="mt-3 grid grid-cols-2 gap-2 rounded-lg bg-mobile-surface-2 p-3 text-sm">
              <div>
                <dt className="text-mobile-muted">阶段</dt>
                <dd className="mt-0.5 font-bold">{PHASE_LABELS[review.phase]}</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">收件</dt>
                <dd className="mt-0.5 font-bold">{UPLOAD_STATE_LABELS[review.upload_state]}</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">起表（设备）</dt>
                <dd className="mt-0.5 font-bold">{formatTime(review.started_at_device)}</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">停表（设备）</dt>
                <dd className="mt-0.5 font-bold">{formatTime(review.finished_at_device)}</dd>
              </div>
              <div>
                <dt className="text-mobile-muted">核时状态</dt>
                <dd className="mt-0.5 font-bold">
                  {CLOCK_REVIEW_LABELS[review.clock_review_state]}
                </dd>
              </div>
              <div>
                <dt className="text-mobile-muted">停表回执</dt>
                <dd className="mt-0.5 font-bold">{formatDateTime(review.finish_received_at)}</dd>
              </div>
            </dl>

            {review.clock_anomaly ? (
              <p className="mt-2 flex items-start gap-2 text-sm leading-5 text-mobile-warning">
                <Timer size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                时钟异常：{shortenBootId(review.started_boot_id)} →{' '}
                {shortenBootId(review.finished_boot_id)}。若申诉成立，请查看核时状态。
              </p>
            ) : null}

            {review.appeal_reason ? (
              <div className="mt-3 rounded-lg bg-mobile-surface-2 p-3">
                <p className="text-xs font-semibold text-mobile-muted">申诉理由</p>
                <p className="mt-1 text-base leading-6">{review.appeal_reason}</p>
              </div>
            ) : null}

            {review.resolve_note ? (
              <p className="mt-2 text-sm leading-5 text-mobile-muted">
                上次仲裁说明：{review.resolve_note}
              </p>
            ) : null}
          </Card>

          <TrackReferenceCard runId={runId} token={token} refreshKey={referenceRefreshKey} />

          <section className="grid gap-3" aria-labelledby="control-review-heading">
            <h2 id="control-review-heading" className="text-lg font-bold">
              逐点对照
            </h2>
            {controls.length === 0 ? (
              <Card className="p-4">
                <p className="text-base leading-6 text-mobile-muted">暂无逐点判分记录，请稍后刷新。</p>
              </Card>
            ) : (
              controls.map((control) => (
                <Card key={control.seq} className="p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                        第 {control.seq} 点
                      </p>
                      <p className="mt-0.5 text-lg font-bold">{control.expected_code ?? '—'}</p>
                    </div>
                    <Badge tone={control.passed ? 'success' : 'danger'}>
                      {control.passed ? '通过' : '未通过'}
                    </Badge>
                  </div>
                  {control.failure_reason ? (
                    <p className="mt-2 text-sm font-semibold text-mobile-danger-ink">
                      {describeFailure(control.failure_reason)}
                    </p>
                  ) : null}
                  {control.first_attempt ? (
                    <p className="mt-2 text-sm leading-6 text-mobile-muted">
                      首次到访为第 {control.first_attempt.attempt_seq} 次尝试，按首次确认顺序判定。
                      {control.adopted_attempt && control.adopted_attempt.attempt_id !== control.first_attempt.attempt_id
                        ? '本点采用补拍核验结果，不改变其他点的原记录。' : ''}
                    </p>
                  ) : null}
                  {control.adopted_attempt ? (
                    <p className="mt-2 text-sm text-mobile-muted">
                      判分采用第 {control.adopted_attempt.attempt_seq} 次尝试。
                    </p>
                  ) : null}
                  {control.latest_attempt ? (
                    <p className="mt-1 text-sm text-mobile-muted">
                      最后一次重拍记录：第 {control.latest_attempt.attempt_seq} 次尝试
                      {control.latest_attempt.attempt_id === control.adopted_attempt?.attempt_id
                        ? '（已被判分采用）。' : '（未被判分采用）。'}
                    </p>
                  ) : null}
                  {control.status_text ? (
                    <p className="mt-1 text-xs leading-5 text-mobile-muted">{control.status_text}</p>
                  ) : null}
                </Card>
              ))
            )}
          </section>

          <section className="grid gap-3" aria-labelledby="attempt-review-heading">
            <div className="flex items-end justify-between gap-2">
              <h2 id="attempt-review-heading" className="text-lg font-bold">
                全部尝试与补跑 OCR
              </h2>
              <p className="text-sm text-mobile-muted">{attempts.length} 次</p>
            </div>
            {pendingOcr ? (
              <p className="flex items-start gap-2 rounded-lg bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
                <Timer size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                点标符号仍在识别中，暂时无法关赛。请稍后刷新。
              </p>
            ) : null}
            {attempts.length === 0 ? (
              <Card className="p-4">
                <p className="text-base leading-6 text-mobile-muted">尚未收到打卡记录，请稍后刷新。</p>
              </Card>
            ) : (
              attempts.map((attempt) => (
                <Card key={attempt.attempt_id} className="p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                        第 {attempt.seq} 点 · 第 {attempt.attempt_seq} 次尝试
                      </p>
                      <p className="mt-0.5 text-base font-bold">
                        {attempt.ocr_status === 'PENDING' ? 'OCR 处理中' : '打卡尝试'}
                      </p>
                    </div>
                    <Badge
                      tone={
                        attempt.gps_pass || attempt.ocr_pass
                          ? 'success'
                          : attempt.ocr_status === 'PENDING'
                            ? 'warning'
                            : 'danger'
                      }
                    >
                      {attempt.gps_pass || attempt.ocr_pass ? '已通过' : '未通过'}
                    </Badge>
                  </div>
                  <AttemptFacts attempt={attempt} />
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    {attempt.photo_url ? (
                      <Button
                        variant="secondary"
                        onClick={() => void openPhoto(attempt, attempt.seq)}
                        disabled={photoLoading === attempt.attempt_id}
                      >
                        <ImageIcon size={18} aria-hidden="true" />
                        {photoLoading === attempt.attempt_id ? '读取中…' : '查看原图'}
                      </Button>
                    ) : (
                      <p className="text-xs leading-5 text-mobile-muted">
                        演示记录不含原图。
                      </p>
                    )}
                    <Button
                      variant="secondary"
                      onClick={() => void rerun(attempt)}
                      disabled={attempt.ocr_status === 'PENDING' || rerunning !== null}
                    >
                      <ScanSearch size={18} aria-hidden="true" />
                      {attempt.ocr_status === 'PENDING'
                        ? 'OCR 处理中'
                        : rerunning === attempt.attempt_id
                          ? '提交中…'
                          : '补跑 OCR'}
                    </Button>
                  </div>
                </Card>
              ))
            )}
          </section>

          {review.appeal_state === 'APPEALED' ? (
            <Card className="p-4">
              <h2 className="text-lg font-bold">申诉裁决</h2>
              <p className="mt-2 text-base leading-6 text-mobile-muted">
                申诉成立后成绩改为有效，设备计时异常时还需核时。驳回后成绩仍无效。
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <Button
                  onClick={() => {
                    setResolveDraft('ACCEPT');
                    setResolveNote('');
                    setResolveError(null);
                  }}
                >
                  <CheckCircle2 size={18} aria-hidden="true" />
                  判定申诉成立
                </Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    setResolveDraft('REJECT');
                    setResolveNote('');
                    setResolveError(null);
                  }}
                >
                  <XCircle size={18} aria-hidden="true" />
                  驳回申诉
                </Button>
              </div>
            </Card>
          ) : (
            <p className="flex items-start gap-2 rounded-lg bg-mobile-surface p-3 text-sm leading-6 text-mobile-muted">
              <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
              当前没有待处理的申诉。可查看打卡记录和判分依据。
            </p>
          )}
        </>
      ) : null}

      <Dialog
        open={resolveDraft !== null}
        onOpenChange={(open) => {
          if (!open) setResolveDraft(null);
        }}
        title={`${resolveDraft === 'ACCEPT' ? '判定申诉成立' : '驳回申诉'} · ${review?.player_name || '未命名选手'} · 参赛号 ${review?.bib || '—'}`}
        description={
          resolveDraft === 'ACCEPT'
            ? '成绩将改为有效。设备计时异常时还需核时。裁决提交后不能撤销。'
            : '成绩仍无效，选手可查看驳回说明。裁决提交后不能撤销。'
        }
        cancelLabel="取消"
        actions={
          <Button
            variant={resolveDraft === 'ACCEPT' ? 'primary' : 'danger'}
            onClick={() => void submitResolve()}
            disabled={submitting}
          >
            {submitting ? '提交中…' : resolveDraft === 'ACCEPT' ? '确认申诉成立' : '确认驳回'}
          </Button>
        }
      >
        <div className="grid gap-2">
          <label htmlFor="resolve-note" className="text-sm font-bold">
            仲裁说明
          </label>
          <textarea
            id="resolve-note"
            value={resolveNote}
            onChange={(event) => {
              setResolveNote(event.target.value);
              setResolveError(null);
            }}
            className="min-h-24 w-full rounded-lg border border-mobile-border bg-mobile-surface p-3 text-mobile-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mobile-focus"
            aria-invalid={resolveError ? true : undefined}
            aria-describedby={resolveError ? 'resolve-note-error' : undefined}
            maxLength={1000}
            placeholder="例如：核对原图符号与顺序一致，判定 GPS 偏移不影响有效性。"
          />
          {resolveError ? (
            <p id="resolve-note-error" role="alert" className="text-sm font-bold text-mobile-danger">
              {resolveError}
            </p>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={photo !== null}
        onOpenChange={(open) => {
          if (!open) closePhoto();
        }}
        title={photo?.title ?? '打卡原图'}
        description="原图仅供本赛事授权管理员仲裁使用，赛后按清理时限删除。"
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
    </AdminShell>
  );
}
