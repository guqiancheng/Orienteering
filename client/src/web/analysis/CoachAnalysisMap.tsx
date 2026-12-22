import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { fetchEventBasemapForAnalysis } from '../pages/adminApi';
import {
  buildHeatmapCells,
  buildPolylinePoints,
  createAnalysisSchematicFrame,
  createImageProjector,
  describeRegistration,
  formatPauseMs,
  heatmapCellQuad,
  heatmapFill,
  previewKey,
  wgs84ToGcj02,
  type Checkpoint,
  type EventAnalysis,
  type ImageMeta,
} from './model';

export interface CoachAnalysisMapEvent {
  id?: number;
  course_revision?: number;
  map_mode: 'ONLINE' | 'IMAGE';
  checkpoints?: Checkpoint[];
  image_meta?: ImageMeta | null;
}

function lngLatToWebMercatorPixel(lng: number, lat: number, wmZoom: number): { x: number; y: number } {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const worldPx = 256 * Math.pow(2, wmZoom);
  const sinLat = Math.sin((clampedLat * Math.PI) / 180);
  const x = ((lng + 180) / 360) * worldPx;
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * worldPx;
  return { x, y };
}

type MapFit = 'meet' | 'slice';

/** 叠图舞台：底层同源底图放大模糊衬底 + 前景完整 svg（投影坐标系不变），右上角切换适应方式。 */
function MapStage({
  bgUrl,
  viewWidth,
  viewHeight,
  ariaLabel,
  fit,
  onFitChange,
  overlay,
  children,
}: {
  bgUrl: string | null;
  viewWidth: number;
  viewHeight: number;
  ariaLabel: string;
  fit: MapFit;
  onFitChange: (next: MapFit) => void;
  overlay?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className="relative w-full overflow-hidden rounded-xl border border-tactical-border tac-glass-nested"
      style={{ aspectRatio: `${viewWidth} / ${viewHeight}`, maxHeight: 640 }}
    >
      <div
        aria-hidden="true"
        data-testid="coach-analysis-backdrop"
        className="pointer-events-none absolute inset-0"
        style={
          bgUrl
            ? {
                backgroundImage: `url("${bgUrl}")`,
                backgroundSize: 'cover',
                backgroundPosition: 'center',
                filter: 'blur(18px) saturate(0.9)',
                transform: 'scale(1.2)',
                opacity: 0.55,
              }
            : {
                backgroundImage:
                  'linear-gradient(var(--tactical-border) 1px, transparent 1px), linear-gradient(90deg, var(--tactical-border) 1px, transparent 1px)',
                backgroundSize: '24px 24px',
                opacity: 0.35,
              }
        }
      />
      <svg
        viewBox={`0 0 ${viewWidth} ${viewHeight}`}
        preserveAspectRatio={`xMidYMid ${fit}`}
        role="img"
        aria-label={ariaLabel}
        className="relative block h-full w-full"
      >
        {children}
      </svg>
      <button
        type="button"
        aria-label={
          fit === 'meet' ? '当前：完整适应，点击切换为铺满视口' : '当前：铺满视口，点击切换为完整适应'
        }
        onClick={() => onFitChange(fit === 'meet' ? 'slice' : 'meet')}
        className="absolute right-2 top-2 z-10 rounded-md border border-tactical-border tac-control-surface px-2 py-1 text-xs font-bold text-tactical-ink hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
      >
        {fit === 'meet' ? '铺满视口' : '完整适应'}
      </button>
      {overlay}
    </div>
  );
}

export interface CoachAnalysisMapProps {
  analysis: EventAnalysis;
  event: CoachAnalysisMapEvent | null;
  imageUrl: string | null;
  selectedKey: string;
}

