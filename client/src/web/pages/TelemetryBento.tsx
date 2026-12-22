import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { athleteHistoryPath } from '../paths';
import { MetricTile, SpotlightCard } from '../ui';
import { useTacticalReducedMotion } from '../ui/useTacticalReducedMotion';
import { getEventHistory, type HistoryRunItem } from './adminApi';
import { formatTimestamp } from './view';

type Snapshot = {
  feed: components['schemas']['TelemetryFeed'];
  summary: components['schemas']['TelemetrySummary'];
  runs: HistoryRunItem[] | null;
  updatedAt: number;
};

export function formatEntryModeLabel(entryMode?: string | null): string {
  if (entryMode === 'MEMBER') return '队员模式';
  if (entryMode === 'LIGHTWEIGHT') return '轻量模式';
  return '—';
}

export function formatTelemetryPace(seconds: number | null) {
  if (seconds === null) return '—';
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, '0')}`;
}

export function TelemetryBento({
  eventId,
  onPendingAppealsChange,
}: {
  eventId: number;
  onPendingAppealsChange?: (count: number | null) => void;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
  const [viewMode, setViewMode] = useState<'feed' | 'leaderboard'>('feed');
  const reducedMotion = useTacticalReducedMotion();

  useEffect(() => {
    let timer: number | undefined;
    let pending: AbortController | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };

    async function refresh() {
      if (document.hidden || pending) return;
      const controller = new AbortController();
      pending = controller;
      const options = { pathParams: { event_id: eventId }, signal: controller.signal };
      try {
        const [feed, summary, historyResult] = await Promise.all([
          apiClient.request('get', '/api/v1/admin/events/{event_id}/telemetry/feed', {
            ...options, query: { limit: 8 },
          }),
          apiClient.request('get', '/api/v1/admin/events/{event_id}/telemetry/summary', options),
          getEventHistory(eventId, controller.signal).catch(() => null),
        ]);
        if (!controller.signal.aborted) {
          setSnapshot({
            feed,
            summary,
            runs: historyResult?.all_runs ?? null,
            updatedAt: Date.now(),
          });
          setFailed(false);
          onPendingAppealsChange?.(summary.pending_appeals_count);
        }
      } catch {
        if (!controller.signal.aborted) {
          setFailed(true);
          onPendingAppealsChange?.(null);
        }
      } finally {
        if (pending === controller) {
          controller.abort();
          pending = undefined;
          if (!document.hidden) timer = window.setTimeout(refresh, 7000);
        }
      }
    }

    function onVisibilityChange() {
      stop();
      if (!document.hidden) void refresh();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    void refresh();
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stop();
    };
  }, [eventId, onPendingAppealsChange]);

  const summary = snapshot?.summary;
  const fullRuns = snapshot?.runs ?? null;
  const leaderboardEntries = fullRuns
    ? [...fullRuns].sort((a, b) => {
        if (a.rank != null && b.rank != null) return a.rank - b.rank;
        if (a.rank != null) return -1;
        if (b.rank != null) return 1;
        return 0;
      })
    : [];
  return (
    <section aria-label="实时遥测" data-testid="telemetry-bento" className="min-w-0 space-y-3 lg:col-span-12">
      <SpotlightCard interactive={false} className="p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold">实时赛事态势</h2>
          {snapshot && <span className="text-sm text-tactical-muted">最后更新 {formatTimestamp(snapshot.updatedAt)}</span>}
        </div>
        {failed && (
          <p role="status" className="text-sm">
            {snapshot ? '遥测更新失败，正显示上次数据。' : '遥测暂不可用，稍后将自动重试。'}
          </p>
        )}
        {!snapshot && !failed && <p className="text-sm text-tactical-muted">正在加载遥测…</p>}
        {snapshot && (
          <div className="mt-3">
            <h3 className="text-sm font-semibold">待裁决申诉</h3>
            {summary?.pending_appeals.length === 0 && <p className="text-sm text-tactical-muted">暂无待裁决申诉</p>}
            <ul aria-label="待裁决申诉" className="mt-2 divide-y divide-white/10">
              {summary?.pending_appeals.map((appeal) => (
                <li key={appeal.run_id} className="py-2 text-sm">
                  <span className="font-semibold">#{appeal.bib} {appeal.player_name}</span>
                  <span className="ml-4 text-amber-300">申诉 · 待裁决</span>
                </li>
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="实时赛事态势视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'feed'}
                  onClick={() => setViewMode('feed')}
                  className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors ${
                    viewMode === 'feed'
                      ? 'border-tactical-accent tac-control-surface text-tactical-ink'
                      : 'border-tactical-border text-tactical-muted hover:text-tactical-ink'
                  }`}
                >
                  近期完赛冲线
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'leaderboard'}
                  onClick={() => setViewMode('leaderboard')}
                  className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors ${
                    viewMode === 'leaderboard'
                      ? 'border-tactical-accent tac-control-surface text-tactical-ink'
                      : 'border-tactical-border text-tactical-muted hover:text-tactical-ink'
                  }`}
                >
                  实时成绩榜（全员）
                </button>
              </div>
              <span className="text-xs text-tactical-muted tabular-nums">
                {viewMode === 'feed'
                  ? `最近 ${snapshot.feed.entries.length} 条完赛`
                  : fullRuns
                    ? `共 ${leaderboardEntries.length} 名选手`
                    : '完整榜单暂不可用'}
              </span>
            </div>
            {viewMode === 'feed' ? (
              <>
                {snapshot.feed.entries.length === 0 && <p className="mt-2 text-sm text-tactical-muted">暂无完赛记录</p>}
                <ol aria-label="近期完赛冲线" className="mt-2 divide-y divide-white/10">
                  <AnimatePresence initial={false}>
                    {snapshot.feed.entries.map((entry) => (
                      <motion.li key={entry.id} layout={!reducedMotion}
                        initial={reducedMotion ? false : { opacity: 0, y: -10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={reducedMotion ? undefined : { opacity: 0 }}
                        transition={{ duration: reducedMotion ? 0 : 0.2 }}
                        className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2 text-sm">
                        <span className="font-semibold">#{entry.bib} {entry.player_name}</span>
                        <span>完赛冲线</span>
                        {entry.elapsed_ms !== null && <span>用时 {formatTelemetryPace(entry.elapsed_ms / 1000)}</span>}
                        <span className="text-tactical-muted">{formatTimestamp(entry.occurred_at)}</span>
                      </motion.li>
                    ))}
                  </AnimatePresence>
                </ol>
              </>
            ) : leaderboardEntries.length === 0 ? (
              <p className="mt-2 text-sm text-tactical-muted">
                {fullRuns ? '暂无参赛成绩记录' : '完整榜单暂不可用（请稍后刷新或查看历史详情）。'}
              </p>
            ) : (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm" aria-label="实时成绩榜（全员）">
                  <thead>
                    <tr className="border-b border-white/10 text-xs text-tactical-muted">
                      <th scope="col" className="py-2 pr-3">名次</th>
                      <th scope="col" className="py-2 pr-3">选手</th>
                      <th scope="col" className="py-2 pr-3">模式</th>
                      <th scope="col" className="py-2 pr-3">用时</th>
                      <th scope="col" className="py-2">完赛时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10">
                    {leaderboardEntries.map((run) => (
                      <tr key={run.run_id}>
                        <td className="py-2 pr-3 font-semibold tabular-nums">{run.rank ?? '—'}</td>
                        <td className="py-2 pr-3 font-semibold">
                          {run.entry_mode === 'MEMBER' &&
                          typeof run.athlete_id === 'number' &&
                          Number.isInteger(run.athlete_id) &&
                          run.athlete_id > 0 ? (
                            <Link
                              to={athleteHistoryPath(run.athlete_id)}
                              className="text-tactical-ink underline decoration-tactical-border underline-offset-4 transition-colors hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                            >
                              #{run.bib} {run.player_name}
                            </Link>
                          ) : (
                            `#${run.bib} ${run.player_name}`
                          )}
                        </td>
                        <td className="py-2 pr-3">
                          <span className="inline-flex items-center whitespace-nowrap rounded-md border border-tactical-border tac-control-surface px-2 py-0.5 text-xs text-tactical-muted">
                            {formatEntryModeLabel(run.entry_mode)}
                          </span>
                        </td>
                        <td className="py-2 pr-3 tabular-nums">
                          {run.effective_duration_ms != null
                            ? formatTelemetryPace(run.effective_duration_ms / 1000)
                            : '—'}
                        </td>
                        <td className="py-2 text-tactical-muted tabular-nums">
                          {run.finished_at_device != null ? formatTimestamp(run.finished_at_device) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </SpotlightCard>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile label="已起跑（在途）/ 总人数" value={summary ? `${summary.active_runners} / ${summary.total_runners}` : '—'} />
        <MetricTile label="冲线人数" value={summary?.finished_runners ?? '—'}
          hint={summary ? `冲线率 ${(summary.finish_rate * 100).toFixed(1)}%` : undefined} />
        <MetricTile label="核验完成人数" value={summary?.verified_runners ?? '—'} />
        <MetricTile label="成绩有效人数" value={summary?.valid_runners ?? '—'} />
        <MetricTile label="最快配速" value={formatTelemetryPace(summary?.fastest_pace_sec_per_km ?? null)}
          unit="min/km" hint={summary?.leader_bib ? `领先号牌 #${summary.leader_bib}` : undefined} />
        <MetricTile label="近 10 分钟冲线" value={summary?.recent_10m_finishes ?? '—'} tone="green" />
        <MetricTile label="待人工裁决申诉" value={summary?.pending_appeals_count ?? '—'} tone="amber" />
        <MetricTile label="待核时人数" value={summary?.pending_clock_reviews_count ?? '—'} unit="人" tone="amber" />
      </div>
    </section>
  );
}
