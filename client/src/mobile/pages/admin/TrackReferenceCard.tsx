import { useEffect, useState } from 'react';
import { RefreshCw, ShieldAlert, TriangleAlert } from 'lucide-react';
import { Badge, Button, Card } from '../../../shared/ui';
import type { components } from '../../../shared/api/schema';
import { describeAdminError, fetchRunTrackReference } from './api';
import { formatDateTime } from './format';

type TrackReferenceResponse = components['schemas']['TrackReferenceResponse'];
type TrackSegmentDetail = components['schemas']['TrackSegmentDetail'];
type TrackPoint = components['schemas']['TrackPoint'];
type TrackStatus = components['schemas']['TrackStatus'];
type EntryMode = components['schemas']['EntryMode'];
type RegistrationMode = components['schemas']['RegistrationMode'];

export const TRACK_STATUS_LABELS: Record<TrackStatus, string> = {
  NONE: '无轨迹',
  RECORDING: '记录中',
  PARTIAL: '部分上传',
  UPLOADED: '已上传',
  FAILED: '上传失败',
};

export const ENTRY_MODE_LABELS: Record<EntryMode, string> = {
  LIGHTWEIGHT: '轻量模式',
  MEMBER: '队员模式',
};

export const REGISTRATION_MODE_LABELS: Record<RegistrationMode, string> = {
  SIMILARITY: '相似变换（3 点）',
  AFFINE: '仿射变换（4 点及以上）',
  DEGRADED: '已降级（不叠图）',
};

const BREAK_REASON_LABELS: Record<string, string> = {
  DEVICE_CHANGE: '换机断档',
  BOOT_CHANGE: '重启断档',
};

const DEGRADED_REASON_LABELS: Record<string, string> = {
  NO_BASE_IMAGE: '赛事缺少底图',
  INSUFFICIENT_CONTROL_POINTS: '有效控制点不足 3 个',
  COLLINEAR_CONTROL_POINTS: '控制点共线',
  RANK_DEFICIENT: '控制点矩阵秩不足',
  ILL_CONDITIONED: '控制点几何条件过差',
  LOW_COVERAGE: '控制点覆盖范围不足',
};

export function describeBreakReason(reason: string | null | undefined): string {
  if (!reason) return '轨迹不连续';
  return BREAK_REASON_LABELS[reason] ?? '轨迹不连续';
}

export function describeDegradedReason(reason: string | null | undefined): string {
  if (!reason) return '配准条件不足';
  return DEGRADED_REASON_LABELS[reason] ?? '配准条件不足';
}

export function formatTrackDistanceM(distanceM: number | null | undefined): string {
  if (distanceM === null || distanceM === undefined || !Number.isFinite(distanceM) || distanceM < 0) {
    return '—';
  }
  if (distanceM < 1000) return `${Math.round(distanceM)} m`;
  return `${(distanceM / 1000).toFixed(2)} km`;
}

export function missingSegmentKeys(
  data: Pick<TrackReferenceResponse, 'expected_track_segments' | 'segments'>,
): string[] {
  const expected = data.expected_track_segments ?? [];
  if (expected.length === 0) return [];
  const uploaded = new Set((data.segments ?? []).map((segment) => segment.segment_key));
  return expected.filter((key) => !uploaded.has(key));
}

export interface TrackReferenceSummary {
  segmentCount: number;
  pointCount: number;
  totalDistanceM: number;
  breakCount: number;
  missingSegments: string[];
}

export function summarizeTrackReference(data: TrackReferenceResponse): TrackReferenceSummary {
  const segments = data.segments ?? [];
  let pointCount = 0;
  let totalDistanceM = 0;
  let breakCount = 0;
  for (const segment of segments) {
    pointCount += segment.points?.length ?? segment.cleaned_point_count ?? segment.point_count ?? 0;
    if (Number.isFinite(segment.total_distance_m)) totalDistanceM += segment.total_distance_m;
    if (segment.break_before) breakCount += 1;
  }
  return {
    segmentCount: segments.length,
    pointCount,
    totalDistanceM,
    breakCount,
    missingSegments: missingSegmentKeys(data),
  };
}

const PREVIEW_WIDTH = 320;
const PREVIEW_HEIGHT = 180;
const PREVIEW_PADDING = 14;
const PREVIEW_MAX_POINTS = 600;

export interface TrackPreviewGeometry {
  width: number;
  height: number;
  paths: string[];
  renderedPointCount: number;
  start: { x: number; y: number } | null;
  end: { x: number; y: number } | null;
}

