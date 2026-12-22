/**
 * 教练分析台纯计算模型：筛选标签、配准精度描述、服务端热力网格与轨迹投影、
 * WGS-84 → GCJ-02 转换及懒加载分段回放数据构建。全部为无副作用的纯函数，便于单测。
 */
import type { components } from '../../shared/api/schema';
import {
  isCustomRangeInverted,
  resolveTimeRange,
  type TimeRangeSelection,
} from '../ui/TimeRangeFilter';

export type AnalysisScope = components['schemas']['AnalysisScope'];
export type EventAnalysis = components['schemas']['EventAnalysisResponse'];
export type HeatmapGrid = components['schemas']['HeatmapGrid'];
export type ImageRegistration = components['schemas']['ImageRegistrationResult'];
export type LegDetourStat = components['schemas']['LegDetourStat'];
export type StopHotspot = components['schemas']['StopHotspot'];
export type TrackPreview = components['schemas']['TrackPreview'];
export type TrackPoint = components['schemas']['TrackPoint'];
export type TrackSegmentDetail = components['schemas']['TrackSegmentDetail'];
export type TrackSegments = components['schemas']['TrackSegmentsResponse'];
export type TrackOwnerType = components['schemas']['TrackOwnerType'];
export type Checkpoint = components['schemas']['CheckpointResponse'];
export type ImageMeta = Pick<components['schemas']['ImageMapMeta'], 'width_px' | 'height_px'>;

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger';

const EARTH_RADIUS_M = 6_371_008.8;

export const ANALYSIS_SCOPE_OPTIONS: readonly {
  value: AnalysisScope;
  label: string;
  hint: string;
}[] = [
  { value: 'RACE', label: '正式赛', hint: '仅聚合正式赛轨迹' },
  { value: 'TRAINING', label: '训练', hint: '仅聚合赛后复用训练轨迹' },
  { value: 'COMPARE', label: '对比', hint: '合并正式赛与训练轨迹对比' },
];

export const SCOPE_LABELS: Record<AnalysisScope, string> = {
  RACE: '正式赛',
  TRAINING: '训练',
  COMPARE: '对比',
};

export const OWNER_TYPE_LABELS: Record<TrackOwnerType, string> = {
  RACE: '正式赛',
  TRAINING: '训练',
};

export function normalizeAnalysisScope(value?: string | null): AnalysisScope {
  return value === 'TRAINING' || value === 'COMPARE' ? value : 'RACE';
}

export function formatDetourRatio(ratio?: number | null): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return '—';
  return `${ratio.toFixed(2)}×`;
}

export function detourRatioTone(ratio?: number | null): BadgeTone {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return 'neutral';
  if (ratio >= 1.5) return 'danger';
  if (ratio >= 1.25) return 'warning';
  return 'success';
}

export function formatPauseMs(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  return `${(ms / 1000).toFixed(1)} 秒`;
}

export function formatRmsMeters(meters?: number | null): string {
  if (typeof meters !== 'number' || !Number.isFinite(meters)) return '—';
  return `${meters.toFixed(2)} m`;
}