function MapLegend({ showRegistration }: { showRegistration: boolean }) {
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-tactical-muted"
      aria-label="叠图图例"
    >
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: heatmapFill(0.3) }} />
        低密度
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: heatmapFill(0.6) }} />
        中密度
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: heatmapFill(1) }} />
        高密度
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-0.5 w-4" style={{ background: '#a626aa' }} />
        选中轨迹
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-0.5 w-4 bg-tactical-green" />
        其余轨迹
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-full border border-tactical-danger tac-control-surface" />
        停顿热点
      </span>
      {showRegistration ? (
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full border" style={{ borderColor: '#a626aa' }} />
          配准控制点
        </span>
      ) : null}
    </div>
  );
}

function CheckpointMarkers({
  checkpoints,
  width,
  height,
}: {
  checkpoints: Checkpoint[] | undefined;
  width: number;
  height: number;
}) {
  return (
    <>
      {(checkpoints ?? []).map((checkpoint) => {
        const marker = checkpoint.image_marker;
        if (!marker) return null;
        return (
          <circle
            key={`cp-${checkpoint.id}`}
            cx={marker.x * width}
            cy={marker.y * height}
            r={4}
            fill="none"
            stroke="#a626aa"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
        );
      })}
    </>
  );
}

export function CoachAnalysisMap({
  analysis,
  event,
  imageUrl,
  selectedKey,
}: CoachAnalysisMapProps) {
  const heatmap = analysis.heatmap ?? null;
  const cells = useMemo(() => buildHeatmapCells(heatmap), [heatmap]);
  const previews = analysis.previews ?? [];
  const hotspots = analysis.stop_hotspots ?? [];
  const mapMode = event?.map_mode ?? (analysis.registration ? 'IMAGE' : 'ONLINE');
  const registration = analysis.registration ?? null;
  const registrationSummary = describeRegistration(mapMode, registration);

  const [fit, setFit] = useState<MapFit>('meet');
  const [onlineBasemap, setOnlineBasemap] = useState<{
    url: string;
    centerLng: number;
    centerLat: number;
    wmZoom: number;
    width: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    setOnlineBasemap(null);
    if (mapMode !== 'ONLINE' || !event?.id) return undefined;
    let cancelled = false;
    let objectUrl: string | null = null;
    void fetchEventBasemapForAnalysis(event.id, event.course_revision)
      .then((res) => {
        if (cancelled || !res) return;
        objectUrl = URL.createObjectURL(res.blob);
        setOnlineBasemap({
          url: objectUrl,
          centerLng: res.centerLng,
          centerLat: res.centerLat,
          wmZoom: res.wmZoom,
          width: res.width,
          height: res.height,
        });
      })
      .catch(() => {
        // 静态底图不可用时自动回退至等距投影示意
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mapMode, event?.id, event?.course_revision]);

  if (mapMode === 'IMAGE') {
    const imageMeta = event?.image_meta ?? null;
    const projector = createImageProjector({
      registration,
      checkpoints: event?.checkpoints ?? [],
      imageMeta,
    });
    if (projector) {
      const pixelSize = Math.min(18, Math.max(6, projector.viewWidth / 120));
      return (
        <div
          className="grid gap-3"
          data-testid="coach-analysis-map"
          data-map-mode="IMAGE"
        >
          <MapStage
            bgUrl={imageUrl}
            viewWidth={projector.viewWidth}
            viewHeight={projector.viewHeight}
            ariaLabel="IMAGE 像素配准后的热力网格与轨迹叠图"
            fit={fit}
            onFitChange={setFit}
          >
              {imageUrl ? (
                <image
                  href={imageUrl}
                  x={0}
                  y={0}
                  width={projector.viewWidth}
                  height={projector.viewHeight}
                  preserveAspectRatio="none"
                />
              ) : (
                <rect
                  x={0}
                  y={0}
                  width={projector.viewWidth}
                  height={projector.viewHeight}
                  fill="var(--tactical-surface-2)"
                />
              )}
              {heatmap
                ? cells.map((cell) => {
                    const quad = projector.heatmapQuad(heatmap, cell);
                    if (!quad) return null;
                    return (
                      <polygon
                        key={cell.key}
                        data-heatmap-cell={cell.key}
                        points={quad
                          .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
                          .join(' ')}
                        fill={heatmapFill(cell.intensity)}
                      />
                    );
                  })
                : null}
              {previews.map((preview) => {
                const key = previewKey(preview);
                const points = buildPolylinePoints(
                  preview.points,
                  (lng, lat) => projector.toPixelWgs84(lng, lat),
                );
                if (!points) return null;
                const selected = key === selectedKey;
                return (
                  <polyline
                    key={key}
                    data-preview-key={key}
                    points={points}
                    fill="none"
                    stroke={selected ? '#a626aa' : 'rgba(16, 185, 129, 0.55)'}
                    strokeWidth={selected ? 3 : 1.5}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />
                );
              })}
              {hotspots.map((hotspot, index) => {
                const point = projector.toPixelGcj(hotspot.lng_gcj02, hotspot.lat_gcj02);
                if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
                return (
                  <g
                    key={`${hotspot.lng_gcj02}-${hotspot.lat_gcj02}-${index}`}
                    data-stop-hotspot={index}
                  >
                    <circle
                      cx={point.x}
                      cy={point.y}
                      r={pixelSize}
                      fill="rgba(239, 68, 68, 0.28)"
                      stroke="#ef4444"
                      strokeWidth={1.5}
                      vectorEffect="non-scaling-stroke"
                    />
                    <title>
                      {`停顿热点：${hotspot.count} 次，平均停留 ${formatPauseMs(hotspot.avg_pause_ms)}`}
                    </title>
                  </g>
                );
              })}
              <CheckpointMarkers
                checkpoints={event?.checkpoints}
                width={projector.viewWidth}
                height={projector.viewHeight}
              />
          </MapStage>
          <MapLegend showRegistration />
          <p className="text-xs leading-5 text-tactical-muted">
            IMAGE 底图按服务端像素配准矩阵叠加；预览轨迹为服务端抽稀结果，完整分段需按需加载。
          </p>
        </div>
      );
    }

    const width = imageMeta && imageMeta.width_px > 0 ? imageMeta.width_px : 1000;
    const height = imageMeta && imageMeta.height_px > 0 ? imageMeta.height_px : 1000;
    return (
      <div
        className="grid gap-3"
        data-testid="coach-analysis-map"
        data-map-mode="IMAGE-DEGRADED"
      >
        <MapStage
          bgUrl={imageUrl}
          viewWidth={width}
          viewHeight={height}
          ariaLabel="IMAGE 配准降级：仅展示图片底图与点位"
          fit={fit}
          onFitChange={setFit}
          overlay={
            <p
              data-testid="analysis-degraded-notice"
              className="absolute inset-x-3 bottom-3 rounded-lg border border-tactical-amber tac-control-surface px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
            >
              {registrationSummary.summary} 当前仅展示底图与点位，不叠加轨迹层。
            </p>
          }
        >
            {imageUrl ? (
              <image
                href={imageUrl}
                x={0}
                y={0}
                width={width}
                height={height}
                preserveAspectRatio="none"
              />
            ) : (
              <rect x={0} y={0} width={width} height={height} fill="var(--tactical-surface-2)" />
            )}
            <CheckpointMarkers checkpoints={event?.checkpoints} width={width} height={height} />
        </MapStage>
        <MapLegend showRegistration />
      </div>
    );
  }

  const frame = createAnalysisSchematicFrame(analysis);
  const projectGcj = onlineBasemap
    ? (lng: number, lat: number) => {
        const c = lngLatToWebMercatorPixel(onlineBasemap.centerLng, onlineBasemap.centerLat, onlineBasemap.wmZoom);
        const p = lngLatToWebMercatorPixel(lng, lat, onlineBasemap.wmZoom);
        return {
          x: p.x - c.x + onlineBasemap.width / 2,
          y: p.y - c.y + onlineBasemap.height / 2,
        };
      }
    : (lng: number, lat: number) => frame.project(lng, lat);
  const projectWgs = (lngWgs84: number, latWgs84: number) => {
    const [lng, lat] = wgs84ToGcj02(lngWgs84, latWgs84);
    return projectGcj(lng, lat);
  };
  const viewWidth = onlineBasemap ? onlineBasemap.width : frame.width;
  const viewHeight = onlineBasemap ? onlineBasemap.height : frame.height;
  const hotspotRadius = onlineBasemap
    ? Math.max(18, Math.min(34, viewWidth / 42))
    : Math.min(8, Math.max(2.5, Math.min(frame.width, frame.height) / 25));
  const checkpointRadius = onlineBasemap ? 14 : 2.2;
  return (
    <div className="grid gap-3" data-testid="coach-analysis-map" data-map-mode="ONLINE">
      <MapStage
        bgUrl={onlineBasemap?.url ?? null}
        viewWidth={viewWidth}
        viewHeight={viewHeight}
        ariaLabel={onlineBasemap ? '在线模式高德底图与热力网格轨迹叠图' : '在线模式热力网格与轨迹示意叠图'}
        fit={fit}
        onFitChange={setFit}
      >
          {onlineBasemap ? (
            <image
              href={onlineBasemap.url}
              x={0}
              y={0}
              width={onlineBasemap.width}
              height={onlineBasemap.height}
              preserveAspectRatio="none"
            />
          ) : (
            <rect x={0} y={0} width={viewWidth} height={viewHeight} fill="transparent" />
          )}
          {heatmap && analysis.heatmap
            ? cells.map((cell) => {
                const quad = heatmapCellQuad(
                  analysis.heatmap as NonNullable<typeof analysis.heatmap>,
                  cell,
                  projectGcj,
                );
                if (!quad) return null;
                return (
                  <polygon
                    key={cell.key}
                    data-heatmap-cell={cell.key}
                    points={quad
                      .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
                      .join(' ')}
                    fill={heatmapFill(cell.intensity)}
                  />
                );
              })
            : null}
          {previews.map((preview) => {
            const key = previewKey(preview);
            const points = buildPolylinePoints(preview.points, projectWgs);
            if (!points) return null;
            const selected = key === selectedKey;
            return (
              <polyline
                key={key}
                data-preview-key={key}
                points={points}
                fill="none"
                stroke={selected ? '#a626aa' : 'rgba(16, 185, 129, 0.72)'}
                strokeWidth={selected ? 2.5 : 1.5}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
          {hotspots.map((hotspot, index) => {
            const point = projectGcj(hotspot.lng_gcj02, hotspot.lat_gcj02);
            return (
              <g
                key={`${hotspot.lng_gcj02}-${hotspot.lat_gcj02}-${index}`}
                data-stop-hotspot={index}
              >
                <circle
                  cx={point.x}
                  cy={point.y}
                  r={hotspotRadius}
                  fill="rgba(239, 68, 68, 0.28)"
                  stroke="#ef4444"
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                />
                <title>
                  {`停顿热点：${hotspot.count} 次，平均停留 ${formatPauseMs(hotspot.avg_pause_ms)}`}
                </title>
              </g>
            );
          })}
          {(event?.checkpoints ?? []).map((checkpoint) => {
            if (checkpoint.lng_gcj02 == null || checkpoint.lat_gcj02 == null) return null;
            const point = projectGcj(checkpoint.lng_gcj02, checkpoint.lat_gcj02);
            return (
              <circle
                key={`cp-${checkpoint.id}`}
                cx={point.x}
                cy={point.y}
                r={checkpointRadius}
                fill="none"
                stroke="#a626aa"
                strokeWidth={onlineBasemap ? 2 : 1}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
      </MapStage>
      <MapLegend showRegistration={false} />
      <p className="text-xs leading-5 text-tactical-muted">
        {onlineBasemap
          ? '已叠加高德静态底图（按 Web 墨卡托精确对齐热力网格、轨迹与点位）。'
          : '在线底图模式按 GCJ-02 经纬度等距投影作趋势示意；图片底图模式将按服务端像素配准矩阵叠加到图片底图。'}
      </p>
    </div>
  );
}
