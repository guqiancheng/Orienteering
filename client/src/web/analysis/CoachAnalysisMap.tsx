import { useMemo } from 'react';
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
  map_mode: 'ONLINE' | 'IMAGE';
  checkpoints?: Checkpoint[];
  image_meta?: ImageMeta | null;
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
        <span className="h-2.5 w-2.5 rounded-full border border-tactical-danger bg-tactical-surface-2" />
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
          <div className="relative overflow-hidden rounded-xl border border-tactical-border bg-tactical-surface-2">
            <svg
              viewBox={`0 0 ${projector.viewWidth} ${projector.viewHeight}`}
              role="img"
              aria-label="IMAGE 像素配准后的热力网格与轨迹叠图"
              className="block h-auto w-full"
              style={{ maxHeight: 560 }}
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
            </svg>
          </div>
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
        <div className="relative overflow-hidden rounded-xl border border-tactical-border bg-tactical-surface-2">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label="IMAGE 配准降级：仅展示图片底图与点位"
            className="block h-auto w-full"
            style={{ maxHeight: 560 }}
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
          </svg>
          <p
            data-testid="analysis-degraded-notice"
            className="absolute inset-x-3 bottom-3 rounded-lg border border-tactical-amber bg-tactical-surface-2 px-3 py-2 text-xs leading-5 font-bold text-tactical-amber"
          >
            {registrationSummary.summary} 当前仅展示底图与点位，不叠加轨迹层。
          </p>
        </div>
        <MapLegend showRegistration />
      </div>
    );
  }

  const frame = createAnalysisSchematicFrame(analysis);
  const projectWgs = (lngWgs84: number, latWgs84: number) => {
    const [lng, lat] = wgs84ToGcj02(lngWgs84, latWgs84);
    return frame.project(lng, lat);
  };
  const hotspotRadius = Math.min(8, Math.max(2.5, Math.min(frame.width, frame.height) / 25));
  return (
    <div className="grid gap-3" data-testid="coach-analysis-map" data-map-mode="ONLINE">
      <div className="relative overflow-hidden rounded-xl border border-tactical-border bg-tactical-surface-2">
        <svg
          viewBox={`0 0 ${frame.width} ${frame.height}`}
          role="img"
          aria-label="在线模式热力网格与轨迹示意叠图"
          className="block h-auto w-full"
          style={{ maxHeight: 560 }}
        >
          <rect x={0} y={0} width={frame.width} height={frame.height} fill="transparent" />
          {heatmap && analysis.heatmap
            ? cells.map((cell) => {
                const quad = heatmapCellQuad(
                  analysis.heatmap as NonNullable<typeof analysis.heatmap>,
                  cell,
                  (lng, lat) => frame.project(lng, lat),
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
                stroke={selected ? '#a626aa' : 'rgba(16, 185, 129, 0.65)'}
                strokeWidth={selected ? 2 : 1}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
          {hotspots.map((hotspot, index) => {
            const point = frame.project(hotspot.lng_gcj02, hotspot.lat_gcj02);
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
                  strokeWidth={1}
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
            const point = frame.project(checkpoint.lng_gcj02, checkpoint.lat_gcj02);
            return (
              <circle
                key={`cp-${checkpoint.id}`}
                cx={point.x}
                cy={point.y}
                r={2.2}
                fill="none"
                stroke="#a626aa"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
        </svg>
      </div>
      <MapLegend showRegistration={false} />
      <p className="text-xs leading-5 text-tactical-muted">
        在线底图模式按 GCJ-02 经纬度等距投影作趋势示意；IMAGE 模式将按服务端像素配准矩阵叠加到图片底图。
      </p>
    </div>
  );
}