function isUsablePoint(point: TrackPoint): boolean {
  return Number.isFinite(point.lng_wgs84) && Number.isFinite(point.lat_wgs84);
}

/**
 * Build a lightweight WGS-84 polyline preview without any basemap dependency.
 * Each segment becomes its own path so boot/device gaps are never bridged;
 * long tracks are uniformly decimated to keep the mobile DOM bounded.
 */
export function buildTrackPreview(
  segments: TrackSegmentDetail[] | undefined,
  width = PREVIEW_WIDTH,
  height = PREVIEW_HEIGHT,
): TrackPreviewGeometry | null {
  const tracks = (segments ?? [])
    .map((segment) => (segment.points ?? []).filter(isUsablePoint))
    .filter((points) => points.length > 0);
  if (tracks.length === 0) return null;
  const allPoints = tracks.flat();
  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const point of allPoints) {
    if (point.lng_wgs84 < minLng) minLng = point.lng_wgs84;
    if (point.lng_wgs84 > maxLng) maxLng = point.lng_wgs84;
    if (point.lat_wgs84 < minLat) minLat = point.lat_wgs84;
    if (point.lat_wgs84 > maxLat) maxLat = point.lat_wgs84;
  }
  const lngScale = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const spanX = Math.max(0, (maxLng - minLng) * lngScale);
  const spanY = Math.max(0, maxLat - minLat);
  const innerWidth = width - PREVIEW_PADDING * 2;
  const innerHeight = height - PREVIEW_PADDING * 2;
  let scale = 1;
  if (spanX > 0 || spanY > 0) {
    const scaleX = spanX > 0 ? innerWidth / spanX : Number.POSITIVE_INFINITY;
    const scaleY = spanY > 0 ? innerHeight / spanY : Number.POSITIVE_INFINITY;
    const fitted = Math.min(scaleX, scaleY);
    scale = Number.isFinite(fitted) && fitted > 0 ? fitted : 1;
  }
  const offsetX = PREVIEW_PADDING + (innerWidth - spanX * scale) / 2;
  const offsetY = PREVIEW_PADDING + (innerHeight - spanY * scale) / 2;
  const project = (point: TrackPoint) => ({
    x: Number((offsetX + (point.lng_wgs84 - minLng) * lngScale * scale).toFixed(1)),
    y: Number((offsetY + (maxLat - point.lat_wgs84) * scale).toFixed(1)),
  });
  const step =
    allPoints.length > PREVIEW_MAX_POINTS ? Math.ceil(allPoints.length / PREVIEW_MAX_POINTS) : 1;
  const paths: string[] = [];
  let renderedPointCount = 0;
  let start: { x: number; y: number } | null = null;
  let end: { x: number; y: number } | null = null;
  for (const track of tracks) {
    const sampled: TrackPoint[] = [];
    for (let index = 0; index < track.length; index += 1) {
      if (index % step === 0 || index === track.length - 1) sampled.push(track[index]);
    }
    const coords = sampled.map(project);
    if (coords.length === 0) continue;
    renderedPointCount += coords.length;
    if (!start) start = coords[0];
    end = coords[coords.length - 1];
    if (coords.length === 1) {
      paths.push(`M ${coords[0].x} ${coords[0].y} L ${coords[0].x} ${coords[0].y}`);
      continue;
    }
    paths.push(
      coords
        .map((coord, index) => `${index === 0 ? 'M' : 'L'} ${coord.x} ${coord.y}`)
        .join(' '),
    );
  }
  return { width, height, paths, renderedPointCount, start, end };
}

function statusTone(status: TrackStatus): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'UPLOADED') return 'success';
  if (status === 'PARTIAL' || status === 'RECORDING') return 'warning';
  if (status === 'FAILED') return 'danger';
  return 'neutral';
}

