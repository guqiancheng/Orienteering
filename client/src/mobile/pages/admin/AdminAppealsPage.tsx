import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { ArrowRight, CheckCircle2, RefreshCw, ShieldAlert, Timer, TriangleAlert } from 'lucide-react';
import { Badge, Button, Card } from '../../../shared/ui';
import type { components } from '../../../shared/api/schema';
import { MOBILE_ROUTES } from '../../routes';
import { AdminShell } from './AdminShell';
import { describeAdminError, fetchEventAppeals } from './api';
import {
  CLOCK_REVIEW_LABELS,
  formatDateTime,
  formatTime,
  outcomeText,
  outcomeTone,
} from './format';
import { adminPath, parseEventIdParam } from './paths';
import { useAdminSession } from './useAdminSession';

type AppealItem = components['schemas']['AppealSummaryItem'];

export default function AdminAppealsPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const sessionState = useAdminSession(eventId);
  const [items, setItems] = useState<AppealItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 手动刷新反馈：进行中、完成与失败都给出可见文字。
  const [refreshState, setRefreshState] = useState<'idle' | 'refreshing' | 'done' | 'failed'>('idle');
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  // 连点会并发多次刷新，只有最后一次尝试的结果可以决定状态条。
  const refreshTokenRef = useRef(0);

  const load = useCallback(async () => {
    if (sessionState.status !== 'ready' || eventId === null) return false;
    setLoading(true);
    try {
      const response = await fetchEventAppeals(eventId, sessionState.session.adminToken);
      setItems(response.items ?? []);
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
          赛事 ID 无效，无法读取申诉列表。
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

  return (
    <AdminShell
      session={sessionState.session}
      active="appeals"
      title="待处理申诉"
      description="只有打卡判分无效时可申诉。请核对原图、定位和点标符号后作出裁决。核时驳回不接受申诉。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void manualRefresh()}
          disabled={loading}
          aria-label="刷新申诉列表"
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
            正在刷新申诉列表…
          </p>
        ) : refreshState === 'done' && refreshedAt !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm font-bold text-mobile-success-ink">
            <CheckCircle2 size={18} className="shrink-0" aria-hidden="true" />
            申诉列表刷新完成 · {formatTime(refreshedAt)}
          </p>
        ) : refreshState === 'failed' && refreshedAt !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm font-bold text-mobile-warning">
            <TriangleAlert size={18} className="shrink-0" aria-hidden="true" />
            刷新失败 · {formatTime(refreshedAt)} · 当前显示内容未更新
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

      {loading && items.length === 0 ? (
        <Card className="p-4">
          <p className="text-sm text-mobile-muted">正在读取申诉记录…</p>
        </Card>
      ) : items.length === 0 ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">暂无待处理申诉</h2>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            选手提交的申诉会显示在这里。点“刷新”查看最新记录。
          </p>
        </Card>
      ) : (
        items.map((item) => (
          <Card key={item.run_id} className="p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                  记录编号 {item.run_id}
                </p>
                <p className="mt-0.5 text-lg font-bold leading-tight">
                  {item.player_name} · 参赛号 {item.bib}
                </p>
              </div>
              <div className="flex flex-col items-end gap-1">
                <Badge tone={outcomeTone(item.outcome)}>{outcomeText(item.outcome)}</Badge>
                <Badge tone="danger">待仲裁</Badge>
              </div>
            </div>

            <div className="mt-3 rounded-lg bg-mobile-surface-2 p-3">
              <p className="text-xs font-semibold text-mobile-muted">申诉理由</p>
              <p className="mt-1 text-base leading-6">
                {item.appeal_reason || '选手未填写具体理由。'}
              </p>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-mobile-muted">
              <span className="flex items-center gap-1">
                <Timer size={16} aria-hidden="true" />
                核时：{CLOCK_REVIEW_LABELS[item.clock_review_state]}
              </span>
              <span>出分时间：{formatDateTime(item.result_ready_at)}</span>
            </div>

            {item.clock_anomaly ? (
              <p className="mt-2 flex items-start gap-2 text-sm leading-5 text-mobile-warning">
                <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                该记录同时存在时钟异常；仲裁判有效后将转入待核时。
              </p>
            ) : null}

            <Button
              className="mt-3 w-full"
              onClick={() =>
                navigate(
                  adminPath(MOBILE_ROUTES.ADMIN_RUN_REVIEW, {
                    eventId,
                    runId: item.run_id,
                  }),
                )
              }
            >
              <ArrowRight size={18} aria-hidden="true" />
              处理申诉
            </Button>
          </Card>
        ))
      )}
    </AdminShell>
  );
}
