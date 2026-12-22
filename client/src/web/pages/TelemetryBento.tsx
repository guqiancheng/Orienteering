import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Maximize2, Minimize2, Play, Square, Volume2, VolumeX } from 'lucide-react';
import { apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { Button } from '../../shared/ui';
import { athleteHistoryPath } from '../paths';
import { MetricTile, SpotlightCard } from '../ui';
import { useTacticalReducedMotion } from '../ui/useTacticalReducedMotion';
import { getEventHistory, type HistoryRunItem } from './adminApi';
import { formatTimestamp } from './view';

export type TelemetrySnapshot = {
  feed: components['schemas']['TelemetryFeed'];
  summary: components['schemas']['TelemetrySummary'];
  runs: HistoryRunItem[] | null;
  updatedAt: number;
};

export interface SimulationSnapshot extends TelemetrySnapshot {
  tick: number;
}

export const SIMULATION_TOTAL_RUNNERS = 48;
export const SIMULATION_TICK_MS = 2500;

const SIMULATION_APPEAL_RUNNER = 2;
const SIMULATION_CLOCK_REVIEW_RUNNER = 4;
const SIMULATION_RUN_ID_BASE = 8000;

function simulationBib(index: number): string {
  return String((index % SIMULATION_TOTAL_RUNNERS) + 1).padStart(3, '0');
}

function simulationName(index: number): string {
  return `演练选手 ${String((index % SIMULATION_TOTAL_RUNNERS) + 1).padStart(2, '0')}`;
}

function simulationPaceSec(index: number): number {
  return 248 + ((index * 17) % 71);
}

function simulationDurationMs(index: number): number {
  return Math.round(simulationPaceSec(index) * 3.2) * 1000;
}

function simulationRunId(index: number): number {
  return SIMULATION_RUN_ID_BASE + index + 1;
}

/**
 * Pure local drill dataset.  Everything shown in simulation mode comes from
 * this generator, which never touches the network or any server state.
 */
export function createSimulationSnapshot(now = Date.now(), tick = 0): SimulationSnapshot {
  const safeTick = Math.max(0, Math.floor(tick));
  const finished = Math.min(SIMULATION_TOTAL_RUNNERS, 6 + safeTick);
  const finishedIndices = Array.from({ length: finished }, (_, index) => index);

  const fastestPace = Math.min(...finishedIndices.map(simulationPaceSec));
  const leaderIndex = finishedIndices.find((index) => simulationPaceSec(index) === fastestPace) ?? 0;

  const feedEntries: components['schemas']['TelemetryFeed']['entries'] = [];
  for (let order = 0; order < 4 && order < finished; order += 1) {
    const runnerIndex = finished - 1 - order;
    feedEntries.push({
      id: `sim-finish-${runnerIndex + 1}`,
      kind: 'finish',
      occurred_at: now - order * 12_000,
      bib: simulationBib(runnerIndex),
      player_name: simulationName(runnerIndex),
      elapsed_ms: simulationDurationMs(runnerIndex),
    });
  }

  const pendingAppeals: components['schemas']['TelemetryPendingAppeal'][] = [
    {
      run_id: simulationRunId(SIMULATION_APPEAL_RUNNER),
      bib: simulationBib(SIMULATION_APPEAL_RUNNER),
      player_name: simulationName(SIMULATION_APPEAL_RUNNER),
    },
  ];

  const orderedRuns = finishedIndices
    .map((index) => ({ index, durationMs: simulationDurationMs(index) }))
    .sort((left, right) => left.durationMs - right.durationMs || left.index - right.index);
  const runs: HistoryRunItem[] = orderedRuns.map(({ index, durationMs }, rankIndex) => {
    const finishedAt = now - 45_000 - (finished - 1 - index) * 8_000;
    const entryMode = index % 2 === 0 ? 'MEMBER' : 'LIGHTWEIGHT';
    return {
      run_id: simulationRunId(index),
      event_id: 0,
      bib: simulationBib(index),
      player_name: simulationName(index),
      athlete_id: entryMode === 'MEMBER' ? 200 + index : null,
      entry_mode: entryMode,
      group_name_snapshot:
        index % 3 === 0 ? '精英组' : index % 3 === 1 ? '进阶组' : '校园新星',
      phase: 'CLOSED',
      outcome: 'VALID',
      finish_type: 'FINISHED',
      appeal_state: index === SIMULATION_APPEAL_RUNNER ? 'APPEALED' : 'NONE',
      upload_state: 'READY',
      clock_review_state: index === SIMULATION_CLOCK_REVIEW_RUNNER ? 'PENDING' : 'NONE',
      clock_anomaly: index === SIMULATION_CLOCK_REVIEW_RUNNER,
      duration_ms: durationMs,
      approved_duration_ms: null,
      effective_duration_ms: durationMs,
      rank: rankIndex + 1,
      tied: false,
      started_at_device: finishedAt - durationMs - 5_000,
      server_started_at: finishedAt - durationMs,
      finished_at_device: finishedAt,
      finish_received_at: finishedAt + 800,
      result_ready_at: finishedAt + 2_500,
      uploaded_count: 5,
      expected_count: 5,
      missing: [],
      track_status: 'UPLOADED',
    };
  });

  return {
    tick: safeTick,
    updatedAt: now,
    feed: { entries: feedEntries, next_cursor: null },
    runs,
    summary: {
      active_runners: SIMULATION_TOTAL_RUNNERS - finished,
      total_runners: SIMULATION_TOTAL_RUNNERS,
      finished_runners: finished,
      verified_runners: Math.max(0, finished - 1),
      valid_runners: Math.max(0, finished - 2),
      finish_rate: finished / SIMULATION_TOTAL_RUNNERS,
      fastest_pace_sec_per_km: fastestPace,
      leader_bib: simulationBib(leaderIndex),
      recent_10m_finishes: Math.min(finished, 5 + (safeTick % 4)),
      pending_appeals_count: pendingAppeals.length,
      pending_appeals: pendingAppeals,
      pending_clock_reviews_count: 1,
    },
  };
}

export function advanceSimulationSnapshot(
  current: SimulationSnapshot,
  now = Date.now(),
): SimulationSnapshot {
  return createSimulationSnapshot(now, current.tick + 1);
}

/** Simulation mode is fully isolated and must never poll the server. */
export function shouldPollTelemetrySnapshot(options: {
  simulated: boolean;
  hidden?: boolean;
  pending?: boolean;
}): boolean {
  return !options.simulated && !options.hidden && !options.pending;
}

export function detectTelemetryTransition(
  previous: TelemetrySnapshot | null,
  next: TelemetrySnapshot,
): { newFinishCount: number; newAppealCount: number } {
  if (!previous) return { newFinishCount: 0, newAppealCount: 0 };
  const previousFeed = new Set(previous.feed.entries.map((entry) => entry.id));
  const previousAppeals = new Set(
    previous.summary.pending_appeals.map((appeal) => appeal.run_id),
  );
  return {
    newFinishCount: next.feed.entries.filter((entry) => !previousFeed.has(entry.id)).length,
    newAppealCount: next.summary.pending_appeals.filter(
      (appeal) => !previousAppeals.has(appeal.run_id),
    ).length,
  };
}

export const PROMPT_TONE_DEFAULT_ENABLED = false;

export type PromptToneKind = 'finish' | 'appeal';

export interface PromptToneEngine {
  readonly enabled: boolean;
  setEnabled(enabled: boolean): void;
  play(kind: PromptToneKind): boolean;
  dispose(): void;
}

const PROMPT_TONES: Record<
  PromptToneKind,
  { notes: Array<{ at: number; freq: number; dur: number }>; volume: number }
> = {
  finish: {
    notes: [
      { at: 0, freq: 880, dur: 0.14 },
      { at: 0.14, freq: 1318.51, dur: 0.2 },
    ],
    volume: 0.16,
  },
  appeal: {
    notes: [
      { at: 0, freq: 698.46, dur: 0.16 },
      { at: 0.2, freq: 698.46, dur: 0.16 },
    ],
    volume: 0.2,
  },
};

function ignoreRejection(result: Promise<unknown> | undefined | void): void {
  if (result && typeof result.catch === 'function') {
    void result.catch(() => undefined);
  }
}

function defaultAudioContextFactory(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const candidate =
    typeof window.AudioContext === 'function'
      ? window.AudioContext
      : (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!candidate) return null;
  return new candidate();
}

function schedulePromptNote(
  context: AudioContext,
  note: { at: number; freq: number; dur: number },
  volume: number,
  startAt: number,
): void {
  const noteStart = startAt + note.at;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(note.freq, noteStart);
  gain.gain.setValueAtTime(0.0001, noteStart);
  gain.gain.exponentialRampToValueAtTime(volume, noteStart + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, noteStart + note.dur);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(noteStart);
  oscillator.stop(noteStart + note.dur + 0.02);
}

/**
 * Synthesises short Web Audio cues.  Muted by default: no AudioContext is
 * created until the administrator explicitly enables sound.
 */
export function createPromptToneEngine(
  createContext: () => AudioContext | null = defaultAudioContextFactory,
): PromptToneEngine {
  let enabled = PROMPT_TONE_DEFAULT_ENABLED;
  let context: AudioContext | null = null;

  const ensureContext = (): AudioContext | null => {
    if (context) return context;
    try {
      context = createContext();
    } catch {
      context = null;
    }
    return context;
  };

  const closeContext = () => {
    const closing = context;
    context = null;
    if (closing && typeof closing.close === 'function') {
      try {
        ignoreRejection(closing.close());
      } catch {
        // Ignore a context that is already closed.
      }
    }
  };

  return {
    get enabled() {
      return enabled;
    },
    setEnabled(next: boolean) {
      enabled = next;
      if (next) {
        const ctx = ensureContext();
        if (ctx?.state === 'suspended' && typeof ctx.resume === 'function') {
          try {
            ignoreRejection(ctx.resume());
          } catch {
            // Ignore resume failures; playback will simply stay silent.
          }
        }
      } else {
        closeContext();
      }
    },
    play(kind: PromptToneKind) {
      if (!enabled) return false;
      const ctx = ensureContext();
      if (!ctx) return false;
      try {
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          ignoreRejection(ctx.resume());
        }
        const tone = PROMPT_TONES[kind];
        const startAt = ctx.currentTime;
        for (const note of tone.notes) {
          schedulePromptNote(ctx, note, tone.volume, startAt);
        }
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      enabled = false;
      closeContext();
    },
  };
}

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
  const [realSnapshot, setRealSnapshot] = useState<TelemetrySnapshot>();
  const [simSnapshot, setSimSnapshot] = useState<SimulationSnapshot>();
  const [failed, setFailed] = useState(false);
  const [viewMode, setViewMode] = useState<'feed' | 'leaderboard'>('feed');
  const [simulated, setSimulated] = useState(false);
  const [bigScreen, setBigScreen] = useState(false);
  const [fullscreenNative, setFullscreenNative] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(PROMPT_TONE_DEFAULT_ENABLED);
  const reducedMotion = useTacticalReducedMotion();

  const sectionRef = useRef<HTMLElement | null>(null);
  const simulationRef = useRef(false);
  const pendingControllerRef = useRef<AbortController | null>(null);
  const previousTelemetryRef = useRef<TelemetrySnapshot | null>(null);
  const toneEngineRef = useRef<PromptToneEngine | null>(null);
  const nativeFullscreenRef = useRef(false);
  const bigScreenRef = useRef(false);

  useEffect(() => {
    if (simulated) return undefined;
    let timer: number | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      pendingControllerRef.current?.abort();
      pendingControllerRef.current = null;
    };

    async function refresh() {
      if (
        !shouldPollTelemetrySnapshot({
          simulated: simulationRef.current,
          hidden: document.hidden,
          pending: pendingControllerRef.current !== null,
        })
      ) {
        return;
      }
      const controller = new AbortController();
      pendingControllerRef.current = controller;
      const options = { pathParams: { event_id: eventId }, signal: controller.signal };
      try {
        const [feed, summary, historyResult] = await Promise.all([
          apiClient.request('get', '/api/v1/admin/events/{event_id}/telemetry/feed', {
            ...options, query: { limit: 8 },
          }),
          apiClient.request('get', '/api/v1/admin/events/{event_id}/telemetry/summary', options),
          getEventHistory(eventId, controller.signal).catch(() => null),
        ]);
        if (!controller.signal.aborted && !simulationRef.current) {
          setRealSnapshot({
            feed,
            summary,
            runs: historyResult?.all_runs ?? null,
            updatedAt: Date.now(),
          });
          setFailed(false);
          onPendingAppealsChange?.(summary.pending_appeals_count);
        }
      } catch {
        if (!controller.signal.aborted && !simulationRef.current) {
          setFailed(true);
          onPendingAppealsChange?.(null);
        }
      } finally {
        if (pendingControllerRef.current === controller) {
          pendingControllerRef.current = null;
          controller.abort();
          if (!simulationRef.current && !document.hidden) {
            timer = window.setTimeout(refresh, 7000);
          }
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
  }, [eventId, onPendingAppealsChange, simulated]);

  useEffect(() => {
    if (!simulated) return undefined;
    const timer = window.setInterval(() => {
      setSimSnapshot((current) =>
        current ? advanceSimulationSnapshot(current, Date.now()) : createSimulationSnapshot(Date.now()),
      );
    }, SIMULATION_TICK_MS);
    return () => window.clearInterval(timer);
  }, [simulated]);

  const exitBigScreen = useCallback(() => {
    bigScreenRef.current = false;
    nativeFullscreenRef.current = false;
    setBigScreen(false);
    setFullscreenNative(false);
    if (
      typeof document !== 'undefined' &&
      document.fullscreenElement &&
      typeof document.exitFullscreen === 'function'
    ) {
      try {
        ignoreRejection(document.exitFullscreen());
      } catch {
        // In-page fullscreen already closed.
      }
    }
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return undefined;
    }
    const onChange = () => {
      if (!document.fullscreenElement && nativeFullscreenRef.current) {
        exitBigScreen();
      }
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, [exitBigScreen]);

  useEffect(() => {
    if (!bigScreen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') exitBigScreen();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bigScreen, exitBigScreen]);

  useEffect(
    () => () => {
      toneEngineRef.current?.dispose();
      toneEngineRef.current = null;
    },
    [],
  );

  const activeSnapshot = simulated ? simSnapshot : realSnapshot;

  useEffect(() => {
    const current = activeSnapshot;
    if (!current) return;
    const previous = previousTelemetryRef.current;
    previousTelemetryRef.current = current;
    if (!previous || previous === current) return;
    const engine = toneEngineRef.current;
    if (!engine || !soundEnabled) return;
    const transition = detectTelemetryTransition(previous, current);
    if (transition.newAppealCount > 0) engine.play('appeal');
    else if (transition.newFinishCount > 0) engine.play('finish');
  }, [activeSnapshot, soundEnabled]);

  const enterBigScreen = () => {
    bigScreenRef.current = true;
    nativeFullscreenRef.current = false;
    setBigScreen(true);
    setFullscreenNative(false);
    const target =
      sectionRef.current ?? (typeof document !== 'undefined' ? document.documentElement : null);
    if (!target || typeof target.requestFullscreen !== 'function') return;
    try {
      const request = target.requestFullscreen();
      if (request && typeof request.then === 'function') {
        request
          .then(() => {
            if (!bigScreenRef.current) {
              if (
                typeof document !== 'undefined' &&
                document.fullscreenElement &&
                typeof document.exitFullscreen === 'function'
              ) {
                ignoreRejection(document.exitFullscreen());
              }
              return;
            }
            nativeFullscreenRef.current = true;
            setFullscreenNative(true);
          })
          .catch(() => {
            nativeFullscreenRef.current = false;
            setFullscreenNative(false);
          });
      } else {
        nativeFullscreenRef.current = true;
        setFullscreenNative(true);
      }
    } catch {
      nativeFullscreenRef.current = false;
      setFullscreenNative(false);
    }
  };

  const enterSimulation = () => {
    simulationRef.current = true;
    pendingControllerRef.current?.abort();
    pendingControllerRef.current = null;
    previousTelemetryRef.current = null;
    setSimSnapshot(createSimulationSnapshot(Date.now()));
    setSimulated(true);
    setFailed(false);
  };

  const exitSimulation = () => {
    simulationRef.current = false;
    previousTelemetryRef.current = null;
    setSimulated(false);
    setFailed(false);
  };

  const toggleSound = () => {
    const next = !soundEnabled;
    let engine = toneEngineRef.current;
    if (!engine) {
      engine = createPromptToneEngine();
      toneEngineRef.current = engine;
    }
    engine.setEnabled(next);
    setSoundEnabled(next);
  };

  const summary = activeSnapshot?.summary;
  const fullRuns = activeSnapshot?.runs ?? null;
  const leaderboardEntries = fullRuns
    ? [...fullRuns].sort((a, b) => {
        if (a.rank != null && b.rank != null) return a.rank - b.rank;
        if (a.rank != null) return -1;
        if (b.rank != null) return 1;
        return 0;
      })
    : [];
  return (
    <section
      ref={sectionRef}
      aria-label="实时遥测"
      data-testid="telemetry-bento"
      data-big-screen={bigScreen ? 'true' : undefined}
      data-simulated={simulated ? 'true' : undefined}
      className={
        bigScreen
          ? 'fixed inset-0 z-[100] min-w-0 space-y-4 overflow-y-auto bg-tactical-bg p-4 text-tactical-ink sm:p-6'
          : 'min-w-0 space-y-3 lg:col-span-12'
      }
    >
      {simulated ? (
        <div
          role="alert"
          data-testid="telemetry-simulation-banner"
          className="flex flex-wrap items-center gap-3 rounded-xl border border-tactical-danger bg-tactical-danger/15 px-4 py-3 text-sm text-tactical-ink"
        >
          <strong className="font-bold text-tactical-danger">模拟演练 · 非真实数据</strong>
          <span className="min-w-0 flex-1 leading-5">
            当前展示为浏览器本地生成的演练数据，不向服务器发起任何读取或写入请求，不会影响真实赛事。
          </span>
          <Button
            variant="secondary"
            className="!min-h-9 !px-3 !text-xs"
            onClick={exitSimulation}
          >
            一键退出模拟
          </Button>
        </div>
      ) : null}
      <SpotlightCard interactive={false} className={bigScreen ? 'p-6' : 'p-4'}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className={bigScreen ? 'text-2xl font-bold' : 'text-base font-semibold'}>
              实时赛事态势
            </h2>
            {bigScreen ? (
              <span className="rounded-md border border-tactical-border px-2 py-0.5 text-xs font-semibold text-tactical-muted">
                现场大屏模式
              </span>
            ) : null}
          </div>
          {activeSnapshot && (
            <span className="text-sm text-tactical-muted">
              最后更新 {formatTimestamp(activeSnapshot.updatedAt)}
            </span>
          )}
        </div>
        <div
          role="group"
          aria-label="态势大屏控制"
          className="mt-2 flex flex-wrap items-center gap-2"
        >
          <Button
            variant="secondary"
            className="!min-h-9 !px-3 !text-xs"
            aria-pressed={bigScreen}
            data-testid="telemetry-big-screen-toggle"
            onClick={() => (bigScreen ? exitBigScreen() : enterBigScreen())}
          >
            {bigScreen ? (
              <Minimize2 size={14} aria-hidden="true" />
            ) : (
              <Maximize2 size={14} aria-hidden="true" />
            )}
            {bigScreen ? '退出大屏' : '现场大屏模式'}
          </Button>
          <Button
            variant="secondary"
            className="!min-h-9 !px-3 !text-xs"
            aria-pressed={simulated}
            data-testid="telemetry-simulation-toggle"
            title="纯前端本地演练，不向服务器发起任何读写请求"
            onClick={() => (simulated ? exitSimulation() : enterSimulation())}
          >
            {simulated ? (
              <Square size={14} aria-hidden="true" />
            ) : (
              <Play size={14} aria-hidden="true" />
            )}
            {simulated ? '退出模拟演练' : '模拟演练'}
          </Button>
          <Button
            variant="secondary"
            className="!min-h-9 !px-3 !text-xs"
            aria-pressed={soundEnabled}
            data-testid="telemetry-sound-toggle"
            aria-label={soundEnabled ? '关闭提示音' : '开启提示音（默认静音）'}
            title={
              soundEnabled
                ? '提示音已开启：Web Audio 合成提示音，点击静音'
                : '提示音默认静音，点击开启 Web Audio 合成提示音'
            }
            onClick={toggleSound}
          >
            {soundEnabled ? (
              <Volume2 size={14} aria-hidden="true" />
            ) : (
              <VolumeX size={14} aria-hidden="true" />
            )}
            提示音：{soundEnabled ? '开' : '关'}
          </Button>
          {bigScreen && !fullscreenNative ? (
            <span className="text-xs text-tactical-muted">页内全屏（浏览器全屏不可用）</span>
          ) : null}
        </div>
        {failed && !simulated && (
          <p role="status" className="text-sm">
            {realSnapshot ? '遥测更新失败，正显示上次数据。' : '遥测暂不可用，稍后将自动重试。'}
          </p>
        )}
        {!activeSnapshot && !failed && !simulated && (
          <p className="text-sm text-tactical-muted">正在加载遥测…</p>
        )}
        {activeSnapshot && (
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
                  ? `最近 ${activeSnapshot.feed.entries.length} 条完赛`
                  : fullRuns
                    ? `共 ${leaderboardEntries.length} 名选手`
                    : '完整榜单暂不可用'}
              </span>
            </div>
            {viewMode === 'feed' ? (
              <>
                {activeSnapshot.feed.entries.length === 0 && <p className="mt-2 text-sm text-tactical-muted">暂无完赛记录</p>}
                <ol aria-label="近期完赛冲线" className="mt-2 divide-y divide-white/10">
                  <AnimatePresence initial={false}>
                    {activeSnapshot.feed.entries.map((entry) => (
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
      <div className={bigScreen ? 'grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4' : 'grid grid-cols-2 gap-2.5 sm:gap-3 xl:grid-cols-4'}>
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
