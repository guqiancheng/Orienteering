import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Pause, Play, RotateCcw } from 'lucide-react';
import { Badge, Button } from '../../shared/ui';
import { TacticalSelect } from '../ui';
import { describeApiError, getTrackSegments } from '../pages/adminApi';
import {
  GHOST_COLORS,
  GHOST_MAX_RUNNERS,
  buildGhostReplay,
  buildGpx,
  ghostFrameAt,
  type GhostReplayMode,
} from './ghostReplay';
import {
  OWNER_TYPE_LABELS,
  REPLAY_SPEED_OPTIONS,
  advanceReplayTimeline,
  buildReplayTrack,
  createSchematicFrame,
  formatReplayClock,
  groupReplaySegments,
  previewKey,
  replayFrameAt,
  replayGapReasonLabel,
  wgs84ToGcj02,
  type ReplayFrame,
  type ReplaySpeed,
  type ReplayTrack,
  type SchematicFrame,
  type TrackPreview,
  type TrackSegments,
} from './model';

const TRACK_STATUS_LABELS: Record<string, string> = {
  NONE: '无轨迹',
  RECORDING: '录制中',
  PARTIAL: '部分上传',
  UPLOADED: '已完整上传',
  FAILED: '上传失败',
};

function formatTrackDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (meters >= 1000) return `${(meters / 1000).toFixed(2)} km`;
  return `${Math.round(meters)} m`;
}

function buildProjectionFrame(replay: ReplayTrack): SchematicFrame {
  const gcjPoints: Array<[number, number]> = replay.points.map((point) =>
    wgs84ToGcj02(point.lngWgs84, point.latWgs84),
  );
  return (
    createSchematicFrame(null, gcjPoints) ??
    (createSchematicFrame([0, 0, 1, 1], []) as SchematicFrame)
  );
}

export interface ReplayStageProps {
  replay: ReplayTrack;
  frame: ReplayFrame | null;
  playing: boolean;
  speed: ReplaySpeed;
  playbackMs: number;
  onToggle: () => void;
  onReset: () => void;
  onSpeedChange: (speed: ReplaySpeed) => void;
  onScrub: (timelineMs: number) => void;
}