function RegistrationHint({
  registration,
}: {
  registration: TrackReferenceResponse['registration'];
}) {
  if (!registration) {
    return (
      <p className="rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3 text-sm leading-5 text-mobile-muted">
        当前赛事未启用 IMAGE 底图，无像素配准信息；可结合原图、定位与轨迹作人工参考。
      </p>
    );
  }
  if (registration.mode === 'DEGRADED') {
    return (
      <p className="flex items-start gap-2 rounded-lg border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
        <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span>
          IMAGE 配准已降级：{describeDegradedReason(registration.degraded_reason)}
          {registration.degraded_reason ? `（${registration.degraded_reason}）` : ''}
          ，当前不将轨迹叠到底图，仅作人工参考。
        </span>
      </p>
    );
  }
  return (
    <div className="rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3 text-sm">
      <p className="font-bold">IMAGE 像素配准：{REGISTRATION_MODE_LABELS[registration.mode]}</p>
      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
        <dt className="text-mobile-muted">控制点</dt>
        <dd>{registration.point_count} 个</dd>
        <dt className="text-mobile-muted">RMS</dt>
        <dd>
          {registration.rms_m === null || registration.rms_m === undefined
            ? '—'
            : `${registration.rms_m.toFixed(2)} m`}
        </dd>
        {registration.coverage_ratio !== null && registration.coverage_ratio !== undefined ? (
          <>
            <dt className="text-mobile-muted">轨迹覆盖</dt>
            <dd>{(registration.coverage_ratio * 100).toFixed(1)}%</dd>
          </>
        ) : null}
        {registration.condition_number !== null && registration.condition_number !== undefined ? (
          <>
            <dt className="text-mobile-muted">条件数</dt>
            <dd>{registration.condition_number.toFixed(1)}</dd>
          </>
        ) : null}
        {registration.rank !== null && registration.rank !== undefined ? (
          <>
            <dt className="text-mobile-muted">矩阵秩</dt>
            <dd>{registration.rank}</dd>
          </>
        ) : null}
      </dl>
      <p className="mt-2 text-xs leading-5 text-mobile-muted">
        配准结果仅作底图叠图参考，不代表选手违规或成绩有效。
      </p>
    </div>
  );
}

