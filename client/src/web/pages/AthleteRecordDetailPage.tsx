import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Download,
  Image as ImageIcon,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
} from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { MetricTile, MotionGrid, MotionGridItem, SpotlightCard } from '../ui';
import {
  WEB_ROUTES,
  athleteHistoryPath,
  eventCoachAnalysisPath,
  eventDetailPath,
} from '../paths';
import { AdminLayout } from './AdminLayout';
import {
  fetchAdminAthleteRecordPoster,
  fetchEventBaseImage,
  getAdminEvent,
  getEventAnalysis,
  getAdminAthleteRecordDetail,
  getTrackSegments,
  type AthleteRecordCheckpoint,
  type AthleteRecordComparison,
  type AthleteRecordControl,
  type AthleteRecordDetail,
  type AthleteRecordReview,
  type AthleteRunSummary,
  type TrackOwnerType,
  type TrackSegments,
} from './adminApi';
import { useAdminFailure } from './useAdminFailure';
import { EntryModeBadge, formatDurationMs, formatPace } from './HistoryPage';
import {
  ATHLETE_KIND_META,
  TRACK_STATUS_META,
  classifyAthleteRecord,
  computePaceSecPerKm,
  effectiveDurationMs,
  recordTimestamp,
  type BadgeTone,
} from './athleteHistoryView';
import { formatMeters, formatTimestamp } from './view';
import {
  REPLAY_SPEED_OPTIONS,
  advanceReplayTimeline,
  buildReplayTrack,
  createSchematicFrame,
  createImageProjector,
  formatReplayClock,
  groupReplaySegments,
  replayFrameAt,
  wgs84ToGcj02,
  type ReplayFrame,
  type ReplayPoint,
  type ReplaySpeed,
  type ReplayTrack,
  type SchematicFrame,
} from '../analysis';
import { haversineM } from '../../shared/geo/haversine';

import { OnlineReplayMap } from '../amap/OnlineReplayMap';

export type RecordKind = 'RACE' | 'TRAINING';

export function normalizeRecordKind(value?: string | null): RecordKind | null {
  const upper = value?.trim().toUpperCase();
  return upper === 'RACE' || upper === 'TRAINING' ? upper : null;
}

function parsePositiveInt(value?: string): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 总绕行系数 = 实跑轨迹距离 / 赛事路线距离。 */
export function computeDetourRatio(
  actualDistanceM?: number | null,
  routeDistanceM?: number | null,
): number | null {
  if (
    typeof actualDistanceM !== 'number' ||
    !Number.isFinite(actualDistanceM) ||
    actualDistanceM <= 0 ||
    typeof routeDistanceM !== 'number' ||
    !Number.isFinite(routeDistanceM) ||
    routeDistanceM <= 0
  ) {
    return null;
  }
  return actualDistanceM / routeDistanceM;
}

/** 带符号差值（当前用时 − 对比基准用时，毫秒）。 */
export function formatDurationDeltaMs(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  if (Math.abs(ms) < 50) return '持平';
  return ms > 0 ? `+${formatDurationMs(ms)}` : `-${formatDurationMs(-ms)}`;
}

export const CLOCK_REVIEW_STATE_LABELS: Record<string, string> = {
  NONE: '未触发核时',
  PENDING: '待核时',
  APPROVED: '已核准',
  REJECTED: '核时驳回',
};

export const APPEAL_STATE_LABELS: Record<string, string> = {
  NONE: '无申诉',
  CONFIRMED: '已确认',
  APPEALED: '申诉中',
  ACCEPTED: '申诉成立',
  REJECTED: '申诉驳回',
  AUTO_LOCKED: '自动锁定',
};

const FAILURE_REASON_LABELS: Record<string, string> = {
  MISSING: '缺件',
  NOT_PASSED: '未通过',
  OUT_OF_ORDER: '顺序错误',
};

const VERIFY_METHOD_META: Record<string, { label: string; tone: BadgeTone }> = {
  GPS_PASS: { label: 'GPS', tone: 'success' },
  OCR_PASS: { label: 'OCR', tone: 'neutral' },
  PASSED: { label: '已通过', tone: 'success' },
  MISSED: { label: '未通过', tone: 'danger' },
};

export function verifyMethodMeta(control: AthleteRecordControl): {
  label: string;
  tone: BadgeTone;
} {
  if (!control.passed) return VERIFY_METHOD_META.MISSED;
  const method = control.verify_method ?? (control.gps_pass ? 'GPS_PASS' : control.ocr_pass ? 'OCR_PASS' : 'PASSED');
  return VERIFY_METHOD_META[method] ?? { label: '已通过', tone: 'success' };
}

export interface PersonalStopPoint {
  lngGcj02: number;
  latGcj02: number;
  durationMs: number;
  pointCount: number;
}

/** 从完整回放轨迹中识别停顿点：同一连续区间内停留半径内持续达到阈值的点簇。 */
export function computeStopPoints(
  replay: ReplayTrack,
  minDurationMs = 5_000,
  radiusM = 4,
): PersonalStopPoint[] {
  const stops: PersonalStopPoint[] = [];
  let run: ReplayPoint[] = [];
  let anchor: ReplayPoint | null = null;

  const flush = () => {
    if (run.length >= 2 && anchor) {
      const durationMs = run[run.length - 1].chainElapsedMs - run[0].chainElapsedMs;
      if (durationMs >= minDurationMs) {
        const meanLng = run.reduce((sum, point) => sum + point.lngWgs84, 0) / run.length;
        const meanLat = run.reduce((sum, point) => sum + point.latWgs84, 0) / run.length;
        const [lngGcj02, latGcj02] = wgs84ToGcj02(meanLng, meanLat);
        stops.push({ lngGcj02, latGcj02, durationMs, pointCount: run.length });
      }
    }
    run = [];
    anchor = null;
  };

  for (const point of replay.points) {
    if (!anchor || anchor.chainIndex !== point.chainIndex) {
      flush();
      anchor = point;
      run = [point];
      continue;
    }
    const distanceM = haversineM(
      [anchor.lngWgs84, anchor.latWgs84],
      [point.lngWgs84, point.latWgs84],
    );
    if (distanceM <= radiusM) {
      run.push(point);
    } else {
      flush();
      anchor = point;
      run = [point];
    }
  }
  flush();
  return stops.sort((a, b) => b.durationMs - a.durationMs).slice(0, 40);
}

function buildPersonalTrackFrame(
  replay: ReplayTrack,
  checkpoints: AthleteRecordCheckpoint[],
): SchematicFrame | null {
  const extra: Array<[number, number]> = [];
  const points = replay.points;
  const sampleStep = Math.max(1, Math.ceil(points.length / 600));
  for (let index = 0; index < points.length; index += sampleStep) {
    const point = points[index];
    extra.push(wgs84ToGcj02(point.lngWgs84, point.latWgs84));
  }
  const last = points[points.length - 1];
  if (last) extra.push(wgs84ToGcj02(last.lngWgs84, last.latWgs84));
  for (const checkpoint of checkpoints) {
    if (
      typeof checkpoint.lng_gcj02 === 'number' &&
      Number.isFinite(checkpoint.lng_gcj02) &&
      typeof checkpoint.lat_gcj02 === 'number' &&
      Number.isFinite(checkpoint.lat_gcj02)
    ) {
      extra.push([checkpoint.lng_gcj02, checkpoint.lat_gcj02]);
    }
  }
  return createSchematicFrame(null, extra);
}

export const PACE_COLOR_FAST = '#10b981';
export const PACE_COLOR_MID = '#f59e0b';
export const PACE_COLOR_SLOW = '#ef4444';
export const PACE_COLOR_FALLBACK = '#a626aa';
export const STOP_SPEED_MPS = 0.4;

export interface TrackPaceSample {
  /** 瞬时平滑速度（m/s）；首点、跨链断档或零时间差时为 null。 */
  speedMps: number | null;
  /** 累计实跑距离（米）；跨链不累加断档跳跃。 */
  cumulativeDistanceM: number;
}

export interface TrackPaceProfile {
  samples: TrackPaceSample[];
  /** 是否具备有效配速色阶（至少存在正时间差且有效速度样本）。 */
  hasValidPace: boolean;
  /** 快/中/慢参考速度阈值（m/s）。 */
  fastThresholdMps: number | null;
  midThresholdMps: number | null;
  slowRefMps: number | null;
}

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const clamped = Math.max(0, Math.min(1, q));
  const index = (sorted.length - 1) * clamped;
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  if (lo === hi) return sorted[lo];
  const weight = index - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

