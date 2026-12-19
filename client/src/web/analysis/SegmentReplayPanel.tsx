import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RotateCcw } from 'lucide-react';
import { Badge, Button } from '../../shared/ui';
import { describeApiError, getTrackSegments } from '../pages/adminApi';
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
          className="rounded-lg border border-tactical-amber bg-tactical-surface-2 px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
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
      <div className="relative overflow-hidden rounded-xl border border-tactical-border bg-tactical-surface-2">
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
        <select
          id="analysis-replay-speed"
          data-testid="analysis-replay-speed"
          value={speed}
          onChange={(event) => onSpeedChange(Number(event.target.value) as ReplaySpeed)}
          className="min-h-10 rounded-lg border border-tactical-border bg-tactical-surface-2 px-2 text-xs text-tactical-ink"
        >
          {REPLAY_SPEED_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {option}×
            </option>
          ))}
        </select>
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
            {preview.segment_count} 段 · {preview.point_count} 点 · 预览抽稀步长 {preview.decimation_step}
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
              className="rounded-lg border border-tactical-amber bg-tactical-surface-2 px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
            >
              起始缺失预期分段：{replay.leadingMissingKeys.join('、')}
            </p>
          ) : null}

          {replay.missingKeys.length > 0 ? (
            <p
              data-testid="analysis-missing-segments"
              className="rounded-lg border border-tactical-amber bg-tactical-surface-2 px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
            >
              缺失预期分段：{replay.missingKeys.join('、')}
            </p>
          ) : null}

          {replay.gapDetails.length > 0 ? (
            <p
              data-testid="analysis-gap-summary"
              className="rounded-lg border border-tactical-border bg-tactical-surface-2 px-3 py-2 text-xs leading-5 text-tactical-muted"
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
