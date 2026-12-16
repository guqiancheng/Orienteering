import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { CheckCircle2, ListOrdered, RefreshCw, ShieldAlert, TriangleAlert, Trophy } from 'lucide-react';
import { Badge, Button, Card } from '../../../shared/ui';
import type { components } from '../../../shared/api/schema';
import { formatLeaderboardName } from '../../../shared/time';
import { MOBILE_ROUTES } from '../../routes';
import { AdminShell } from './AdminShell';
import { describeAdminError, fetchLeaderboard } from './api';
import { CLOCK_REVIEW_LABELS, formatDateTime, formatDurationMs, formatTime } from './format';
import { parseEventIdParam } from './paths';
import { useAdminSession } from './useAdminSession';

type Leaderboard = components['schemas']['LeaderboardResponse'];
type Entry = components['schemas']['LeaderboardEntry'];

export default function AdminLeaderboardPage() {
  const params = useParams();
  const navigate = useNavigate();
  const eventId = parseEventIdParam(params.eventId);
  const sessionState = useAdminSession(eventId);
  const [board, setBoard] = useState<Leaderboard | null>(null);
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
      const response = await fetchLeaderboard(eventId, sessionState.session.adminToken);
      setBoard(response);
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
          赛事 ID 无效，无法读取排行榜。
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

  const entries: Entry[] = board?.entries ?? [];

  return (
    <AdminShell
      session={sessionState.session}
      active="leaderboard"
      title="赛事排行榜"
      description="仅成绩有效且无需核时或已核准的选手上榜。用时短的排在前面，核时后按核准用时排名，用时相同则并列。"
      actions={
        <Button
          variant="secondary"
          className="h-12 shrink-0"
          onClick={() => void manualRefresh()}
          disabled={loading}
          aria-label="刷新排行榜"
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
            正在刷新排行榜…
          </p>
        ) : refreshState === 'done' && refreshedAt !== null ? (
          <p className="flex items-center gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-sm font-bold text-mobile-success-ink">
            <CheckCircle2 size={18} className="shrink-0" aria-hidden="true" />
            排行榜刷新完成 · {formatTime(refreshedAt)}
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

      {loading && !board ? (
        <Card className="p-4">
          <p className="text-sm text-mobile-muted">正在读取排行榜…</p>
        </Card>
      ) : board ? (
        <>
          <Card className="p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <Trophy size={20} className="text-mobile-primary" aria-hidden="true" />
                <h2 className="text-lg font-bold">{board.event_name}</h2>
              </div>
              <Badge tone={board.locked ? 'neutral' : 'success'}>
                {board.locked ? '已锁定' : '进行中'}
              </Badge>
            </div>
            <p className="mt-2 text-sm text-mobile-muted">
              {board.ended_at
                ? `关赛时间 ${formatDateTime(board.ended_at)}`
                : '赛事结束后榜单锁定，不再变动。'}
            </p>
            {entries.length === 0 ? (
              <p className="mt-3 rounded-lg bg-mobile-surface-2 p-3 text-base leading-6 text-mobile-muted">
                暂无上榜成绩。请到现场看板查看出分和核时进度。
              </p>
            ) : (
              <ol className="mt-3 grid gap-2">
                {entries.map((entry) => (
                  <li
                    key={entry.run_id}
                    className="flex items-center justify-between gap-3 rounded-lg bg-mobile-surface-2 p-3"
                  >
                    <div className="flex items-center gap-3">
                      <span className="w-8 text-center text-lg font-bold tabular-nums">
                        {entry.rank}
                      </span>
                      <div>
                        <p className="font-bold leading-tight">
                          {formatLeaderboardName(entry)} · 参赛号 {entry.bib}
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-mobile-muted">
                          {entry.tied ? <Badge tone="warning">并列</Badge> : null}
                          <span>
                            核时：{CLOCK_REVIEW_LABELS[entry.clock_review_state]}
                          </span>
                        </p>
                      </div>
                    </div>
                    <p className="text-lg font-bold tabular-nums">
                      {formatDurationMs(entry.effective_duration_ms)}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </Card>

          {!board.locked ? (
            <Button
              variant="secondary"
              className="w-full"
              onClick={() => navigate(MOBILE_ROUTES.ADMIN_END_EVENT.replace(':eventId', String(eventId)))}
            >
              <ListOrdered size={18} aria-hidden="true" />
              前往关赛
            </Button>
          ) : null}
        </>
      ) : null}
    </AdminShell>
  );
}