/**
 * 基于已加载的有序回放轨迹计算每个点的累计距离与平滑瞬时速度（m/s）。
 * - 跨链（chainIndex 变化）或 gapBefore 处不连线、不计入异常速度与距离。
 * - 时间差 <= 0 时置为 null，避免 NaN / Infinity。
 * - 对同链内的有效速度做轻量滑动窗口平滑（默认 5 点，限制在 3–5 范围）。
 */
export function computeTrackPaceProfile(
  replay: ReplayTrack,
  smoothWindow = 5,
): TrackPaceProfile {
  const points = replay.points;
  const n = points.length;
  if (n === 0) {
    return {
      samples: [],
      hasValidPace: false,
      fastThresholdMps: null,
      midThresholdMps: null,
      slowRefMps: null,
    };
  }

  const windowSize = Math.max(3, Math.min(5, Math.round(smoothWindow)));
  const half = Math.floor(windowSize / 2);
  const rawSpeeds: Array<number | null> = Array.from({ length: n }, () => null);
  const cumDistances: number[] = Array.from({ length: n }, () => 0);

  let cumulative = 0;
  for (let i = 1; i < n; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    const sameChain = curr.chainIndex === prev.chainIndex && !curr.gapBefore;
    if (sameChain) {
      const distM = haversineM(
        [prev.lngWgs84, prev.latWgs84],
        [curr.lngWgs84, curr.latWgs84],
      );
      if (Number.isFinite(distM) && distM >= 0) {
        cumulative += distM;
      }
      const dtMs = curr.chainElapsedMs - prev.chainElapsedMs;
      if (Number.isFinite(dtMs) && dtMs > 0 && Number.isFinite(distM) && distM >= 0) {
        const speed = distM / (dtMs / 1000);
        rawSpeeds[i] = Number.isFinite(speed) ? speed : null;
      }
    }
    cumDistances[i] = cumulative;
  }

  const samples: TrackPaceSample[] = Array.from({ length: n }, () => ({
    speedMps: null,
    cumulativeDistanceM: 0,
  }));
  const validMovingSpeeds: number[] = [];
  let hasAnyValidSpeed = false;

  for (let i = 0; i < n; i += 1) {
    const raw = rawSpeeds[i];
    if (raw === null) {
      samples[i] = { speedMps: null, cumulativeDistanceM: cumDistances[i] };
      continue;
    }
    const chain = points[i].chainIndex;
    let sum = 0;
    let count = 0;
    const start = Math.max(0, i - half);
    const end = Math.min(n - 1, i + half);
    for (let j = start; j <= end; j += 1) {
      if (points[j].chainIndex !== chain) continue;
      const v = rawSpeeds[j];
      if (v !== null && Number.isFinite(v)) {
        sum += v;
        count += 1;
      }
    }
    const smoothed = count > 0 ? sum / count : null;
    if (smoothed !== null && Number.isFinite(smoothed)) {
      hasAnyValidSpeed = true;
      if (smoothed >= STOP_SPEED_MPS) {
        validMovingSpeeds.push(smoothed);
      }
    }
    samples[i] = { speedMps: smoothed, cumulativeDistanceM: cumDistances[i] };
  }

  if (!hasAnyValidSpeed || n < 2) {
    return {
      samples,
      hasValidPace: false,
      fastThresholdMps: null,
      midThresholdMps: null,
      slowRefMps: null,
    };
  }

  const sorted = validMovingSpeeds.sort((a, b) => a - b);
  return {
    samples,
    hasValidPace: true,
    fastThresholdMps: quantile(sorted, 0.75),
    midThresholdMps: quantile(sorted, 0.4),
    slowRefMps: quantile(sorted, 0.15),
  };
}

/** 将平滑速度（m/s）映射为配速色阶：快(翠绿) → 中(琥珀黄) → 慢/停顿(珊瑚红)。 */
export function speedToPaceColor(
  speedMps: number | null | undefined,
  profile: TrackPaceProfile,
): string {
  if (!profile.hasValidPace || speedMps == null || !Number.isFinite(speedMps)) {
    return PACE_COLOR_FALLBACK;
  }
  if (speedMps < STOP_SPEED_MPS) {
    return PACE_COLOR_SLOW;
  }
  if (profile.fastThresholdMps !== null && speedMps >= profile.fastThresholdMps) {
    return PACE_COLOR_FAST;
  }
  if (profile.midThresholdMps !== null && speedMps >= profile.midThresholdMps) {
    return PACE_COLOR_MID;
  }
  return PACE_COLOR_SLOW;
}

/** 格式化瞬时配速为 `m:ss /km`；停顿显示 `停顿`；无效值显示 `—`。 */
export function formatInstantPace(speedMps: number | null | undefined): string {
  if (speedMps == null || !Number.isFinite(speedMps) || speedMps < 0) {
    return '—';
  }
  if (speedMps < STOP_SPEED_MPS) {
    return '停顿';
  }
  const secPerKm = 1000 / speedMps;
  if (!Number.isFinite(secPerKm) || secPerKm <= 0) {
    return '—';
  }
  const rounded = Math.round(secPerKm);
  const minutes = Math.floor(rounded / 60);
  const seconds = rounded % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')} /km`;
}

export interface PersonalTrackCanvasProps {
  replay: ReplayTrack;
  frame: ReplayFrame | null;
  checkpoints: AthleteRecordCheckpoint[];
  stops: PersonalStopPoint[];
  paceProfile?: TrackPaceProfile;
  projection?: SchematicFrame;
  image?: { url: string; opacity: number; degraded: boolean };
  online?: boolean;
  onImageError?: () => void;
}

