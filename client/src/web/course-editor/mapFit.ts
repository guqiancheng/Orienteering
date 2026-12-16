import type { LngLat } from '../../shared/geo/haversine';

export interface GeoBounds {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

export interface MapViewport {
  width: number;
  height: number;
}

export interface RouteFitView {
  center: LngLat;
  zoom: number;
  /** True when every point shares the same coordinate. */
  single: boolean;
}

const TILE_SIZE = 256;
const MIN_FIT_ZOOM = 3;
const MAX_FIT_ZOOM = 18;
const SINGLE_POINT_ZOOM = 17;
const MAX_MERCATOR_LAT = 85.05112878;

/** Axis-aligned GCJ-02 bounds of the valid coordinates; null when none are usable. */
export function boundsOfLngLats(points: readonly LngLat[]): GeoBounds | null {
  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lng, lat] of points) {
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    minLng = Math.min(minLng, lng);
    maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  }
  if (!Number.isFinite(minLng) || !Number.isFinite(minLat)) return null;
  return { minLng, minLat, maxLng, maxLat };
}

/** Web-Mercator latitude (radians) as a fraction-free ordinate. */
function mercatorY(latDeg: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, latDeg));
  const rad = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

/**
 * Computes the center and integer zoom that fits every route point inside the
 * map viewport with the given padding.  Used as an explicit fallback (and as
 * the single-point path) for the AMap-backed course map so fitting never
 * depends on overlay bookkeeping.
 */
export function fitRouteView(
  points: readonly LngLat[],
  viewport: MapViewport,
  padding = 64,
): RouteFitView | null {
  const bounds = boundsOfLngLats(points);
  if (!bounds) return null;
  const center: LngLat = [
    (bounds.minLng + bounds.maxLng) / 2,
    (bounds.minLat + bounds.maxLat) / 2,
  ];
  const samePoint = bounds.minLng === bounds.maxLng && bounds.minLat === bounds.maxLat;
  if (samePoint) return { center, zoom: SINGLE_POINT_ZOOM, single: true };

  const width = viewport.width > 0 ? viewport.width : 800;
  const height = viewport.height > 0 ? viewport.height : 600;
  const availableWidth = Math.max(1, width - padding * 2);
  const availableHeight = Math.max(1, height - padding * 2);

  const lngSpanPxAtZoom0 = ((bounds.maxLng - bounds.minLng) / 360) * TILE_SIZE;
  const latSpanPxAtZoom0 =
    (Math.abs(mercatorY(bounds.maxLat) - mercatorY(bounds.minLat)) / (2 * Math.PI)) * TILE_SIZE;

  const zoomX = lngSpanPxAtZoom0 > 1e-9 ? Math.log2(availableWidth / lngSpanPxAtZoom0) : Infinity;
  const zoomY = latSpanPxAtZoom0 > 1e-9 ? Math.log2(availableHeight / latSpanPxAtZoom0) : Infinity;
  const raw = Math.min(zoomX, zoomY, MAX_FIT_ZOOM);
  const zoom = Math.max(MIN_FIT_ZOOM, Math.floor(raw));
  return { center, zoom, single: false };
}
