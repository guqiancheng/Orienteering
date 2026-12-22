import { useEffect, useState } from 'react';
import { fetchEventRoutePreviewMap, type AdminEventDetail } from './adminApi';
import { formatMeters } from './view';

type Point = { x: number; y: number; kind: 'START' | 'CONTROL' | 'FINISH'; seq: number };

/** Only join adjacent points with known positions; never invent missing route legs. */
export function projectRoute(event: AdminEventDetail): Array<Point | null> {
  const checkpoints = [...(event.checkpoints ?? [])].sort((a, b) => a.seq - b.seq);
  const imageAspect = event.image_meta && event.image_meta.height_px > 0
    ? event.image_meta.width_px / event.image_meta.height_px : 1;
  const latitude = checkpoints.find((point) => point.lat_gcj02 != null)?.lat_gcj02 ?? 0;
  const xScale = event.map_mode === 'IMAGE' ? imageAspect : Math.cos(latitude * Math.PI / 180);
  const raw = checkpoints.map((point) => {
    const x = event.map_mode === 'IMAGE' ? point.image_marker?.x : point.lng_gcj02;
    const y = event.map_mode === 'IMAGE' ? point.image_marker?.y : point.lat_gcj02;
    return x != null && y != null && Number.isFinite(x) && Number.isFinite(y)
      ? { x: x * xScale, y: event.map_mode === 'IMAGE' ? y : -y, kind: point.kind, seq: point.seq }
      : null;
  });
  const valid = raw.filter((point): point is Point => point !== null);
  if (!valid.length) return raw;
  const minX = Math.min(...valid.map((p) => p.x));
  const maxX = Math.max(...valid.map((p) => p.x));
  const minY = Math.min(...valid.map((p) => p.y));
  const maxY = Math.max(...valid.map((p) => p.y));
  const unitsPerPixel = Math.max((maxX - minX) / 260, (maxY - minY) / 160, 0.000001);
  return raw.map((point) => point && ({ ...point, x: 160 + (point.x - (minX + maxX) / 2) / unitsPerPixel, y: 100 + (point.y - (minY + maxY) / 2) / unitsPerPixel }));
}

type RoutePreviewFit = 'meet' | 'slice';

export function RoutePreview({ event }: { event: AdminEventDetail }) {
  const points = projectRoute(event);
  const known = points.filter((point): point is Point => point !== null);
  const [mapUrl, setMapUrl] = useState<string | null>(null);
  const [fit, setFit] = useState<RoutePreviewFit>('meet');

  useEffect(() => {
    setMapUrl(null);
    setFit('meet');
    if (event.map_mode !== 'ONLINE' || known.length === 0) return undefined;

    let cancelled = false;
    let objectUrl: string | null = null;
    void fetchEventRoutePreviewMap(event.id, event.course_revision)
      .then((blob) => {
        if (cancelled || !blob) return;
        objectUrl = URL.createObjectURL(blob);
        setMapUrl(objectUrl);
      })
      .catch(() => {
        // 离线或静态底图不可用时自动回退至 SVG 示意
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [event.id, event.map_mode, event.course_revision, known.length]);

  return (
    <section aria-labelledby="route-preview-title" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="route-preview-title" className="text-xl font-bold">路线态势预览</h2>
        <span className="text-sm text-tactical-muted tabular-nums">
          总长 {formatMeters(event.total_distance_m)} ·{' '}
          {event.basemap_meta?.scale_denominator
            ? `原图比例 1:${event.basemap_meta.scale_denominator}`
            : mapUrl
              ? '高德底图预览'
              : '比例尺未提供'}
        </span>
      </div>
      {mapUrl ? (
        <div
          data-testid="route-preview-stage"
          data-fit={fit}
          className={`relative w-full overflow-hidden rounded-xl border border-tactical-border tac-glass-nested ${
            fit === 'slice' ? 'h-[460px]' : ''
          }`}
        >
          <div
            aria-hidden="true"
            data-testid="route-preview-backdrop"
            className="pointer-events-none absolute inset-0"
            style={{
              backgroundImage: `url("${mapUrl}")`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
              filter: 'blur(18px) saturate(0.9)',
              transform: 'scale(1.2)',
              opacity: 0.55,
            }}
          />
          <img
            src={mapUrl}
            alt={`路线高德底图预览，共 ${known.length} 个点`}
            className={
              fit === 'meet'
                ? 'relative mx-auto block w-full object-contain'
                : 'relative block h-full w-full object-cover'
            }
            style={fit === 'meet' ? { maxHeight: 460 } : undefined}
          />
          <button
            type="button"
            data-testid="route-preview-fit-toggle"
            aria-label={
              fit === 'meet' ? '当前：完整适应，点击切换为铺满视口' : '当前：铺满视口，点击切换为完整适应'
            }
            onClick={() => setFit((current) => (current === 'meet' ? 'slice' : 'meet'))}
            className="absolute right-2 top-2 z-10 rounded-md border border-tactical-border tac-control-surface px-2 py-1 text-xs font-bold text-tactical-ink hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
          >
            {fit === 'meet' ? '铺满视口' : '完整适应'}
          </button>
        </div>
      ) : known.length ? (
        <svg viewBox="0 0 320 200" role="img" aria-label={`路线点位示意，已定位 ${known.length} / ${points.length} 个点`} className="w-full rounded-xl border border-tactical-border tac-glass-nested" style={{ maxHeight: 360 }}>
          {points.map((point, index) => { const prev = points[index - 1]; return point && prev ? <line key={`leg-${index}`} x1={prev.x} y1={prev.y} x2={point.x} y2={point.y} stroke="var(--tactical-accent-iof)" strokeWidth="1.6" /> : null; })}
          {known.map((point, index) => <g key={`${point.seq}-${index}`} fill="none" stroke="var(--tactical-accent-iof)" strokeWidth="2">{point.kind === 'START' ? <polygon points={`${point.x},${point.y - 6} ${point.x - 6},${point.y + 5} ${point.x + 6},${point.y + 5}`} /> : <><circle cx={point.x} cy={point.y} r="5" />{point.kind === 'FINISH' && <circle cx={point.x} cy={point.y} r="2.5" />}</>}<text x={point.x + 7} y={point.y - 5} fill="var(--tactical-ink)" stroke="none" fontSize="8">{point.seq}</text></g>)}
        </svg>
      ) : (
        <p className="rounded-xl border border-dashed border-tactical-border p-6 text-sm text-tactical-muted">暂无可预览的路线点位。</p>
      )}
      <p className="text-xs leading-5 text-tactical-muted">
        {mapUrl
          ? '高德静态底图预览（含路线连线与点位编号），正式打印请使用制图台出图产物。'
          : '点位相对位置示意，非打印地图；缺失坐标的路段不会连接。'}
      </p>
    </section>
  );
}