export function formatCoverageRatio(ratio?: number | null): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatReplayClock(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = ms / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${seconds.toFixed(1).padStart(4, '0')}`;
}

export interface AnalysisTimeQuery {
  startAt: number | undefined;
  endAt: number | undefined;
  inverted: boolean;
}

/**
 * 将公共时间筛选（结束为开区间）转换为后端 analysis 的闭区间 UTC ms 参数。
 * 自定义起止倒置时不发边界，由筛选组件提示错误。
 */
export function toAnalysisTimeQuery(
  selection: TimeRangeSelection,
  nowMs: number = Date.now(),
): AnalysisTimeQuery {
  if (isCustomRangeInverted(selection)) {
    return { startAt: undefined, endAt: undefined, inverted: true };
  }
  const range = resolveTimeRange(selection, nowMs);
  return {
    startAt: range.start ?? undefined,
    endAt: range.end !== null ? range.end - 1 : undefined,
    inverted: false,
  };
}

export function formatLegInterval(
  leg: Pick<LegDetourStat, 'from_seq' | 'to_seq'>,
  controlCount: number,
): string {
  const from = leg.from_seq === 0 ? '起点' : `第 ${leg.from_seq} 点`;
  const to = leg.to_seq > controlCount ? '终点' : `第 ${leg.to_seq} 点`;
  return `${from} → ${to}`;
}

export const DEGRADED_REASON_LABELS: Record<string, string> = {
  NO_BASE_IMAGE: '尚未导入图片底图',
  INSUFFICIENT_CONTROL_POINTS: '可用于配准的控制点少于 3 个',
  COLLINEAR_CONTROL_POINTS: '控制点近似共线，无法建立稳定变换',
  RANK_DEFICIENT: '控制点分布退化，矩阵秩不足',
  ILL_CONDITIONED: '控制点几何条件数过大，仿射拟合不稳定',
  LOW_COVERAGE: '轨迹超出控制点覆盖范围',
};

export interface RegistrationSummary {
  mode: 'ONLINE' | 'SIMILARITY' | 'AFFINE' | 'DEGRADED';
  label: string;
  tone: BadgeTone;
  overlayEnabled: boolean;
  summary: string;
  detail: string;
  degradedReason: string | null;
}

export function isOverlayMatrixValid(matrix?: number[][] | null): boolean {
  if (!Array.isArray(matrix) || matrix.length !== 2) return false;
  return matrix.every(
    (row) =>
      Array.isArray(row) &&
      row.length === 3 &&
      row.every((value) => typeof value === 'number' && Number.isFinite(value)),
  );
}

export function describeRegistration(
  mapMode: string | null | undefined,
  registration?: ImageRegistration | null,
): RegistrationSummary {
  if (mapMode !== 'IMAGE') {
    return {
      mode: 'ONLINE',
      label: '在线底图模式',
      tone: 'neutral',
      overlayEnabled: false,
      summary: '在线底图模式无需像素配准，轨迹与热力按 GCJ-02 经纬度投影作示意叠图。',
      detail: '图片底图模式的 3 点相似 / 4 点仿射配准仅对图片底图赛事生效。',
      degradedReason: null,
    };
  }
  if (!registration) {
    return {
      mode: 'DEGRADED',
      label: '配准结果缺失',
      tone: 'warning',
      overlayEnabled: false,
      summary: '服务端未返回 IMAGE 配准结果，已降级展示且不叠加轨迹层。',
      detail: '请重新分析一次；若仍无结果，请检查底图与点位绑定是否完整。',
      degradedReason: null,
    };
  }
  if (registration.mode === 'DEGRADED') {
    const reason = registration.degraded_reason ?? null;
    const reasonText = reason ? (DEGRADED_REASON_LABELS[reason] ?? reason) : '控制点不足或分布退化';
    return {
      mode: 'DEGRADED',
      label: '配准降级',
      tone: 'warning',
      overlayEnabled: false,
      summary: `IMAGE 配准降级：${reasonText}，已降级展示且不叠加轨迹层。`,
      detail: `可用控制点 ${registration.point_count} 个；需至少 3 个非共线且同时具备圆心标记与真实 GPS 坐标的点位，补齐后重新分析。`,
      degradedReason: reason,
    };
  }
  const matrixValid = isOverlayMatrixValid(registration.matrix);
  const rms = registration.rms_m;
  const rmsFinite = typeof rms === 'number' && Number.isFinite(rms);
  const precisionText = !rmsFinite
    ? '未返回 RMS'
    : rms <= 1
      ? '精度良好'
      : rms <= 3
        ? '精度可接受'
        : '误差偏高，叠图仅供参考';
  const modeLabel =
    registration.mode === 'SIMILARITY' ? '4 参数相似变换（3 点）' : '6 参数仿射变换';
  const parts = [`控制点 ${registration.point_count} 个`];
  if (rmsFinite) parts.push(`RMS ${formatRmsMeters(rms)}`);
  if (registration.mode === 'AFFINE') {
    if (registration.rank != null) parts.push(`矩阵秩 ${registration.rank}`);
    if (registration.condition_number != null) {
      parts.push(`条件数 ${registration.condition_number.toFixed(2)}`);
    }
    if (registration.coverage_ratio != null) {
      parts.push(`覆盖度 ${formatCoverageRatio(registration.coverage_ratio)}`);
    }
  }
  const detailParts = [
    registration.mode === 'AFFINE'
      ? '仿射配准建议控制点覆盖整条路线，条件数过大或覆盖度过低时服务端会降级。'
      : '相似配准由 3 个非共线控制点建立，RMS 超过 3 m 时叠图仅作参考。',
  ];
  if (!matrixValid) {
    detailParts.push('服务端返回的变换矩阵不完整，当前仅展示图片底图与点位，不叠加轨迹。');
  }
  if (registration.mode === 'AFFINE' && registration.coverage_ratio != null && registration.coverage_ratio < 0.5) {
    detailParts.push('轨迹落在控制点覆盖范围内的比例偏低，边缘区域可能存在投影偏差。');
  }
  const overlayEnabled = matrixValid;
  const tone: BadgeTone = !overlayEnabled || (rmsFinite && rms > 3) ? 'warning' : 'success';
  return {
    mode: registration.mode === 'SIMILARITY' ? 'SIMILARITY' : 'AFFINE',
    label: modeLabel,
    tone,
    overlayEnabled,
    summary: `IMAGE 像素配准：${modeLabel}，${precisionText}（${parts.join('，')}）。`,
    detail: detailParts.join(' '),
    degradedReason: null,
  };
}

export interface HeatmapCell {
  key: string;
  col: number;
  row: number;
  value: number;
  intensity: number;
}

export function buildHeatmapCells(grid?: HeatmapGrid | null): HeatmapCell[] {
  if (!grid || grid.cols <= 0 || grid.rows <= 0) return [];
  const values = grid.values ?? [];
  const finiteValues = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  const maxValue =
    typeof grid.max_value === 'number' && Number.isFinite(grid.max_value) && grid.max_value > 0
      ? grid.max_value
      : finiteValues.reduce((max, value) => (value > max ? value : max), 0);
  if (maxValue <= 0) return [];
  const cells: HeatmapCell[] = [];
  for (let row = 0; row < grid.rows; row += 1) {
    for (let col = 0; col < grid.cols; col += 1) {
      const raw = values[row * grid.cols + col];
      const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
      if (value <= 0) continue;
      cells.push({
        key: `${row}-${col}`,
        col,
        row,
        value,
        intensity: Math.min(1, value / maxValue),
      });
    }
  }
  return cells;
}

/** 热力强度 → 半透明热力色（低→高：青绿→琥珀→红）。 */
export function heatmapFill(intensity: number): string {
  const clamped = Math.max(0.05, Math.min(1, Number.isFinite(intensity) ? intensity : 0));
  const alpha = (0.18 + clamped * 0.62).toFixed(2);
  if (clamped >= 0.75) return `rgba(239, 68, 68, ${alpha})`;
  if (clamped >= 0.45) return `rgba(245, 158, 11, ${alpha})`;
  return `rgba(16, 185, 129, ${alpha})`;
}

export interface UnitPoint {
  x: number;
  y: number;
}

export interface SchematicFrame {
  width: number;
  height: number;
  project(lng: number, lat: number): UnitPoint;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validBbox(bbox?: number[] | null): bbox is [number, number, number, number] {
  return Array.isArray(bbox) && bbox.length === 4 && bbox.every(isFiniteNumber);
}

export function createSchematicFrame(
  bbox?: number[] | null,
  extraPoints: ReadonlyArray<readonly [number, number]> = [],
): SchematicFrame | null {
  let minLng = Number.POSITIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  const include = (lng: number, lat: number) => {
    if (!isFiniteNumber(lng) || !isFiniteNumber(lat)) return;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  };
  if (validBbox(bbox)) {
    include(bbox[0], bbox[1]);
    include(bbox[2], bbox[3]);
  }
  for (const [lng, lat] of extraPoints) include(lng, lat);
  if (
    !Number.isFinite(minLng) ||
    !Number.isFinite(maxLng) ||
    !Number.isFinite(minLat) ||
    !Number.isFinite(maxLat)
  ) {
    return null;
  }
  const padLng = Math.max((maxLng - minLng) * 0.05, 1e-6);
  const padLat = Math.max((maxLat - minLat) * 0.05, 1e-6);
  minLng -= padLng;
  maxLng += padLng;
  minLat -= padLat;
  maxLat += padLat;
  const meanLat = (minLat + maxLat) / 2;
  const cosLat = Math.max(0.05, Math.cos((meanLat * Math.PI) / 180));
  const spanX = Math.max((maxLng - minLng) * cosLat, 1e-9);
  const spanY = Math.max(maxLat - minLat, 1e-9);
  const aspect = spanX / spanY;
  const width = aspect >= 1 ? 100 : Math.max(1, 100 * aspect);
  const height = aspect >= 1 ? Math.max(1, 100 / aspect) : 100;
  return {
    width,
    height,
    project(lng: number, lat: number): UnitPoint {
      const x = (((lng - minLng) * cosLat) / spanX) * width;
      const y = (1 - (lat - minLat) / spanY) * height;
      return { x, y };
    },
  };
}

const GCJ_A = 6_378_245.0;
const GCJ_EE = 0.006_693_421_622_965_943;
const GCJ_PI = Math.PI;

export function outOfChina(lng: number, lat: number): boolean {
  return !(lng >= 72.004 && lng <= 137.8347 && lat >= 0.8293 && lat <= 55.8271);
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * GCJ_PI) + 20.0 * Math.sin(2.0 * x * GCJ_PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * GCJ_PI) + 40.0 * Math.sin((y / 3.0) * GCJ_PI)) * 2.0) / 3.0;
  ret +=
    ((160.0 * Math.sin((y / 12.0) * GCJ_PI) + 320.0 * Math.sin((y * GCJ_PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * GCJ_PI) + 20.0 * Math.sin(2.0 * x * GCJ_PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * GCJ_PI) + 40.0 * Math.sin((x / 3.0) * GCJ_PI)) * 2.0) / 3.0;
  ret +=
    ((150.0 * Math.sin((x / 12.0) * GCJ_PI) + 300.0 * Math.sin((x / 30.0) * GCJ_PI)) * 2.0) / 3.0;
  return ret;
}

/** 与后端 server/app/domain/geo.py 一致的 WGS-84 → GCJ-02 转换。 */
export function wgs84ToGcj02(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat];
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat * GCJ_PI) / 180;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * GCJ_PI);
  dLng = (dLng * 180.0) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * GCJ_PI);
  return [lng + dLng, lat + dLat];
}

export function heatmapCellQuad(
  grid: HeatmapGrid,
  cell: Pick<HeatmapCell, 'col' | 'row'>,
  project: (lng: number, lat: number) => UnitPoint,
): UnitPoint[] | null {
  if (grid.cols <= 0 || grid.rows <= 0 || !validBbox(grid.bbox_gcj02)) return null;
  const [minLng, minLat, maxLng, maxLat] = grid.bbox_gcj02;
  const lng0 = minLng + (cell.col / grid.cols) * (maxLng - minLng);
  const lng1 = minLng + ((cell.col + 1) / grid.cols) * (maxLng - minLng);
  const lat0 = minLat + (cell.row / grid.rows) * (maxLat - minLat);
  const lat1 = minLat + ((cell.row + 1) / grid.rows) * (maxLat - minLat);
  return [
    project(lng0, lat0),
    project(lng1, lat0),
    project(lng1, lat1),
    project(lng0, lat1),
  ];
}

export interface MetricOrigin {
  lng: number;
  lat: number;
  cosLat: number;
}

function usableRegistrationControls(
  checkpoints: Checkpoint[] | null | undefined,
  imageMeta: ImageMeta | null | undefined,
): Array<{ lng: number; lat: number }> {
  if (!imageMeta || !(imageMeta.width_px > 0) || !(imageMeta.height_px > 0)) return [];
  const usable: Array<{ lng: number; lat: number }> = [];
  for (const checkpoint of checkpoints ?? []) {
    const marker = checkpoint.image_marker;
    if (!marker || !isFiniteNumber(marker.x) || !isFiniteNumber(marker.y)) continue;
    if (marker.x < 0 || marker.x > 1 || marker.y < 0 || marker.y > 1) continue;
    if (!isFiniteNumber(checkpoint.lng_gcj02) || !isFiniteNumber(checkpoint.lat_gcj02)) continue;
    usable.push({ lng: checkpoint.lng_gcj02, lat: checkpoint.lat_gcj02 });
  }
  return usable;
}

/** 与服务端 choose_origin 一致：取可用配准控制点均值作为局部米制投影原点。 */
export function chooseRegistrationOrigin(
  checkpoints: Checkpoint[] | null | undefined,
  imageMeta: ImageMeta | null | undefined,
): MetricOrigin | null {
  const usable = usableRegistrationControls(checkpoints, imageMeta);
  if (usable.length === 0) return null;
  const lng = usable.reduce((sum, item) => sum + item.lng, 0) / usable.length;
  const lat = usable.reduce((sum, item) => sum + item.lat, 0) / usable.length;
  return { lng, lat, cosLat: Math.cos((lat * Math.PI) / 180) };
}

export interface ImageProjector {
  viewWidth: number;
  viewHeight: number;
  toPixelGcj(lngGcj02: number, latGcj02: number): UnitPoint;
  toPixelWgs84(lngWgs84: number, latWgs84: number): UnitPoint;
  heatmapQuad(grid: HeatmapGrid, cell: Pick<HeatmapCell, 'col' | 'row'>): UnitPoint[] | null;
}

export function createImageProjector(options: {
  registration?: ImageRegistration | null;
  checkpoints?: Checkpoint[] | null;
  imageMeta?: ImageMeta | null;
}): ImageProjector | null {
  const { registration, checkpoints, imageMeta } = options;
  if (!imageMeta || !(imageMeta.width_px > 0) || !(imageMeta.height_px > 0)) return null;
  if (
    !registration ||
    registration.mode === 'DEGRADED' ||
    !isOverlayMatrixValid(registration.matrix)
  ) {
    return null;
  }
  const origin = chooseRegistrationOrigin(checkpoints, imageMeta);
  if (!origin) return null;
  const matrix = registration.matrix as number[][];
  const toPixelGcj = (lng: number, lat: number): UnitPoint => {
    const east = ((lng - origin.lng) * Math.PI * origin.cosLat * EARTH_RADIUS_M) / 180;
    const north = ((lat - origin.lat) * Math.PI * EARTH_RADIUS_M) / 180;
    const x = matrix[0][0] * east + matrix[0][1] * north + matrix[0][2];
    const y = matrix[1][0] * east + matrix[1][1] * north + matrix[1][2];
    return { x, y };
  };
  return {
    viewWidth: imageMeta.width_px,
    viewHeight: imageMeta.height_px,
    toPixelGcj,
    toPixelWgs84(lngWgs84: number, latWgs84: number): UnitPoint {
      const [lng, lat] = wgs84ToGcj02(lngWgs84, latWgs84);
      return toPixelGcj(lng, lat);
    },
    heatmapQuad(grid: HeatmapGrid, cell: Pick<HeatmapCell, 'col' | 'row'>): UnitPoint[] | null {
      return heatmapCellQuad(grid, cell, toPixelGcj);
    },
  };
}

export function createAnalysisSchematicFrame(analysis: EventAnalysis): SchematicFrame {
  const extra: Array<[number, number]> = [];
  for (const hotspot of analysis.stop_hotspots ?? []) {
    extra.push([hotspot.lng_gcj02, hotspot.lat_gcj02]);
  }
  for (const preview of analysis.previews ?? []) {
    const points = preview.points ?? [];
    const step = Math.max(1, Math.floor(points.length / 24));
    for (let index = 0; index < points.length; index += step) {
      const point = points[index];
      extra.push(wgs84ToGcj02(point.lng_wgs84, point.lat_wgs84));
    }
    const last = points[points.length - 1];
    if (last) extra.push(wgs84ToGcj02(last.lng_wgs84, last.lat_wgs84));
  }
  const heatmapBbox = analysis.heatmap?.bbox_gcj02 ?? null;
  const frame =
    createSchematicFrame(validBbox(heatmapBbox) ? heatmapBbox : null, extra) ??
    createSchematicFrame([0, 0, 1, 1], []);
  return frame as SchematicFrame;
}

export function buildPolylinePoints(
  points: TrackPoint[] | null | undefined,
  project: (lngWgs84: number, latWgs84: number) => UnitPoint,
  decimals = 1,
): string {
  if (!points || points.length === 0) return '';
  const parts: string[] = [];
  for (const point of points) {
    if (!isFiniteNumber(point.lng_wgs84) || !isFiniteNumber(point.lat_wgs84)) continue;
    const projected = project(point.lng_wgs84, point.lat_wgs84);
    if (!isFiniteNumber(projected.x) || !isFiniteNumber(projected.y)) continue;
    parts.push(`${projected.x.toFixed(decimals)},${projected.y.toFixed(decimals)}`);
  }
  return parts.join(' ');
}

export function previewKey(preview: Pick<TrackPreview, 'owner_type' | 'owner_id'>): string {
  return `${preview.owner_type}:${preview.owner_id}`;
}

export const REPLAY_GAP_PAUSE_MS = 1_000;
export const REPLAY_SPEED_OPTIONS = [1, 4, 16, 64] as const;
export type ReplaySpeed = (typeof REPLAY_SPEED_OPTIONS)[number];

export const REPLAY_GAP_REASON_LABELS: Record<string, string> = {
  BOOT_CHANGE: '跨开机周期',
  DEVICE_CHANGE: '跨设备切换',
  MISSING_SEGMENT: '缺失分段',
};

export function replayGapReasonLabel(reason?: string | null): string {
  if (!reason) return '断档';
  return REPLAY_GAP_REASON_LABELS[reason] ?? reason;
}

export interface ReplayPoint {
  lngWgs84: number;
  latWgs84: number;
  /** 分段内相对该段起点的原始时间（毫秒）。 */
  elapsedMs: number;
  /** start_elapsed_ms + elapsed_ms，仅同一开机周期内可比。 */
  sourceAbsoluteMs: number;
  /** 连续可比较区间序号（同设备同开机周期且中间不缺段）。 */
  chainIndex: number;
  /** 当前连续区间内相对该链首点的有效计时。 */
  chainElapsedMs: number;
  /** 全局回放时间轴位置（含断档示意停留占位）。 */
  timelineMs: number;
  segmentIndex: number;
  segmentKey: string;
  startBootId: string;
  gapBefore: boolean;
  gapReason: string | null;
  missingKeysBefore: string[];
}

export interface ReplayGap {
  pointIndex: number;
  segmentIndex: number;
  reason: string;
  missingKeys: string[];
  /** 断档示意停留结束、新连续链首点所在的时间轴位置。 */
  timelineMs: number;
}

export interface ReplayChain {
  chainIndex: number;
  startPointIndex: number;
  endPointIndex: number;
  startTimelineMs: number;
  endTimelineMs: number;
  durationMs: number;
  startBootId: string;
  gapReason: string | null;
}

export interface ReplayTrack {
  points: ReplayPoint[];
  segmentCount: number;
  expectedCount: number;
  uploadedKeys: string[];
  missingKeys: string[];
  leadingMissingKeys: string[];
  gaps: number[];
  gapDetails: ReplayGap[];
  chains: ReplayChain[];
  /** 所有连续区间有效时长之和，不含断档示意停留。 */
  durationMs: number;
  /** 完整回放时间轴长度（含断档示意停留）。 */
  playbackDurationMs: number;
  totalDistanceM: number;
}

export function findMissingSegmentKeys(
  expected?: string[] | null,
  segments?: TrackSegmentDetail[] | null,
): string[] {
  if (!expected || expected.length === 0) return [];
  const uploaded = new Set((segments ?? []).map((segment) => segment.segment_key));
  return expected.filter((key) => !uploaded.has(key));
}

function segmentDeviceId(segmentKey: string): string {
  return segmentKey.split(':', 1)[0];
}

function expectedMissingKeysBetween(
  expected: string[] | null | undefined,
  uploadedSet: Set<string>,
  previousKey: string | null,
  currentKey: string,
): string[] {
  if (!expected || expected.length === 0) return [];
  const currentIndex = expected.indexOf(currentKey);
  if (currentIndex < 0) return [];
  if (previousKey === null) {
    return expected.slice(0, currentIndex).filter((key) => !uploadedSet.has(key));
  }
  const previousIndex = expected.indexOf(previousKey);
  if (previousIndex < 0 || currentIndex <= previousIndex) return [];
  return expected
    .slice(previousIndex + 1, currentIndex)
    .filter((key) => !uploadedSet.has(key));
}

export function buildReplayTrack(response?: TrackSegments | null): ReplayTrack {
  const segments = response?.segments ?? [];
  const expected = response?.expected_track_segments ?? null;
  const uploadedKeys = segments.map((segment) => segment.segment_key);
  const uploadedSet = new Set(uploadedKeys);
  const missingKeys = findMissingSegmentKeys(expected, segments);
  const points: ReplayPoint[] = [];
  const gaps: number[] = [];
  const gapDetails: ReplayGap[] = [];
  const chains: ReplayChain[] = [];
  let totalDistanceM = 0;
  let leadingMissingKeys: string[] = [];
  let currentChain: ReplayChain | null = null;
  let chainStartSourceMs = 0;
  let chainOffsetTimelineMs = 0;
  let previousTimelineMs = 0;
  let previousChainElapsedMs = 0;
  let previousBootId: string | null = null;
  let previousDeviceId: string | null = null;
  let previousSegmentKey: string | null = null;

  segments.forEach((segment, segmentIndex) => {
    const segmentPoints = segment.points ?? [];
    if (isFiniteNumber(segment.total_distance_m)) totalDistanceM += segment.total_distance_m;
    const bootId = segment.start_boot_id;
    const deviceId = segmentDeviceId(segment.segment_key);
    if (segmentIndex === 0) {
      leadingMissingKeys = expectedMissingKeysBetween(
        expected,
        uploadedSet,
        null,
        segment.segment_key,
      );
    }
    const missingKeysBefore =
      segmentIndex > 0
        ? expectedMissingKeysBetween(
            expected,
            uploadedSet,
            previousSegmentKey,
            segment.segment_key,
          )
        : [];
    let gapReason: string | null = null;
    if (segmentIndex > 0) {
      if (segment.break_before) {
        gapReason =
          segment.break_reason ??
          (bootId !== previousBootId
            ? 'BOOT_CHANGE'
            : deviceId !== previousDeviceId
              ? 'DEVICE_CHANGE'
              : 'BOOT_CHANGE');
      } else if (bootId !== previousBootId) {
        gapReason = 'BOOT_CHANGE';
      } else if (deviceId !== previousDeviceId) {
        gapReason = 'DEVICE_CHANGE';
      }
      if (missingKeysBefore.length > 0 && gapReason === null) {
        gapReason = 'MISSING_SEGMENT';
      }
    }

    segmentPoints.forEach((point, pointIndex) => {
      const sourceAbsoluteMs = segment.start_elapsed_ms + point.elapsed_ms;
      const startsNewChain =
        currentChain === null || (pointIndex === 0 && segmentIndex > 0 && gapReason !== null);
      let activeChain = currentChain;
      if (startsNewChain) {
        if (activeChain !== null) {
          chainOffsetTimelineMs = previousTimelineMs + REPLAY_GAP_PAUSE_MS;
        } else {
          chainOffsetTimelineMs = 0;
        }
        chainStartSourceMs = sourceAbsoluteMs;
        previousChainElapsedMs = 0;
        const createdChain: ReplayChain = {
          chainIndex: chains.length,
          startPointIndex: points.length,
          endPointIndex: points.length,
          startTimelineMs: chainOffsetTimelineMs,
          endTimelineMs: chainOffsetTimelineMs,
          durationMs: 0,
          startBootId: bootId,
          gapReason: chains.length > 0 ? (gapReason ?? 'BOOT_CHANGE') : null,
        };
        chains.push(createdChain);
        activeChain = createdChain;
        currentChain = createdChain;
        if (chains.length > 1) {
          gaps.push(points.length);
          gapDetails.push({
            pointIndex: points.length,
            segmentIndex,
            reason: gapReason ?? 'BOOT_CHANGE',
            missingKeys: [...missingKeysBefore],
            timelineMs: chainOffsetTimelineMs,
          });
        }
      }
      if (activeChain === null) return;
      const chainElapsedMs = Math.max(previousChainElapsedMs, sourceAbsoluteMs - chainStartSourceMs);
      const timelineMs = chainOffsetTimelineMs + chainElapsedMs;
      const pointGapBefore = startsNewChain && chains.length > 1;
      points.push({
        lngWgs84: point.lng_wgs84,
        latWgs84: point.lat_wgs84,
        elapsedMs: point.elapsed_ms,
        sourceAbsoluteMs,
        chainIndex: activeChain.chainIndex,
        chainElapsedMs,
        timelineMs,
        segmentIndex,
        segmentKey: segment.segment_key,
        startBootId: bootId,
        gapBefore: pointGapBefore,
        gapReason: pointGapBefore ? (gapReason ?? 'BOOT_CHANGE') : null,
        missingKeysBefore: pointGapBefore ? [...missingKeysBefore] : [],
      });
      activeChain.endPointIndex = points.length - 1;
      activeChain.endTimelineMs = timelineMs;
      activeChain.durationMs = timelineMs - activeChain.startTimelineMs;
      previousTimelineMs = timelineMs;
      previousChainElapsedMs = chainElapsedMs;
    });
    previousBootId = bootId;
    previousDeviceId = deviceId;
    previousSegmentKey = segment.segment_key;
  });

  const durationMs = chains.reduce((sum, chain) => sum + chain.durationMs, 0);
  const playbackDurationMs = points.length > 0 ? points[points.length - 1].timelineMs : 0;
  return {
    points,
    segmentCount: segments.length,
    expectedCount: expected?.length ?? 0,
    uploadedKeys,
    missingKeys,
    leadingMissingKeys,
    gaps,
    gapDetails,
    chains,
    durationMs,
    playbackDurationMs,
    totalDistanceM,
  };
}

export interface ReplayFrame {
  timelineMs: number;
  pointIndex: number;
  chainIndex: number;
  chainElapsedMs: number;
  lngWgs84: number;
  latWgs84: number;
  inGap: boolean;
  upcomingGap: ReplayGap | null;
}

/** 按全局回放时间轴取帧：同一连续链内按真实时间线性插值，断档示意区间保持上一链末点。 */
export function replayFrameAt(track: ReplayTrack, timelineMs: number): ReplayFrame | null {
  const points = track.points;
  if (points.length === 0) return null;
  const maxTimeline = track.playbackDurationMs;
  const clamped = Math.max(
    0,
    Math.min(isFiniteNumber(timelineMs) ? timelineMs : 0, maxTimeline),
  );
  let index = 0;
  for (let cursor = 0; cursor < points.length; cursor += 1) {
    if (points[cursor].timelineMs <= clamped) index = cursor;
    else break;
  }
  const current = points[index];
  const next = points[index + 1];
  if (!next) {
    return {
      timelineMs: clamped,
      pointIndex: index,
      chainIndex: current.chainIndex,
      chainElapsedMs: current.chainElapsedMs,
      lngWgs84: current.lngWgs84,
      latWgs84: current.latWgs84,
      inGap: false,
      upcomingGap: null,
    };
  }
  const upcomingGap = next.gapBefore
    ? (track.gapDetails.find((gap) => gap.pointIndex === index + 1) ?? {
        pointIndex: index + 1,
        segmentIndex: next.segmentIndex,
        reason: next.gapReason ?? 'BOOT_CHANGE',
        missingKeys: [...next.missingKeysBefore],
        timelineMs: next.timelineMs,
      })
    : null;
  if (upcomingGap && clamped < next.timelineMs) {
    return {
      timelineMs: clamped,
      pointIndex: index,
      chainIndex: current.chainIndex,
      chainElapsedMs: current.chainElapsedMs,
      lngWgs84: current.lngWgs84,
      latWgs84: current.latWgs84,
      inGap: true,
      upcomingGap,
    };
  }
  const span = next.timelineMs - current.timelineMs;
  const fraction = span > 0 ? Math.max(0, Math.min(1, (clamped - current.timelineMs) / span)) : 1;
  return {
    timelineMs: clamped,
    pointIndex: index,
    chainIndex: current.chainIndex,
    chainElapsedMs:
      current.chainElapsedMs + (next.chainElapsedMs - current.chainElapsedMs) * fraction,
    lngWgs84: current.lngWgs84 + (next.lngWgs84 - current.lngWgs84) * fraction,
    latWgs84: current.latWgs84 + (next.latWgs84 - current.latWgs84) * fraction,
    inGap: false,
    upcomingGap: null,
  };
}

/** 按真实墙钟增量与倍速推进时间轴，并钳制到播放终点。 */
export function advanceReplayTimeline(
  track: ReplayTrack,
  currentMs: number,
  wallDeltaMs: number,
  speed = 1,
): { timelineMs: number; ended: boolean } {
  const max = track.playbackDurationMs;
  const safeCurrent = Math.max(
    0,
    Math.min(isFiniteNumber(currentMs) ? currentMs : 0, max),
  );
  const safeDelta = isFiniteNumber(wallDeltaMs) && wallDeltaMs > 0 ? wallDeltaMs : 0;
  const safeSpeed = isFiniteNumber(speed) && speed > 0 ? speed : 1;
  const next = Math.min(max, safeCurrent + safeDelta * safeSpeed);
  return { timelineMs: next, ended: max <= 0 || next >= max };
}

/** 连续段合并为一条折线；break_before（跨开机/跨设备/缺段）处断开为新组以标出断档。 */
export function groupReplaySegments(track: ReplayTrack): ReplayPoint[][] {
  const groups: ReplayPoint[][] = [];
  for (const point of track.points) {
    if (point.gapBefore || groups.length === 0) groups.push([]);
    groups[groups.length - 1].push(point);
  }
  return groups;
}