/** 回放展示与时间轴控制（纯展示，可独立做静态渲染测试）。 */
export function ReplayStage({
  replay,
  frame,
  playing,
  speed,
  playbackMs,
  onToggle,
  onReset,
  onSpeedChange,
  onScrub,
}: ReplayStageProps) {
  const projectionFrame = useMemo(() => buildProjectionFrame(replay), [replay]);
  const groups = useMemo(() => groupReplaySegments(replay), [replay]);
  const groupPolylines = useMemo(
    () =>
      groups.map((group) =>
        group
          .map((point) => {
            const [lng, lat] = wgs84ToGcj02(point.lngWgs84, point.latWgs84);
            const projected = projectionFrame.project(lng, lat);
            return `${projected.x.toFixed(1)},${projected.y.toFixed(1)}`;
          })
          .join(' '),
      ),
    [groups, projectionFrame],
  );
  const currentPosition = useMemo(() => {
    if (!frame) return null;
    const [lng, lat] = wgs84ToGcj02(frame.lngWgs84, frame.latWgs84);
    return projectionFrame.project(lng, lat);
  }, [frame, projectionFrame]);
  const totalPoints = replay.points.length;
  const totalChains = Math.max(1, replay.chains.length);
  const safePlaybackMs = Math.max(
    0,
    Math.min(playbackMs, replay.playbackDurationMs),
  );

  return (
    <div className="grid gap-3" data-testid="analysis-replay-stage">
      {frame?.inGap && frame.upcomingGap ? (
        <p
          data-testid="analysis-replay-gap-notice"
          role="status"
          className="rounded-lg border border-tactical-amber tac-control-surface px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
        >
          断档（{replayGapReasonLabel(frame.upcomingGap.reason)}）：
          {frame.upcomingGap.missingKeys.length > 0
            ? `缺失分段 ${frame.upcomingGap.missingKeys.join('、')}，时间轴不连续`
            : frame.upcomingGap.reason === 'DEVICE_CHANGE'
              ? '与前一分段来自不同设备，时间轴不连续'
              : '与前一分段不在同一开机周期，时间轴不连续'}
          ；此处停留 1 秒示意，不计入有效时长。
        </p>
      ) : null}
      <div className="relative overflow-hidden rounded-xl border border-tactical-border tac-glass-nested">
        <svg
          viewBox={`0 0 ${projectionFrame.width} ${projectionFrame.height}`}
          role="img"
          aria-label={`完整分段回放轨迹，共 ${totalPoints} 个点`}
          className="block h-auto w-full"
          style={{ maxHeight: 420 }}
        >
          {groupPolylines.map((points, index) =>
            points ? (
              <polyline
                key={`replay-group-${index}`}
                points={points}
                fill="none"
                stroke={index === 0 ? '#a626aa' : '#f59e0b'}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            ) : null,
          )}
          {groups.map((group, index) => {
            if (index === 0) return null;
            const first = group[0];
            if (!first) return null;
            const [lng, lat] = wgs84ToGcj02(first.lngWgs84, first.latWgs84);
            const projected = projectionFrame.project(lng, lat);
            const radius = Math.min(
              6,
              Math.max(2, Math.min(projectionFrame.width, projectionFrame.height) / 30),
            );
            return (
              <circle
                key={`replay-gap-${index}`}
                cx={projected.x}
                cy={projected.y}
                r={radius}
                fill="none"
                stroke="#f59e0b"
                strokeWidth={1.5}
                strokeDasharray="3 2"
                vectorEffect="non-scaling-stroke"
              >
                <title>断档：{replayGapReasonLabel(first.gapReason)}</title>
              </circle>
            );
          })}
          {currentPosition ? (
            <circle
              data-testid="analysis-replay-marker"
              data-in-gap={frame?.inGap ? 'true' : 'false'}
              cx={currentPosition.x}
              cy={currentPosition.y}
              r={Math.min(
                6,
                Math.max(
                  2.5,
                  Math.min(projectionFrame.width, projectionFrame.height) / 28,
                ),
              )}
              fill={frame?.inGap ? '#f59e0b' : '#10B981'}
              stroke="#ffffff"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            >
              <title>当前回放位置</title>
            </circle>
          ) : null}
        </svg>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="secondary"
          data-testid="analysis-replay-toggle"
          disabled={totalPoints < 2 || replay.playbackDurationMs <= 0}
          onClick={onToggle}
        >
          {playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
          {playing ? '暂停回放' : '播放回放'}
        </Button>
        <Button variant="secondary" data-testid="analysis-replay-reset" onClick={onReset}>
          <RotateCcw size={16} aria-hidden="true" />
          重置
        </Button>
        <label htmlFor="analysis-replay-speed" className="text-xs text-tactical-muted">
          倍速
        </label>
        <TacticalSelect
          id="analysis-replay-speed"
          data-testid="analysis-replay-speed"
          aria-label="倍速"
          size="sm"
          className="min-h-10 px-2 text-xs"
          value={String(speed)}
          options={REPLAY_SPEED_OPTIONS.map((option) => ({
            value: String(option),
            label: `${option}×`,
          }))}
          onChange={(next) => onSpeedChange(Number(next) as ReplaySpeed)}
        />
        <label htmlFor="analysis-replay-progress" className="sr-only">
          回放进度（真实时间轴）
        </label>
        <input
          id="analysis-replay-progress"
          data-testid="analysis-replay-progress"
          type="range"
          min={0}
          max={replay.playbackDurationMs}
          step={100}
          value={Math.round(safePlaybackMs)}
          onChange={(event) => onScrub(Number(event.target.value))}
          aria-valuetext={`${formatReplayClock(safePlaybackMs)} / ${formatReplayClock(replay.playbackDurationMs)}`}
          className="min-w-[160px] flex-1 accent-[var(--tactical-accent,#10B981)]"
        />
        <span
          data-testid="analysis-replay-clock"
          className="text-xs tabular-nums text-tactical-muted"
        >
          {frame?.inGap
            ? '断档示意停留'
            : `区间计时 ${formatReplayClock(frame?.chainElapsedMs ?? 0)}`}
          {frame && !frame.inGap
            ? ` · 连续区间 ${frame.chainIndex + 1}/${totalChains}`
            : ''}
          {frame ? ` · 点 ${frame.pointIndex + 1}/${totalPoints}` : ''}
        </span>
      </div>
      <p className="text-xs leading-5 text-tactical-muted">
        按真实时间轴推进（{speed}× 倍速）：连续区间内按分段起始时间与点间真实时间差插值，停顿时长与采样间隔差异会如实体现；跨开机周期、跨设备或缺失分段处停留 1 秒示意，不计入有效时长。
      </p>
    </div>
  );
}

export interface GhostReplayPanelProps {
  previews: TrackPreview[];
  labelOf: (preview: TrackPreview) => string;
  filenameBase?: string;
}

/**
 * W3 Ghost Replay：一次同步回放 2–4 条选中轨迹，支持相对起跑/真实时间对齐与 GPX 1.1 导出。
 * 分段仍通过懒加载接口按需请求，未加载的轨迹不会阻塞已加载轨迹展示。
 */
export function GhostReplayPanel({
  previews,
  labelOf,
  filenameBase,
}: GhostReplayPanelProps) {
  const [responses, setResponses] = useState<Record<string, TrackSegments>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(false);
  const [playbackMs, setPlaybackMs] = useState(0);
  const [speed, setSpeed] = useState<ReplaySpeed>(4);
  const [mode, setMode] = useState<GhostReplayMode>('relative');
  const abortRef = useRef<AbortController | null>(null);

  const candidatePreviews = useMemo(() => previews.slice(0, GHOST_MAX_RUNNERS), [previews]);
  const candidateSignature = useMemo(
    () => candidatePreviews.map(previewKey).join('|'),
    [candidatePreviews],
  );
  const [activeKeys, setActiveKeys] = useState<string[]>(() =>
    candidatePreviews.map(previewKey),
  );
  useEffect(() => {
    setActiveKeys(candidatePreviews.map(previewKey));
  }, [candidateSignature, candidatePreviews]);
  const activePreviews = useMemo(() => {
    const filtered = candidatePreviews.filter((preview) =>
      activeKeys.includes(previewKey(preview)),
    );
    return filtered.length > 0 ? filtered : candidatePreviews.slice(0, 1);
  }, [activeKeys, candidatePreviews]);
  const previewsSignature = useMemo(
    () => activePreviews.map(previewKey).join('|'),
    [activePreviews],
  );

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  useEffect(() => {
    setPlaying(false);
    setPlaybackMs(0);
  }, [previewsSignature, mode]);

  const loadSelected = useCallback(async () => {
    if (activePreviews.length === 0 || loading) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const missing = activePreviews.filter((preview) => !responses[previewKey(preview)]);
      const results = await Promise.all(
        missing.map(async (preview) => {
          const result = await getTrackSegments(
            preview.owner_type,
            preview.owner_id,
            controller.signal,
          );
          return [previewKey(preview), result] as const;
        }),
      );
      if (controller.signal.aborted) return;
      if (results.length > 0) {
        setResponses((current) => {
          const next = { ...current };
          for (const [key, value] of results) next[key] = value;
          return next;
        });
      }
      setPlaybackMs(0);
      setPlaying(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(describeApiError(err));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [activePreviews, loading, responses]);

  const sources = useMemo(
    () =>
      activePreviews
        .map((preview) => {
          const key = previewKey(preview);
          return {
            key,
            label: labelOf(preview),
            ownerType: preview.owner_type,
            ownerId: preview.owner_id,
            segments: responses[key] ?? null,
          };
        })
        .filter((source) => source.segments !== null),
    [activePreviews, labelOf, responses],
  );
  const loadedCount = sources.length;

  const model = useMemo(() => buildGhostReplay(sources, mode), [sources, mode]);
  const frame = useMemo(() => ghostFrameAt(model, playbackMs), [model, playbackMs]);
  const projectionFrame = useMemo(() => {
    const gcjPoints: Array<[number, number]> = [];
    for (const track of model.tracks) {
      for (const point of track.replay.points) {
        gcjPoints.push(wgs84ToGcj02(point.lngWgs84, point.latWgs84));
      }
    }
    return (
      createSchematicFrame(null, gcjPoints) ??
      (createSchematicFrame([0, 0, 1, 1], []) as SchematicFrame)
    );
  }, [model]);

  useEffect(() => {
    if (!playing || model.durationMs <= 0) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const delta = Math.max(0, now - last);
      last = now;
      setPlaybackMs((current) => Math.min(model.durationMs, current + delta * speed));
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [playing, model.durationMs, speed]);

  useEffect(() => {
    if (playing && model.durationMs > 0 && playbackMs >= model.durationMs) setPlaying(false);
  }, [playing, playbackMs, model.durationMs]);

  const togglePlayback = () => {
    if (model.durationMs <= 0) return;
    if (!playing && playbackMs >= model.durationMs) setPlaybackMs(0);
    setPlaying((value) => !value);
  };

  const handleExportGpx = () => {
    const gpxTracks = activePreviews.flatMap((preview) => {
      const key = previewKey(preview);
      const response = responses[key];
      if (!response) return [];
      return [{ name: labelOf(preview), segments: response.segments }];
    });
    if (gpxTracks.length === 0) return;
    const xml = buildGpx(gpxTracks, {
      name: filenameBase ? `${filenameBase} 轨迹导出` : 'Ghost Replay 轨迹导出',
      generatedAtMs: Date.now(),
    });
    const blob = new Blob([xml], { type: 'application/gpx+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${filenameBase ? `${filenameBase}-` : ''}ghost-replay.gpx`;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  if (candidatePreviews.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        当前筛选下暂无可回放的轨迹预览。
      </p>
    );
  }

  return (
    <div className="grid gap-3" data-testid="ghost-replay-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge tone="neutral">Ghost Replay 2–4 人同步回放</Badge>
          <span className="text-xs text-tactical-muted tabular-nums">
            已选 {activePreviews.length} 条 · 已加载 {loadedCount} / {activePreviews.length} 条
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            data-testid="ghost-select-all"
            className="min-h-9 px-3 py-1 text-xs"
            disabled={activePreviews.length === candidatePreviews.length}
            onClick={() => setActiveKeys(candidatePreviews.map(previewKey))}
          >
            全选（前 {GHOST_MAX_RUNNERS} 条）
          </Button>
          <Button
            variant="secondary"
            data-testid="ghost-select-reset"
            className="min-h-9 px-3 py-1 text-xs"
            disabled={activePreviews.length === 1}
            onClick={() => setActiveKeys(candidatePreviews.slice(0, 1).map(previewKey))}
          >
            重置（仅留首条）
          </Button>
          <Button
            variant="secondary"
            data-testid="ghost-load-segments"
            disabled={loading || activePreviews.length === 0}
            onClick={() => void loadSelected()}
          >
            {loading ? '正在加载分段…' : `加载选中轨迹分段（${activePreviews.length} 条）`}
          </Button>
          <Button
            variant="secondary"
            data-testid="ghost-export-gpx"
            disabled={loadedCount === 0}
            onClick={handleExportGpx}
          >
            <Download size={16} aria-hidden="true" />
            导出 GPX
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="回放时间对齐模式">
        <Button
          variant={mode === 'relative' ? 'primary' : 'secondary'}
          aria-pressed={mode === 'relative'}
          data-testid="ghost-mode-relative"
          className="min-h-9 px-3 py-1 text-xs"
          onClick={() => setMode('relative')}
        >
          相对起跑
        </Button>
        <Button
          variant={mode === 'realTime' ? 'primary' : 'secondary'}
          aria-pressed={mode === 'realTime'}
          data-testid="ghost-mode-realtime"
          className="min-h-9 px-3 py-1 text-xs"
          onClick={() => setMode('realTime')}
        >
          真实时间
        </Button>
        <span className="text-xs leading-5 text-tactical-muted">
          相对起跑按各自起点同步；真实时间按设备采集时间戳对齐起跑偏移（缺失时间戳时退化为相对起跑）。
        </span>
      </div>

      {error ? (
        <p role="alert" className="text-sm font-bold text-tactical-danger">
          分段加载失败：{error}
        </p>
      ) : null}

      <ul className="grid gap-1.5 text-xs" data-testid="ghost-preview-list">
        {activePreviews.map((preview, index) => {
          const key = previewKey(preview);
          const loaded = responses[key] != null;
          return (
            <li key={key} className="flex flex-wrap items-center gap-2 text-tactical-muted">
              <span
                aria-hidden="true"
                className="inline-block h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: GHOST_COLORS[index % GHOST_COLORS.length] }}
              />
              <span className="font-bold text-tactical-ink">{labelOf(preview)}</span>
              <span className="tabular-nums">
                轨迹 #{preview.owner_id} · {preview.segment_count} 段 / {preview.point_count} 点
              </span>
              <Badge tone={loaded ? 'success' : 'warning'}>{loaded ? '已加载' : '待加载'}</Badge>
            </li>
          );
        })}
      </ul>

      {loadedCount > 0 ? (
        <div className="grid gap-3" data-testid="ghost-replay-loaded">
          <div className="relative overflow-hidden rounded-xl border border-tactical-border tac-glass-nested">
            <svg
              viewBox={`0 0 ${projectionFrame.width} ${projectionFrame.height}`}
              role="img"
              aria-label={`Ghost Replay 多轨迹同步回放，共 ${loadedCount} 条轨迹`}
              className="block h-auto w-full"
              style={{ maxHeight: 420 }}
            >
              {model.tracks.map((track) =>
                groupReplaySegments(track.replay).map((group, groupIndex) => {
                  const points = group
                    .map((point) => {
                      const [lng, lat] = wgs84ToGcj02(point.lngWgs84, point.latWgs84);
                      const projected = projectionFrame.project(lng, lat);
                      return `${projected.x.toFixed(1)},${projected.y.toFixed(1)}`;
                    })
                    .join(' ');
                  return points ? (
                    <polyline
                      key={`ghost-line-${track.key}-${groupIndex}`}
                      points={points}
                      fill="none"
                      stroke={track.color}
                      strokeOpacity={0.55}
                      strokeWidth={1.8}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null;
                }),
              )}
              {frame.entries.map((entry) => {
                if (!entry.frame) return null;
                const [lng, lat] = wgs84ToGcj02(entry.frame.lngWgs84, entry.frame.latWgs84);
                const projected = projectionFrame.project(lng, lat);
                return (
                  <circle
                    key={`ghost-marker-${entry.key}`}
                    data-testid={`ghost-marker-${entry.key}`}
                    data-in-gap={entry.frame.inGap ? 'true' : 'false'}
                    cx={projected.x}
                    cy={projected.y}
                    r={4}
                    fill={entry.color}
                    stroke="#ffffff"
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  >
                    <title>{entry.label}</title>
                  </circle>
                );
              })}
            </svg>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              data-testid="ghost-play-toggle"
              disabled={model.durationMs <= 0}
              onClick={togglePlayback}
            >
              {playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
              {playing ? '暂停回放' : '播放回放'}
            </Button>
            <Button
              variant="secondary"
              data-testid="ghost-play-reset"
              onClick={() => {
                setPlaying(false);
                setPlaybackMs(0);
              }}
            >
              <RotateCcw size={16} aria-hidden="true" />
              重置
            </Button>
            <label htmlFor="ghost-replay-speed" className="text-xs text-tactical-muted">
              倍速
            </label>
            <TacticalSelect
              id="ghost-replay-speed"
              data-testid="ghost-replay-speed"
              aria-label="回放倍速"
              size="sm"
              className="min-h-10 px-2 text-xs"
              value={String(speed)}
              options={REPLAY_SPEED_OPTIONS.map((option) => ({
                value: String(option),
                label: `${option}×`,
              }))}
              onChange={(next) => setSpeed(Number(next) as ReplaySpeed)}
            />
            <label htmlFor="ghost-replay-progress" className="sr-only">
              多人回放进度
            </label>
            <input
              id="ghost-replay-progress"
              data-testid="ghost-replay-progress"
              type="range"
              min={0}
              max={model.durationMs}
              step={100}
              value={Math.round(playbackMs)}
              onChange={(event) => {
                setPlaying(false);
                setPlaybackMs(Math.max(0, Math.min(model.durationMs, Number(event.target.value))));
              }}
              className="min-w-[160px] flex-1 accent-[var(--tactical-accent,#10B981)]"
            />
            <span data-testid="ghost-replay-clock" className="text-xs tabular-nums text-tactical-muted">
              {formatReplayClock(playbackMs)} / {formatReplayClock(model.durationMs)}
            </span>
          </div>
          <p className="text-xs leading-5 text-tactical-muted">
            当前对齐模式：
            {mode === 'relative' ? '相对起跑（各轨迹从起点同步出发）' : '真实时间（按设备采集时间戳对齐起跑偏移）'}
            ；播放时每条轨迹的当前点以独立颜色标记，断档区间保持上一有效点。
          </p>
        </div>
      ) : (
        <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
          点击“加载选中轨迹分段”后，将按需请求选中轨迹的全部有序分段并开始多人同步回放。
        </p>
      )}
    </div>
  );
}

export interface SegmentReplayPanelProps {
  preview: TrackPreview | null;
}

export function SegmentReplayPanel({ preview }: SegmentReplayPanelProps) {
  const [response, setResponse] = useState<TrackSegments | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(false);
  const [playbackMs, setPlaybackMs] = useState(0);
  const [speed, setSpeed] = useState<ReplaySpeed>(4);
  const requestIdRef = useRef(0);

  useEffect(() => {
    requestIdRef.current += 1;
    setResponse(null);
    setLoading(false);
    setError('');
    setPlaying(false);
    setPlaybackMs(0);
    setSpeed(4);
  }, [preview]);

  const loadSegments = useCallback(async () => {
    if (!preview || loading) return;
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    setLoading(true);
    setError('');
    try {
      const result = await getTrackSegments(preview.owner_type, preview.owner_id);
      if (requestId !== requestIdRef.current) return;
      setResponse(result);
      setPlaybackMs(0);
      setPlaying(false);
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      setError(describeApiError(err));
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [preview, loading]);

  const replay = useMemo(() => buildReplayTrack(response), [response]);
  const frame = useMemo(() => replayFrameAt(replay, playbackMs), [replay, playbackMs]);
  const totalPoints = replay.points.length;
  const playbackDurationMs = replay.playbackDurationMs;

  useEffect(() => {
    if (!playing || playbackDurationMs <= 0) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const delta = Math.max(0, now - last);
      last = now;
      setPlaybackMs((current) => advanceReplayTimeline(replay, current, delta, speed).timelineMs);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [playing, playbackDurationMs, replay, speed]);

  useEffect(() => {
    if (playing && totalPoints > 0 && playbackMs >= playbackDurationMs) setPlaying(false);
  }, [playing, playbackMs, playbackDurationMs, totalPoints]);

  if (!preview) {
    return (
      <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        当前筛选下暂无可回放的轨迹预览。
      </p>
    );
  }

  const togglePlayback = () => {
    if (totalPoints < 2 || playbackDurationMs <= 0) return;
    if (!playing && playbackMs >= playbackDurationMs) setPlaybackMs(0);
    setPlaying((value) => !value);
  };

  const resetPlayback = () => {
    setPlaying(false);
    setPlaybackMs(0);
  };

  const handleScrub = (timelineMs: number) => {
    setPlaying(false);
    const safe = Number.isFinite(timelineMs) ? timelineMs : 0;
    setPlaybackMs(Math.max(0, Math.min(playbackDurationMs, safe)));
  };

  return (
    <div className="grid gap-3" data-testid="analysis-replay-panel" data-preview-key={previewKey(preview)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge tone={preview.owner_type === 'RACE' ? 'neutral' : 'success'}>
            {OWNER_TYPE_LABELS[preview.owner_type]}
          </Badge>
          <span className="font-bold text-tactical-ink">轨迹 #{preview.owner_id}</span>
          <span className="text-xs text-tactical-muted tabular-nums">
            {preview.segment_count} 段 · {preview.point_count} 点 · 预览采样精度 {preview.decimation_step}
          </span>
        </div>
        <Button
          variant="secondary"
          data-testid="analysis-load-segments"
          disabled={loading}
          onClick={() => void loadSegments()}
        >
          {loading ? '正在加载分段…' : response ? '重新加载完整分段' : '加载完整分段回放'}
        </Button>
      </div>
      <p className="text-xs leading-5 text-tactical-muted">
        完整分段不会随分析请求自动下载；点击上方按钮后才按需请求该轨迹的全部有序分段。
      </p>

      {error ? (
        <p role="alert" className="text-sm font-bold text-tactical-danger">
          分段加载失败：{error}
        </p>
      ) : null}

      {response ? (
        <div className="grid gap-3" data-testid="analysis-replay-loaded">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge tone={response.track_status === 'UPLOADED' ? 'success' : 'warning'}>
              {TRACK_STATUS_LABELS[response.track_status ?? 'NONE'] ?? response.track_status}
            </Badge>
            <span className="tabular-nums text-tactical-muted">
              已上传 {replay.uploadedKeys.length} /{' '}
              {replay.expectedCount > 0 ? replay.expectedCount : replay.uploadedKeys.length} 段
            </span>
            <span className="tabular-nums text-tactical-muted">完整点数 {totalPoints}</span>
            <span className="tabular-nums text-tactical-muted">
              总距离 {formatTrackDistance(replay.totalDistanceM)}
            </span>
            <span
              data-testid="analysis-effective-duration"
              className="tabular-nums text-tactical-muted"
            >
              有效时长 {formatReplayClock(replay.durationMs)}
            </span>
            {replay.gapDetails.length > 0 ? (
              <span
                data-testid="analysis-gap-count"
                className="tabular-nums font-bold text-tactical-amber"
              >
                含 {replay.gapDetails.length} 处断档（示意停留不计入有效时长）
              </span>
            ) : null}
          </div>

          {replay.leadingMissingKeys.length > 0 ? (
            <p
              data-testid="analysis-leading-missing-segments"
              className="rounded-lg border border-tactical-amber tac-control-surface px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
            >
              起始缺失预期分段：{replay.leadingMissingKeys.join('、')}
            </p>
          ) : null}

          {replay.missingKeys.length > 0 ? (
            <p
              data-testid="analysis-missing-segments"
              className="rounded-lg border border-tactical-amber tac-control-surface px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
            >
              缺失预期分段：{replay.missingKeys.join('、')}
            </p>
          ) : null}

          {replay.gapDetails.length > 0 ? (
            <p
              data-testid="analysis-gap-summary"
              className="rounded-lg border border-tactical-border tac-glass-nested px-3 py-2 text-xs leading-5 text-tactical-muted"
            >
              断档明细：
              {replay.gapDetails
                .map((gap, index) => {
                  const missingText =
                    gap.missingKeys.length > 0 ? `（缺段 ${gap.missingKeys.join('、')}）` : '';
                  return `${index + 1}. ${replayGapReasonLabel(gap.reason)}${missingText}`;
                })
                .join('；')}
            </p>
          ) : null}

          {totalPoints > 0 ? (
            <ReplayStage
              replay={replay}
              frame={frame}
              playing={playing}
              speed={speed}
              playbackMs={playbackMs}
              onToggle={togglePlayback}
              onReset={resetPlayback}
              onSpeedChange={setSpeed}
              onScrub={handleScrub}
            />
          ) : (
            <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
              该轨迹尚未上传有效分段点。
            </p>
          )}

          {(response.segments ?? []).length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-tactical-border text-tactical-muted">
                    <th scope="col" className="py-2 pr-4">
                      段序
                    </th>
                    <th scope="col" className="py-2 pr-4">
                      分段标识
                    </th>
                    <th scope="col" className="py-2 pr-4">
                      点数 / 清洗后
                    </th>
                    <th scope="col" className="py-2 pr-4">
                      距离
                    </th>
                    <th scope="col" className="py-2 pr-4">
                      断档
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {(response.segments ?? []).map((segment) => (
                    <tr
                      key={segment.id}
                      className="border-b border-tactical-divider last:border-b-0"
                    >
                      <td className="py-2 pr-4 tabular-nums">{segment.segment_seq}</td>
                      <td className="py-2 pr-4 break-all">{segment.segment_key}</td>
                      <td className="py-2 pr-4 tabular-nums">
                        {segment.point_count} / {segment.cleaned_point_count}
                      </td>
                      <td className="py-2 pr-4 tabular-nums">
                        {formatTrackDistance(segment.total_distance_m)}
                      </td>
                      <td className="py-2 pr-4">
                        {segment.break_before
                          ? `断档（${
                              segment.break_reason
                                ? replayGapReasonLabel(segment.break_reason)
                                : '跨段'
                            }）`
                          : '连续'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
