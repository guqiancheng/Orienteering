/**
 * Pure geometry and draft helpers of the IMAGE-mode course editor.
 *
 * The picture is stored normalised (0..1 of the EXIF-normalised image), so
 * every helper here works in normalised units and only converts to printed
 * millimetres when the backend contract requires it: leg-label drag offsets
 * (`ImageMarker.label_dx_mm` / `label_dy_mm`) are printed millimetres, while
 * the rendered page always fits the picture into a 180 mm square
 * (`render_map.plan_image_layout`). Keeping the conversion pure makes the
 * editor testable without a DOM.
 */

import type { components } from '../../shared/api/schema';

type Checkpoint = components['schemas']['CheckpointResponse'];

export type ImageMarker = components['schemas']['ImageMarker'];
export type ImageMarkerInput = components['schemas']['ImageMarkerInput'];
export type ImageCoursePointInput = components['schemas']['ImageCoursePointInput'];
export type DistanceStyle = components['schemas']['DistanceStyle'];

/** Printed map square used by both ONLINE and IMAGE pages (TECH_PLAN §4.3). */
const MAP_SIZE_MM = 180;
/** Distance of an automatic leg label from the leg line, in printed millimetres. */
const LEG_LABEL_OFFSET_MM = 2.6;
const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const MIN_LABEL_OFFSET_MM = -100;
const MAX_LABEL_OFFSET_MM = 100;

export type ImagePointKind = 'START' | 'CONTROL' | 'FINISH';

export interface ImagePoint {
  /** Stable checkpoint id owned by the backend. */
  id: number;
  kind: ImagePointKind;
  seq: number;
  code: string | null;
  /** List label, e.g. `起点` / `第 3 点` / `终点`. */
  label: string;
  /** Printed short label used by the missing-centre warning (`起`/`03`/`终`). */
  shortLabel: string;
  marker: ImageMarker | null;
}

export interface ImageLeg {
  from: ImagePoint;
  to: ImagePoint;
}

export interface PrintedSize {
  widthMm: number;
  heightMm: number;
}

export interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface StageSize {
  width: number;
  height: number;
}

export interface Viewport {
  zoom: number;
  panX: number;
  panY: number;
}

