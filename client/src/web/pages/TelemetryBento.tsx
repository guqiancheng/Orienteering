import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { MetricTile, SpotlightCard } from '../ui';
import { useTacticalReducedMotion } from '../ui/useTacticalReducedMotion';
import { formatTimestamp } from './view';

type Snapshot = {
  feed: components['schemas']['TelemetryFeed'];
  summary: components['schemas']['TelemetrySummary'];
  updatedAt: number;
};

export function formatTelemetryPace(seconds: number | null) {
  if (seconds === null) return '—';
  const rounded = Math.round(seconds);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, '0')}`;
}

export function TelemetryBento({ eventId }: { eventId: number }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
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
        const [feed, summary] = await Promise.all([
          apiClient.request('get', '/api/v1/admin/events/{event_id}/telemetry/feed', {
            ...options, query: { limit: 8 },
          }),
          apiClient.request('get', '/api/v1/admin/events/{event_id}/telemetry/summary', options),
        ]);
        if (!controller.signal.aborted) {
          setSnapshot({ feed, summary, updatedAt: Date.now() });
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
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
  }, [eventId]);

  const summary = snapshot?.summary;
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
            <h3 className="mt-3 text-sm font-semibold">近期完赛冲线</h3>
            {snapshot.feed.entries.length === 0 && <p className="text-sm text-tactical-muted">暂无完赛记录</p>}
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
        <MetricTile label="待人工裁决申诉" value={summary?.pending_appeals_count ?? '—'}
          hint={summary ? `待核时 ${summary.pending_clock_reviews_count} 人` : undefined} tone="amber" />
      </div>
    </section>
  );
}
