import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RotateCcw } from 'lucide-react';
import { Badge, Button } from '../../shared/ui';
import { describeApiError, getTrackSegments } from '../pages/adminApi';
import {
  OWNER_TYPE_LABELS,
  buildReplayTrack,
  createSchematicFrame,
  formatReplayClock,
  groupReplaySegments,
  previewKey,
  wgs84ToGcj02,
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

export interface SegmentReplayPanelProps {
  preview: TrackPreview | null;
}

export function SegmentReplayPanel({ preview }: SegmentReplayPanelProps) {
  const [response, setResponse] = useState<TrackSegments | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(false);
  const [cursor, setCursor] = useState(0);
  const requestIdRef = useRef(0);

  useEffect(() => {
    requestIdRef.current += 1;
    setResponse(null);
    setLoading(false);
    setError('');
    setPlaying(false);
    setCursor(0);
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
      setCursor(0);
      setPlaying(false);
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      setError(describeApiError(err));
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [preview, loading]);

  const replay = useMemo(() => buildReplayTrack(response), [response]);
  const groups = useMemo(() => groupReplaySegments(replay), [replay]);
  const frame = useMemo<SchematicFrame>(() => {
    const gcjPoints: Array<[number, number]> = replay.points.map((point) =>
      wgs84ToGcj02(point.lngWgs84, point.latWgs84),
    );
    return (
      createSchematicFrame(null, gcjPoints) ??
      (createSchematicFrame([0, 0, 1, 1], []) as SchematicFrame)
    );
  }, [replay.points]);
  const groupPolylines = useMemo(
    () =>
      groups.map((group) =>
        group
          .map((point) => {
            const [lng, lat] = wgs84ToGcj02(point.lngWgs84, point.latWgs84);
            const projected = frame.project(lng, lat);
            return `${projected.x.toFixed(1)},${projected.y.toFixed(1)}`;
          })
          .join(' '),
      ),
    [frame, groups],
  );
  const totalPoints = replay.points.length;
  const step = Math.max(1, Math.ceil(totalPoints / 500));

  useEffect(() => {
    if (!playing || totalPoints < 2) return;
    const timer = window.setInterval(() => {
      setCursor((current) => Math.min(totalPoints - 1, current + step));
    }, 50);
    return () => window.clearInterval(timer);
  }, [playing, step, totalPoints]);

  useEffect(() => {
    if (playing && totalPoints > 0 && cursor >= totalPoints - 1) setPlaying(false);
  }, [cursor, playing, totalPoints]);

  if (!preview) {
    return (
      <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
        当前筛选下暂无可回放的轨迹预览。
      </p>
    );
  }

  const currentIndex = totalPoints > 0 ? Math.min(cursor, totalPoints - 1) : 0;
  const currentPoint = totalPoints > 0 ? replay.points[currentIndex] : null;
  const currentPosition = currentPoint
    ? (() => {
        const [lng, lat] = wgs84ToGcj02(currentPoint.lngWgs84, currentPoint.latWgs84);
        return frame.project(lng, lat);
      })()
    : null;

  const togglePlayback = () => {
    if (totalPoints < 2) return;
    if (!playing && cursor >= totalPoints - 1) setCursor(0);
    setPlaying((value) => !value);
  };

  const resetPlayback = () => {
    setPlaying(false);
    setCursor(0);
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
            <Badge
              tone={response.track_status === 'UPLOADED' ? 'success' : 'warning'}
            >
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
            <span className="tabular-nums text-tactical-muted">
              有效时长 {formatReplayClock(replay.durationMs)}
            </span>
          </div>

          {replay.missingKeys.length > 0 ? (
            <p
              data-testid="analysis-missing-segments"
              className="rounded-lg border border-tactical-amber bg-tactical-surface-2 px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
            >
              缺失预期分段：{replay.missingKeys.join('、')}
            </p>
          ) : null}

          {totalPoints > 0 ? (
            <>
              <div className="relative overflow-hidden rounded-xl border border-tactical-border bg-tactical-surface-2">
                <svg
                  viewBox={`0 0 ${frame.width} ${frame.height}`}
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
                    const projected = frame.project(lng, lat);
                    const radius = Math.min(6, Math.max(2, Math.min(frame.width, frame.height) / 30));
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
                        <title>断档：{first.gapBefore ? '跨开机周期或设备' : '分段边界'}</title>
                      </circle>
                    );
                  })}
                  {currentPosition ? (
                    <>
                      <circle
                        data-testid="analysis-replay-marker"
                        cx={currentPosition.x}
                        cy={currentPosition.y}
                        r={Math.min(6, Math.max(2.5, Math.min(frame.width, frame.height) / 28))}
                        fill="#10B981"
                        stroke="#ffffff"
                        strokeWidth={1}
                        vectorEffect="non-scaling-stroke"
                      />
                      <title>当前回放位置</title>
                    </>
                  ) : null}
                </svg>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="secondary"
                  data-testid="analysis-replay-toggle"
                  disabled={totalPoints < 2}
                  onClick={togglePlayback}
                >
                  {playing ? (
                    <Pause size={16} aria-hidden="true" />
                  ) : (
                    <Play size={16} aria-hidden="true" />
                  )}
                  {playing ? '暂停回放' : '播放回放'}
                </Button>
                <Button
                  variant="secondary"
                  data-testid="analysis-replay-reset"
                  onClick={resetPlayback}
                >
                  <RotateCcw size={16} aria-hidden="true" />
                  重置
                </Button>
                <label htmlFor="analysis-replay-progress" className="sr-only">
                  回放进度
                </label>
                <input
                  id="analysis-replay-progress"
                  data-testid="analysis-replay-progress"
                  type="range"
                  min={0}
                  max={Math.max(0, totalPoints - 1)}
                  value={currentIndex}
                  onChange={(event) => {
                    setPlaying(false);
                    setCursor(Number(event.target.value));
                  }}
                  className="min-w-[160px] flex-1 accent-[var(--tactical-accent,#10B981)]"
                />
                <span className="text-xs tabular-nums text-tactical-muted">
                  第 {currentIndex + 1} / {totalPoints} 点
                  {currentPoint ? ` · ${formatReplayClock(currentPoint.elapsedMs)}` : ''}
                </span>
              </div>
            </>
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
                          ? `断档${segment.break_reason ? `（${segment.break_reason}）` : ''}`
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