export function TrackReferenceDetails({ data }: { data: TrackReferenceResponse }) {
  const summary = summarizeTrackReference(data);
  const preview = buildTrackPreview(data.segments);
  const segments = data.segments ?? [];
  const lightweight = data.entry_mode === 'LIGHTWEIGHT';
  const missingCount = summary.missingSegments.length;

  return (
    <div className="mt-3 grid gap-2">
      <dl className="grid grid-cols-2 gap-2 rounded-lg bg-mobile-surface-2 p-3 text-sm">
        <div>
          <dt className="text-mobile-muted">参赛模式</dt>
          <dd className="mt-0.5 font-bold">{ENTRY_MODE_LABELS[data.entry_mode]}</dd>
        </div>
        <div>
          <dt className="text-mobile-muted">轨迹状态</dt>
          <dd className="mt-0.5 font-bold">{TRACK_STATUS_LABELS[data.track_status]}</dd>
        </div>
        <div>
          <dt className="text-mobile-muted">已上传分段</dt>
          <dd className="mt-0.5 font-bold">{summary.segmentCount} 段</dd>
        </div>
        <div>
          <dt className="text-mobile-muted">轨迹点数</dt>
          <dd className="mt-0.5 font-bold">{summary.pointCount} 点</dd>
        </div>
        <div>
          <dt className="text-mobile-muted">轨迹总长</dt>
          <dd className="mt-0.5 font-bold">{formatTrackDistanceM(summary.totalDistanceM)}</dd>
        </div>
        <div>
          <dt className="text-mobile-muted">断档</dt>
          <dd className="mt-0.5 font-bold">{summary.breakCount} 处</dd>
        </div>
      </dl>

      {lightweight ? (
        <p className="flex items-start gap-2 rounded-lg border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>该选手为轻量模式，不记录连续轨迹；请仅结合原图、定位与点标符号对照判断。</span>
        </p>
      ) : null}

      {!lightweight && data.track_status === 'NONE' ? (
        <p className="rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3 text-sm leading-5 text-mobile-muted">
          服务器尚未收到该选手的轨迹分段，暂无轨迹参考。
        </p>
      ) : null}

      {data.track_status === 'PARTIAL' ||
      data.track_status === 'RECORDING' ||
      data.track_status === 'FAILED' ? (
        <p className="flex items-start gap-2 rounded-lg border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            {data.track_status === 'PARTIAL'
              ? '轨迹仅部分上传，缺失分段可能影响参考完整性。'
              : data.track_status === 'RECORDING'
                ? '轨迹仍在记录中，尚未封存完整。'
                : '轨迹上传失败，当前参考可能不完整。'}
          </span>
        </p>
      ) : null}

      {missingCount > 0 ? (
        <p className="flex items-start gap-2 rounded-lg border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="break-all">
            缺失分段：{summary.missingSegments.join('、')}（共 {missingCount} 段未上传）。
          </span>
        </p>
      ) : null}

      {preview ? (
        <figure className="rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3">
          <svg
            viewBox={`0 0 ${preview.width} ${preview.height}`}
            className="h-40 w-full"
            role="img"
            aria-label={`选手轨迹示意预览，共 ${summary.segmentCount} 段、${summary.pointCount} 个点`}
          >
            {preview.paths.map((path, index) => (
              <path
                key={index}
                d={path}
                fill="none"
                stroke="var(--mobile-accent, #B45309)"
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {preview.start ? (
              <circle
                cx={preview.start.x}
                cy={preview.start.y}
                r={4}
                fill="var(--mobile-primary, #065F46)"
              />
            ) : null}
            {preview.end ? (
              <circle
                cx={preview.end.x}
                cy={preview.end.y}
                r={4}
                fill="var(--mobile-danger, #A22D25)"
              />
            ) : null}
          </svg>
          <figcaption className="mt-1 text-xs leading-5 text-mobile-muted">
            WGS-84 轨迹示意（无底图，采样 {preview.renderedPointCount} 个点）；起点绿色、终点红色。仅供人工参考，不参与判分。
          </figcaption>
        </figure>
      ) : !lightweight && data.track_status !== 'NONE' ? (
        <p className="rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3 text-sm leading-5 text-mobile-muted">
          分段中没有可绘制的有效轨迹点。
        </p>
      ) : null}

      <RegistrationHint registration={data.registration} />

      {segments.length > 0 ? (
        <details className="rounded-lg border border-mobile-divider bg-mobile-surface-2 p-3">
          <summary className="cursor-pointer text-sm font-bold">
            分段明细（{segments.length} 段）
          </summary>
          <ul className="mt-2 grid gap-2 text-sm">
            {segments.map((segment) => (
              <li key={segment.id} className="rounded-lg bg-mobile-surface p-2">
                <p className="break-all font-bold">
                  第 {segment.segment_seq} 段 · {segment.segment_key}
                </p>
                {segment.break_before ? (
                  <p className="mt-0.5 text-xs font-bold text-mobile-warning">
                    断档：{describeBreakReason(segment.break_reason)}
                  </p>
                ) : null}
                <p className="mt-0.5 text-xs leading-5 text-mobile-muted">
                  {segment.point_count} 点（清洗后 {segment.cleaned_point_count}） ·{' '}
                  {formatTrackDistanceM(segment.total_distance_m)} · 上传于{' '}
                  {formatDateTime(segment.uploaded_at)}
                </p>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

export interface TrackReferenceCardProps {
  runId: number;
  token: string;
  /** 父页面手动刷新时递增，用于同步重新读取只读参考。 */
  refreshKey?: number;
}

export default function TrackReferenceCard({
  runId,
  token,
  refreshKey = 0,
}: TrackReferenceCardProps) {
  const [data, setData] = useState<TrackReferenceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setLoading(true);
    setError(null);
    void fetchRunTrackReference(runId, token)
      .then((response) => {
        if (cancelled) return;
        setData(response);
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;
        setError(describeAdminError(loadError));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [runId, token, refreshKey, retryKey]);

  return (
    <Card className="p-4" aria-labelledby="track-reference-heading">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold tracking-wide text-mobile-muted">只读辅助参考</p>
          <h2 id="track-reference-heading" className="mt-0.5 text-lg font-bold">
            选手轨迹辅助参考
          </h2>
        </div>
        {data ? (
          <Badge tone={statusTone(data.track_status)}>
            {TRACK_STATUS_LABELS[data.track_status]}
          </Badge>
        ) : null}
      </div>
      <p className="mt-2 text-sm leading-5 text-mobile-muted">
        供人工申诉参考的只读轨迹与配准/缺失提示，不改变 GPS/OCR 判分与人工裁决规则。
      </p>

      {loading && !data ? (
        <p className="mt-3 rounded-lg bg-mobile-surface-2 p-3 text-sm text-mobile-muted">
          正在读取选手轨迹辅助参考…
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning"
        >
          <ShieldAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p>轨迹辅助参考读取失败：{error} 不影响当前原图、GPS/OCR 判分与人工裁决。</p>
            <Button
              variant="secondary"
              className="mt-2 h-10 px-3 text-sm"
              onClick={() => setRetryKey((value) => value + 1)}
            >
              <RefreshCw size={16} aria-hidden="true" />
              重试读取
            </Button>
          </div>
        </div>
      ) : null}

      {data ? <TrackReferenceDetails data={data} /> : null}
    </Card>
  );
}
