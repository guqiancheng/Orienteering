import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Minus, Plus, Search } from 'lucide-react';

import type { LngLat } from '../../shared/geo/haversine';
import { Button } from '../../shared/ui';
import {
  loadAmap,
  searchPlaces,
  type AmapClickEvent,
  type AmapCircle,
  type AmapMap,
  type AmapMarker,
  type AmapNamespace,
  type AmapOverlay,
  type AmapPolyline,
  type AmapPoi,
} from '../amap';
import { fitRouteView } from './mapFit';
import { courseDisplaySegments, courseRoute, pointLabel, type CourseModel, type CoursePoint } from './model';
import './course-map.css';

export type MapMode = 'standard' | 'satellite';

export interface CourseMapProps {
  model: CourseModel;
  allowedRadiusM: number;
  selectedId: string | null;
  mapMode: MapMode;
  /** Increment to fit the viewport to every point. */
  fitToken: number;
  defaultCenter: LngLat;
  /** Production AMap proxy host; development keeps using the security code. */
  amapServiceHost?: string;
  onMapClick: (lngLat: LngLat) => void;
  onSelect: (id: string) => void;
  onDragPoint: (id: string, lngLat: LngLat) => void;
}

type LoadStatus = 'loading' | 'ready' | 'error';

interface Overlays {
  markers: Map<string, AmapMarker>;
  circles: AmapCircle[];
  polylines: AmapPolyline[];
}

const EMPTY_OVERLAYS: Overlays = { markers: new Map(), circles: [], polylines: [] };

/** ISSprOM course purple shared with the MapStudio symbols and route legs. */
export const COURSE_PURPLE = '#a626aa';

/** Largest outer ring radius (9) plus half of the 2.1 px stroke, in CSS pixels. */
const MARKER_RADIUS_PX = 10;
/** Gap between the marker outline and the route polyline. */
const MARKER_GAP_PX = 2;

function metersPerPixelAt(latDeg: number, zoom: number): number {
  return (156543.03392 * Math.cos((latDeg * Math.PI) / 180)) / 2 ** zoom;
}

function markerLabel(model: CourseModel, point: CoursePoint): string {
  const index = model.controls.findIndex((control) => control.id === point.id);
  return String(index + 1);
}

function markerTitle(model: CourseModel, point: CoursePoint): string {
  const label = pointLabel(model, point);
  return point.code ? `${label} · 符号 ${point.code}` : label;
}