export function PersonalTrackCanvas({
  replay,
  frame,
  checkpoints,
  stops,
  paceProfile, projection, image, online, onImageError,
}: PersonalTrackCanvasProps) {
  const effectiveProfile = useMemo(
    () => paceProfile ?? computeTrackPaceProfile(replay),
    [paceProfile, replay],
  );
  const geometry = useMemo(() => {
    const schematic =
      projection ?? buildPersonalTrackFrame(replay, checkpoints) ??
      (createSchematicFrame([0, 0, 1, 1], []) as SchematicFrame);
    const groups = image?.degraded ? [] : groupReplaySegments(replay);
    const drawStep = Math.max(1, Math.ceil(replay.points.length / 4_000));
    const projectWgs = (lngWgs84: number, latWgs84: number) => {
      const [lng, lat] = wgs84ToGcj02(lngWgs84, latWgs84);
      return schematic.project(lng, lat);
    };
    const polylines = groups
      .map((group) => {
        const coordinates: string[] = [];
        for (let index = 0; index < group.length; index += drawStep) {
          const projected = projectWgs(group[index].lngWgs84, group[index].latWgs84);
          coordinates.push(`${projected.x.toFixed(1)},${projected.y.toFixed(1)}`);
        }
        const last = group[group.length - 1];
        if (last && (group.length - 1) % drawStep !== 0) {
          const projected = projectWgs(last.lngWgs84, last.latWgs84);
          coordinates.push(`${projected.x.toFixed(1)},${projected.y.toFixed(1)}`);
        }
        return coordinates.join(' ');
      })
      .filter(Boolean);
    const coloredSegments: Array<{ points: string; color: string; groupIndex: number }> = [];
    if (effectiveProfile.hasValidPace) {
      const pointIndexMap = new Map<ReplayPoint, number>();
      for (let i = 0; i < replay.points.length; i += 1) {
        pointIndexMap.set(replay.points[i], i);
      }
      groups.forEach((group, groupIndex) => {
        if (group.length < 2) return;
        const sampledPoints: ReplayPoint[] = [];
        for (let i = 0; i < group.length; i += drawStep) {
          sampledPoints.push(group[i]);
        }
        const last = group[group.length - 1];
        if (last && sampledPoints[sampledPoints.length - 1] !== last) {
          sampledPoints.push(last);
        }
        let currentColor = '';
        let currentCoords: string[] = [];
        const flushRun = () => {
          if (currentCoords.length >= 2) {
            coloredSegments.push({
              points: currentCoords.join(' '),
              color: currentColor || PACE_COLOR_FALLBACK,
              groupIndex,
            });
          }
        };
        for (let i = 1; i < sampledPoints.length; i += 1) {
          const prev = sampledPoints[i - 1];
          const curr = sampledPoints[i];
          const globalIdx = pointIndexMap.get(curr);
          const color =
            globalIdx !== undefined
              ? speedToPaceColor(effectiveProfile.samples[globalIdx]?.speedMps, effectiveProfile)
              : PACE_COLOR_FALLBACK;
          const p0 = projectWgs(prev.lngWgs84, prev.latWgs84);
          const p1 = projectWgs(curr.lngWgs84, curr.latWgs84);
          const c0 = `${p0.x.toFixed(1)},${p0.y.toFixed(1)}`;
          const c1 = `${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
          if (
            color === currentColor &&
            currentCoords.length > 0 &&
            currentCoords[currentCoords.length - 1] === c0
          ) {
            currentCoords.push(c1);
          } else {
            flushRun();
            currentColor = color;
            currentCoords = [c0, c1];
          }
        }
        flushRun();
      });
    }
    const projectedCheckpoints = checkpoints
      .map((checkpoint) => {
        if (image && checkpoint.image_x != null && checkpoint.image_y != null) {
          return { checkpoint, point: { x: checkpoint.image_x * schematic.width, y: checkpoint.image_y * schematic.height } };
        }
        if (image?.degraded) return null;
        if (
          typeof checkpoint.lng_gcj02 !== 'number' ||
          !Number.isFinite(checkpoint.lng_gcj02) ||
          typeof checkpoint.lat_gcj02 !== 'number' ||
          !Number.isFinite(checkpoint.lat_gcj02)
        ) {
          return null;
        }
        return {
          checkpoint,
          point: schematic.project(checkpoint.lng_gcj02, checkpoint.lat_gcj02),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const projectedStops = (image?.degraded ? [] : stops)
      .map((stop) => ({ stop, point: schematic.project(stop.lngGcj02, stop.latGcj02) }))
      .filter(
        ({ point }) => Number.isFinite(point.x) && Number.isFinite(point.y),
      );
    return {
      schematic,
      polylines,
      coloredSegments,
      projectedCheckpoints,
      projectedStops,
    };
  }, [replay, checkpoints, stops, projection, image?.degraded, image?.url, effectiveProfile]);

  const {
    schematic,
    polylines,
    coloredSegments,
    projectedCheckpoints,
    projectedStops,
  } = geometry;
  const markerPoint = frame && !image?.degraded
    ? schematic.project(...wgs84ToGcj02(frame.lngWgs84, frame.latWgs84)) : null;
  const trackLines = useMemo(
    () => effectiveProfile.hasValidPace && coloredSegments.length > 0
      ? coloredSegments.map((seg, index) => (
          <polyline
            key={`personal-track-pace-${seg.groupIndex}-${index}`}
            data-track-group={seg.groupIndex}
            data-pace-color={seg.color}
            points={seg.points}
            fill="none"
            stroke={seg.color}
            strokeWidth={2.4}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        ))
      : polylines.map((points, index) => (
          <polyline
            key={`personal-track-group-${index}`}
            data-track-group={index}
            points={points}
            fill="none"
            stroke={PACE_COLOR_FALLBACK}
            strokeWidth={2.2}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        )),
    [effectiveProfile.hasValidPace, coloredSegments, polylines],
  );
  const stopRadius = Math.min(5, Math.max(2, Math.min(schematic.width, schematic.height) / 28));
  const markerRadius = Math.min(4.5, Math.max(2, Math.min(schematic.width, schematic.height) / 32));

  return (
    <div className="grid gap-3" data-testid="personal-track-canvas" data-no-canvas-drag>
      <div className={online ? "relative overflow-hidden" : "relative overflow-hidden rounded-xl border border-tactical-border bg-tactical-surface-2"}>
        <svg
          viewBox={`0 0 ${schematic.width} ${schematic.height}`}
          role="img"
          aria-label={`个人轨迹回放，共 ${replay.points.length} 个轨迹点`}
          className="block h-auto w-full"
          style={{ maxHeight: 480, height: online ? 360 : undefined }}
        >
          {image && <image href={image.url} width={schematic.width} height={schematic.height} opacity={image.opacity} onError={onImageError} />}
          <rect
            x={0}
            y={0}
            width={schematic.width}
            height={schematic.height}
            fill="transparent"
          />
          {trackLines}
          {projectedCheckpoints.map(({ checkpoint, point }) => {
            const key = `checkpoint-${checkpoint.kind}-${checkpoint.seq}`;
            const title =
              checkpoint.kind === 'START'
                ? `起点${checkpoint.code ? ` · 编号 ${checkpoint.code}` : ''}`
                : checkpoint.kind === 'FINISH'
                  ? `终点${checkpoint.code ? ` · 编号 ${checkpoint.code}` : ''}`
                  : `第 ${checkpoint.seq} 点${checkpoint.code ? ` · 编号 ${checkpoint.code}` : ''}`;
            if (checkpoint.kind === 'FINISH') {
              return (
                <g
                  key={key}
                  data-checkpoint-kind="FINISH"
                  data-checkpoint-seq={checkpoint.seq}
                >
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r={4}
                    fill="none"
                    stroke="#ef4444"
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                  />
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r={2.2}
                    fill="none"
                    stroke="#ef4444"
                    strokeWidth={1.2}
                    vectorEffect="non-scaling-stroke"
                  />
                  <title>{title}</title>
                </g>
              );
            }
            return (
              <g
                key={key}
                data-checkpoint-kind={checkpoint.kind}
                data-checkpoint-seq={checkpoint.seq}
              >
                <circle
                  cx={point.x}
                  cy={point.y}
                  r={checkpoint.kind === 'START' ? 3.2 : 3}
                  fill={checkpoint.kind === 'START' ? '#10B981' : 'none'}
                  stroke={checkpoint.kind === 'START' ? '#ffffff' : '#a626aa'}
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                />
                <title>{title}</title>
              </g>
            );
          })}
          {projectedStops.map(({ stop, point }, index) => (
            <g key={`stop-${index}`} data-stop-point={index}>
              <circle
                cx={point.x}
                cy={point.y}
                r={stopRadius}
                fill="rgba(239, 68, 68, 0.28)"
                stroke="#ef4444"
                strokeWidth={1.4}
                vectorEffect="non-scaling-stroke"
              />
              <title>{`停顿点：停留 ${(stop.durationMs / 1000).toFixed(1)} 秒`}</title>
            </g>
          ))}
          {markerPoint ? (
            <circle
              data-testid="personal-track-replay-marker"
              data-in-gap={frame?.inGap ? 'true' : 'false'}
              cx={markerPoint.x}
              cy={markerPoint.y}
              r={markerRadius}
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
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-tactical-muted"
        aria-label="个人轨迹图例"
      >
        {effectiveProfile.hasValidPace ? (
          <span
            className="inline-flex items-center gap-1.5"
            data-testid="personal-track-pace-legend"
          >
            <span
              className="h-1.5 w-14 rounded-full"
              style={{
                background: `linear-gradient(90deg, ${PACE_COLOR_FAST}, ${PACE_COLOR_MID}, ${PACE_COLOR_SLOW})`,
              }}
            />
            <span className="tabular-nums">
              快 ≥{formatInstantPace(effectiveProfile.fastThresholdMps)} · 中{' '}
              {formatInstantPace(effectiveProfile.midThresholdMps)} · 慢 &lt;
              {formatInstantPace(effectiveProfile.midThresholdMps)}
            </span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-4" style={{ background: PACE_COLOR_FALLBACK }} />
            个人轨迹
          </span>
        )}
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full border" style={{ borderColor: '#a626aa' }} />
          检查点
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full border border-tactical-danger bg-tactical-surface-2" />
          停顿点
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-tactical-green" />
          当前位置
        </span>
      </div>
    </div>
  );
}

export interface MiniPaceChartProps {
  replay: ReplayTrack;
  paceProfile: TrackPaceProfile;
  playbackMs: number;
  onScrub: (timelineMs: number) => void;
}

export function MiniPaceChart({
  replay,
  paceProfile,
  playbackMs,
  onScrub,
}: MiniPaceChartProps) {
  const duration = replay.playbackDurationMs;
  const chart = useMemo(() => {
    const width = 320;
    const height = 40;
    const points = replay.points;
    if (!paceProfile.hasValidPace || points.length < 2 || duration <= 0) {
      return { width, height, bars: [] as Array<{ x: number; w: number; h: number; color: string; timelineMs: number }>, maxSpeed: 1 };
    }
    const maxBars = 120;
    const step = Math.max(1, Math.ceil(points.length / maxBars));
    let maxSpeed = 0;
    for (const s of paceProfile.samples) {
      if (s.speedMps !== null && Number.isFinite(s.speedMps) && s.speedMps > maxSpeed) {
        maxSpeed = s.speedMps;
      }
    }
    if (maxSpeed <= 0) maxSpeed = 1;
    const bars: Array<{ x: number; w: number; h: number; color: string; timelineMs: number }> = [];
    const barW = Math.max(1.5, width / Math.ceil(points.length / step));
    for (let i = 0; i < points.length; i += step) {
      const point = points[i];
      const sample = paceProfile.samples[i];
      const speed = sample?.speedMps;
      const ratio = speed !== null && Number.isFinite(speed) ? Math.max(0.08, Math.min(1, speed / maxSpeed)) : 0;
      const h = speed !== null && Number.isFinite(speed) ? ratio * (height - 4) : 2;
      const x = (point.timelineMs / duration) * width;
      bars.push({
        x: Math.max(0, Math.min(width - barW, x)),
        w: barW,
        h,
        color: speedToPaceColor(speed, paceProfile),
        timelineMs: point.timelineMs,
      });
    }
    return { width, height, bars, maxSpeed };
  }, [replay, paceProfile, duration]);

  if (!paceProfile.hasValidPace || chart.bars.length === 0) {
    return null;
  }

  const safeMs = Math.max(0, Math.min(playbackMs, duration));
  const cursorX = (safeMs / duration) * chart.width;

  return (
    <div className="grid gap-1" data-testid="mini-pace-chart">
      <div className="flex items-center justify-between text-[11px] text-tactical-muted">
        <span>配速变化</span>
        <span>点击柱条跳转时刻</span>
      </div>
      <svg
        viewBox={`0 0 ${chart.width} ${chart.height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="迷你配速变化条，点击可跳转回放时刻"
        className="block h-10 w-full cursor-pointer rounded-md border border-tactical-divider bg-tactical-surface-2"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          onScrub(ratio * duration);
        }}
      >
        {chart.bars.map((bar, index) => (
          <rect
            key={`pace-bar-${index}`}
            x={bar.x}
            y={chart.height - bar.h}
            width={Math.max(1, bar.w - 0.5)}
            height={bar.h}
            fill={bar.color}
            opacity={bar.timelineMs <= safeMs ? 0.95 : 0.4}
          />
        ))}
        <line
          data-testid="mini-pace-cursor"
          x1={cursorX}
          y1={0}
          x2={cursorX}
          y2={chart.height}
          stroke="#ffffff"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
}

export interface RecordReplayControlsProps {
  replay: ReplayTrack;
  frame: ReplayFrame | null;
  playing: boolean;
  speed: ReplaySpeed;
  playbackMs: number;
  paceProfile?: TrackPaceProfile;
  onToggle: () => void;
  onReset: () => void;
  onSpeedChange: (speed: ReplaySpeed) => void;
  onScrub: (timelineMs: number) => void;
}

export function RecordReplayControls({
  replay,
  frame,
  playing,
  speed,
  playbackMs,
  paceProfile,
  onToggle,
  onReset,
  onSpeedChange,
  onScrub,
}: RecordReplayControlsProps) {
  const effectiveProfile = useMemo(
    () => paceProfile ?? computeTrackPaceProfile(replay),
    [paceProfile, replay],
  );
  const totalPoints = replay.points.length;
  const safePlaybackMs = Math.max(0, Math.min(playbackMs, replay.playbackDurationMs));
  const currentSample =
    frame && frame.pointIndex >= 0 && frame.pointIndex < effectiveProfile.samples.length
      ? effectiveProfile.samples[frame.pointIndex]
      : null;
  const instantPaceText = frame?.inGap ? '—' : formatInstantPace(currentSample?.speedMps);
  const totalDistM = Number.isFinite(replay.totalDistanceM) ? replay.totalDistanceM : 0;
  const cumDistM =
    currentSample && Number.isFinite(currentSample.cumulativeDistanceM)
      ? currentSample.cumulativeDistanceM
      : 0;
  const distanceReadout =
    totalDistM > 0
      ? `${(cumDistM / 1000).toFixed(2)} / ${(totalDistM / 1000).toFixed(2)} km`
      : '—';
  return (
    <div className="grid gap-3" data-testid="personal-track-replay-controls">
      <MiniPaceChart
        replay={replay}
        paceProfile={effectiveProfile}
        playbackMs={safePlaybackMs}
        onScrub={onScrub}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="secondary"
          data-testid="record-replay-toggle"
          disabled={totalPoints < 2 || replay.playbackDurationMs <= 0}
          onClick={onToggle}
        >
          {playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
          {playing ? '暂停' : '播放'}
        </Button>
        <Button variant="secondary" data-testid="record-replay-reset" onClick={onReset}>
          <RotateCcw size={16} aria-hidden="true" />
          重置
        </Button>
        <label htmlFor="record-replay-speed" className="text-xs text-tactical-muted">
          倍速
        </label>
        <select
          id="record-replay-speed"
          data-testid="record-replay-speed"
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
        <label htmlFor="record-replay-progress" className="sr-only">
          回放进度
        </label>
        <input
          id="record-replay-progress"
          data-testid="record-replay-progress"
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
          data-testid="record-replay-clock"
          className="text-xs tabular-nums text-tactical-muted"
        >
          {frame?.inGap ? '断档示意' : `计时 ${formatReplayClock(frame?.chainElapsedMs ?? 0)}`}
          {frame ? ` · 点 ${frame.pointIndex + 1}/${totalPoints}` : ''}
        </span>
        <span
          data-testid="record-replay-pace"
          className="text-xs font-bold tabular-nums text-tactical-ink"
        >
          配速 {instantPaceText}
        </span>
        <span
          data-testid="record-replay-distance"
          className="text-xs tabular-nums text-tactical-muted"
        >
          {distanceReadout}
        </span>
      </div>
      <p className="text-xs leading-5 text-tactical-muted">
        按真实时间轴推进（{speed}× 倍速）；跨开机周期、跨设备或缺失分段处按断档示意停留，不计入有效时长。
      </p>
    </div>
  );
}

export interface RecordComparisonCardProps {
  kind: TrackOwnerType;
  summary: AthleteRunSummary;
  comparison: AthleteRecordComparison;
}

function ComparisonStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-tactical-divider bg-tactical-surface-2 p-3">
      <dt className="text-xs text-tactical-muted">{label}</dt>
      <dd className="mt-1 text-lg font-bold tabular-nums text-tactical-ink">{value}</dd>
    </div>
  );
}

export function RecordComparisonCard({ kind, summary, comparison }: RecordComparisonCardProps) {
  const personalDuration = effectiveDurationMs(summary);

  if (kind === 'TRAINING') {
    const raceDuration = comparison.latest_valid_race_duration_ms ?? null;
    const delta =
      comparison.delta_ms ??
      (personalDuration !== null && raceDuration !== null
        ? personalDuration - raceDuration
        : null);
    if (raceDuration === null && comparison.delta_ms == null) {
      return (
        <div className="grid gap-3" data-testid="record-comparison-training">
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <ComparisonStat label="本次训练用时" value={formatDurationMs(personalDuration)} />
          </dl>
          <p
            data-testid="record-comparison-training-empty"
            className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted"
          >
            暂无正式赛对比
          </p>
        </div>
      );
    }
    return (
      <div className="grid gap-3" data-testid="record-comparison-training">
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <ComparisonStat label="本次训练用时" value={formatDurationMs(personalDuration)} />
          <ComparisonStat label="本人正式赛成绩" value={formatDurationMs(raceDuration)} />
          <ComparisonStat label="差值（训练 − 正式赛）" value={formatDurationDeltaMs(delta)} />
        </dl>
        <p className="text-xs leading-5 text-tactical-muted">
          取该队员在本赛事最近一次可见有效的正式赛成绩；正差值表示训练用时更长。
        </p>
      </div>
    );
  }

  const championDuration = comparison.champion_duration_ms ?? null;
  const delta =
    personalDuration !== null && championDuration !== null
      ? personalDuration - championDuration
      : null;
  return (
    <div className="grid gap-3" data-testid="record-comparison-race">
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <ComparisonStat label="个人用时" value={formatDurationMs(personalDuration)} />
        <ComparisonStat label="冠军用时" value={formatDurationMs(championDuration)} />
        <ComparisonStat label="与冠军差值" value={formatDurationDeltaMs(delta)} />
        <ComparisonStat
          label="同组均值"
          value={formatDurationMs(comparison.group_average_duration_ms)}
        />
        <ComparisonStat
          label="全场均值"
          value={formatDurationMs(comparison.average_duration_ms)}
        />
        <ComparisonStat
          label="有效完赛人数"
          value={
            typeof comparison.valid_finisher_count === 'number'
              ? String(comparison.valid_finisher_count)
              : '—'
          }
        />
      </dl>
      <p className="text-xs leading-5 text-tactical-muted">
        均值与冠军用时仅统计该赛事可见有效成绩；正差值表示个人用时慢于冠军。
      </p>
    </div>
  );
}

export function RecordControlsTable({ controls }: { controls: AthleteRecordControl[] }) {
  if (controls.length === 0) {
    return (
      <p
        data-testid="record-controls-empty"
        className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted"
      >
        该记录暂无逐点打卡明细。
      </p>
    );
  }
  const rows = [...controls].sort((a, b) => a.seq - b.seq);
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm" data-testid="record-controls-table">
        <thead>
          <tr className="border-b border-tactical-border text-tactical-muted">
            <th scope="col" className="py-2 pr-4">
              序号
            </th>
            <th scope="col" className="py-2 pr-4">
              点位编号
            </th>
            <th scope="col" className="py-2 pr-4">
              打卡时间
            </th>
            <th scope="col" className="py-2 pr-4">
              路段用时
            </th>
            <th scope="col" className="py-2 pr-4">
              GPS 距离（m）
            </th>
            <th scope="col" className="py-2 pr-4">
              校验方式
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((control) => {
            const verify = verifyMethodMeta(control);
            const punchTime =
              typeof control.captured_at_device === 'number' && control.captured_at_device > 0
                ? formatTimestamp(control.captured_at_device)
                : typeof control.captured_elapsed_ms === 'number'
                  ? formatReplayClock(control.captured_elapsed_ms)
                  : '—';
            const failureReason = control.failure_reason
              ? FAILURE_REASON_LABELS[control.failure_reason] ?? control.failure_reason
              : !control.passed && control.status && control.status !== 'MISSED'
                ? FAILURE_REASON_LABELS[control.status] ?? control.status
                : null;
            return (
              <tr
                key={control.seq}
                data-control-seq={control.seq}
                className="border-b border-tactical-divider last:border-b-0"
              >
                <td className="py-3 pr-4 tabular-nums">{control.seq}</td>
                <td className="py-3 pr-4 tabular-nums">{control.code ?? '—'}</td>
                <td className="py-3 pr-4 tabular-nums">{punchTime}</td>
                <td className="py-3 pr-4 tabular-nums">
                  {formatDurationMs(control.leg_duration_ms)}
                </td>
                <td className="py-3 pr-4 tabular-nums">
                  {typeof control.distance_m === 'number' && Number.isFinite(control.distance_m)
                    ? Math.round(control.distance_m)
                    : '—'}
                </td>
                <td className="py-3 pr-4">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={verify.tone} className="whitespace-nowrap">
                      {verify.label}
                    </Badge>
                    {!control.passed && failureReason ? (
                      <span className="text-xs text-tactical-muted">{failureReason}</span>
                    ) : null}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export interface RecordReviewSectionProps {
  kind: TrackOwnerType;
  review: AthleteRecordReview | null;
  posterUrl: string | null;
  posterBusy: boolean;
  posterError: string;
  onPreviewPoster: () => void;
  onDownloadPoster: () => void;
}

export function RecordReviewSection({
  kind,
  review,
  posterUrl,
  posterBusy,
  posterError,
  onPreviewPoster,
  onDownloadPoster,
}: RecordReviewSectionProps) {
  if (kind === 'TRAINING' || review === null) {
    return (
      <p
        data-testid="record-review-empty"
        className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted"
      >
        训练记录无核时或申诉备注；单人战报仅支持正式赛有效成绩。
      </p>
    );
  }

  const clockStateLabel =
    CLOCK_REVIEW_STATE_LABELS[review.clock_review_state] ?? review.clock_review_state;
  const appealStateLabel = APPEAL_STATE_LABELS[review.appeal_state] ?? review.appeal_state;
  const hasNotes = Boolean(
    review.clock_review_note?.trim() ||
      review.appeal_reason?.trim() ||
      review.resolve_note?.trim(),
  );

  return (
    <div className="grid gap-4" data-testid="record-review-section">
      <div className="flex flex-wrap items-center gap-2">
        {review.clock_anomaly ? (
          <Badge tone="warning" className="whitespace-nowrap">
            时钟异常
          </Badge>
        ) : null}
        <Badge
          tone={
            review.clock_review_state === 'APPROVED'
              ? 'success'
              : review.clock_review_state === 'REJECTED' || review.clock_review_state === 'PENDING'
                ? 'warning'
                : 'neutral'
          }
          className="whitespace-nowrap"
        >
          核时：{clockStateLabel}
        </Badge>
        <Badge
          tone={
            review.appeal_state === 'NONE' || review.appeal_state === 'CONFIRMED'
              ? 'neutral'
              : review.appeal_state === 'ACCEPTED'
                ? 'success'
                : 'warning'
          }
          className="whitespace-nowrap"
        >
          申诉：{appealStateLabel}
        </Badge>
      </div>

      {hasNotes ? (
        <dl className="grid gap-2 rounded-xl border border-tactical-divider bg-tactical-surface-2 p-3 text-sm">
          {review.clock_review_note?.trim() ? (
            <div className="grid gap-1">
              <dt className="text-xs font-bold text-tactical-muted">核时备注</dt>
              <dd className="leading-6 text-tactical-ink">{review.clock_review_note}</dd>
            </div>
          ) : null}
          {review.appeal_reason?.trim() ? (
            <div className="grid gap-1">
              <dt className="text-xs font-bold text-tactical-muted">申诉原因</dt>
              <dd className="leading-6 text-tactical-ink">{review.appeal_reason}</dd>
            </div>
          ) : null}
          {review.resolve_note?.trim() ? (
            <div className="grid gap-1">
              <dt className="text-xs font-bold text-tactical-muted">处理说明</dt>
              <dd className="leading-6 text-tactical-ink">{review.resolve_note}</dd>
            </div>
          ) : null}
        </dl>
      ) : (
        <p className="text-sm leading-6 text-tactical-muted">该记录无核时异常或申诉备注。</p>
      )}

      <div className="grid gap-3 rounded-xl border border-tactical-divider bg-tactical-surface-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-bold text-tactical-ink">单人战报 PNG</h3>
            <p className="mt-1 text-xs leading-5 text-tactical-muted">
              战报由服务端按需即时渲染，不写入媒体目录；预览与下载均携带管理端鉴权即时获取。
            </p>
          </div>
          {review.poster_available ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                data-testid="record-poster-preview"
                disabled={posterBusy}
                onClick={onPreviewPoster}
              >
                <ImageIcon size={16} aria-hidden="true" />
                {posterBusy ? '正在生成…' : posterUrl ? '重新预览战报' : '预览战报 PNG'}
              </Button>
              <Button
                variant="secondary"
                data-testid="record-poster-download"
                disabled={posterBusy}
                onClick={onDownloadPoster}
              >
                <Download size={16} aria-hidden="true" />
                下载战报 PNG
              </Button>
            </div>
          ) : null}
        </div>
        {review.poster_available ? (
          <>
            {posterError ? (
              <p role="alert" className="text-sm font-bold text-tactical-danger">
                战报生成失败：{posterError}
              </p>
            ) : null}
            {posterUrl ? (
              <img
                data-testid="record-poster-image"
                src={posterUrl}
                alt="单人战报 PNG 预览"
                className="mx-auto max-h-[560px] w-auto max-w-full rounded-lg border border-tactical-border bg-tactical-surface-2"
              />
            ) : (
              <p className="text-xs leading-5 text-tactical-muted">
                点击「预览战报 PNG」即时生成并展示单人战报，或直接下载 PNG 文件。
              </p>
            )}
          </>
        ) : (
          <p
            data-testid="record-poster-unavailable"
            className="text-sm leading-6 text-tactical-muted"
          >
            当前记录暂不可生成单人战报（仅有效且未核时隐藏的正式赛支持）。
          </p>
        )}
      </div>
    </div>
  );
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function recordEventTargetPath(detail: AthleteRecordDetail): string {
  if (detail.summary.kind === 'RACE') {
    const status = classifyAthleteRecord(detail.summary);
    if (detail.event.status === 'ENDED' && !status.provisional) {
      return WEB_ROUTES.HISTORY_DETAIL.replace(':eventId', String(detail.event.id));
    }
  }
  return eventDetailPath(detail.event.id);
}

export interface TrackSegmentsRequestHandlers {
  onStart: () => void;
  onSuccess: (segments: TrackSegments) => void;
  onError: (error: unknown) => void;
  onSettled: () => void;
}

/** 发起一次个人轨迹分段请求；仅当该请求仍是最新请求时才回调状态更新，避免旧响应覆盖新记录。 */
export async function requestTrackSegments(
  requestIdRef: { current: number },
  kind: RecordKind,
  recordId: number,
  handlers: TrackSegmentsRequestHandlers,
): Promise<void> {
  const requestId = requestIdRef.current + 1;
  requestIdRef.current = requestId;
  handlers.onStart();
  try {
    const response = await getTrackSegments(kind, recordId);
    if (requestId !== requestIdRef.current) return;
    handlers.onSuccess(response);
  } catch (err) {
    if (requestId !== requestIdRef.current) return;
    handlers.onError(err);
  } finally {
    if (requestId === requestIdRef.current) handlers.onSettled();
  }
}

/** 详情与当前路由参数一致、存在轨迹且同记录尚未自动请求过时，才自动加载个人轨迹分段。 */
export function shouldAutoLoadRecordTrack(
  detail: Pick<AthleteRecordDetail, 'summary' | 'athlete'> | null,
  athleteId: number | null,
  kind: RecordKind | null,
  recordId: number | null,
  autoLoadedKey: string | null,
): boolean {
  if (!detail || athleteId === null || kind === null || recordId === null) return false;
  if (detail.summary.track_status === 'NONE') return false;
  if (
    detail.athlete.id !== athleteId ||
    detail.summary.kind !== kind ||
    detail.summary.id !== recordId
  ) {
    return false;
  }
  return autoLoadedKey !== `${athleteId}:${kind}:${recordId}`;
}

const EMPTY_CHECKPOINTS: AthleteRecordCheckpoint[] = [];

type MapEvent = Pick<AthleteRecordDetail['event'], 'id' | 'map_mode'>;
interface ImageMap {
  projection: SchematicFrame;
  url: string;
  degraded: boolean;
}

type MapControls = { real: boolean; opacity: number; notice: string };
type MapAction = { type: 'toggle' | 'failed' } | { type: 'opacity'; value: number };

export function changeReplayMap(state: MapControls, action: MapAction): MapControls {
  switch (action.type) {
    case 'toggle': return { ...state, real: !state.real, notice: '' };
    case 'failed': return { ...state, real: false, notice: '真实底图加载失败，已切换到纯轨迹画布。' };
    case 'opacity': return { ...state, opacity: action.value };
  }
}

export function RecordReplayMap({ event, scope, ...track }: PersonalTrackCanvasProps & {
  event?: MapEvent; scope?: RecordKind;
}) {
  const [{ real, opacity, notice }, dispatch] = useReducer(changeReplayMap, {
    real: true, opacity: 0.65, notice: '',
  });
  const [image, setImage] = useState<ImageMap | null>(null);
  const fail = useCallback(() => dispatch({ type: 'failed' }), []);
  const id = event?.id;
  const mode = event?.map_mode;
  useEffect(() => {
    if (!real || mode !== 'IMAGE' || !id) return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      const [detail, blob, analysis] = await Promise.all([
        getAdminEvent(id, controller.signal),
        fetchEventBaseImage(id),
        getEventAnalysis(id, scope, controller.signal).catch(() => null),
      ]);
      if (controller.signal.aborted) return;
      const meta = detail.image_meta;
      if (!meta || meta.width_px <= 0 || meta.height_px <= 0) throw new Error('missing image dimensions');
      const projector = createImageProjector({ imageMeta: meta, checkpoints: detail.checkpoints, registration: analysis?.registration });
      url = URL.createObjectURL(blob);
      setImage({ url, degraded: !projector, projection: {
        width: meta.width_px, height: meta.height_px,
        project: projector?.toPixelGcj ?? (() => ({ x: NaN, y: NaN })),
      } });
    })().catch(() => { if (!controller.signal.aborted) fail(); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [real, mode, id, scope, fail]);

  const bounds = useMemo((): [[number, number], [number, number]] => {
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    const include = (lng: number, lat: number) => {
      west = Math.min(west, lng); east = Math.max(east, lng);
      south = Math.min(south, lat); north = Math.max(north, lat);
    };
    for (const point of track.replay.points) include(...wgs84ToGcj02(point.lngWgs84, point.latWgs84));
    for (const cp of track.checkpoints) if (cp.lng_gcj02 != null && cp.lat_gcj02 != null) include(cp.lng_gcj02, cp.lat_gcj02);
    return [[west, south], [east, north]];
  }, [track.replay, track.checkpoints]);

  if (!event) return <PersonalTrackCanvas {...track} />;
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <button className="rounded-lg border border-tactical-border px-3 py-2 font-bold" type="button" aria-label="真实底图 / 纯轨迹画布" aria-pressed={real} onClick={() => { setImage(null); dispatch({ type: 'toggle' }); }}>
        {real ? '真实底图 ✓ / 纯轨迹画布' : '真实底图 / 纯轨迹画布 ✓'}
      </button>
      <label>底图透明度 <input type="range" min="0" max="1" step="0.05" value={opacity} disabled={!real}
        onChange={e => dispatch({ type: 'opacity', value: Number(e.target.value) })} /></label>
    </div>
    {notice && <p role="status">{notice}</p>}
    {real && mode === 'ONLINE'
      ? <div data-no-canvas-drag>
          <OnlineReplayMap bounds={bounds} opacity={opacity} onFailure={fail} renderOverlay={projection =>
            <PersonalTrackCanvas {...track} projection={projection ?? undefined} online={!!projection} />} />
        </div>
      : <PersonalTrackCanvas {...track} projection={real && image ? image.projection : undefined}
          image={real && image ? { ...image, opacity } : undefined} onImageError={fail} />}
    {real && image?.degraded && <p role="status">当前仅展示底图与点位，不叠加轨迹</p>}
  </div>;
}

export interface RecordTrackSectionProps {
  event?: MapEvent;
  scope?: RecordKind;
  trackStatus: AthleteRecordDetail['summary']['track_status'];
  trackLoaded: boolean;
  trackLoading: boolean;
  trackError: string;
  replay: ReplayTrack;
  frame: ReplayFrame | null;
  checkpoints: AthleteRecordCheckpoint[];
  stops: PersonalStopPoint[];
  paceProfile: TrackPaceProfile;
  playing: boolean;
  speed: ReplaySpeed;
  playbackMs: number;
  onLoadTrack: () => void;
  onTogglePlayback: () => void;
  onResetPlayback: () => void;
  onSpeedChange: (speed: ReplaySpeed) => void;
  onScrubPlayback: (timelineMs: number) => void;
}

export function RecordTrackSection({
  event, scope,
  trackStatus,
  trackLoaded,
  trackLoading,
  trackError,
  replay,
  frame,
  checkpoints,
  stops,
  paceProfile,
  playing,
  speed,
  playbackMs,
  onLoadTrack,
  onTogglePlayback,
  onResetPlayback,
  onSpeedChange,
  onScrubPlayback,
}: RecordTrackSectionProps) {
  return (
    <Card className="grid gap-4" aria-labelledby="record-track-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="record-track-title" className="text-lg font-bold">
            个人专属轨迹与时间轴回放
          </h2>
          <p className="mt-1 text-sm leading-6 text-tactical-muted">
            仅高亮当前选手的轨迹，叠加检查点与停顿点；打开复盘页自动加载完整轨迹分段，支持播放/暂停与倍速切换。
          </p>
        </div>
        {trackStatus !== 'NONE' && trackLoaded ? (
          <Button
            variant="secondary"
            data-testid="record-track-reload"
            className="min-h-10 px-3 py-1.5 text-sm"
            disabled={trackLoading}
            onClick={onLoadTrack}
          >
            {trackLoading ? '正在加载个人轨迹…' : '重新加载个人轨迹'}
          </Button>
        ) : null}
      </div>

      {trackError ? (
        <p
          role="alert"
          data-testid="record-track-error"
          className="text-sm font-bold text-tactical-danger"
        >
          轨迹加载失败：{trackError}
        </p>
      ) : null}

      {trackStatus === 'NONE' && !trackLoaded ? (
        <p
          data-testid="record-track-empty"
          className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted"
        >
          该记录暂无个人轨迹（尚未上传或已删除）。
        </p>
      ) : !trackLoaded ? (
        trackLoading ? (
          <p
            data-testid="record-track-loading"
            aria-busy="true"
            className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted"
          >
            正在加载个人轨迹分段…
          </p>
        ) : (
          <div className="grid gap-3">
            {trackError ? null : (
              <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                打开复盘页后将自动加载该选手的完整有序分段，用于画布与时间轴回放。
              </p>
            )}
            <div>
              <Button
                variant="secondary"
                data-testid="record-load-track"
                disabled={trackLoading}
                onClick={onLoadTrack}
              >
                {trackError ? '重试加载个人轨迹' : '加载个人轨迹'}
              </Button>
            </div>
          </div>
        )
      ) : replay.points.length === 0 ? (
        <p
          data-testid="record-track-empty"
          className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted"
        >
          该记录尚未上传有效轨迹分段。
        </p>
      ) : (
        <div className="grid gap-3">
          <RecordReplayMap key={event?.id} event={event} scope={scope}
            replay={replay}
            frame={frame}
            checkpoints={checkpoints}
            stops={stops}
            paceProfile={paceProfile}
          />
          <RecordReplayControls
            replay={replay}
            frame={frame}
            playing={playing}
            speed={speed}
            playbackMs={playbackMs}
            paceProfile={paceProfile}
            onToggle={onTogglePlayback}
            onReset={onResetPlayback}
            onSpeedChange={onSpeedChange}
            onScrub={onScrubPlayback}
          />
          <p className="text-xs leading-5 text-tactical-muted tabular-nums">
            已加载 {replay.segmentCount} 段 / {replay.points.length} 点 / 实跑总距离{' '}
            {formatMeters(replay.totalDistanceM)}
          </p>
        </div>
      )}
    </Card>
  );
}

export function AthleteRecordDetailPage() {
  const params = useParams();
  const reportFailure = useAdminFailure();

  const athleteId = parsePositiveInt(params.athleteId);
  const kind = normalizeRecordKind(params.kind);
  const recordId = parsePositiveInt(params.recordId);
  const paramsValid = athleteId !== null && kind !== null && recordId !== null;
  const invalidMessage =
    athleteId === null
      ? '队员 ID 无效。'
      : kind === null
        ? '记录类型无效，仅支持 RACE 或 TRAINING。'
        : recordId === null
          ? '记录 ID 无效。'
          : '';

  const [detail, setDetail] = useState<AthleteRecordDetail | null>(null);
  const [error, setError] = useState('');

  const [trackSegments, setTrackSegments] = useState<TrackSegments | null>(null);
  const [trackLoading, setTrackLoading] = useState(false);
  const [trackError, setTrackError] = useState('');
  const [playing, setPlaying] = useState(false);
  const [playbackMs, setPlaybackMs] = useState(0);
  const [speed, setSpeed] = useState<ReplaySpeed>(4);
  const requestIdRef = useRef(0);
  const autoLoadKeyRef = useRef<string | null>(null);

  const [posterBlob, setPosterBlob] = useState<Blob | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [posterBusy, setPosterBusy] = useState(false);
  const [posterError, setPosterError] = useState('');

  useEffect(() => {
    requestIdRef.current += 1;
    autoLoadKeyRef.current = null;
    setTrackSegments(null);
    setTrackLoading(false);
    setTrackError('');
    setPlaying(false);
    setPlaybackMs(0);
    setSpeed(4);
    setPosterBlob(null);
    setPosterError('');
    setPosterBusy(false);

    if (!paramsValid || athleteId === null || kind === null || recordId === null) {
      setDetail(null);
      setError(invalidMessage);
      return;
    }
    const controller = new AbortController();
    setDetail(null);
    setError('');
    getAdminAthleteRecordDetail(athleteId, kind, recordId, controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setDetail(response);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setDetail(null);
        setError(reportFailure(err));
      });
    return () => controller.abort();
  }, [athleteId, kind, recordId, paramsValid, invalidMessage, reportFailure]);

  useEffect(() => {
    if (!posterBlob) {
      setPosterUrl(null);
      return;
    }
    const url = URL.createObjectURL(posterBlob);
    setPosterUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [posterBlob]);

  const loadTrackSegments = useCallback(async () => {
    if (athleteId === null || kind === null || recordId === null || trackLoading) return;
    await requestTrackSegments(requestIdRef, kind, recordId, {
      onStart: () => {
        setTrackLoading(true);
        setTrackError('');
      },
      onSuccess: (response) => {
        setTrackSegments(response);
        setPlaybackMs(0);
        setPlaying(false);
      },
      onError: (err) => {
        setTrackError(reportFailure(err));
      },
      onSettled: () => {
        setTrackLoading(false);
      },
    });
  }, [athleteId, kind, recordId, trackLoading, reportFailure]);

  useEffect(() => {
    if (athleteId === null || kind === null || recordId === null) return;
    if (!shouldAutoLoadRecordTrack(detail, athleteId, kind, recordId, autoLoadKeyRef.current)) {
      return;
    }
    autoLoadKeyRef.current = `${athleteId}:${kind}:${recordId}`;
    void loadTrackSegments();
  }, [detail, athleteId, kind, recordId, loadTrackSegments]);

  const replay = useMemo(() => buildReplayTrack(trackSegments), [trackSegments]);
  const trackLoaded = trackSegments !== null;
  const replayFrame = useMemo(() => replayFrameAt(replay, playbackMs), [replay, playbackMs]);
  const stops = useMemo(() => computeStopPoints(replay), [replay]);
  const paceProfile = useMemo(() => computeTrackPaceProfile(replay), [replay]);

  useEffect(() => {
    if (!playing || replay.playbackDurationMs <= 0) return;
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
  }, [playing, replay, speed]);

  useEffect(() => {
    if (playing && replay.points.length > 0 && playbackMs >= replay.playbackDurationMs) {
      setPlaying(false);
    }
  }, [playing, playbackMs, replay]);

  const togglePlayback = useCallback(() => {
    if (replay.points.length < 2 || replay.playbackDurationMs <= 0) return;
    if (!playing && playbackMs >= replay.playbackDurationMs) setPlaybackMs(0);
    setPlaying((value) => !value);
  }, [playing, playbackMs, replay]);

  const resetPlayback = useCallback(() => {
    setPlaying(false);
    setPlaybackMs(0);
  }, []);

  const scrubPlayback = useCallback(
    (timelineMs: number) => {
      setPlaying(false);
      const safe = Number.isFinite(timelineMs) ? timelineMs : 0;
      setPlaybackMs(Math.max(0, Math.min(replay.playbackDurationMs, safe)));
    },
    [replay.playbackDurationMs],
  );

  const handlePreviewPoster = useCallback(async () => {
    if (!detail || posterBusy) return;
    setPosterBusy(true);
    setPosterError('');
    try {
      const blob = await fetchAdminAthleteRecordPoster(detail.athlete.id, detail.summary.id);
      setPosterBlob(blob);
    } catch (err) {
      setPosterError(reportFailure(err));
    } finally {
      setPosterBusy(false);
    }
  }, [detail, posterBusy, reportFailure]);

  const handleDownloadPoster = useCallback(async () => {
    if (!detail || posterBusy) return;
    setPosterBusy(true);
    setPosterError('');
    try {
      const blob =
        posterBlob ?? (await fetchAdminAthleteRecordPoster(detail.athlete.id, detail.summary.id));
      triggerBlobDownload(blob, `athlete-${detail.athlete.id}-record-${detail.summary.id}-poster.png`);
    } catch (err) {
      setPosterError(reportFailure(err));
    } finally {
      setPosterBusy(false);
    }
  }, [detail, posterBlob, posterBusy, reportFailure]);

  const controls = useMemo(() => detail?.controls ?? [], [detail]);
  const status = detail ? classifyAthleteRecord(detail.summary) : null;
  const durationMs = detail ? effectiveDurationMs(detail.summary) : null;
  const routeDistanceM = detail?.event.total_distance_m ?? null;
  const actualDistanceM = trackLoaded ? replay.totalDistanceM : null;
  const detourRatio = computeDetourRatio(actualDistanceM, routeDistanceM);
  const pace = computePaceSecPerKm(durationMs, routeDistanceM);
  const trackMeta = TRACK_STATUS_META[detail?.summary.track_status ?? 'NONE'];
  const passedControls = controls.filter((control) => control.passed).length;
  const expectedControlCount = useMemo(() => {
    const checkpointControls = (detail?.event.checkpoints ?? []).filter(
      (checkpoint) => checkpoint.kind === 'CONTROL',
    ).length;
    return checkpointControls > 0 ? checkpointControls : controls.length;
  }, [detail, controls]);

  const rankHint = detail
    ? detail.summary.kind === 'TRAINING'
      ? '训练记录无排名'
      : detail.summary.rank != null
        ? `第 ${detail.summary.rank} 名`
        : '暂无有效名次'
    : '—';

  return (
    <AdminLayout
      title={detail ? `${detail.athlete.name} · 单场复盘` : '队员单场复盘'}
      description="查看该队员单场正式赛或训练的专属轨迹回放、横向对比、逐点打卡拆解、核时申诉备注与单人战报。"
      backgroundVariant="xray"
    >
      <MotionGrid className="grid gap-4">
        {error ? (
          <MotionGridItem>
            <p
              role="alert"
              data-testid="record-detail-error"
              className="flex items-start gap-2 rounded-xl border border-tactical-danger bg-tactical-surface-2 p-3 text-sm font-bold text-tactical-danger"
            >
              <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              {error}
            </p>
          </MotionGridItem>
        ) : null}

        {!detail && !error ? (
          <MotionGridItem>
            <Card aria-busy="true">
              <p className="text-sm leading-6 text-tactical-muted">正在加载队员单场复盘...</p>
            </Card>
          </MotionGridItem>
        ) : null}

        {!detail && error ? (
          <MotionGridItem>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={WEB_ROUTES.ATHLETES}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-tactical-border px-3 py-1.5 text-sm font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              >
                <ArrowLeft size={16} aria-hidden="true" />
                返回队员列表
              </Link>
            </div>
          </MotionGridItem>
        ) : null}

        {detail && status ? (
          <>
            <MotionGridItem>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  to={athleteHistoryPath(detail.athlete.id)}
                  data-testid="record-back-to-history"
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-tactical-border px-3 py-1.5 text-sm font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                >
                  <ArrowLeft size={16} aria-hidden="true" />
                  {detail.athlete.name} · 战绩趋势
                </Link>
                <Link
                  to={recordEventTargetPath(detail)}
                  data-testid="record-open-event"
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-tactical-border px-3 py-1.5 text-sm font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                >
                  查看整场赛事 / 榜单
                </Link>
                <Link
                  to={`${eventCoachAnalysisPath(detail.event.id)}?scope=${detail.summary.kind}`}
                  data-testid="record-open-analysis"
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-tactical-border px-3 py-1.5 text-sm font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                >
                  在教练分析台对比
                </Link>
              </div>
            </MotionGridItem>

            <MotionGridItem>
              <SpotlightCard interactive={false} className="grid gap-3 p-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="grid gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-xl font-bold text-tactical-ink">
                        {detail.athlete.name}
                      </h2>
                      <Badge tone="neutral" className="whitespace-nowrap">
                        {detail.athlete.member_code}
                      </Badge>
                      <Badge tone="neutral" className="whitespace-nowrap">
                        {detail.athlete.group_name ?? '未分组'}
                      </Badge>
                    </div>
                    <p className="text-base font-bold text-tactical-ink">{detail.event.name}</p>
                    <p className="text-xs text-tactical-muted tabular-nums">
                      {formatTimestamp(recordTimestamp(detail.summary))} · 记录 #{detail.summary.id}
                      {detail.summary.bib ? ` · 参赛号 ${detail.summary.bib}` : ''}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral" className="whitespace-nowrap">
                      {ATHLETE_KIND_META[detail.summary.kind].label}
                    </Badge>
                    <span className="whitespace-nowrap">
                      <EntryModeBadge mode={detail.summary.entry_mode} />
                    </span>
                    <Badge tone={status.tone} className="whitespace-nowrap">
                      {status.label}
                    </Badge>
                    {status.provisional ? (
                      <Badge tone="warning" className="whitespace-nowrap">
                        暂定
                      </Badge>
                    ) : null}
                    {status.clockHidden ? (
                      <Badge tone="warning" className="whitespace-nowrap">
                        核时隐藏
                      </Badge>
                    ) : null}
                    {status.expired ? (
                      <Badge tone="warning" className="whitespace-nowrap">
                        已过期
                      </Badge>
                    ) : null}
                  </div>
                </div>
              </SpotlightCard>
            </MotionGridItem>

            <MotionGridItem>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <MetricTile
                  label="总用时与名次"
                  value={status.clockHidden ? '—' : formatDurationMs(durationMs)}
                  hint={status.clockHidden ? '核时隐藏，暂不计入' : rankHint}
                  tone="green"
                />
                <MetricTile
                  label="路线距离 / 实跑距离"
                  value={`${formatMeters(routeDistanceM)} / ${formatMeters(actualDistanceM)}`}
                  hint={`总绕行系数 ${detourRatio != null ? `${detourRatio.toFixed(2)}×` : '—'}`}
                  tone="default"
                />
                <MetricTile
                  label="平均配速"
                  value={formatPace(pace)}
                  hint="按路线距离换算"
                  tone="magenta"
                />
                <MetricTile
                  label="轨迹状态与打卡通过"
                  value={`${passedControls} / ${expectedControlCount}`}
                  unit="点"
                  hint={`轨迹状态：${trackMeta.label}`}
                  tone="amber"
                />
              </div>
            </MotionGridItem>

            <MotionGridItem>
              <RecordTrackSection event={detail.event} scope={detail.summary.kind}
                trackStatus={detail.summary.track_status}
                trackLoaded={trackLoaded}
                trackLoading={trackLoading}
                trackError={trackError}
                replay={replay}
                frame={replayFrame}
                checkpoints={detail.event.checkpoints ?? EMPTY_CHECKPOINTS}
                stops={stops}
                paceProfile={paceProfile}
                playing={playing}
                speed={speed}
                playbackMs={playbackMs}
                onLoadTrack={() => void loadTrackSegments()}
                onTogglePlayback={togglePlayback}
                onResetPlayback={resetPlayback}
                onSpeedChange={setSpeed}
                onScrubPlayback={scrubPlayback}
              />
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="record-comparison-title">
                <div>
                  <h2 id="record-comparison-title" className="text-lg font-bold">
                    横向对比
                  </h2>
                  <p className="mt-1 text-sm leading-6 text-tactical-muted">
                    {detail.summary.kind === 'RACE'
                      ? '对比个人用时、冠军用时、同组均值与全场均值。'
                      : '对比本次训练用时与本人正式赛成绩。'}
                  </p>
                </div>
                <RecordComparisonCard
                  kind={detail.summary.kind}
                  summary={detail.summary}
                  comparison={detail.comparison}
                />
              </Card>
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="record-controls-title">
                <div>
                  <h2 id="record-controls-title" className="text-lg font-bold">
                    逐点打卡与分段拆解
                  </h2>
                  <p className="mt-1 text-sm leading-6 text-tactical-muted">
                    展示每个点位的打卡时间、路段用时、GPS 距离与校验方式（GPS / OCR / 未通过）。
                  </p>
                </div>
                <RecordControlsTable controls={controls} />
              </Card>
            </MotionGridItem>

            <MotionGridItem>
              <Card className="grid gap-4" aria-labelledby="record-review-title">
                <div>
                  <h2 id="record-review-title" className="text-lg font-bold">
                    核时 / 申诉备注与单人战报
                  </h2>
                  <p className="mt-1 text-sm leading-6 text-tactical-muted">
                    展示服务端记录的核时审核状态、申诉理由与处理说明；有效且未核时隐藏的正式赛可即时生成单人战报 PNG。
                  </p>
                </div>
                <RecordReviewSection
                  kind={detail.summary.kind}
                  review={detail.review ?? null}
                  posterUrl={posterUrl}
                  posterBusy={posterBusy}
                  posterError={posterError}
                  onPreviewPoster={() => void handlePreviewPoster()}
                  onDownloadPoster={() => void handleDownloadPoster()}
                />
              </Card>
            </MotionGridItem>
          </>
        ) : null}
      </MotionGrid>
    </AdminLayout>
  );
}