export const DEFAULT_DISTANCE_STYLE: DistanceStyle = {
  font_size_pt: 8,
  color: '#111111',
  stroke_color: '#FFFFFF',
  stroke_width_px: 2,
  backdrop: 'LIGHT',
  show_leg_table: true,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const result = Math.min(max, Math.max(min, value));
  // Avoid the `-0` that `Math.max(-0, 0)` produces; it breaks strict equality.
  return result === 0 ? 0 : result;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Ordered editor points; the printed control number follows the running order. */
export function imagePointsFromCheckpoints(checkpoints: readonly Checkpoint[]): ImagePoint[] {
  const ordered = [...checkpoints].sort((a, b) => a.seq - b.seq);
  let controlIndex = 0;
  return ordered.map((checkpoint) => {
    const kind: ImagePointKind = checkpoint.kind;
    let label = '打卡点';
    let shortLabel = String(checkpoint.seq).padStart(2, '0');
    if (kind === 'START') {
      label = '起点';
      shortLabel = '起';
    } else if (kind === 'FINISH') {
      label = '终点';
      shortLabel = '终';
    } else {
      controlIndex += 1;
      label = `第 ${controlIndex} 点`;
    }
    return {
      id: checkpoint.id,
      kind,
      seq: checkpoint.seq,
      code: checkpoint.code ?? null,
      label,
      shortLabel,
      marker: checkpoint.image_marker ?? null,
    };
  });
}

export function imageLegs(points: readonly ImagePoint[]): ImageLeg[] {
  const legs: ImageLeg[] = [];
  for (let index = 0; index + 1 < points.length; index += 1) {
    legs.push({ from: points[index], to: points[index + 1] });
  }
  return legs;
}

/** Printed labels of the points whose centre is still unmarked (backend order). */
export function missingMarkerLabels(points: readonly ImagePoint[]): string[] {
  return points.filter((point) => point.marker === null).map((point) => point.shortLabel);
}

export type ImageCourseStatus = 'EMPTY' | 'MISSING' | 'READY';

/**
 * Real readiness of the image course: an empty route is not "all marked", and
 * only a non-empty route whose every point owns a centre is ready to render.
 */
export function imageCourseStatus(points: readonly ImagePoint[]): ImageCourseStatus {
  if (points.length === 0) return 'EMPTY';
  return points.some((point) => point.marker === null) ? 'MISSING' : 'READY';
}

/** Payload for `PUT /course/image-markers`; unmarked points are omitted. */
export function markerPayload(points: readonly ImagePoint[]): ImageMarkerInput[] {
  return points.flatMap((point) => {
    if (!point.marker) return [];
    return [
      {
        checkpoint_id: point.id,
        x: point.marker.x,
        y: point.marker.y,
        label_dx_mm: point.marker.label_dx_mm ?? 0,
        label_dy_mm: point.marker.label_dy_mm ?? 0,
      },
    ];
  });
}

/**
 * Payload for the point edited in this gesture only. The backend writes every
 * submitted item, so sending the whole page state would silently restore
 * stale values that another open page has already saved.
 */
export function changedMarkerPayload(
  points: readonly ImagePoint[],
  changedId: number,
): ImageMarkerInput[] {
  return markerPayload(points.filter((point) => point.id === changedId));
}

/** Printed size of the picture fitted into the 180 mm map square. */
export function printedSizeMm(
  widthPx: number,
  heightPx: number,
  mapSizeMm: number = MAP_SIZE_MM,
): PrintedSize {
  if (!(widthPx > 0) || !(heightPx > 0) || !(mapSizeMm > 0)) {
    return { widthMm: 0, heightMm: 0 };
  }
  const scale = Math.min(mapSizeMm / widthPx, mapSizeMm / heightPx);
  return { widthMm: widthPx * scale, heightMm: heightPx * scale };
}

export function markerAt(
  x: number,
  y: number,
  previous?: ImageMarker | null,
): ImageMarker {
  return {
    x: clamp(x, 0, 1),
    y: clamp(y, 0, 1),
    label_dx_mm: previous?.label_dx_mm ?? 0,
    label_dy_mm: previous?.label_dy_mm ?? 0,
  };
}

/** Pointer position → normalised picture coordinates, clamped to the picture. */
export function normalizePoint(
  clientX: number,
  clientY: number,
  rect: ViewportRect,
): { x: number; y: number } {
  if (!(rect.width > 0) || !(rect.height > 0)) return { x: 0, y: 0 };
  return {
    x: clamp((clientX - rect.left) / rect.width, 0, 1),
    y: clamp((clientY - rect.top) / rect.height, 0, 1),
  };
}

/** Largest box with the picture's aspect ratio that fits entirely inside the viewport. */
export function fitStageSize(viewport: StageSize, aspectRatio: number): StageSize {
  if (
    !(viewport.width > 0) ||
    !(viewport.height > 0) ||
    !(aspectRatio > 0) ||
    !Number.isFinite(aspectRatio)
  ) {
    return { width: 0, height: 0 };
  }
  const widthFromHeight = viewport.height / aspectRatio;
  if (widthFromHeight <= viewport.width) {
    return { width: widthFromHeight, height: viewport.height };
  }
  return { width: viewport.width, height: viewport.width * aspectRatio };
}

/**
 * Zoom is 1..8 (1 = the whole picture fits the viewport) and pan keeps the
 * scaled picture covering the viewport, centred on axes that still fit.
 */
export function clampViewport(
  view: Viewport,
  viewport: StageSize,
  stage: StageSize = viewport,
): Viewport {
  const zoom = clamp(Number.isFinite(view.zoom) ? view.zoom : MIN_ZOOM, MIN_ZOOM, MAX_ZOOM);
  const width = viewport.width > 0 ? viewport.width : 0;
  const height = viewport.height > 0 ? viewport.height : 0;
  const maxPanX = Math.max(0, (stage.width * zoom - width) / 2);
  const maxPanY = Math.max(0, (stage.height * zoom - height) / 2);
  return {
    zoom,
    panX: clamp(view.panX, -maxPanX, maxPanX),
    panY: clamp(view.panY, -maxPanY, maxPanY),
  };
}

/** Wheel zoom that keeps the picture point under the cursor fixed. */
export function zoomAround(
  view: Viewport,
  factor: number,
  pointerX: number,
  pointerY: number,
  viewport: StageSize,
  stage: StageSize = viewport,
): Viewport {
  const zoom = Number.isFinite(view.zoom) && view.zoom > 0 ? view.zoom : MIN_ZOOM;
  const nextZoom = clamp(zoom * factor, MIN_ZOOM, MAX_ZOOM);
  const centerX = viewport.width / 2;
  const centerY = viewport.height / 2;
  const localX = (pointerX - centerX - view.panX) / zoom;
  const localY = (pointerY - centerY - view.panY) / zoom;
  return clampViewport(
    {
      zoom: nextZoom,
      panX: pointerX - centerX - localX * nextZoom,
      panY: pointerY - centerY - localY * nextZoom,
    },
    viewport,
    stage,
  );
}

/** Automatic leg-label anchor beside the leg, plus the manual drag offset. */
export function legLabelAnchor(
  from: ImageMarker,
  to: ImageMarker,
  printed: PrintedSize,
  offsetMm: number = LEG_LABEL_OFFSET_MM,
): { x: number; y: number } {
  const manualX = printed.widthMm > 0 ? (from.label_dx_mm ?? 0) / printed.widthMm : 0;
  const manualY = printed.heightMm > 0 ? (from.label_dy_mm ?? 0) / printed.heightMm : 0;
  const baseX = (from.x + to.x) / 2 + manualX;
  const baseY = (from.y + to.y) / 2 + manualY;
  const dxMm = (to.x - from.x) * printed.widthMm;
  const dyMm = (to.y - from.y) * printed.heightMm;
  const lengthMm = Math.hypot(dxMm, dyMm);
  if (lengthMm < 1e-6 || printed.widthMm <= 0 || printed.heightMm <= 0) {
    return { x: clamp(baseX, 0, 1), y: clamp(baseY, 0, 1) };
  }
  const perpX = (-dyMm / lengthMm) * offsetMm;
  const perpY = (dxMm / lengthMm) * offsetMm;
  return {
    x: clamp(baseX + perpX / printed.widthMm, 0, 1),
    y: clamp(baseY + perpY / printed.heightMm, 0, 1),
  };
}

/** Player-version leg length in printed centimetres (same formula as the renderer). */
export function paperCmBetween(
  from: ImageMarker,
  to: ImageMarker,
  printed: PrintedSize,
): number {
  const dxMm = (to.x - from.x) * printed.widthMm;
  const dyMm = (to.y - from.y) * printed.heightMm;
  return Math.hypot(dxMm, dyMm) / 10;
}

export function formatPaperCm(cm: number): string {
  if (!Number.isFinite(cm) || cm <= 0) return '—';
  return `${cm.toFixed(1)}cm`;
}

/** Renderer output DPI mirrored here only to scale the preview stroke width. */
const PREVIEW_RENDER_DPI = 300;
const PT_TO_MM = 25.4 / 72;

export interface PreviewLabelStyle {
  fontPx: number;
  strokePx: number;
  padPx: number;
  radiusPx: number;
  borderPx: number;
  backgroundColor: string;
  borderColor: string;
  color: string;
  strokeColor: string;
}

/**
 * Maps the saved print style onto the picture preview.  The picture is fitted
 * into the same 180 mm square as the printed page, so millimetre sizes scale
 * with the displayed picture width.  The leg-table switch is intentionally
 * absent: it only controls the generated player artifact.
 */
export function previewLabelStyle(
  style: Pick<DistanceStyle, 'font_size_pt' | 'stroke_width_px' | 'color' | 'stroke_color' | 'backdrop'>,
  printed: PrintedSize,
  displayWidthPx: number,
): PreviewLabelStyle {
  const pxPerMm =
    printed.widthMm > 0 && Number.isFinite(displayWidthPx) && displayWidthPx > 0
      ? displayWidthPx / printed.widthMm
      : 0;
  const renderPxPerMm = PREVIEW_RENDER_DPI / 25.4;
  const dark = style.backdrop === 'DARK';
  return {
    fontPx: pxPerMm > 0 ? style.font_size_pt * PT_TO_MM * pxPerMm : 0,
    strokePx:
      pxPerMm > 0 && Number.isFinite(style.stroke_width_px)
        ? (Math.max(0, style.stroke_width_px) / renderPxPerMm) * pxPerMm
        : 0,
    padPx: 0.8 * pxPerMm,
    radiusPx: 0.8 * pxPerMm,
    borderPx: Math.max(0.5, 0.15 * pxPerMm),
    backgroundColor: dark ? '#202020' : '#FFFFFF',
    borderColor: dark ? '#6E6E6E' : '#969696',
    color: style.color,
    strokeColor: style.stroke_color,
  };
}

/* ───────────────────────── V1.7 unified route point model ───────────────────────── */

/**
 * One route point in the unified image editor: its canvas centre, optional
 * exact survey-point binding and persisted GCJ-02 coordinates. `key` is a
 * stable local identifier so selection survives saves that recreate row ids.
 */
export interface RoutePoint {
  key: string;
  id: number | null;
  kind: ImagePointKind;
  x: number;
  y: number;
  label_dx_mm: number;
  label_dy_mm: number;
  code: string | null;
  surveyPointId: number | null;
  lng: number | null;
  lat: number | null;
}

export interface RoutePointView extends RoutePoint {
  /** e.g. 起点 / 第 3 点 / 终点 (matches the old printed label). */
  label: string;
  /** Printed short label used by the backend unbound warning / list badge. */
  shortLabel: string;
  /** Running control number (1-based) for CONTROL points. */
  controlNumber: number | null;
}

export interface RouteLeg {
  from: RoutePointView;
  to: RoutePointView;
}

const KIND_RANK: Record<ImagePointKind, number> = { START: 0, CONTROL: 1, FINISH: 2 };
const ROUTE_POINT_KINDS: ImagePointKind[] = ['START', 'CONTROL', 'FINISH'];

export function isRoutePointKind(value: unknown): value is ImagePointKind {
  return typeof value === 'string' && (ROUTE_POINT_KINDS as string[]).includes(value);
}

/** Orders points as START → CONTROL → FINISH while staying stable per kind. */
export function orderRoutePoints(points: readonly RoutePoint[]): RoutePoint[] {
  return points
    .map((point, index) => ({ point, index }))
    .sort((left, right) => {
      const rank = KIND_RANK[left.point.kind] - KIND_RANK[right.point.kind];
      return rank !== 0 ? rank : left.index - right.index;
    })
    .map(({ point }) => point);
}

/**
 * Legacy or saved checkpoints → local route points. A checkpoint without a
 * canvas centre is kept (never silently dropped) at the picture centre so the
 * admin can drag it into place before saving a new draft.
 */
export function routePointsFromCheckpoints(checkpoints: readonly Checkpoint[]): RoutePoint[] {
  const ordered = [...checkpoints].sort((left, right) => left.seq - right.seq);
  const points = ordered.map((checkpoint) => ({
    key: `ck-${checkpoint.id}`,
    id: checkpoint.id,
    kind: checkpoint.kind,
    x: checkpoint.image_marker?.x ?? 0.5,
    y: checkpoint.image_marker?.y ?? 0.5,
    label_dx_mm: checkpoint.image_marker?.label_dx_mm ?? 0,
    label_dy_mm: checkpoint.image_marker?.label_dy_mm ?? 0,
    code: checkpoint.code ?? null,
    surveyPointId: checkpoint.bound_survey_point_id ?? null,
    lng: checkpoint.lng_gcj02 ?? null,
    lat: checkpoint.lat_gcj02 ?? null,
  }));
  return orderRoutePoints(points);
}

/** Adds label / short-label / control-number metadata in running order. */
export function routePointsView(points: readonly RoutePoint[]): RoutePointView[] {
  const ordered = orderRoutePoints(points);
  let controlIndex = 0;
  return ordered.map((point, index) => {
    if (point.kind === 'START') {
      return { ...point, label: '起点', shortLabel: '起', controlNumber: null };
    }
    if (point.kind === 'FINISH') {
      return { ...point, label: '终点', shortLabel: '终', controlNumber: null };
    }
    controlIndex += 1;
    return {
      ...point,
      label: `第 ${controlIndex} 点`,
      shortLabel: String(index).padStart(2, '0'),
      controlNumber: controlIndex,
    };
  });
}

export function routeLegs(points: readonly RoutePoint[]): RouteLeg[] {
  const ordered = routePointsView(points);
  const legs: RouteLeg[] = [];
  for (let index = 0; index + 1 < ordered.length; index += 1) {
    legs.push({ from: ordered[index], to: ordered[index + 1] });
  }
  return legs;
}

/** True when this survey point is already bound to a different route point. */
export function surveyBoundElsewhere(
  points: readonly RoutePoint[],
  surveyPointId: number,
  exceptKey: string,
): boolean {
  return points.some(
    (point) => point.key !== exceptKey && point.surveyPointId === surveyPointId,
  );
}

/**
 * One-step placement: a new CONTROL is appended in order; a new START/FINISH
 * replaces the existing one of the same kind (the backend allows only one).
 */
export function placeRoutePoint(
  points: readonly RoutePoint[],
  input: {
    key: string;
    kind: ImagePointKind;
    x: number;
    y: number;
    surveyPointId: number | null;
  },
): RoutePoint[] {
  const existing =
    input.kind === 'CONTROL' ? null : points.find((point) => point.kind === input.kind) ?? null;
  const keepCoords = existing !== null && existing.surveyPointId === input.surveyPointId;
  const next: RoutePoint = {
    key: existing?.key ?? input.key,
    id: existing?.id ?? null,
    kind: input.kind,
    x: clamp(input.x, 0, 1),
    y: clamp(input.y, 0, 1),
    label_dx_mm: existing?.label_dx_mm ?? 0,
    label_dy_mm: existing?.label_dy_mm ?? 0,
    code: existing?.code ?? null,
    surveyPointId: input.surveyPointId,
    lng: keepCoords ? existing.lng : null,
    lat: keepCoords ? existing.lat : null,
  };
  const remaining = existing
    ? points.filter((point) => point.key !== existing.key)
    : [...points];
  return orderRoutePoints([...remaining, next]);
}

export function moveRoutePoint(
  points: readonly RoutePoint[],
  key: string,
  x: number,
  y: number,
): RoutePoint[] {
  return points.map((point) =>
    point.key === key
      ? { ...point, x: clamp(x, 0, 1), y: clamp(y, 0, 1) }
      : point,
  );
}

export function moveRouteLabel(
  points: readonly RoutePoint[],
  key: string,
  label_dx_mm: number,
  label_dy_mm: number,
): RoutePoint[] {
  return points.map((point) =>
    point.key === key
      ? {
          ...point,
          label_dx_mm: clamp(round1(label_dx_mm), MIN_LABEL_OFFSET_MM, MAX_LABEL_OFFSET_MM),
          label_dy_mm: clamp(round1(label_dy_mm), MIN_LABEL_OFFSET_MM, MAX_LABEL_OFFSET_MM),
        }
      : point,
  );
}

export function bindRoutePoint(
  points: readonly RoutePoint[],
  key: string,
  surveyPointId: number | null,
): RoutePoint[] {
  return points.map((point) => {
    if (point.key !== key) return point;
    if (point.surveyPointId === surveyPointId) return point;
    return { ...point, surveyPointId, lng: null, lat: null };
  });
}

export function deleteRoutePoint(points: readonly RoutePoint[], key: string): RoutePoint[] {
  return points.filter((point) => point.key !== key);
}

/** Payload for `PUT /course/image-points`; unbound points carry no survey id. */
export function routePointPayload(points: readonly RoutePoint[]): ImageCoursePointInput[] {
  return orderRoutePoints(points).map((point) => {
    const payload: ImageCoursePointInput = {
      kind: point.kind,
      x: point.x,
      y: point.y,
      label_dx_mm: point.label_dx_mm,
      label_dy_mm: point.label_dy_mm,
    };
    if (point.kind === 'CONTROL' && point.code) payload.code = point.code;
    if (point.surveyPointId !== null) payload.survey_point_id = point.surveyPointId;
    return payload;
  });
}

/** Printed short labels of route points still missing a real GPS binding. */
export function unboundRoutePointLabels(points: readonly RoutePoint[]): string[] {
  return routePointsView(points)
    .filter((point) => point.surveyPointId === null)
    .map((point) => point.shortLabel);
}

/**
 * Converts one label drag into the stored printed-millimetre offset.
 * `delta` is the pointer travel in displayed CSS pixels; `rect` is the
 * displayed picture rect, so the result is independent of zoom and window size.
 */
export function offsetFromDrag(
  start: Pick<ImageMarker, 'label_dx_mm' | 'label_dy_mm'>,
  delta: { x: number; y: number },
  rect: ViewportRect,
  printed: PrintedSize,
): { label_dx_mm: number; label_dy_mm: number } {
  const normX = rect.width > 0 ? delta.x / rect.width : 0;
  const normY = rect.height > 0 ? delta.y / rect.height : 0;
  return {
    label_dx_mm: clamp(
      round1((start.label_dx_mm ?? 0) + normX * printed.widthMm),
      MIN_LABEL_OFFSET_MM,
      MAX_LABEL_OFFSET_MM,
    ),
    label_dy_mm: clamp(
      round1((start.label_dy_mm ?? 0) + normY * printed.heightMm),
      MIN_LABEL_OFFSET_MM,
      MAX_LABEL_OFFSET_MM,
    ),
  };
}