function markerClassName(kind: CoursePoint['kind'], selected = false): string {
  return [
    'oe-marker',
    `oe-marker--${kind.toLowerCase()}`,
    selected ? 'oe-marker--selected' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function symbolSvg(kind: CoursePoint['kind']): string {
  // Geometry mirrors MapStudio paperEngine.createPointObject:
  // start triangle circumradius 6.8, control ring 9, finish rings 9 / 5.6.
  const shapes = {
    START: '<path d="M16 9.2L21.89 19.4L10.11 19.4Z" />',
    CONTROL: '<circle cx="16" cy="16" r="9" />',
    FINISH: '<circle cx="16" cy="16" r="9" /><circle cx="16" cy="16" r="5.6" />',
  }[kind];
  return `<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true">${shapes}</svg>`;
}

export function CoursePointSymbol({
  kind,
  controlNumber,
  selected = false,
}: {
  kind: CoursePoint['kind'];
  controlNumber?: number;
  selected?: boolean;
}) {
  return (
    <span className="oe-list-symbol" aria-hidden="true">
      <span className={markerClassName(kind, selected)}>
        <span
          className="oe-marker__shape"
          dangerouslySetInnerHTML={{ __html: symbolSvg(kind) }}
        />
        {kind === 'CONTROL' ? (
          <span className="oe-marker__label">{controlNumber}</span>
        ) : null}
      </span>
    </span>
  );
}

/**
 * Fits the map viewport to all route points.  Coordinates come straight from
 * the route model, so the result never depends on whether newly added overlays
 * have finished painting; a degenerate single point keeps a readable zoom.
 */
function applyRouteFit(
  map: AmapMap,
  sdk: AmapNamespace,
  model: CourseModel,
  container: HTMLDivElement | null,
  immediately: boolean,
): boolean {
  const route = courseRoute(model);
  if (route.length === 0) return false;
  const points: LngLat[] = route.map((point) => [point.lng, point.lat]);
  const fit = fitRouteView(
    points,
    { width: container?.clientWidth ?? 0, height: container?.clientHeight ?? 0 },
    64,
  );
  if (!fit) return false;
  if (!fit.single && sdk.Bounds && typeof map.setBounds === 'function') {
    const lngs = points.map(([lng]) => lng);
    const lats = points.map(([, lat]) => lat);
    try {
      map.setBounds(
        new sdk.Bounds([Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]),
        immediately,
        [64, 64, 64, 64],
      );
      return true;
    } catch {
      // Some SDK builds reject Bounds construction; use explicit zoom instead.
    }
  }
  map.setZoomAndCenter(fit.zoom, [fit.center[0], fit.center[1]], immediately);
  return true;
}

function buildMarkerContent(
  model: CourseModel,
  point: CoursePoint,
  selected: boolean,
): HTMLElement {
  const element = document.createElement('div');
  element.className = markerClassName(point.kind, selected);
  element.title = markerTitle(model, point);

  const shape = document.createElement('span');
  shape.className = 'oe-marker__shape';
  // The kind only selects static SVG above; no user content is interpolated.
  shape.innerHTML = symbolSvg(point.kind);
  element.append(shape);

  if (point.kind === 'CONTROL') {
    const label = document.createElement('span');
    label.className = 'oe-marker__label';
    label.textContent = markerLabel(model, point);
    element.append(label);
  }
  return element;
}

/**
 * AMap-backed editing surface.  All map side effects live here; the editor
 * panel stays usable as the text alternative for the map canvas.
 */
export function CourseMap({
  model,
  allowedRadiusM,
  selectedId,
  mapMode,
  fitToken,
  defaultCenter,
  amapServiceHost,
  onMapClick,
  onSelect,
  onDragPoint,
}: CourseMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<AmapMap | null>(null);
  const sdkRef = useRef<AmapNamespace | null>(null);
  const overlaysRef = useRef<Overlays>(EMPTY_OVERLAYS);
  const didInitialFit = useRef(false);
  const pendingFitRef = useRef(false);
  const searchMarkerRef = useRef<AmapMarker | null>(null);
  const searchRequestRef = useRef(0);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [errorMessage, setErrorMessage] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [zoom, setZoom] = useState(17);
  const [keyword, setKeyword] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<AmapPoi[]>([]);
  const [searchMessage, setSearchMessage] = useState('');
  const instructionsId = useId();

  const callbacksRef = useRef({ onMapClick, onSelect, onDragPoint });
  callbacksRef.current = { onMapClick, onSelect, onDragPoint };

  const handleMapClick = useCallback((event: AmapClickEvent) => {
    callbacksRef.current.onMapClick([event.lnglat.lng, event.lnglat.lat]);
  }, []);

  const handleZoomEnd = useCallback(() => {
    const map = mapRef.current;
    if (map) setZoom(map.getZoom());
  }, []);

  const runSearch = async () => {
    const sdk = sdkRef.current;
    if (!sdk || status !== 'ready' || searching) return;
    const trimmed = keyword.trim();
    const requestId = searchRequestRef.current + 1;
    searchRequestRef.current = requestId;
    if (!trimmed) {
      setSearchResults([]);
      setSearchMessage('请输入要搜索的地点关键词。');
      return;
    }
    setSearching(true);
    setSearchMessage('');
    try {
      const outcome = await searchPlaces(sdk, trimmed);
      if (requestId !== searchRequestRef.current) return;
      if (outcome.error) {
        setSearchResults([]);
        setSearchMessage(outcome.error);
      } else if (outcome.empty || outcome.pois.length === 0) {
        setSearchResults([]);
        setSearchMessage('未找到匹配地点，请更换关键词后重试。');
      } else {
        setSearchResults(outcome.pois);
        setSearchMessage(`找到 ${outcome.pois.length} 个候选地点，点击即可在地图上定位。`);
      }
    } catch (error) {
      if (requestId !== searchRequestRef.current) return;
      setSearchResults([]);
      setSearchMessage(
        error instanceof Error ? `地点搜索失败：${error.message}` : '地点搜索失败，请稍后重试。',
      );
    } finally {
      if (requestId === searchRequestRef.current) setSearching(false);
    }
  };

  /** Moves the viewport and shows a temporary marker; never edits the route. */
  const locatePoi = (poi: AmapPoi) => {
    const map = mapRef.current;
    const sdk = sdkRef.current;
    const location = poi.location;
    if (!map || !sdk || !location) return;
    if (searchMarkerRef.current) {
      map.remove([searchMarkerRef.current]);
      searchMarkerRef.current = null;
    }
    map.setZoomAndCenter(16, [location.lng, location.lat], true);
    const marker = new sdk.Marker({
      position: [location.lng, location.lat],
      anchor: 'bottom-center',
      zIndex: 90,
      title: poi.name,
    });
    map.add([marker]);
    searchMarkerRef.current = marker;
    setSearchResults([]);
    setSearchMessage(`已定位到「${poi.name}」（临时标记，不会添加为路线点位）。`);
  };

  const centerLng = defaultCenter[0];
  const centerLat = defaultCenter[1];
  const referenceLat = courseRoute(model)[0]?.lat ?? centerLat;
  const trimM = useMemo(
    () => (MARKER_RADIUS_PX + MARKER_GAP_PX) * metersPerPixelAt(referenceLat, zoom),
    [referenceLat, zoom],
  );

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setErrorMessage('');

    loadAmap(amapServiceHost ? { serviceHost: amapServiceHost } : {})
      .then((sdk) => {
        if (cancelled || !containerRef.current) return;
        sdkRef.current = sdk;
        const map = new sdk.Map(containerRef.current, {
          viewMode: '2D',
          zoom: 17,
          center: [centerLng, centerLat],
          resizeEnable: true,
          dragEnable: true,
          keyboardEnable: true,
          scrollWheel: true,
          doubleClickZoom: true,
          showLabel: true,
        });
        map.on('click', handleMapClick);
        map.on('zoomend', handleZoomEnd);
        mapRef.current = map;
        setZoom(map.getZoom());
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setStatus('error');
        setErrorMessage(error instanceof Error ? error.message : '高德地图加载失败。');
      });

    return () => {
      cancelled = true;
      const map = mapRef.current;
      if (map) {
        map.off('click', handleMapClick);
        map.off('zoomend', handleZoomEnd);
        map.destroy();
      }
      mapRef.current = null;
      sdkRef.current = null;
      overlaysRef.current = EMPTY_OVERLAYS;
      searchMarkerRef.current = null;
      didInitialFit.current = false;
    };
  }, [centerLng, centerLat, amapServiceHost, handleMapClick, handleZoomEnd, loadAttempt]);

  useEffect(() => {
    const map = mapRef.current;
    const sdk = sdkRef.current;
    if (!map || !sdk || status !== 'ready') return;

    const previous = overlaysRef.current;
    previous.markers.forEach((marker) => map.remove([marker]));
    if (previous.circles.length > 0) map.remove(previous.circles);
    if (previous.polylines.length > 0) map.remove(previous.polylines);

    const route = courseRoute(model);
    const circles = route.map(
      (point) =>
        new sdk.Circle({
          center: [point.lng, point.lat],
          radius: Math.max(1, allowedRadiusM),
          strokeColor: '#465f59',
          strokeWeight: 1,
          strokeOpacity: 0.9,
          strokeStyle: 'dashed',
          strokeDasharray: [8, 6],
          fillColor: '#465f59',
          fillOpacity: 0.04,
          zIndex: 10,
        }),
    );
    // Route legs stop at the control circle instead of its centre (PRD 3.1).
    const polylines = courseDisplaySegments(model, trimM).map(
      (segment) =>
        new sdk.Polyline({
          path: [segment.from, segment.to],
          strokeColor: COURSE_PURPLE,
          strokeWeight: 3,
          strokeOpacity: 0.9,
          lineJoin: 'round',
          showDir: true,
          zIndex: 60,
        }),
    );
    const markers = route.map((point) => {
      const marker = new sdk.Marker({
        position: [point.lng, point.lat],
        anchor: 'center',
        draggable: true,
        cursor: 'grab',
        zIndex: point.kind === 'CONTROL' ? 110 : 120,
        content: buildMarkerContent(model, point, point.id === selectedId),
      });
      marker.on('click', () => callbacksRef.current.onSelect(point.id));
      marker.on('dragend', () => {
        const position = marker.getPosition();
        callbacksRef.current.onDragPoint(point.id, [position.lng, position.lat]);
      });
      return marker;
    });

    const overlays: AmapOverlay[] = [...markers, ...circles, ...polylines];
    map.add(overlays);

    overlaysRef.current = {
      markers: new Map(route.map((point, index) => [point.id, markers[index]])),
      circles,
      polylines,
    };
  }, [model, allowedRadiusM, selectedId, status, trimM]);

  useEffect(() => {
    const map = mapRef.current;
    const sdk = sdkRef.current;
    if (!map || !sdk || status !== 'ready') return;
    map.setLayers([
      mapMode === 'satellite' ? new sdk.TileLayer.Satellite() : new sdk.TileLayer(),
    ]);
  }, [mapMode, status]);

  useEffect(() => {
    if (fitToken === 0) return;
    pendingFitRef.current = true;
  }, [fitToken]);

  useEffect(() => {
    if (status !== 'ready' || !pendingFitRef.current) return;
    const map = mapRef.current;
    const sdk = sdkRef.current;
    if (!map || !sdk) return;
    pendingFitRef.current = false;
    // Declared after the overlay effect, so markers are already added; fitting
    // still reads coordinates from the model and works even if paint lags.
    applyRouteFit(map, sdk, model, containerRef.current, true);
  }, [fitToken, status, model]);

  useEffect(() => {
    if (status !== 'ready' || didInitialFit.current) return;
    const map = mapRef.current;
    const sdk = sdkRef.current;
    if (!map || !sdk) return;
    if (applyRouteFit(map, sdk, model, containerRef.current, true)) {
      didInitialFit.current = true;
    }
  }, [status, model]);

  const routeIsEmpty = courseRoute(model).length === 0;

  return (
    <div className="relative h-full min-h-[320px] w-full overflow-hidden bg-[#dfe8e0]">
      <div
        ref={containerRef}
        className="absolute inset-0"
        role="region"
        aria-label="高德地图选点区域"
        aria-describedby={instructionsId}
      />
      <p id={instructionsId} className="sr-only">
        地图用于放置和拖动起点、打卡点与终点。紫色实线为路线点位，灰色虚线圆为 GPS
        容许范围。全部点位、坐标与插入删除操作也可在右侧点位列表中用按钮完成。
      </p>

      {status === 'loading' ? (
        <div
          className="absolute inset-0 grid place-items-center bg-[var(--tactical-glass-strong,rgba(10,22,27,0.86))] backdrop-blur-xl"
          aria-busy="true"
        >
          <p className="text-sm font-bold text-tactical-ink">正在加载高德地图…</p>
        </div>
      ) : null}

      {status === 'error' ? (
        <div
          role="alert"
          className="absolute inset-0 grid place-items-center bg-[var(--tactical-glass-strong,rgba(17,19,24,0.88))] p-6 backdrop-blur-sm"
        >
          <div className="max-w-sm text-center">
            <p className="text-base font-bold text-tactical-danger">地图加载失败</p>
            <p className="mt-2 text-sm leading-6 text-tactical-muted">{errorMessage}</p>
            <Button
              variant="secondary"
              className="mt-4"
              onClick={() => setLoadAttempt((attempt) => attempt + 1)}
            >
              重试加载
            </Button>
          </div>
        </div>
      ) : null}

      {status === 'ready' ? (
        <>
          <div className="absolute right-3 top-3 z-20 w-[min(320px,calc(100%-1.5rem))]">
            <form
              role="search"
              aria-label="搜索地点并定位"
              className="flex items-center gap-1.5 rounded-xl border border-tactical-border bg-tactical-glass p-1.5 shadow-lg backdrop-blur-xl"
              onSubmit={(event) => {
                event.preventDefault();
                void runSearch();
              }}
            >
              <input
                type="search"
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索地点并定位（不落点）"
                aria-label="搜索地点关键词"
                data-testid="course-search-input"
                className="min-h-9 min-w-0 flex-1 rounded-lg border border-tactical-border tac-control-surface px-2.5 text-sm text-tactical-ink placeholder:text-tactical-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
              />
              <Button
                type="submit"
                variant="secondary"
                className="!min-h-9 shrink-0 !px-3 text-xs"
                disabled={searching}
                data-testid="course-search-submit"
              >
                <Search size={15} aria-hidden="true" />
                {searching ? '搜索中…' : '搜索'}
              </Button>
            </form>
            {searchMessage ? (
              <p
                role="status"
                className="mt-1.5 rounded-lg border border-tactical-border bg-tactical-glass px-2.5 py-1.5 text-xs leading-5 text-tactical-ink shadow backdrop-blur-xl"
              >
                {searchMessage}
              </p>
            ) : null}
            {searchResults.length > 0 ? (
              <ul
                data-testid="course-search-results"
                className="mt-1.5 max-h-60 overflow-y-auto rounded-xl border border-tactical-border bg-tactical-glass p-1 text-sm shadow-xl backdrop-blur-xl"
              >
                {searchResults.map((poi, index) => (
                  <li key={poi.id ?? `${poi.name}-${index}`}>
                    <button
                      type="button"
                      className="block w-full rounded-lg px-2.5 py-2 text-left text-tactical-ink transition-colors hover:bg-tactical-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                      onClick={() => locatePoi(poi)}
                    >
                      <span className="block text-xs font-bold">{poi.name}</span>
                      {poi.address ? (
                        <span className="block text-[11px] leading-4 text-tactical-muted">
                          {poi.address}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className="absolute bottom-3 left-3 z-10 flex flex-col gap-2">
            <Button
              variant="secondary"
              className="!min-h-0 !p-0 h-12 w-12"
              aria-label="放大地图"
              onClick={() => mapRef.current?.zoomIn()}
            >
              <Plus size={20} aria-hidden="true" />
            </Button>
            <Button
              variant="secondary"
              className="!min-h-0 !p-0 h-12 w-12"
              aria-label="缩小地图"
              onClick={() => mapRef.current?.zoomOut()}
            >
              <Minus size={20} aria-hidden="true" />
            </Button>
          </div>
          {routeIsEmpty ? (
            <p className="pointer-events-none absolute inset-x-0 bottom-6 mx-auto w-fit rounded-full border border-tactical-border bg-tactical-glass px-4 py-2 text-sm font-bold text-tactical-ink shadow backdrop-blur">
              点击地图放置第一个打卡点
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
