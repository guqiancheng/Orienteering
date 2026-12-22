/**
 * Paper.js 矢量制图引擎：图层与符号渲染、绘制/节点/选择交互、吸附、撤销重做、
 * 参考底图与 GPX、布尔矢量操作与导出编排（React 页面只负责界面壳与事件转发）。
 */
import * as paperModule from 'paper';
import {
  buildDemoSpecs,
  COURSE_DRAFT_SYMBOL_IDS,
  circleGeometry,
  EXPORT_LAYER_IDS,
  GRID_WORLD,
  HELPER_LAYER_IDS,
  HOME_CENTER,
  HOME_ZOOM,
  LAYER_ORDER,
  MM_PER_UNIT,
  SYMBOLS,
  type Geometry,
  type LayerId,
  type PathGeom,
  type SceneObjectSnapshot,
  type SegmentGeom,
  type SymbolDef,
  type SymbolGroupId,
  type SymbolKind,
} from './symbols';
import { buildOmapXml, svgTextToPngBlob, type RenderedPng } from './exporters';

const paperLib = (
  (paperModule as unknown as { default?: paper.PaperScope }).default ?? paperModule
) as paper.PaperScope;

export type StudioTool = 'select' | 'node' | 'pen' | 'ortho' | 'polygon' | 'circle';
export type SnapKey = 'endpoint' | 'edge' | 'grid';
export type ToastKind = '' | 'ok' | 'warn';

export interface SnapState {
  endpoint: boolean;
  edge: boolean;
  grid: boolean;
}

export interface StudioSelectionSummary {
  id: number;
  symbolId: string;
  kind: SymbolKind;
  number: string | null;
}

export interface StudioUiState {
  mapScale: number;
  activeSymbolId: string;
  tool: StudioTool;
  pointPlace: boolean;
  selection: StudioSelectionSummary[];
  selectedNode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  hasRefImage: boolean;
  refOpacity: number;
  refLocked: boolean;
  hasGpx: boolean;
  snap: SnapState;
  showGrid: boolean;
  showRuler: boolean;
  zoomPercent: number;
  docLabel: string;
  collapsedGroups: Partial<Record<SymbolGroupId, boolean>>;
  controlNumber: string | null;
  handMode: boolean;
  draftPointCount: number;
}

export interface MapStudioEngineOptions {
  stage: HTMLElement;
  gridCanvas: HTMLCanvasElement;
  paperCanvas: HTMLCanvasElement;
  hudCanvas: HTMLCanvasElement;
  onUpdate: (state: StudioUiState) => void;
  onCoords?: (coords: { x: number; y: number }) => void;
  onToast?: (message: string, kind?: ToastKind) => void;
  initialMapScale?: number;
  initialDocLabel?: string;
}

interface DraftPointState {
  point: paper.Point;
  handleIn: paper.Point;
  handleOut: paper.Point;
}

interface DraftState {
  tool: StudioTool;
  points: DraftPointState[];
  hover: paper.Point | null;
  draggingHandle: boolean;
}

interface PenDragState {
  index: number;
  startScreen: paper.Point;
  active: boolean;
}

interface CircleDragState {
  center: paper.Point;
  point: paper.Point;
  startScreen: paper.Point;
}

interface NodeDragState {
  kind: 'point' | 'anchor' | 'handle';
  obj?: paper.Item;
  pathRef?: paper.Path;
  index: number;
  handleKind?: 'in' | 'out';
  lastProj: paper.Point;
  startScreen: paper.Point;
  moved: boolean;
}

interface ObjDragState {
  obj: paper.Item;
  lastProj: paper.Point;
  startScreen: paper.Point;
  moved: boolean;
}

interface PanState {
  startScreen: paper.Point;
  startCenter: paper.Point;
  pointerId: number;
}

interface RefDragState {
  lastProj: paper.Point;
  moved: boolean;
}

interface OverlayHandle {
  type: 'anchor' | 'handle';
  pointObj?: boolean;
  pathRef: paper.Path | null;
  index: number;
  kind?: 'in' | 'out';
  point: paper.Point;
}

interface SelectedNode {
  pathRef: paper.Path | null;
  index: number;
}

interface HoverSnap {
  point: paper.Point;
  type: string | null;
}

interface GpxData {
  segments: paper.Point[][];
  waypoints: Array<{ pos: paper.Point; name: string }>;
  bbox: paper.Rectangle | null;
}

interface HistorySnapshot {
  objects: SceneObjectSnapshot[];
  nextObjId: number;
  nextControlNumber: number;
}

const EXPORT_BOUNDS_OPTIONS = {
  asString: true,
  bounds: 'content',
  precision: 3,
};

export class MapStudioEngine {
  private readonly opts: MapStudioEngineOptions;
  private readonly paper: paper.PaperScope;
  private readonly view: paper.View;
  private readonly layers = {} as Record<LayerId, paper.Layer>;
  private readonly paperCanvas: HTMLCanvasElement;
  private readonly gridCanvas: HTMLCanvasElement;
  private readonly hudCanvas: HTMLCanvasElement;
  private readonly stage: HTMLElement;

  private mapScale: number;
  private activeSymbolId = '521';
  private tool: StudioTool = 'ortho';
  private pointPlace = false;
  private selection: paper.Item[] = [];
  private selectedNode: SelectedNode | null = null;
  private draft: DraftState | null = null;
  private penDrag: PenDragState | null = null;
  private circleDrag: CircleDragState | null = null;
  private nodeDrag: NodeDragState | null = null;
  private objDrag: ObjDragState | null = null;
  private panState: PanState | null = null;
  private refDrag: RefDragState | null = null;
  private snap: SnapState = { endpoint: true, edge: true, grid: false };
  private showGrid = true;
  private showRuler = true;
  private refImage: { name: string; width: number; height: number } | null = null;
  private refOpacity = 0.65;
  private refLocked = false;
  private hasGpx = false;
  private gpxData: GpxData | null = null;
  private nextObjId = 1;
  private nextControlNumber = 1;
  private history: HistorySnapshot[] = [];
  private historyIndex = -1;
  private overlayHandles: OverlayHandle[] = [];
  private hoverSnap: HoverSnap | null = null;
  private lastClick = { time: 0, x: 0, y: 0 };
  private spaceDown = false;
  private handMode = false;
  private activeTouchPointers = new Map<number, paper.Point>();
  private pinchState: {
    startDist: number;
    startMid: paper.Point;
    startZoom: number;
    startCenter: paper.Point;
  } | null = null;
  private pointerId: number | null = null;
  private docLabel: string;
  private collapsedGroups: Partial<Record<SymbolGroupId, boolean>> = {};
  private destroyed = false;
  private resizeObserver: ResizeObserver | null = null;
  private resizeRaf: number | null = null;
  private readonly onWindowResize = () => this.scheduleResize();
  private readonly onWindowBlur = () => {
    this.spaceDown = false;
    this.updateCanvasCursor();
  };

  constructor(options: MapStudioEngineOptions) {
    this.opts = options;
    this.stage = options.stage;
    this.paperCanvas = options.paperCanvas;
    this.gridCanvas = options.gridCanvas;
    this.hudCanvas = options.hudCanvas;
    this.mapScale = options.initialMapScale ?? 4000;
    this.docLabel = options.initialDocLabel ?? '空白画布';

    this.paper = new paperLib.PaperScope();
    this.paper.setup(this.paperCanvas);
    this.paper.activate();
    this.paper.settings.hitTolerance = 6;
    this.view = this.paper.view;

    this.createLayers();
    this.resizeStage();
    this.view.zoom = HOME_ZOOM;
    this.view.center = new this.paper.Point(HOME_CENTER.x, HOME_CENTER.y);
    this.resetHistory();
    this.bindEvents();
    this.drawGrid();
    this.drawHud();
    this.renderOverlay();
    this.updateCoords(new this.paper.Point(HOME_CENTER.x, HOME_CENTER.y));
    this.updateCanvasCursor();
    this.emit();
  }

  /* ───────── 生命周期与事件绑定 ───────── */

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.resizeRaf !== null) cancelAnimationFrame(this.resizeRaf);
    this.resizeObserver?.disconnect();
    window.removeEventListener('resize', this.onWindowResize);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    this.paperCanvas.removeEventListener('pointerdown', this.onPointerDown);
    this.paperCanvas.removeEventListener('pointermove', this.onPointerMove);
    this.paperCanvas.removeEventListener('pointerup', this.onPointerUp);
    this.paperCanvas.removeEventListener('pointercancel', this.onPointerCancel);
    this.paperCanvas.removeEventListener('contextmenu', this.onContextMenu);
    this.stage.removeEventListener('wheel', this.onWheel);
    try {
      this.paper.project.remove();
    } catch {
      /* noop */
    }
  }

  private bindEvents(): void {
    this.paperCanvas.addEventListener('pointerdown', this.onPointerDown);
    this.paperCanvas.addEventListener('pointermove', this.onPointerMove);
    this.paperCanvas.addEventListener('pointerup', this.onPointerUp);
    this.paperCanvas.addEventListener('pointercancel', this.onPointerCancel);
    this.paperCanvas.addEventListener('contextmenu', this.onContextMenu);
    this.stage.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onWindowBlur);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.scheduleResize());
      this.resizeObserver.observe(this.stage);
    }
    window.addEventListener('resize', this.onWindowResize);
  }

  private scheduleResize(): void {
    if (this.resizeRaf !== null) cancelAnimationFrame(this.resizeRaf);
    this.resizeRaf = requestAnimationFrame(() => {
      this.resizeRaf = null;
      if (this.destroyed) return;
      this.resizeStage();
      this.afterViewChange(false);
    });
  }

  /* ───────── 对外状态与通知 ───────── */

  private emit(): void {
    if (this.destroyed) return;
    const sel = this.selection;
    const selection: StudioSelectionSummary[] = sel
      .filter((obj) => !!obj.data && obj.data.objId !== undefined)
      .map((obj) => {
        const symbolId = String(obj.data.symbolId ?? '');
        const sym = SYMBOLS[symbolId];
        return {
          id: Number(obj.data.objId),
          symbolId,
          kind: sym ? sym.kind : 'area',
          number:
            obj.data.number !== undefined && obj.data.number !== null
              ? String(obj.data.number)
              : null,
        };
      });
    this.opts.onUpdate({
      mapScale: this.mapScale,
      activeSymbolId: this.activeSymbolId,
      tool: this.tool,
      pointPlace: this.pointPlace,
      selection,
      selectedNode: this.selectedNode !== null,
      canUndo: this.historyIndex > 0 || !!this.draft,
      canRedo: this.historyIndex < this.history.length - 1,
      hasRefImage: !!this.refImage,
      refOpacity: this.refOpacity,
      refLocked: this.refLocked,
      hasGpx: this.hasGpx,
      snap: { ...this.snap },
      showGrid: this.showGrid,
      showRuler: this.showRuler,
      zoomPercent: Math.round(this.view.zoom * 100),
      docLabel: this.docLabel,
      collapsedGroups: { ...this.collapsedGroups },
      controlNumber:
        selection.length === 1 && selection[0].symbolId === '702'
          ? selection[0].number
          : null,
      handMode: this.handMode,
      draftPointCount: this.draft ? this.draft.points.length : 0,
    });
  }

  private toast(message: string, kind: ToastKind = ''): void {
    this.opts.onToast?.(message, kind);
  }

  private updateCoords(point: paper.Point | null): void {
    if (!point) return;
    this.opts.onCoords?.({ x: point.x, y: point.y });
  }

  /* ───────── Paper.js 初始化与尺寸 ───────── */

  private createLayers(): void {
    const ref = this.paper.project.activeLayer;
    ref.name = 'ref';
    ref.data = { helper: true };
    this.layers.ref = ref;
    for (const id of LAYER_ORDER) {
      if (id === 'ref') continue;
      const layer = new this.paper.Layer();
      layer.name = id;
      layer.data = { helper: HELPER_LAYER_IDS.includes(id), layerId: id };
      this.layers[id] = layer;
    }
    for (const id of LAYER_ORDER) this.layers[id].bringToFront();
    this.layers.overlay.data = { helper: true };
    this.layers.overlay.activate();
  }

  private resizeStage(): void {
    const rect = this.stage.getBoundingClientRect();
    const w = Math.max(100, Math.floor(rect.width));
    const h = Math.max(100, Math.floor(rect.height));
    if (this.view.viewSize.width !== w || this.view.viewSize.height !== h) {
      this.view.viewSize = new this.paper.Size(w, h);
    }
    for (const cv of [this.gridCanvas, this.hudCanvas]) {
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.floor(w * dpr);
      cv.height = Math.floor(h * dpr);
      cv.style.width = w + 'px';
      cv.style.height = h + 'px';
    }
  }

  /* ───────── 对象读取与几何克隆 ───────── */

  private getPrimary(item: paper.Item): paper.Item {
    return item && item.data && item.data.primary ? (item.data.primary as paper.Item) : item;
  }

  private objectFromItem(item: paper.Item | null): paper.Item | null {
    let cur: paper.Item | null = item;
    while (cur) {
      if (cur.data && cur.data.objId !== undefined) return cur;
      cur = cur.parent;
    }
    return null;
  }

  private getAllObjects(): paper.Item[] {
    const out: paper.Item[] = [];
    for (const id of EXPORT_LAYER_IDS) {
      const layer = this.layers[id];
      if (!layer) continue;
      for (const child of layer.children) {
        if (child.data && child.data.objId !== undefined) out.push(child);
      }
    }
    return out;
  }

  private primaryPathsOf(primary: paper.Item | null): paper.Path[] {
    if (!primary) return [];
    if (primary instanceof this.paper.CompoundPath) {
      return primary.children.filter(
        (child): child is paper.Path => child instanceof this.paper.Path,
      );
    }
    if (primary instanceof this.paper.Path) return [primary];
    return [];
  }

  private resetStyleDeep(item: paper.Item): void {
    item.fillColor = null;
    item.strokeColor = null;
    item.strokeWidth = 0;
    item.dashArray = [];
    item.opacity = 1;
    (item as unknown as { clipped?: boolean }).clipped = false;
    item.data = {};
    if (item.children && item.children.length) {
      item.children.forEach((child) => this.resetStyleDeep(child));
    }
  }

  private cloneGeometry(source: paper.Item): paper.Item {
    const c = source.clone({ insert: false });
    if (c.parent) c.remove();
    this.resetStyleDeep(c);
    return c;
  }

  private pathToGeom(path: paper.Path): PathGeom {
    return {
      closed: !!path.closed,
      segments: path.segments.map((s) => ({
        p: [s.point.x, s.point.y],
        hi: [s.handleIn.x, s.handleIn.y],
        ho: [s.handleOut.x, s.handleOut.y],
      })),
    };
  }

  private primaryToGeom(primary: paper.Item): Geometry {
    if (primary instanceof this.paper.CompoundPath) {
      return {
        compound: true,
        paths: primary.children
          .filter((c): c is paper.Path => c instanceof this.paper.Path)
          .map((p) => this.pathToGeom(p)),
      };
    }
    if (primary instanceof this.paper.Path) return this.pathToGeom(primary);
    return { closed: false, segments: [] };
  }

  private makeSegment(geom: SegmentGeom): paper.Segment {
    const seg = new this.paper.Segment(new this.paper.Point(geom.p[0], geom.p[1]));
    seg.handleIn = new this.paper.Point(geom.hi[0], geom.hi[1]);
    seg.handleOut = new this.paper.Point(geom.ho[0], geom.ho[1]);
    return seg;
  }

  private pathFromGeom(geom: PathGeom): paper.Path {
    const path = new this.paper.Path({ closed: !!geom.closed });
    for (const s of geom.segments) path.add(this.makeSegment(s));
    return path;
  }

  private primaryFromGeometry(geom: Geometry): paper.Item {
    if (geom.compound) {
      const children = geom.paths.map((p) => this.pathFromGeom(p));
      return new this.paper.CompoundPath({ children });
    }
    return this.pathFromGeom(geom);
  }

  /* ───────── 样式、Pattern 与线符号装饰 ───────── */

  private applyPrimaryStyle(primary: paper.Item, sym: SymbolDef, preview = false): void {
    primary.fillColor = sym.fill ? new this.paper.Color(sym.fill) : null;
    primary.strokeColor =
      sym.stroke && sym.kind !== 'point' ? new this.paper.Color(sym.stroke) : null;
    primary.strokeWidth = sym.stroke ? sym.sw || 1 : 0;
    primary.dashArray = sym.kind === 'line' && sym.dash ? sym.dash.slice() : [];
    primary.strokeJoin = 'round';
    primary.strokeCap = 'round';
    primary.opacity = preview ? 0.62 : 1;
  }

  private getPatternSpec(
    sym: SymbolDef,
  ):
    | { kind: 'dots'; spacing: number; radius: number; color: string }
    | { kind: 'hatch'; spacing: number; width: number; color: string }
    | null {
    switch (sym.pattern) {
      case 'scatterTrees':
        return { kind: 'dots', spacing: 8, radius: 1.05, color: '#2e8b3d' };
      case 'roughOpen':
        return { kind: 'dots', spacing: 8.5, radius: 0.78, color: 'rgba(255,255,255,.88)' };
      case 'impassableGreen':
        return { kind: 'hatch', spacing: 4.5, width: 0.9, color: 'rgba(7,58,22,.55)' };
      case 'forbidden':
        return { kind: 'hatch', spacing: 5.4, width: 1.15, color: '#a626aa' };
      default:
        return null;
    }
  }

  private insidePrimary(primary: paper.Item, pt: paper.Point): boolean {
    try {
      return primary.contains(pt);
    } catch {
      return true;
    }
  }

  private populatePatternDecor(group: paper.Group, primary: paper.Item, sym: SymbolDef): void {
    group.removeChildren();
    const spec = this.getPatternSpec(sym);
    if (!spec) return;
    const bounds = primary.bounds;
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;

    if (spec.kind === 'dots') {
      const sp = spec.spacing;
      const rowStep = sp * 0.86;
      let row = 0;
      for (let y = bounds.top + sp * 0.55; y <= bounds.bottom + sp * 0.3; y += rowStep, row += 1) {
        const offset = row % 2 ? sp * 0.5 : 0;
        for (let x = bounds.left + sp * 0.35 + offset; x <= bounds.right + sp * 0.3; x += sp) {
          const pt = new this.paper.Point(x, y);
          if (!this.insidePrimary(primary, pt)) continue;
          const dot = new this.paper.Path.Circle({ center: pt, radius: spec.radius });
          dot.fillColor = new this.paper.Color(spec.color);
          dot.strokeColor = null;
          group.addChild(dot);
        }
      }
      return;
    }

    // 将 45° 斜线按奇偶相交区间裁剪为真实矢量线段
    const pad = 3;
    const step = spec.spacing * Math.SQRT2;
    const start = bounds.left + bounds.top - pad * 2;
    const end = bounds.right + bounds.bottom + pad * 2;
    const top = bounds.top - pad;
    const bottom = bounds.bottom + pad;
    for (let c = start; c <= end; c += step) {
      const line = new this.paper.Path.Line(
        new this.paper.Point(c - top, top),
        new this.paper.Point(c - bottom, bottom),
      );
      let ints: paper.CurveLocation[] = [];
      try {
        ints = (primary as paper.PathItem).getIntersections(line);
      } catch {
        ints = [];
      }
      line.remove();
      if (!ints.length) continue;
      const pts: paper.Point[] = [];
      for (const loc of ints) {
        const pt = loc.point;
        if (!pts.some((q) => q.getDistance(pt) < 0.02)) pts.push(pt.clone());
      }
      pts.sort((a, b) => a.x - b.x);
      for (let i = 0; i + 1 < pts.length; i += 2) {
        const a = pts[i];
        const b = pts[i + 1];
        if (a.getDistance(b) < 0.15) continue;
        const seg = new this.paper.Path.Line(a, b);
        seg.strokeColor = new this.paper.Color(spec.color);
        seg.strokeWidth = spec.width;
        seg.strokeCap = 'butt';
        group.addChild(seg);
      }
    }
  }

  private refreshPatternDecor(obj: paper.Item): void {
    const decor = obj.data?.decorGroup as paper.Group | undefined;
    if (!decor) return;
    const sym = SYMBOLS[String(obj.data.symbolId)];
    if (!sym) return;
    this.populatePatternDecor(decor, obj.data.primary as paper.Item, sym);
  }

  private populateLineDecor(group: paper.Group, primary: paper.Item, sym: SymbolDef): void {
    group.removeChildren();
    if (!(primary instanceof this.paper.Path)) return;
    const total = primary.length;
    if (!(total > 0.6)) return;
    const spacing = sym.decorSpacing || 6;
    const len = sym.decorLen || 2.5;
    const count = Math.max(1, Math.floor(total / spacing));
    const start = (total - count * spacing) / 2 + spacing * 0.5;
    for (let i = 0; i < count; i += 1) {
      let d = start + i * spacing;
      if (d >= total) d = total - 0.12;
      if (d <= 0.02) d = 0.02;
      const pt = primary.getPointAt(d);
      if (!pt) continue;
      const nrm = primary.getNormalAt(d);
      if (!nrm) continue;
      let a: paper.Point;
      let b: paper.Point;
      if (sym.decor === 'steps') {
        a = pt.subtract(nrm.multiply(len * 0.5));
        b = pt.add(nrm.multiply(len * 0.5));
      } else {
        a = pt;
        b = pt.add(nrm.multiply(len));
      }
      const tick = new this.paper.Path.Line(a, b);
      tick.strokeColor = new this.paper.Color(sym.decorColor || sym.stroke || '#000000');
      tick.strokeWidth = sym.decorWidth || 1.1;
      tick.strokeCap = 'round';
      group.addChild(tick);
    }
  }

  private refreshLineDecor(obj: paper.Item): void {
    const decor = obj.data?.decorGroup as paper.Group | undefined;
    if (!decor) return;
    const sym = SYMBOLS[String(obj.data.symbolId)];
    if (!sym) return;
    this.populateLineDecor(decor, obj.data.primary as paper.Item, sym);
  }

  private syncDecor(obj: paper.Item | null): void {
    if (!obj || !obj.data || !obj.data.decorGroup) return;
    const sym = SYMBOLS[String(obj.data.symbolId)];
    if (!sym) return;
    if (sym.pattern) this.refreshPatternDecor(obj);
    else if (sym.decor) this.refreshLineDecor(obj);
  }

  /* ───────── 对象工厂 ───────── */

  private nextControlLabel(snapNumber?: string | number | null): string {
    let num: string;
    if (snapNumber !== undefined && snapNumber !== null && String(snapNumber).trim() !== '') {
      num = String(snapNumber);
    } else {
      num = String(this.nextControlNumber);
      this.nextControlNumber += 1;
    }
    const n = Number.parseInt(num, 10);
    if (!Number.isNaN(n) && n >= this.nextControlNumber) this.nextControlNumber = n + 1;
    return num;
  }

  private createPointObject(
    snap: Extract<SceneObjectSnapshot, { kind: 'point' }>,
  ): paper.Item {
    const sym = SYMBOLS[snap.symbolId];
    const g = new this.paper.Group();
    const ax = snap.x;
    const ay = snap.y;
    const color = sym.stroke || '#a626aa';
    if (sym.pointType === 'tree') {
      const c = new this.paper.Path.Circle({ center: [ax, ay], radius: 3.4 });
      c.fillColor = new this.paper.Color('#ffffff');
      c.strokeColor = new this.paper.Color(color);
      c.strokeWidth = 1.5;
      g.addChild(c);
    } else if (sym.pointType === 'start') {
      const r = 6.8;
      const p = new this.paper.Path({
        segments: [
          [ax, ay - r],
          [ax + r * 0.866, ay + r * 0.5],
          [ax - r * 0.866, ay + r * 0.5],
        ],
        closed: true,
        strokeColor: new this.paper.Color(color),
        strokeWidth: 2.1,
      });
      p.strokeJoin = 'round';
      g.addChild(p);
    } else if (sym.pointType === 'control') {
      const c = new this.paper.Path.Circle({ center: [ax, ay], radius: 9 });
      c.strokeColor = new this.paper.Color(color);
      c.strokeWidth = 2.1;
      g.addChild(c);
      const num = this.nextControlLabel(snap.number);
      const txt = new this.paper.PointText({
        point: [ax + 6.8, ay - 7.2],
        content: num,
        fillColor: new this.paper.Color(color),
        fontFamily: 'Arial, "Segoe UI", sans-serif',
        fontWeight: '700',
        fontSize: 11,
      });
      txt.data = { role: 'controlLabel' };
      g.addChild(txt);
      g.data.number = num;
    } else if (sym.pointType === 'finish') {
      const c1 = new this.paper.Path.Circle({ center: [ax, ay], radius: 9 });
      c1.strokeColor = new this.paper.Color(color);
      c1.strokeWidth = 2.1;
      const c2 = new this.paper.Path.Circle({ center: [ax, ay], radius: 5.6 });
      c2.strokeColor = new this.paper.Color(color);
      c2.strokeWidth = 2.1;
      g.addChild(c1);
      g.addChild(c2);
    } else {
      const c = new this.paper.Path.Circle({ center: [ax, ay], radius: 3.2 });
      c.fillColor = new this.paper.Color(color);
      g.addChild(c);
    }
    g.data.objId = snap.id;
    g.data.symbolId = snap.symbolId;
    g.data.kind = 'point';
    g.data.primary = null;
    g.data.anchor = new this.paper.Point(ax, ay);
    this.layers[sym.layer as LayerId].addChild(g);
    return g;
  }

  private createObjectFromSnapshot(snap: SceneObjectSnapshot): paper.Item {
    const sym = SYMBOLS[snap.symbolId];
    if (!sym) throw new Error('Unknown symbol ' + snap.symbolId);
    if (sym.kind === 'point') {
      if (snap.kind !== 'point') throw new Error('Point snapshot expected');
      return this.createPointObject(snap);
    }
    if (snap.kind === 'point') throw new Error('Shape snapshot expected');
    const primary = this.primaryFromGeometry(snap.geometry);
    const layer = this.layers[sym.layer as LayerId];

    if (sym.pattern) {
      this.applyPrimaryStyle(primary, sym);
      const decor = new this.paper.Group();
      decor.data = { role: 'patternDecor' };
      this.populatePatternDecor(decor, primary, sym);
      const g = new this.paper.Group();
      g.data = {
        objId: snap.id,
        symbolId: snap.symbolId,
        kind: sym.kind,
        primary: null,
        decorGroup: null,
      };
      g.addChild(primary);
      g.addChild(decor);
      g.data.primary = primary;
      g.data.decorGroup = decor;
      layer.addChild(g);
      return g;
    }

    if (sym.kind === 'line' && sym.decor) {
      this.applyPrimaryStyle(primary, sym);
      const decor = new this.paper.Group();
      decor.data = { role: 'lineDecor' };
      this.populateLineDecor(decor, primary, sym);
      const g = new this.paper.Group();
      g.data = {
        objId: snap.id,
        symbolId: snap.symbolId,
        kind: 'line',
        primary: null,
        decorGroup: null,
      };
      g.addChild(primary);
      g.addChild(decor);
      g.data.primary = primary;
      g.data.decorGroup = decor;
      layer.addChild(g);
      return g;
    }

    this.applyPrimaryStyle(primary, sym);
    primary.data = {
      objId: snap.id,
      symbolId: snap.symbolId,
      kind: sym.kind,
      primary,
    };
    layer.addChild(primary);
    return primary;
  }

  /* ───────── 序列化与历史栈 ───────── */

  private serializeObject(item: paper.Item): SceneObjectSnapshot {
    const d = item.data;
    const sym = SYMBOLS[String(d.symbolId)];
    if (sym.kind === 'point') {
      const anchor = d.anchor as paper.Point;
      return {
        id: Number(d.objId),
        symbolId: String(d.symbolId),
        kind: 'point',
        x: anchor.x,
        y: anchor.y,
        number: d.number !== undefined ? d.number : null,
      };
    }
    return {
      id: Number(d.objId),
      symbolId: String(d.symbolId),
      kind: sym.kind,
      geometry: this.primaryToGeom(this.getPrimary(item)),
    };
  }

  getAllSnapshots(): SceneObjectSnapshot[] {
    return this.getAllObjects().map((item) => this.serializeObject(item));
  }

  private captureState(): HistorySnapshot {
    return {
      objects: this.getAllSnapshots(),
      nextObjId: this.nextObjId,
      nextControlNumber: this.nextControlNumber,
    };
  }

  private restoreState(snap: HistorySnapshot | null): void {
    if (!snap) return;
    this.draft = null;
    this.penDrag = null;
    this.circleDrag = null;
    this.nodeDrag = null;
    this.objDrag = null;
    this.selectedNode = null;
    this.hoverSnap = null;
    this.selection = [];
    for (const id of EXPORT_LAYER_IDS) {
      try {
        this.layers[id].removeChildren();
      } catch {
        /* empty */
      }
    }
    this.nextObjId = snap.nextObjId;
    this.nextControlNumber = snap.nextControlNumber;
    for (const s of snap.objects) {
      try {
        this.createObjectFromSnapshot(s);
      } catch (err) {
        console.error('restore object failed', err, s);
      }
    }
    this.renderOverlay();
    this.emit();
  }

  private resetHistory(): void {
    this.history = [this.captureState()];
    this.historyIndex = 0;
    this.emit();
  }

  private pushHistory(): void {
    const snap = this.captureState();
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(snap);
    if (this.history.length > 60) this.history.shift();
    this.historyIndex = this.history.length - 1;
    this.emit();
  }

  undo(): void {
    if (this.draft) {
      this.cancelDraft();
      this.toast('已取消当前绘制');
      return;
    }
    if (this.nodeDrag || this.objDrag || this.panState) return;
    if (this.historyIndex <= 0) {
      this.toast('没有可撤销的操作');
      return;
    }
    this.historyIndex -= 1;
    this.restoreState(this.history[this.historyIndex]);
    this.toast('已撤销');
  }

  redo(): void {
    if (this.historyIndex >= this.history.length - 1) {
      this.toast('没有可重做的操作');
      return;
    }
    this.historyIndex += 1;
    this.restoreState(this.history[this.historyIndex]);
    this.toast('已重做');
  }

  /* ───────── 选中态与对象操作 ───────── */

  clearSelection(render = true): void {
    this.selection = [];
    this.selectedNode = null;
    if (render) {
      this.renderOverlay();
      this.emit();
    }
  }

  setSelection(items: paper.Item[]): void {
    this.selection = items.filter(Boolean);
    this.selectedNode = null;
    this.renderOverlay();
    this.emit();
  }

  deleteSelection(): void {
    if (!this.selection.length) return;
    const n = this.selection.length;
    for (const obj of this.selection) {
      try {
        obj.remove();
      } catch {
        /* noop */
      }
    }
    this.selection = [];
    this.selectedNode = null;
    this.pushHistory();
    this.renderOverlay();
    this.emit();
    this.toast(`已删除 ${n} 个对象`, 'ok');
  }

  updateControlNumber(rawValue: string): void {
    const obj = this.selection[0];
    if (!obj || obj.data.symbolId !== '702') return;
    const val = rawValue.trim();
    if (!val || val === String(obj.data.number ?? '')) {
      this.emit();
      return;
    }
    obj.data.number = val;
    const label = obj.children.find(
      (c) => c.data && c.data.role === 'controlLabel',
    ) as paper.PointText | undefined;
    if (label) label.content = val;
    const num = Number.parseInt(val, 10);
    if (!Number.isNaN(num) && num >= this.nextControlNumber) {
      this.nextControlNumber = num + 1;
    }
    this.pushHistory();
    this.renderOverlay();
    this.toast(`检查点编号已更新为 ${val}`, 'ok');
  }

  private convertObjectSymbol(obj: paper.Item, newSymbolId: string): paper.Item {
    const snap = this.serializeObject(obj);
    const oldId = obj.data.objId;
    const sym = SYMBOLS[newSymbolId];
    let fresh: paper.Item;
    try {
      obj.remove();
    } catch {
      /* noop */
    }
    if (snap.kind === 'point') {
      const nextPoint = { ...snap, symbolId: newSymbolId, id: Number(oldId) };
      if (sym.code === '702') nextPoint.number = null;
      else delete nextPoint.number;
      fresh = this.createObjectFromSnapshot(nextPoint);
    } else {
      fresh = this.createObjectFromSnapshot({
        id: Number(oldId),
        symbolId: newSymbolId,
        kind: sym.kind === 'point' ? 'area' : sym.kind,
        geometry: snap.geometry,
      });
    }
    this.selection = [fresh];
    this.selectedNode = null;
    this.pushHistory();
    this.renderOverlay();
    this.emit();
    return fresh;
  }

  /* ───────── 覆盖层（选择高亮 / 节点手柄 / 绘制预览 / 吸附） ───────── */

  private clearOverlay(): void {
    this.layers.overlay.removeChildren();
    this.overlayHandles = [];
  }

  private makeOverlayHighlight(
    primary: paper.Item,
    color: string,
    zoom: number,
    dash: boolean,
  ): paper.Item {
    const clone = this.cloneGeometry(primary);
    clone.strokeColor = new this.paper.Color(color);
    clone.fillColor = null;
    clone.strokeWidth = 1.7 / zoom;
    clone.dashArray = dash ? [5 / zoom, 3.5 / zoom] : [];
    clone.opacity = 0.95;
    this.layers.overlay.addChild(clone);
    return clone;
  }

  private drawSelectionOverlay(zoom: number): void {
    for (const obj of this.selection) {
      const sym = SYMBOLS[String(obj.data.symbolId)];
      const isNodeMode = this.tool === 'node';
      if (sym.kind === 'point') {
        const p = obj.data.anchor as paper.Point;
        const ring = new this.paper.Path.Circle({
          center: p,
          radius: 12.5,
          strokeColor: new this.paper.Color('#2b63d9'),
          strokeWidth: 1.5 / zoom,
          dashArray: [4 / zoom, 3 / zoom],
        });
        this.layers.overlay.addChild(ring);
        if (isNodeMode) {
          this.overlayHandles.push({
            type: 'anchor',
            pathRef: null,
            index: 0,
            point: p.clone(),
            pointObj: true,
          });
        }
      } else {
        const primary = this.getPrimary(obj);
        this.makeOverlayHighlight(primary, '#2b63d9', zoom, !isNodeMode);
      }
    }
  }

  private drawNodeHandles(obj: paper.Item, zoom: number): void {
    const primary = this.getPrimary(obj);
    const sym = SYMBOLS[String(obj.data.symbolId)];
    if (!sym || sym.kind === 'point') return;
    const paths = this.primaryPathsOf(primary);
    const sel = this.selectedNode;
    for (const p of paths) {
      p.segments.forEach((seg, i) => {
        const pt = seg.point;
        if (!seg.handleIn.isZero()) {
          this.drawHandle(seg, p, i, 'in', pt.add(seg.handleIn), zoom, sel);
        }
        if (!seg.handleOut.isZero()) {
          this.drawHandle(seg, p, i, 'out', pt.add(seg.handleOut), zoom, sel);
        }
        const size = 7 / zoom;
        const active = sel && sel.pathRef === p && sel.index === i;
        const rect = new this.paper.Path.Rectangle({
          point: [pt.x - size / 2, pt.y - size / 2],
          size: [size, size],
          fillColor: new this.paper.Color(active ? '#2b63d9' : '#ffffff'),
          strokeColor: new this.paper.Color('#2b63d9'),
          strokeWidth: 1.5 / zoom,
        });
        this.layers.overlay.addChild(rect);
        this.overlayHandles.push({ type: 'anchor', pathRef: p, index: i, point: pt.clone() });
      });
    }
  }

  private drawHandle(
    seg: paper.Segment,
    pathRef: paper.Path,
    index: number,
    kind: 'in' | 'out',
    handlePoint: paper.Point,
    zoom: number,
    _sel: SelectedNode | null,
  ): void {
    const pt = seg.point;
    const line = new this.paper.Path.Line(pt, handlePoint);
    line.strokeColor = new this.paper.Color('#6b97ee');
    line.strokeWidth = 1.1 / zoom;
    this.layers.overlay.addChild(line);
    const dot = new this.paper.Path.Circle({
      center: handlePoint,
      radius: 4.2 / zoom,
      fillColor: new this.paper.Color('#ffffff'),
      strokeColor: new this.paper.Color('#2b63d9'),
      strokeWidth: 1.6 / zoom,
    });
    this.layers.overlay.addChild(dot);
    this.overlayHandles.push({
      type: 'handle',
      kind,
      pathRef,
      index,
      point: handlePoint.clone(),
    });
  }

  private computeOrthoConstraint(last: paper.Point, raw: paper.Point): paper.Point {
    const dx = raw.x - last.x;
    const dy = raw.y - last.y;
    return Math.abs(dx) >= Math.abs(dy)
      ? new this.paper.Point(raw.x, last.y)
      : new this.paper.Point(last.x, raw.y);
  }

  private computeOrthoCorner(
    first: paper.Point | null,
    second: paper.Point | null,
    last: paper.Point | null,
  ): paper.Point | null {
    if (!first || !second || !last) return null;
    const eps = 0.001;
    if (Math.abs(last.x - first.x) < eps || Math.abs(last.y - first.y) < eps) return null;
    const firstHorizontal = Math.abs(second.x - first.x) >= Math.abs(second.y - first.y);
    const corner = firstHorizontal
      ? new this.paper.Point(first.x, last.y)
      : new this.paper.Point(last.x, first.y);
    if (corner.getDistance(first) < 0.01 || corner.getDistance(last) < 0.01) return null;
    return corner;
  }

  private getDraftPointsWithHover(): DraftPointState[] {
    const d = this.draft;
    if (!d) return [];
    const pts = d.points.map((p) => ({
      point: p.point,
      handleIn: p.handleIn,
      handleOut: p.handleOut,
    }));
    if (d.hover && !d.draggingHandle) {
      pts.push({
        point: d.hover,
        handleIn: new this.paper.Point(0, 0),
        handleOut: new this.paper.Point(0, 0),
      });
    }
    return pts;
  }

  private previewPathFromDraft(
    pts: DraftPointState[],
    sym: SymbolDef,
    closed: boolean,
  ): paper.Path {
    const segs = pts.map((p) => {
      const seg = new this.paper.Segment(p.point);
      seg.handleIn = p.handleIn || new this.paper.Point(0, 0);
      seg.handleOut = p.handleOut || new this.paper.Point(0, 0);
      return seg;
    });
    const path = new this.paper.Path({ segments: segs, closed: !!closed });
    this.applyPrimaryStyle(path, sym, true);
    if (sym.kind === 'line') {
      path.fillColor = null;
      path.opacity = 0.9;
      path.strokeWidth = Math.max(
        0.8,
        (sym.sw || 1.5) / Math.max(0.8, Math.sqrt(this.view.zoom) * 0.72),
      );
    } else if (sym.pattern) {
      path.fillColor = sym.fill ? new this.paper.Color(sym.fill) : null;
      path.opacity = 0.62;
    }
    if (pts.length < (sym.kind === 'area' ? 3 : 2)) path.fillColor = null;
    return path;
  }

  private drawDraftPreview(zoom: number): void {
    const sym = SYMBOLS[this.activeSymbolId];
    if (this.circleDrag) {
      const cd = this.circleDrag;
      const radius = cd.center.getDistance(cd.point);
      if (radius > 0.01) {
        const circle = new this.paper.Path.Circle({ center: cd.center, radius });
        this.applyPrimaryStyle(circle, sym, true);
        if (sym.kind === 'line') {
          circle.fillColor = null;
          circle.opacity = 0.9;
        } else if (sym.pattern && sym.fill) {
          circle.fillColor = new this.paper.Color(sym.fill);
        }
        this.layers.overlay.addChild(circle);
        const line = new this.paper.Path.Line(cd.center, cd.point);
        line.strokeColor = new this.paper.Color('#2b63d9');
        line.strokeWidth = 1 / zoom;
        line.dashArray = [3 / zoom, 3 / zoom];
        this.layers.overlay.addChild(line);
        const c = new this.paper.Path.Circle({
          center: cd.center,
          radius: 3.2 / zoom,
          fillColor: new this.paper.Color('#2b63d9'),
        });
        this.layers.overlay.addChild(c);
        if (this.hoverSnap && this.hoverSnap.type) {
          this.drawSnapMarker(this.hoverSnap.point, zoom);
        }
      }
      return;
    }
    const d = this.draft;
    if (!d || !d.points.length) return;
    const pts = this.getDraftPointsWithHover();
    const closed = sym.kind === 'area' && pts.length >= 3;
    if (pts.length >= 2) {
      const preview = this.previewPathFromDraft(pts, sym, closed);
      this.layers.overlay.addChild(preview);
    }
    if (this.tool === 'ortho' && sym.kind === 'area' && pts.length >= 3) {
      const first = d.points[0].point;
      const second = d.points.length > 1 ? d.points[1].point : d.hover || pts[1].point;
      const last = pts[pts.length - 1].point;
      const corner = this.computeOrthoCorner(first, second, last);
      if (corner) {
        const hint = new this.paper.Path({
          segments: [last, corner, first],
          strokeColor: new this.paper.Color('#6b97ee'),
          strokeWidth: 1.2 / zoom,
          dashArray: [4 / zoom, 3 / zoom],
          opacity: 0.85,
        });
        this.layers.overlay.addChild(hint);
        const dot = new this.paper.Path.Circle({
          center: corner,
          radius: 3 / zoom,
          fillColor: new this.paper.Color('#6b97ee'),
        });
        this.layers.overlay.addChild(dot);
      }
    }
    for (const p of d.points) {
      const dot = new this.paper.Path.Circle({
        center: p.point,
        radius: 3.6 / zoom,
        fillColor: new this.paper.Color('#ffffff'),
        strokeColor: new this.paper.Color('#2b63d9'),
        strokeWidth: 1.5 / zoom,
      });
      this.layers.overlay.addChild(dot);
      if (!p.handleIn.isZero() || !p.handleOut.isZero()) {
        if (!p.handleIn.isZero()) {
          const hIn = p.point.add(p.handleIn);
          const line = new this.paper.Path.Line(p.point, hIn);
          line.strokeColor = new this.paper.Color('#6b97ee');
          line.strokeWidth = 1 / zoom;
          this.layers.overlay.addChild(line);
          const dotIn = new this.paper.Path.Circle({
            center: hIn,
            radius: 3.2 / zoom,
            fillColor: new this.paper.Color('#ffffff'),
            strokeColor: new this.paper.Color('#2b63d9'),
            strokeWidth: 1.3 / zoom,
          });
          this.layers.overlay.addChild(dotIn);
        }
        if (!p.handleOut.isZero()) {
          const hOut = p.point.add(p.handleOut);
          const line = new this.paper.Path.Line(p.point, hOut);
          line.strokeColor = new this.paper.Color('#6b97ee');
          line.strokeWidth = 1 / zoom;
          this.layers.overlay.addChild(line);
          const dotOut = new this.paper.Path.Circle({
            center: hOut,
            radius: 3.2 / zoom,
            fillColor: new this.paper.Color('#ffffff'),
            strokeColor: new this.paper.Color('#2b63d9'),
            strokeWidth: 1.3 / zoom,
          });
          this.layers.overlay.addChild(dotOut);
        }
      }
    }
    if (this.hoverSnap && this.hoverSnap.type) {
      this.drawSnapMarker(this.hoverSnap.point, zoom);
    }
  }

  private drawSnapMarker(point: paper.Point, zoom: number): void {
    const ring = new this.paper.Path.Circle({
      center: point,
      radius: 6.5 / zoom,
      strokeColor: new this.paper.Color('#0ea5e9'),
      strokeWidth: 1.8 / zoom,
    });
    this.layers.overlay.addChild(ring);
    const len = 4 / zoom;
    const cross = new this.paper.Path({
      segments: [
        new this.paper.Point(point.x - len, point.y),
        new this.paper.Point(point.x + len, point.y),
        new this.paper.Point(point.x, point.y - len),
        new this.paper.Point(point.x, point.y + len),
      ],
      strokeColor: new this.paper.Color('#0ea5e9'),
      strokeWidth: 1.2 / zoom,
    });
    this.layers.overlay.addChild(cross);
  }

  private renderOverlay(): void {
    this.clearOverlay();
    const zoom = this.view.zoom;
    if (this.selection.length) this.drawSelectionOverlay(zoom);
    if (this.tool === 'node' && this.selection.length === 1) {
      this.drawNodeHandles(this.selection[0], zoom);
    }
    if (this.draft || this.circleDrag) this.drawDraftPreview(zoom);
    if (
      !this.draft &&
      !this.circleDrag &&
      this.hoverSnap &&
      this.hoverSnap.type &&
      this.tool !== 'select'
    ) {
      this.drawSnapMarker(this.hoverSnap.point, zoom);
    }
    if (this.paper.view) this.paper.view.update();
  }

  /* ───────── 交互引擎：吸附 / 命中 / 视图 ───────── */

  private eventScreenPoint(e: MouseEvent): paper.Point {
    const rect = this.paperCanvas.getBoundingClientRect();
    return new this.paper.Point(e.clientX - rect.left, e.clientY - rect.top);
  }

  private setCanvasCursor(cursor: string): void {
    this.paperCanvas.style.cursor = cursor || 'default';
  }

  private updateCanvasCursor(): void {
    if (this.panState) {
      this.setCanvasCursor('grabbing');
      return;
    }
    if (this.spaceDown || this.handMode) {
      this.setCanvasCursor('grab');
      return;
    }
    if (this.objDrag || this.refDrag || this.nodeDrag) {
      this.setCanvasCursor('move');
      return;
    }
    const sym = SYMBOLS[this.activeSymbolId];
    if (this.tool === 'select') {
      this.setCanvasCursor(sym.kind === 'point' && this.pointPlace ? 'crosshair' : 'default');
    } else if (this.tool === 'node') {
      this.setCanvasCursor('default');
    } else {
      this.setCanvasCursor('crosshair');
    }
  }

  private getSnapData(): { endpoints: paper.Point[]; paths: paper.Path[] } {
    const endpoints: paper.Point[] = [];
    const paths: paper.Path[] = [];
    for (const obj of this.getAllObjects()) {
      const sym = SYMBOLS[String(obj.data.symbolId)];
      if (!sym) continue;
      if (sym.kind === 'point') {
        if (obj.data.anchor) endpoints.push(obj.data.anchor as paper.Point);
        continue;
      }
      const primary = this.getPrimary(obj);
      for (const p of this.primaryPathsOf(primary)) {
        paths.push(p);
        for (const seg of p.segments) endpoints.push(seg.point);
      }
    }
    return { endpoints, paths };
  }

  private snapPoint(
    raw: paper.Point,
    opts: { endpoint?: boolean; edge?: boolean; grid?: boolean } = {},
  ): { point: paper.Point; type: string | null } {
    const tol = 11 / this.view.zoom;
    const data = this.getSnapData();
    if (this.snap.endpoint && opts.endpoint !== false) {
      let best: paper.Point | null = null;
      let bestD = tol;
      for (const pt of data.endpoints) {
        const d = raw.getDistance(pt);
        if (d < bestD) {
          bestD = d;
          best = pt;
        }
      }
      if (best) return { point: best.clone(), type: '端点吸附' };
    }
    if (this.snap.edge && opts.edge !== false) {
      let best: paper.Point | null = null;
      let bestD = tol;
      for (const p of data.paths) {
        let np: paper.Point | null = null;
        try {
          np = p.getNearestPoint(raw);
        } catch {
          np = null;
        }
        if (!np) continue;
        const d = raw.getDistance(np);
        if (d < bestD) {
          bestD = d;
          best = np;
        }
      }
      if (best) return { point: best.clone(), type: '边缘吸附' };
    }
    if (this.snap.grid && opts.grid !== false) {
      return {
        point: new this.paper.Point(
          Math.round(raw.x / GRID_WORLD) * GRID_WORLD,
          Math.round(raw.y / GRID_WORLD) * GRID_WORLD,
        ),
        type: '网格吸附',
      };
    }
    return { point: raw.clone(), type: null };
  }

  private applyOrthoSnap(last: paper.Point, raw: paper.Point): { point: paper.Point; type: string } {
    let p = this.computeOrthoConstraint(last, raw);
    let type = '90° 正交';
    const vertical = Math.abs(p.x - last.x) < 1e-6;
    if (this.snap.endpoint) {
      const tol = 12 / this.view.zoom;
      const data = this.getSnapData();
      let best: paper.Point | null = null;
      let bestD = tol;
      for (const ep of data.endpoints) {
        const aligned = Math.abs(ep.x - last.x) < 0.8 || Math.abs(ep.y - last.y) < 0.8;
        if (!aligned) continue;
        const d = raw.getDistance(ep);
        if (d < bestD) {
          bestD = d;
          best = ep;
        }
      }
      if (best) {
        if (vertical) return { point: new this.paper.Point(last.x, best.y), type: '端点吸附' };
        return { point: new this.paper.Point(best.x, last.y), type: '端点吸附' };
      }
    }
    if (this.snap.grid) {
      if (vertical) {
        p = new this.paper.Point(last.x, Math.round(p.y / GRID_WORLD) * GRID_WORLD);
      } else {
        p = new this.paper.Point(Math.round(p.x / GRID_WORLD) * GRID_WORLD, last.y);
      }
      type = '网格吸附';
    }
    return { point: p, type };
  }

  private hitTestObject(point: paper.Point, tolPx = 9): paper.Item | null {
    let bestPoint: paper.Item | null = null;
    let bestPD = Infinity;
    const ptTol = tolPx / this.view.zoom;
    for (const obj of this.getAllObjects()) {
      const sym = SYMBOLS[String(obj.data.symbolId)];
      if (!sym || sym.kind !== 'point') continue;
      const r = sym.code === '702' || sym.code === '706' || sym.code === '701' ? 10.5 : 5.2;
      const d = point.getDistance(obj.data.anchor as paper.Point);
      if (d <= r + ptTol && d < bestPD) {
        bestPD = d;
        bestPoint = obj;
      }
    }
    if (bestPoint) return bestPoint;

    const hidden: paper.Layer[] = [];
    for (const id of HELPER_LAYER_IDS) {
      const l = this.layers[id];
      if (l.visible) {
        l.visible = false;
        hidden.push(l);
      }
    }
    let hit: paper.HitResult | null = null;
    try {
      hit = this.paper.project.hitTest(point, {
        fill: true,
        stroke: true,
        segments: false,
        handles: false,
        tolerance: tolPx / this.view.zoom,
      });
    } catch {
      hit = null;
    } finally {
      for (const l of hidden) l.visible = true;
    }
    if (hit) {
      const obj = this.objectFromItem(hit.item);
      if (obj) return obj;
    }
    // 兜底：按边界距离扫描线 / 面对象
    let best: paper.Item | null = null;
    let bestD = tolPx / this.view.zoom;
    for (const obj of this.getAllObjects()) {
      const sym = SYMBOLS[String(obj.data.symbolId)];
      if (!sym || sym.kind === 'point') continue;
      const primary = this.getPrimary(obj);
      let np: paper.Point | null = null;
      try {
        np = (primary as paper.PathItem).getNearestPoint(point);
      } catch {
        np = null;
      }
      if (!np) continue;
      const d = point.getDistance(np);
      if (d <= bestD) {
        bestD = d;
        best = obj;
      }
    }
    return best;
  }

  private hitOverlayHandle(point: paper.Point, tolPx = 10): OverlayHandle | null {
    const tol = tolPx / this.view.zoom;
    let best: OverlayHandle | null = null;
    let bestD = tol;
    for (const h of this.overlayHandles) {
      const d = point.getDistance(h.point);
      if (d <= bestD) {
        bestD = d;
        best = h;
      }
    }
    return best;
  }

  private detectDoubleClick(screenPt: paper.Point): boolean {
    const now = performance.now();
    const last = this.lastClick;
    const isDbl =
      now - last.time < 340 && Math.hypot(screenPt.x - last.x, screenPt.y - last.y) < 7;
    this.lastClick = isDbl ? { time: 0, x: 0, y: 0 } : { time: now, x: screenPt.x, y: screenPt.y };
    return isDbl;
  }

  /* ───────── 视图变化 ───────── */

  private afterViewChange(zoomChanged: boolean): void {
    if (zoomChanged) this.updateRefAndGpxStyles();
    this.drawGrid();
    this.drawHud();
    this.renderOverlay();
    this.emit();
  }

  private zoomAt(screenPt: paper.Point, factor: number): void {
    const before = this.view.viewToProject(screenPt);
    const newZoom = Math.max(0.25, Math.min(8, this.view.zoom * factor));
    if (Math.abs(newZoom - this.view.zoom) < 1e-6) return;
    this.view.zoom = newZoom;
    const after = this.view.viewToProject(screenPt);
    this.view.center = this.view.center.add(before.subtract(after));
    this.afterViewChange(true);
  }

  zoomBy(factor: number): void {
    this.paper.activate();
    const rect = this.paperCanvas.getBoundingClientRect();
    this.zoomAt(new this.paper.Point(rect.width / 2, rect.height / 2), factor);
  }

  setHandMode(enabled: boolean): void {
    this.handMode = enabled;
    if (enabled) {
      this.panState = null;
    }
    this.updateCanvasCursor();
    this.emit();
  }

  toggleHandMode(): void {
    this.setHandMode(!this.handMode);
  }

  finishActiveDraft(): void {
    this.paper.activate();
    if (this.draft && this.draft.points.length > 0) {
      this.finishDrawing();
    } else if (this.circleDrag) {
      this.finishCircle();
    }
  }

  cancelActiveDraft(): void {
    this.paper.activate();
    if (this.draft || this.circleDrag) {
      this.cancelDraft();
      this.toast('已取消当前绘制');
    }
  }

  undoActiveDraftPoint(): void {
    this.paper.activate();
    if (!this.draft) return;
    if (this.draft.points.length <= 1) {
      this.cancelDraft();
      this.toast('已撤回起点并取消绘制');
      return;
    }
    this.draft.points.pop();
    this.renderOverlay();
    this.emit();
  }

  private getSceneBounds(): paper.Rectangle | null {
    const objs = this.getAllObjects();
    if (!objs.length) return null;
    let box: paper.Rectangle | null = null;
    for (const obj of objs) {
      const b: paper.Rectangle =
        obj.data.kind === 'point'
          ? new this.paper.Rectangle(
              (obj.data.anchor as paper.Point).x - 13,
              (obj.data.anchor as paper.Point).y - 13,
              26,
              26,
            )
          : this.getPrimary(obj).bounds;
      if (!b || (b.width === 0 && b.height === 0)) continue;
      box = box ? box.unite(b) : b.clone();
    }
    if (!box) return null;
    return box;
  }

  fitToContent(): void {
    this.paper.activate();
    const box = this.getSceneBounds();
    const rect = this.paperCanvas.getBoundingClientRect();
    const w = Math.max(100, rect.width);
    const h = Math.max(100, rect.height);
    if (!box) {
      this.view.zoom = HOME_ZOOM;
      this.view.center = new this.paper.Point(HOME_CENTER.x, HOME_CENTER.y);
      this.afterViewChange(true);
      return;
    }
    const pad = 82;
    const zx = (w - pad * 2) / Math.max(10, box.width);
    const zy = (h - pad * 2) / Math.max(10, box.height);
    this.view.zoom = Math.max(0.3, Math.min(3.4, Math.min(zx, zy)));
    this.view.center = box.center.clone();
    this.afterViewChange(true);
  }

  /* ───────── 覆盖层命中与节点操作 ───────── */

  private deleteSelectedNode(): void {
    const sel = this.selectedNode;
    if (!sel || !sel.pathRef) {
      this.toast('请先单击选中一个节点，再按 Delete 删除', 'warn');
      return;
    }
    const obj = this.selection[0];
    if (!obj) return;
    const sym = SYMBOLS[String(obj.data.symbolId)];
    const p = sel.pathRef;
    const min = sym.kind === 'area' ? 3 : 2;
    if (p.segments.length <= min) {
      this.toast(`${sym.kind === 'area' ? '面' : '线'}对象至少保留 ${min} 个节点`, 'warn');
      return;
    }
    p.removeSegment(sel.index);
    this.selectedNode = null;
    this.syncDecor(obj);
    this.pushHistory();
    this.renderOverlay();
    this.toast('已删除节点', 'ok');
  }

  private addNodeAtNearest(raw: paper.Point): void {
    const obj = this.selection[0];
    if (!obj) return;
    const sym = SYMBOLS[String(obj.data.symbolId)];
    if (sym.kind === 'point') {
      this.toast('点符号没有可编辑的线段节点', 'warn');
      return;
    }
    const primary = this.getPrimary(obj);
    const paths = this.primaryPathsOf(primary);
    let best: { path: paper.Path; loc: paper.CurveLocation; dist: number } | null = null;
    for (const p of paths) {
      let loc: paper.CurveLocation | null = null;
      try {
        loc = p.getNearestLocation(raw);
      } catch {
        loc = null;
      }
      if (!loc) continue;
      const d = loc.point.getDistance(raw);
      if (!best || d < best.dist) best = { path: p, loc, dist: d };
    }
    if (!best || best.dist > 16 / this.view.zoom) {
      this.toast('请双击线段附近以添加节点', 'warn');
      return;
    }
    const p = best.path;
    const loc = best.loc;
    let index = (typeof loc.index === 'number' ? loc.index : p.segments.length - 1) + 1;
    if (index > p.segments.length) index = p.segments.length;
    const newSeg = p.insert(index, loc.point.clone());
    if (!newSeg) return;
    const prev = p.segments[index > 0 ? index - 1 : p.segments.length - 1];
    const next = p.segments[(index + 1) % p.segments.length];
    if (prev && next) {
      const tangent = next.point.subtract(prev.point);
      if (
        tangent.length > 0.01 &&
        (!prev.handleOut.isZero() || !next.handleIn.isZero())
      ) {
        const h = tangent.multiply(0.12);
        newSeg.handleIn = h.multiply(-1);
        newSeg.handleOut = h.clone();
      }
    }
    this.selectedNode = { pathRef: p, index };
    this.syncDecor(obj);
    this.pushHistory();
    this.renderOverlay();
    this.toast('已在线段上添加节点', 'ok');
  }

  /* ───────── 点放置 / 绘制状态 ───────── */

  private placePointAt(pt: paper.Point, snapType: string | null): void {
    const sym = SYMBOLS[this.activeSymbolId];
    if (sym.kind !== 'point') return;
    const snap = {
      id: this.nextObjId,
      symbolId: this.activeSymbolId,
      kind: 'point' as const,
      x: pt.x,
      y: pt.y,
    };
    this.nextObjId += 1;
    const obj = this.createObjectFromSnapshot(snap);
    this.hoverSnap = null;
    this.selection = [obj];
    this.selectedNode = null;
    this.pushHistory();
    this.renderOverlay();
    this.toast(`已放置 ${sym.code} ${sym.name}${snapType ? '（' + snapType + '）' : ''}`, 'ok');
  }

  private startDraft(tool: StudioTool, pt: paper.Point): void {
    this.draft = {
      tool,
      points: [
        {
          point: pt.clone(),
          handleIn: new this.paper.Point(0, 0),
          handleOut: new this.paper.Point(0, 0),
        },
      ],
      hover: null,
      draggingHandle: false,
    };
  }

  private addDraftPoint(d: DraftState, pt: paper.Point): void {
    d.points.push({
      point: pt.clone(),
      handleIn: new this.paper.Point(0, 0),
      handleOut: new this.paper.Point(0, 0),
    });
  }

  private cancelDraft(render = true): void {
    this.draft = null;
    this.penDrag = null;
    this.circleDrag = null;
    this.hoverSnap = null;
    this.emit();
    if (render) this.renderOverlay();
  }

  private finishCircle(): void {
    const cd = this.circleDrag;
    if (!cd) return;
    this.circleDrag = null;
    this.hoverSnap = null;
    const sym = SYMBOLS[this.activeSymbolId];
    const radius = cd.center.getDistance(cd.point);
    if (radius < 1.2 / this.view.zoom) {
      this.renderOverlay();
      return;
    }
    if (sym.kind === 'point') {
      this.renderOverlay();
      return;
    }
    const snap = {
      id: this.nextObjId,
      symbolId: this.activeSymbolId,
      kind: sym.kind,
      geometry: circleGeometry({ x: cd.center.x, y: cd.center.y }, radius),
    };
    this.nextObjId += 1;
    const obj = this.createObjectFromSnapshot(snap);
    this.selection = [obj];
    this.selectedNode = null;
    this.pushHistory();
    this.renderOverlay();
    this.toast(`已创建圆形 ${sym.code} ${sym.name}`, 'ok');
  }

  private finishDrawing(options: { closed?: boolean } = {}): void {
    const d = this.draft;
    if (!d) return;
    const sym = SYMBOLS[this.activeSymbolId];
    const minPts = sym.kind === 'area' ? 3 : 2;
    let pts = d.points.map((p) => ({
      point: p.point.clone(),
      handleIn: p.handleIn.clone(),
      handleOut: p.handleOut.clone(),
    }));
    const cleaned: typeof pts = [];
    for (const pt of pts) {
      if (!cleaned.length) {
        cleaned.push(pt);
        continue;
      }
      const prev = cleaned[cleaned.length - 1];
      const dup =
        prev.point.getDistance(pt.point) < 1.0 / this.view.zoom &&
        prev.handleIn.isZero() &&
        prev.handleOut.isZero() &&
        pt.handleIn.isZero() &&
        pt.handleOut.isZero();
      if (!dup) cleaned.push(pt);
    }
    pts = cleaned;
    const closed = sym.kind === 'area' || !!options.closed;

    if (closed && pts.length > minPts) {
      const first = pts[0].point;
      const last = pts[pts.length - 1].point;
      if (first.getDistance(last) < 1.8 / this.view.zoom) pts.pop();
    }
    if (pts.length < minPts) {
      this.toast(
        sym.kind === 'area' ? '面对象至少需要 3 个顶点' : '线对象至少需要 2 个顶点',
        'warn',
      );
      this.cancelDraft();
      return;
    }

    if (d.tool === 'ortho' && closed && pts.length >= 3) {
      const first = pts[0].point;
      const last = pts[pts.length - 1].point;
      const eps = 0.0001;
      if (Math.abs(last.x - first.x) > eps && Math.abs(last.y - first.y) > eps) {
        const second = pts[1].point;
        const firstHorizontal = Math.abs(second.x - first.x) >= Math.abs(second.y - first.y);
        const corner = firstHorizontal
          ? new this.paper.Point(first.x, last.y)
          : new this.paper.Point(last.x, first.y);
        if (corner.getDistance(last) > eps && corner.getDistance(first) > eps) {
          pts.push({
            point: corner,
            handleIn: new this.paper.Point(0, 0),
            handleOut: new this.paper.Point(0, 0),
          });
        }
      }
    }

    const geometry: PathGeom = {
      compound: false,
      closed,
      segments: pts.map((p) => ({
        p: [p.point.x, p.point.y],
        hi: [p.handleIn.x, p.handleIn.y],
        ho: [p.handleOut.x, p.handleOut.y],
      })),
    };
    if (sym.kind === 'point') {
      this.cancelDraft();
      return;
    }
    const snap = {
      id: this.nextObjId,
      symbolId: this.activeSymbolId,
      kind: sym.kind,
      geometry,
    };
    this.nextObjId += 1;
    let obj: paper.Item;
    try {
      obj = this.createObjectFromSnapshot(snap);
    } catch (err) {
      console.error(err);
      this.toast('创建对象失败，请重试', 'warn');
      this.cancelDraft();
      return;
    }
    this.draft = null;
    this.penDrag = null;
    this.hoverSnap = null;
    this.selection = [obj];
    this.selectedNode = null;
    this.pushHistory();
    this.renderOverlay();
    this.toast(`已创建 ${sym.code} ${sym.name}`, 'ok');
  }

  /* ───────── 指针按下分派 ───────── */

  private exitToSelectCursor(toastMsg = '已恢复选择鼠标'): void {
    this.pointPlace = false;
    this.tool = 'select';
    this.updateCanvasCursor();
    this.renderOverlay();
    this.emit();
    if (toastMsg) this.toast(toastMsg);
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.target !== this.paperCanvas) return;
    if (e.button === 2) {
      e.preventDefault();
      if (this.draft) {
        this.finishDrawing();
      } else if (this.circleDrag) {
        this.cancelDraft();
        this.toast('已取消当前绘制');
      } else if (this.pointPlace || this.tool !== 'select') {
        this.exitToSelectCursor();
      } else if (this.selection.length) {
        this.clearSelection();
      }
      return;
    }
    if (e.button !== 0 && e.button !== 1) return;
    this.paper.activate();
    const screenPt = this.eventScreenPoint(e);
    const raw = this.view.viewToProject(screenPt);
    this.updateCoords(raw);

    if (e.pointerType === 'touch') {
      this.activeTouchPointers.set(e.pointerId, screenPt.clone());
      if (this.activeTouchPointers.size === 2) {
        e.preventDefault();
        // 第二指落下时中止可能误触发的单指拖拽，切入双指捏合缩放 + 平移
        this.panState = null;
        this.objDrag = null;
        this.nodeDrag = null;
        this.refDrag = null;
        this.penDrag = null;
        this.circleDrag = null;
        const pts = [...this.activeTouchPointers.values()];
        const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const mid = new this.paper.Point((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
        this.pinchState = {
          startDist: dist,
          startMid: mid,
          startZoom: this.view.zoom,
          startCenter: this.view.center.clone(),
        };
        return;
      }
      if (this.activeTouchPointers.size > 2) return;
    }

    if (e.button === 1 || ((this.spaceDown || this.handMode) && e.button === 0)) {
      e.preventDefault();
      this.panState = {
        startScreen: screenPt.clone(),
        startCenter: this.view.center.clone(),
        pointerId: e.pointerId,
      };
      try {
        this.paperCanvas.setPointerCapture(e.pointerId);
      } catch {
        /* noop */
      }
      this.updateCanvasCursor();
      return;
    }
    if (e.button !== 0) return;

    const active = document.activeElement as HTMLElement | null;
    if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
      active.blur();
    }
    const isDbl = this.detectDoubleClick(screenPt);
    try {
      this.paperCanvas.setPointerCapture(e.pointerId);
    } catch {
      /* noop */
    }
    this.pointerId = e.pointerId;
    const sym = SYMBOLS[this.activeSymbolId];
    const tool = this.tool;

    if (tool === 'select') {
      this.handleSelectDown(raw, screenPt, e, isDbl, sym);
    } else if (tool === 'node') {
      this.handleNodeDown(raw, screenPt, e, isDbl);
    } else if (tool === 'pen' || tool === 'ortho' || tool === 'polygon') {
      this.handlePathDrawDown(raw, screenPt, e, isDbl, sym, tool);
    } else if (tool === 'circle') {
      this.handleCircleDown(raw, screenPt, e, isDbl, sym);
    }
  };

  private handleSelectDown(
    raw: paper.Point,
    screenPt: paper.Point,
    e: PointerEvent,
    isDbl: boolean,
    sym: SymbolDef,
  ): void {
    if (this.refImage && !this.refLocked && e.altKey) {
      this.refDrag = { lastProj: raw.clone(), moved: false };
      this.updateCanvasCursor();
      return;
    }
    const hit = this.hitTestObject(raw, 9);
    const hitIsPoint = hit && SYMBOLS[String(hit.data.symbolId)].kind === 'point';
    if (sym.kind === 'point' && this.pointPlace && !e.shiftKey && !hitIsPoint) {
      const res = this.snapPoint(raw);
      this.placePointAt(res.point, res.type);
      return;
    }
    if (hit) {
      const already = this.selection.includes(hit);
      if (e.shiftKey) {
        if (already) this.setSelection(this.selection.filter((o) => o !== hit));
        else this.setSelection([...this.selection, hit]);
        return;
      }
      if (!already) this.setSelection([hit]);
      else {
        this.renderOverlay();
        this.emit();
      }
      if (isDbl) {
        const hs = SYMBOLS[String(hit.data.symbolId)];
        if (hs.code === '702') {
          const input = document.getElementById('controlNumInput') as HTMLInputElement | null;
          if (input) {
            input.focus();
            input.select();
          }
        }
        return;
      }
      this.objDrag = {
        obj: hit,
        lastProj: raw.clone(),
        startScreen: screenPt.clone(),
        moved: false,
      };
      this.updateCanvasCursor();
      return;
    }

    if (!e.shiftKey && this.selection.length) this.clearSelection();
    if (this.refImage && !this.refLocked) {
      const raster = this.getRefRaster();
      if (raster && raster.bounds.contains(raw)) {
        this.refDrag = { lastProj: raw.clone(), moved: false };
        this.updateCanvasCursor();
        return;
      }
    }
    this.renderOverlay();
    this.emit();
  }

  private handleNodeDown(
    raw: paper.Point,
    screenPt: paper.Point,
    _e: PointerEvent,
    isDbl: boolean,
  ): void {
    const handle = this.hitOverlayHandle(raw, 11);
    if (handle) {
      if (handle.pointObj) {
        const obj = this.selection[0];
        if (obj && obj.data.kind === 'point') {
          this.nodeDrag = {
            kind: 'point',
            obj,
            lastProj: raw.clone(),
            startScreen: screenPt.clone(),
            index: 0,
            moved: false,
          };
          return;
        }
      }
      if (handle.type === 'anchor' && handle.pathRef) {
        this.selectedNode = { pathRef: handle.pathRef, index: handle.index };
        this.nodeDrag = {
          kind: 'anchor',
          pathRef: handle.pathRef,
          index: handle.index,
          lastProj: raw.clone(),
          startScreen: screenPt.clone(),
          moved: false,
        };
        this.renderOverlay();
        return;
      }
      if (handle.type === 'handle' && handle.pathRef) {
        this.selectedNode = { pathRef: handle.pathRef, index: handle.index };
        this.nodeDrag = {
          kind: 'handle',
          handleKind: handle.kind,
          pathRef: handle.pathRef,
          index: handle.index,
          lastProj: raw.clone(),
          startScreen: screenPt.clone(),
          moved: false,
        };
        this.renderOverlay();
        return;
      }
    }
    if (isDbl) {
      if (this.selection.length === 1) this.addNodeAtNearest(raw);
      return;
    }
    const hit = this.hitTestObject(raw, 9);
    if (hit) {
      if (!this.selection.includes(hit) || this.selection.length !== 1) this.setSelection([hit]);
      else {
        this.renderOverlay();
        this.emit();
      }
      return;
    }
    if (this.selection.length) this.clearSelection();
  }

  private handlePathDrawDown(
    raw: paper.Point,
    screenPt: paper.Point,
    e: PointerEvent,
    isDbl: boolean,
    sym: SymbolDef,
    tool: StudioTool,
  ): void {
    if (sym.kind === 'point') {
      const res = this.snapPoint(raw);
      this.placePointAt(res.point, res.type);
      return;
    }
    if (isDbl) {
      if (this.draft && this.draft.points.length) this.finishDrawing();
      return;
    }
    if (!this.draft) {
      const res = this.snapPoint(raw);
      this.startDraft(tool, res.point);
      this.hoverSnap = res.type ? { point: res.point.clone(), type: res.type } : null;
      if (tool === 'pen') {
        this.penDrag = { index: 0, startScreen: screenPt.clone(), active: false };
      }
      this.emit();
      this.renderOverlay();
      return;
    }
    const d = this.draft;
    if (d.tool !== tool) {
      this.cancelDraft();
      return;
    }
    const lastPt = d.points[d.points.length - 1].point;

    if (e.ctrlKey || e.metaKey) {
      if (tool === 'ortho') {
        const res = this.applyOrthoSnap(lastPt, raw);
        if (res.point.getDistance(lastPt) > 1.2 / this.view.zoom) {
          this.addDraftPoint(d, res.point);
        }
        this.finishDrawing({ closed: true });
      } else {
        const res = this.snapPoint(raw);
        if (res.point.getDistance(d.points[0].point) >= 10 / this.view.zoom) {
          if (res.point.getDistance(lastPt) > 1.2 / this.view.zoom) {
            this.addDraftPoint(d, res.point);
          }
        }
        this.finishDrawing({ closed: true });
      }
      return;
    }

    let target: paper.Point;
    let snapType: string | null;
    if (tool === 'ortho') {
      const res = this.applyOrthoSnap(lastPt, raw);
      target = res.point;
      snapType = res.type;
    } else if (tool === 'pen' && e.shiftKey) {
      target = this.computeOrthoConstraint(lastPt, raw);
      if (this.snap.grid) {
        if (Math.abs(target.x - lastPt.x) < 1e-6) {
          target.y = Math.round(target.y / GRID_WORLD) * GRID_WORLD;
        } else {
          target.x = Math.round(target.x / GRID_WORLD) * GRID_WORLD;
        }
      }
      snapType = '水平/垂直';
    } else {
      const res = this.snapPoint(raw);
      target = res.point;
      snapType = res.type;
    }
    if (target.getDistance(lastPt) < 1.8 / this.view.zoom) return;
    this.addDraftPoint(d, target);
    d.hover = null;
    d.draggingHandle = false;
    this.hoverSnap = snapType ? { point: target.clone(), type: snapType } : null;
    if (tool === 'pen') {
      this.penDrag = { index: d.points.length - 1, startScreen: screenPt.clone(), active: false };
    }
    this.renderOverlay();
  }

  private handleCircleDown(
    raw: paper.Point,
    screenPt: paper.Point,
    _e: PointerEvent,
    _isDbl: boolean,
    sym: SymbolDef,
  ): void {
    if (sym.kind === 'point') {
      const res = this.snapPoint(raw);
      this.placePointAt(res.point, res.type);
      return;
    }
    if (this.draft) this.cancelDraft(false);
    const res = this.snapPoint(raw);
    this.circleDrag = {
      center: res.point.clone(),
      point: res.point.clone(),
      startScreen: screenPt.clone(),
    };
    this.hoverSnap = res.type ? { point: res.point.clone(), type: res.type } : null;
    this.renderOverlay();
  }

  /* ───────── 指针移动 ───────── */

  private readonly onPointerMove = (e: PointerEvent): void => {
    this.paper.activate();
    const screenPt = this.eventScreenPoint(e);
    const raw = this.view.viewToProject(screenPt);
    this.updateCoords(raw);

    if (e.pointerType === 'touch' && this.activeTouchPointers.has(e.pointerId)) {
      this.activeTouchPointers.set(e.pointerId, screenPt.clone());
      if (this.pinchState && this.activeTouchPointers.size >= 2) {
        e.preventDefault();
        const pts = [...this.activeTouchPointers.values()];
        const dist = Math.max(12, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const mid = new this.paper.Point((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
        const ps = this.pinchState;
        const nextZoom = Math.max(0.25, Math.min(8, ps.startZoom * (dist / ps.startDist)));
        // 先按起始中心计算起始中点对应的世界坐标，再保持其贴合当前手指中点
        const startMidWorld = ps.startCenter.add(
          ps.startMid
            .subtract(new this.paper.Point(this.view.viewSize.width / 2, this.view.viewSize.height / 2))
            .divide(ps.startZoom),
        );
        const nextCenter = startMidWorld.subtract(
          mid
            .subtract(new this.paper.Point(this.view.viewSize.width / 2, this.view.viewSize.height / 2))
            .divide(nextZoom),
        );
        this.view.zoom = nextZoom;
        this.view.center = nextCenter;
        this.afterViewChange(true);
        return;
      }
    }

    if (this.panState) {
      const ps = this.panState;
      const dx = (screenPt.x - ps.startScreen.x) / this.view.zoom;
      const dy = (screenPt.y - ps.startScreen.y) / this.view.zoom;
      this.view.center = ps.startCenter.subtract(new this.paper.Point(dx, dy));
      this.drawGrid();
      this.drawHud();
      this.renderOverlay();
      return;
    }

    if (this.nodeDrag) {
      const nd = this.nodeDrag;
      const delta = raw.subtract(nd.lastProj);
      if (delta.length < 1e-7) return;
      if (
        !nd.moved &&
        Math.hypot(screenPt.x - nd.startScreen.x, screenPt.y - nd.startScreen.y) < 1.2
      ) {
        return;
      }
      nd.lastProj = raw.clone();
      nd.moved = true;
      if (nd.kind === 'point' && nd.obj) {
        nd.obj.translate(delta);
        nd.obj.data.anchor = (nd.obj.data.anchor as paper.Point).add(delta);
      } else if (nd.kind === 'anchor' && nd.pathRef) {
        const seg = nd.pathRef.segments[nd.index];
        if (seg) seg.point = seg.point.add(delta);
      } else if (nd.kind === 'handle' && nd.pathRef) {
        const seg = nd.pathRef.segments[nd.index];
        if (seg) {
          if (nd.handleKind === 'in') seg.handleIn = seg.handleIn.add(delta);
          else seg.handleOut = seg.handleOut.add(delta);
        }
      }
      this.renderOverlay();
      return;
    }

    if (this.objDrag) {
      const od = this.objDrag;
      const delta = raw.subtract(od.lastProj);
      if (delta.length < 1e-7) return;
      if (
        !od.moved &&
        Math.hypot(screenPt.x - od.startScreen.x, screenPt.y - od.startScreen.y) < 1.2
      ) {
        return;
      }
      od.lastProj = raw.clone();
      od.moved = true;
      od.obj.translate(delta);
      if (od.obj.data.kind === 'point' && od.obj.data.anchor) {
        od.obj.data.anchor = (od.obj.data.anchor as paper.Point).add(delta);
      }
      this.renderOverlay();
      return;
    }

    if (this.refDrag) {
      const rd = this.refDrag;
      const delta = raw.subtract(rd.lastProj);
      if (delta.length < 1e-7) return;
      rd.lastProj = raw.clone();
      rd.moved = true;
      this.layers.ref.translate(delta);
      this.renderOverlay();
      return;
    }

    if (this.circleDrag) {
      const cd = this.circleDrag;
      const res = this.snapPoint(raw, { edge: false });
      cd.point = res.point.clone();
      this.hoverSnap = res.type ? { point: res.point.clone(), type: res.type } : null;
      this.renderOverlay();
      return;
    }

    if (this.draft) {
      this.updateDraftHover(raw, screenPt, e);
      this.renderOverlay();
      return;
    }

    this.updateCursorForHover(raw);
  };

  private updateCursorForHover(raw: paper.Point): void {
    if (this.tool === 'select') return;
    const hit = this.hitOverlayHandle(raw, 11);
    if (hit) {
      this.setCanvasCursor('pointer');
    } else if (this.tool === 'node') {
      const objHit = this.hitTestObject(raw, 9);
      this.setCanvasCursor(objHit ? 'move' : 'default');
    } else {
      this.setCanvasCursor('crosshair');
    }
  }

  private updateDraftHover(raw: paper.Point, screenPt: paper.Point, e: PointerEvent): void {
    const d = this.draft;
    if (!d) return;
    const tool = d.tool;
    if (this.penDrag && d.points[this.penDrag.index]) {
      const pd = this.penDrag;
      if (!pd.active) {
        const dist = Math.hypot(screenPt.x - pd.startScreen.x, screenPt.y - pd.startScreen.y);
        if (dist > 3.5) pd.active = true;
      }
      if (pd.active) {
        const seg = d.points[pd.index];
        const h = raw.subtract(seg.point);
        seg.handleOut = h.clone();
        seg.handleIn = h.multiply(-1);
        d.draggingHandle = true;
        d.hover = null;
        this.hoverSnap = null;
        return;
      }
    }
    d.draggingHandle = false;
    const lastPt = d.points[d.points.length - 1].point;
    if (tool === 'ortho') {
      const res = this.applyOrthoSnap(lastPt, raw);
      d.hover = res.point;
      this.hoverSnap = res.type ? { point: res.point.clone(), type: res.type } : null;
    } else if (tool === 'pen' && e.shiftKey) {
      let target = this.computeOrthoConstraint(lastPt, raw);
      if (this.snap.grid) {
        if (Math.abs(target.x - lastPt.x) < 1e-6) {
          target.y = Math.round(target.y / GRID_WORLD) * GRID_WORLD;
        } else {
          target.x = Math.round(target.x / GRID_WORLD) * GRID_WORLD;
        }
      }
      d.hover = target;
      this.hoverSnap = { point: target.clone(), type: '水平/垂直' };
    } else {
      const res = this.snapPoint(raw);
      d.hover = res.point;
      this.hoverSnap = res.type ? { point: res.point.clone(), type: res.type } : null;
    }
  }

  /* ───────── 指针抬起 / 取消 ───────── */

  private releaseCapture(e?: Event): void {
    try {
      if (e && this.pointerId !== null) this.paperCanvas.releasePointerCapture(this.pointerId);
    } catch {
      /* noop */
    }
    this.pointerId = null;
  }

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') {
      this.activeTouchPointers.delete(e.pointerId);
      if (this.activeTouchPointers.size < 2) this.pinchState = null;
    }
    if (this.panState) {
      this.panState = null;
      this.releaseCapture(e);
      this.updateCanvasCursor();
      return;
    }
    if (this.nodeDrag) {
      const nd = this.nodeDrag;
      this.nodeDrag = null;
      if (nd.moved) {
        const obj = this.selection[0];
        if (obj) this.syncDecor(obj);
        this.pushHistory();
      }
      this.renderOverlay();
      this.releaseCapture(e);
      this.updateCanvasCursor();
      return;
    }
    if (this.objDrag) {
      const od = this.objDrag;
      this.objDrag = null;
      if (od.moved) this.pushHistory();
      this.renderOverlay();
      this.releaseCapture(e);
      this.updateCanvasCursor();
      return;
    }
    if (this.refDrag) {
      const rd = this.refDrag;
      this.refDrag = null;
      if (rd.moved) this.toast('已移动参考底图', 'ok');
      this.renderOverlay();
      this.releaseCapture(e);
      this.updateCanvasCursor();
      return;
    }
    if (this.penDrag) {
      this.penDrag = null;
      if (this.draft) this.draft.draggingHandle = false;
      this.renderOverlay();
      this.releaseCapture(e);
      return;
    }
    if (this.circleDrag) {
      this.finishCircle();
      this.releaseCapture(e);
      this.updateCanvasCursor();
      return;
    }
    this.releaseCapture(e);
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') {
      this.activeTouchPointers.delete(e.pointerId);
      if (this.activeTouchPointers.size < 2) this.pinchState = null;
    }
    this.panState = null;
    if (this.nodeDrag) {
      const nd = this.nodeDrag;
      this.nodeDrag = null;
      if (nd.moved) {
        const obj = this.selection[0];
        if (obj) this.syncDecor(obj);
        this.pushHistory();
      }
    }
    this.objDrag = null;
    this.refDrag = null;
    this.penDrag = null;
    if (this.draft) this.draft.draggingHandle = false;
    this.circleDrag = null;
    this.releaseCapture(e);
    this.renderOverlay();
    this.updateCanvasCursor();
  };

  private readonly onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  /* ───────── 符号切换 / 工具切换 ───────── */

  setActiveSymbol(id: string): void {
    this.paper.activate();
    const newSym = SYMBOLS[id];
    if (!newSym) return;
    if (this.selection.length === 1) {
      const obj = this.selection[0];
      const objSym = SYMBOLS[String(obj.data.symbolId)];
      this.activeSymbolId = id;
      this.pointPlace = false;
      this.ensureCompatibleTool(newSym);
      if (objSym && objSym.kind === newSym.kind) {
        this.convertObjectSymbol(obj, id);
        this.toast(`已转换为 ${newSym.code} ${newSym.name}`, 'ok');
        this.updateCanvasCursor();
        this.renderOverlay();
        this.emit();
      } else {
        this.updateCanvasCursor();
        this.renderOverlay();
        this.emit();
        this.toast(
          `类型不同：已切换画笔为 ${newSym.code} ${newSym.name}，点击「填充 / 仅描边」可在线 / 面之间转换`,
          'warn',
        );
      }
      return;
    }
    if (this.selection.length > 1) {
      this.activeSymbolId = id;
      this.pointPlace = false;
      this.ensureCompatibleTool(newSym);
      this.updateCanvasCursor();
      this.renderOverlay();
      this.emit();
      this.toast('已切换画笔；批量转换请先单选对象', 'warn');
      return;
    }
    this.activeSymbolId = id;
    if (this.draft) this.cancelDraft(false);
    this.pointPlace = false;
    if (newSym.kind === 'point') {
      this.tool = 'select';
      this.pointPlace = true;
    } else if (newSym.kind === 'line') {
      if (!['pen', 'ortho', 'circle'].includes(this.tool)) this.tool = 'pen';
    } else if (newSym.kind === 'area') {
      if (!['ortho', 'polygon', 'pen', 'circle'].includes(this.tool)) this.tool = 'polygon';
    }
    this.selectedNode = null;
    this.updateCanvasCursor();
    this.renderOverlay();
    this.emit();
  }

  private toolAllowed(tool: StudioTool, sym: SymbolDef): boolean {
    if (tool === 'select') return true;
    if (tool === 'circle') return true;
    if (tool === 'node') return sym.kind !== 'point';
    if (sym.kind === 'point') return false;
    if (sym.kind === 'line') return tool === 'pen' || tool === 'ortho';
    return tool === 'pen' || tool === 'ortho' || tool === 'polygon';
  }

  private defaultToolFor(sym: SymbolDef): StudioTool {
    if (sym.kind === 'point') return 'select';
    if (sym.kind === 'line') return 'pen';
    return 'polygon';
  }

  private ensureCompatibleTool(sym: SymbolDef): void {
    if (!this.toolAllowed(this.tool, sym)) {
      if (this.draft) this.cancelDraft();
      this.tool = this.defaultToolFor(sym);
      this.selectedNode = null;
    }
  }

  setTool(tool: StudioTool): void {
    this.paper.activate();
    const sym = SYMBOLS[this.activeSymbolId];
    if (!this.toolAllowed(tool, sym)) {
      const names: Record<StudioTool, string> = {
        select: '选择',
        node: '节点编辑',
        pen: '曲线',
        ortho: '直角',
        polygon: '多边形',
        circle: '圆形',
      };
      let extra = '';
      if (sym.kind === 'line' && tool === 'polygon') extra = '；多边形工具仅用于面符号';
      if (sym.kind === 'point') extra = '；点符号直接单击放置';
      this.toast(
        `当前为${
          sym.group === 'course' ? '赛事·' : ''
        }${sym.kind === 'area' ? '面' : sym.kind === 'line' ? '线' : '点'}符号「${sym.code} ${
          sym.name
        }」，不能使用「${names[tool]}」工具${extra}`,
        'warn',
      );
      return;
    }
    if (this.tool !== tool && this.draft) this.cancelDraft(false);
    this.tool = tool;
    this.pointPlace = false;
    this.selectedNode = null;
    this.hoverSnap = null;
    this.updateCanvasCursor();
    this.renderOverlay();
    this.emit();
  }

  toggleSnap(key: SnapKey): void {
    this.snap[key] = !this.snap[key];
    const names: Record<SnapKey, string> = {
      endpoint: '端点吸附',
      edge: '边缘吸附',
      grid: '网格吸附',
    };
    this.toast(`${names[key]}已${this.snap[key] ? '开启' : '关闭'}`);
    this.emit();
  }

  toggleGrid(): void {
    this.showGrid = !this.showGrid;
    this.drawGrid();
    this.renderOverlay();
    this.emit();
    this.toast(this.showGrid ? '已显示参考网格' : '已隐藏参考网格');
  }

  toggleRuler(): void {
    this.showRuler = !this.showRuler;
    this.drawHud();
    this.renderOverlay();
    this.emit();
    this.toast(this.showRuler ? '已显示比例尺与标尺' : '已隐藏比例尺与标尺');
  }

  changeMapScale(scale: number): void {
    this.mapScale = scale;
    this.drawHud();
    this.emit();
  }

  toggleGroupCollapsed(groupId: SymbolGroupId): void {
    this.collapsedGroups = {
      ...this.collapsedGroups,
      [groupId]: !this.collapsedGroups[groupId],
    };
    this.emit();
  }

  isCanvasDirty(): boolean {
    return this.getAllObjects().length > 0 || !!this.refImage || this.hasGpx;
  }

  getObjectCount(): number {
    return this.getAllObjects().length;
  }

  /* ───────── 键盘与滚轮 ───────── */

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (document.getElementById('ms-modal')) return;
    const el = e.target as HTMLElement | null;
    const tag = el && el.tagName;
    if (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      (el && el.isContentEditable)
    ) {
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      if (!this.spaceDown) {
        this.spaceDown = true;
        this.updateCanvasCursor();
      }
      return;
    }
    const ctrl = e.ctrlKey || e.metaKey;
    const key = (e.key || '').toLowerCase();
    if (ctrl && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (ctrl && key === 'y') {
      e.preventDefault();
      this.redo();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (this.draft || this.circleDrag) {
        this.cancelDraft();
        this.toast('已取消当前绘制（再按 Esc 恢复选择鼠标）');
      } else if (this.tool === 'node' && this.selectedNode) {
        this.selectedNode = null;
        this.renderOverlay();
      } else if (this.pointPlace || this.tool !== 'select') {
        this.exitToSelectCursor();
      } else if (this.selection.length) {
        this.clearSelection();
      }
      return;
    }
    if (e.key === 'Enter') {
      if (this.draft) {
        e.preventDefault();
        this.finishDrawing();
      }
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (this.tool === 'node' && this.selectedNode) {
        e.preventDefault();
        this.deleteSelectedNode();
      } else if (this.tool === 'node' && this.selection.length === 1) {
        e.preventDefault();
        this.deleteSelectedNode();
      } else if (this.selection.length && this.tool !== 'node') {
        e.preventDefault();
        this.deleteSelection();
      }
      return;
    }
    if (ctrl || e.altKey) return;
    switch (key) {
      case 'v':
        this.setTool('select');
        break;
      case 'a':
        this.setTool('node');
        break;
      case 'p':
        this.setTool('pen');
        break;
      case 'r':
        this.setTool('ortho');
        break;
      case 'g':
        this.setTool('polygon');
        break;
      case 'c':
        this.setTool('circle');
        break;
      default:
        break;
    }
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (e.code === 'Space') {
      this.spaceDown = false;
      this.updateCanvasCursor();
    }
  };

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.paper.activate();
    const screenPt = this.eventScreenPoint(e);
    const unit = e.deltaMode === 1 ? 0.045 : 0.0014;
    const factor = Math.exp(-e.deltaY * unit);
    this.zoomAt(screenPt, factor);
  };

  /* ───────── 网格 / 标尺 / 参考底图 / GPX ───────── */

  private drawGrid(): void {
    const gridCanvas = this.gridCanvas;
    if (!gridCanvas) return;
    const ctx = gridCanvas.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const w = this.view.viewSize.width;
    const h = this.view.viewSize.height;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#f3f0e7';
    ctx.fillRect(0, 0, w, h);
    if (!this.showGrid) return;

    const tl = this.view.viewToProject(new this.paper.Point(0, 0));
    const br = this.view.viewToProject(new this.paper.Point(w, h));
    let step = GRID_WORLD;
    while (step * this.view.zoom < 11) step *= 2;
    while (step * this.view.zoom > 64 && step > 2) step /= 2;

    let guard = 0;
    const xStart = Math.floor(tl.x / step) * step;
    for (let x = xStart; x <= br.x && guard < 500; x += step, guard += 1) {
      const sx = this.view.projectToView(new this.paper.Point(x, tl.y)).x;
      const idx = Math.round(x / step);
      const major = idx % 5 === 0;
      const origin = Math.abs(x) < 1e-6;
      ctx.beginPath();
      ctx.moveTo(sx + 0.5, 0);
      ctx.lineTo(sx + 0.5, h);
      ctx.lineWidth = origin ? 1.25 : 1;
      ctx.strokeStyle = origin
        ? 'rgba(43,99,217,.22)'
        : major
          ? 'rgba(71,85,105,.17)'
          : 'rgba(71,85,105,.075)';
      ctx.stroke();
    }
    guard = 0;
    const yStart = Math.floor(tl.y / step) * step;
    for (let y = yStart; y <= br.y && guard < 500; y += step, guard += 1) {
      const sy = this.view.projectToView(new this.paper.Point(tl.x, y)).y;
      const idx = Math.round(y / step);
      const major = idx % 5 === 0;
      const origin = Math.abs(y) < 1e-6;
      ctx.beginPath();
      ctx.moveTo(0, sy + 0.5);
      ctx.lineTo(w, sy + 0.5);
      ctx.lineWidth = origin ? 1.25 : 1;
      ctx.strokeStyle = origin
        ? 'rgba(43,99,217,.22)'
        : major
          ? 'rgba(71,85,105,.17)'
          : 'rgba(71,85,105,.075)';
      ctx.stroke();
    }
  }

  private fmtRuler(v: number): string {
    const mm = v * MM_PER_UNIT;
    const rounded = Math.round(mm * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  private drawHud(): void {
    const hudCanvas = this.hudCanvas;
    if (!hudCanvas) return;
    const ctx = hudCanvas.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const w = this.view.viewSize.width;
    const h = this.view.viewSize.height;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!this.showRuler) return;

    const rulerH = 20;
    const rulerW = 28;
    ctx.fillStyle = 'rgba(255,255,255,.86)';
    ctx.fillRect(0, 0, w, rulerH);
    ctx.fillRect(0, 0, rulerW, h);
    ctx.fillStyle = 'rgba(246,248,251,.97)';
    ctx.fillRect(0, 0, rulerW, rulerH);
    ctx.strokeStyle = '#d2dae5';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, rulerH + 0.5);
    ctx.lineTo(w, rulerH + 0.5);
    ctx.moveTo(rulerW + 0.5, 0);
    ctx.lineTo(rulerW + 0.5, h);
    ctx.stroke();

    const tl = this.view.viewToProject(new this.paper.Point(0, 0));
    const br = this.view.viewToProject(new this.paper.Point(w, h));
    let base = 20;
    while (base * this.view.zoom < 44) base *= 2;
    const minor = base / 2;

    ctx.font = '9px "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    let guard = 0;
    const xStart = Math.ceil(tl.x / minor) * minor;
    for (let x = xStart; x <= br.x && guard < 600; x += minor, guard += 1) {
      const sx = this.view.projectToView(new this.paper.Point(x, tl.y)).x;
      if (sx < rulerW) continue;
      const major = Math.abs(x / base - Math.round(x / base)) < 1e-6;
      ctx.beginPath();
      if (major) {
        ctx.moveTo(sx + 0.5, rulerH);
        ctx.lineTo(sx + 0.5, 6);
        ctx.strokeStyle = '#7c8899';
        ctx.stroke();
        ctx.fillStyle = '#556274';
        ctx.fillText(this.fmtRuler(x), sx + 3, 12);
      } else {
        ctx.moveTo(sx + 0.5, rulerH);
        ctx.lineTo(sx + 0.5, rulerH - 5);
        ctx.strokeStyle = '#b8c2cf';
        ctx.stroke();
      }
    }
    ctx.textBaseline = 'middle';
    guard = 0;
    const yStart = Math.ceil(tl.y / minor) * minor;
    for (let y = yStart; y <= br.y && guard < 600; y += minor, guard += 1) {
      const sy = this.view.projectToView(new this.paper.Point(tl.x, y)).y;
      if (sy < rulerH) continue;
      const major = Math.abs(y / base - Math.round(y / base)) < 1e-6;
      ctx.beginPath();
      if (major) {
        ctx.moveTo(rulerW, sy + 0.5);
        ctx.lineTo(6, sy + 0.5);
        ctx.strokeStyle = '#7c8899';
        ctx.stroke();
        ctx.fillStyle = '#556274';
        ctx.fillText(this.fmtRuler(y), 3, sy + 0.5);
      } else {
        ctx.moveTo(rulerW, sy + 0.5);
        ctx.lineTo(rulerW - 5, sy + 0.5);
        ctx.strokeStyle = '#b8c2cf';
        ctx.stroke();
      }
    }

    const metersPerUnit = this.mapScale / 4000;
    const niceList = [5, 10, 20, 25, 50, 100, 200, 500, 1000];
    let chosen = niceList[niceList.length - 1];
    for (const m of niceList) {
      const px = (m / metersPerUnit) * this.view.zoom;
      if (px >= 58) {
        chosen = m;
        break;
      }
    }
    let barPx = (chosen / metersPerUnit) * this.view.zoom;
    if (barPx > 190) {
      for (const m of niceList) {
        const px = (m / metersPerUnit) * this.view.zoom;
        if (px >= 48 && px <= 170) {
          chosen = m;
          barPx = px;
          break;
        }
      }
    }
    const mmShown = (chosen * 1000) / this.mapScale;
    const meterLabel = `${chosen} m`;
    const infoLabel = `${mmShown.toFixed(1)} mm · 1:${this.mapScale}`;
    ctx.font = '700 10.5px "Segoe UI", "Microsoft YaHei", sans-serif';
    const meterW = ctx.measureText(meterLabel).width;
    ctx.font = '9px "Cascadia Mono", Consolas, monospace';
    const infoW = ctx.measureText(infoLabel).width;
    const boxW = Math.max(barPx + 46, 11 + meterW + 8 + infoW + 12);
    const boxH = 43;
    const bx = 40;
    const by = h - boxH - 14;
    ctx.save();
    ctx.shadowColor = 'rgba(15,23,42,.12)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = 'rgba(255,255,255,.94)';
    ctx.strokeStyle = '#cdd6e2';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 7);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = '#cdd6e2';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 7);
    ctx.stroke();

    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#1f2d3f';
    ctx.font = '700 10.5px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText(meterLabel, bx + 11, by + 15);
    ctx.fillStyle = '#728096';
    ctx.font = '9px "Cascadia Mono", Consolas, monospace';
    ctx.fillText(infoLabel, bx + 11 + meterW + 8, by + 15);

    const lx1 = bx + 12;
    const lx2 = lx1 + barPx;
    const ly = by + 30;
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(lx1, ly);
    ctx.lineTo(lx2, ly);
    ctx.moveTo(lx1, ly - 5);
    ctx.lineTo(lx1, ly + 3);
    ctx.moveTo(lx2, ly - 5);
    ctx.lineTo(lx2, ly + 3);
    const mid = (lx1 + lx2) / 2;
    ctx.moveTo(mid, ly - 3);
    ctx.lineTo(mid, ly + 2);
    ctx.stroke();
  }

  /* ───────── 参考底图 ───────── */

  private getRefRaster(): paper.Item | null {
    const ref = this.layers.ref;
    if (!ref) return null;
    return (
      ref.children.find((c) => c.data && c.data.role === 'refRaster') ?? null
    );
  }

  setRefOpacity(percent: number): void {
    this.refOpacity = Math.max(0, Math.min(100, percent)) / 100;
    const raster = this.getRefRaster();
    if (raster) raster.opacity = this.refOpacity;
    this.renderOverlay();
    this.emit();
  }

  toggleRefLock(): void {
    if (!this.refImage) return;
    this.refLocked = !this.refLocked;
    this.emit();
    this.toast(
      this.refLocked ? '参考底图已锁定' : '参考底图已解锁，可用选择工具拖动',
      'ok',
    );
  }

  importReferenceImage(file: File): void {
    if (!file) return;
    this.paper.activate();
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        if (this.destroyed) return;
        try {
          this.layers.ref.removeChildren();
          const raster = new this.paper.Raster(img);
          raster.data = { role: 'refRaster' };
          const vw = this.view.viewSize.width / this.view.zoom;
          const vh = this.view.viewSize.height / this.view.zoom;
          const maxW = vw * 0.66;
          const maxH = vh * 0.66;
          const scaleFactor = Math.min(maxW / img.width, maxH / img.height);
          raster.width = img.width * scaleFactor;
          raster.height = img.height * scaleFactor;
          raster.position = this.view.center.clone();
          raster.opacity = this.refOpacity;
          this.layers.ref.addChild(raster);
          raster.sendToBack();
          this.layers.ref.visible = true;
          this.refImage = { name: file.name, width: img.width, height: img.height };
          this.renderOverlay();
          this.emit();
          this.toast(`已导入参考底图：${file.name}（可调透明度 / 锁定后拖动）`, 'ok');
        } catch (err) {
          console.error(err);
          this.toast('参考底图加载失败', 'warn');
        }
      };
      img.onerror = () => this.toast('图片加载失败，请更换文件', 'warn');
      img.src = String(reader.result);
    };
    reader.onerror = () => this.toast('读取图片失败', 'warn');
    reader.readAsDataURL(file);
  }

  /* ───────── GPX 轨迹 ───────── */

  private parseGpxText(text: string): GpxData {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const perr = doc.getElementsByTagName('parsererror');
    if (perr && perr.length) throw new Error('XML 格式不合法');
    const trkpts = Array.from(doc.getElementsByTagName('trkpt'));
    const rtepts = Array.from(doc.getElementsByTagName('rtept'));
    const wpts = Array.from(doc.getElementsByTagName('wpt'));
    if (!trkpts.length && !rtepts.length && !wpts.length) {
      throw new Error('未找到 trkpt / rtept / wpt 点');
    }
    const first = trkpts[0] || rtepts[0] || wpts[0];
    const lat0 = Number.parseFloat(first.getAttribute('lat') || '');
    const lon0 = Number.parseFloat(first.getAttribute('lon') || '');
    if (Number.isNaN(lat0) || Number.isNaN(lon0)) throw new Error('GPX 坐标无效');
    const cosLat = Math.cos((lat0 * Math.PI) / 180);
    const k = 4000 / this.mapScale;
    const toWorld = (el: Element): paper.Point | null => {
      const lat = Number.parseFloat(el.getAttribute('lat') || '');
      const lon = Number.parseFloat(el.getAttribute('lon') || '');
      if (Number.isNaN(lat) || Number.isNaN(lon)) return null;
      const xm = (lon - lon0) * 111320 * cosLat;
      const ym = -(lat - lat0) * 111320;
      return new this.paper.Point(xm * k, ym * k);
    };
    const segments: paper.Point[][] = [];
    for (const seg of Array.from(doc.getElementsByTagName('trkseg'))) {
      const pts = Array.from(seg.getElementsByTagName('trkpt'))
        .map(toWorld)
        .filter((p): p is paper.Point => p !== null);
      if (pts.length) segments.push(pts);
    }
    if (!segments.length && rtepts.length) {
      const pts = rtepts.map(toWorld).filter((p): p is paper.Point => p !== null);
      if (pts.length) segments.push(pts);
    }
    if (!segments.length && trkpts.length) {
      const pts = trkpts.map(toWorld).filter((p): p is paper.Point => p !== null);
      if (pts.length) segments.push(pts);
    }
    const waypoints: Array<{ pos: paper.Point; name: string }> = [];
    for (const w of wpts) {
      const pos = toWorld(w);
      if (!pos) continue;
      const nameEl = w.getElementsByTagName('name')[0];
      waypoints.push({
        pos,
        name: (nameEl && nameEl.textContent && nameEl.textContent.trim()) || 'WPT',
      });
    }
    let box: paper.Rectangle | null = null;
    for (const seg of segments) {
      for (const p of seg) {
        box = box ? box.include(p) : new this.paper.Rectangle(p.x, p.y, 0, 0);
      }
    }
    for (const wp of waypoints) {
      box = box
        ? box.include(wp.pos)
        : new this.paper.Rectangle(wp.pos.x, wp.pos.y, 0, 0);
    }
    return { segments, waypoints, bbox: box };
  }

  private redrawGpxLayer(): void {
    const layer = this.layers.gpx;
    if (!layer) return;
    layer.removeChildren();
    const data = this.gpxData;
    if (!data) return;
    const zoom = this.view.zoom;
    for (const seg of data.segments) {
      if (seg.length < 2) continue;
      const path = new this.paper.Path({
        segments: seg.map((p) => p.clone()),
        strokeColor: new this.paper.Color('#0e7fd6'),
        strokeWidth: 2.3 / zoom,
        strokeCap: 'round',
        strokeJoin: 'round',
        opacity: 0.9,
      });
      path.dashArray = [7 / zoom, 4 / zoom];
      path.data = { helper: true, role: 'gpxTrack' };
      layer.addChild(path);
    }
    for (const wp of data.waypoints) {
      const circle = new this.paper.Path.Circle({
        center: wp.pos.clone(),
        radius: 4 / zoom,
        fillColor: new this.paper.Color('#ffffff'),
        strokeColor: new this.paper.Color('#0e7fd6'),
        strokeWidth: 1.8 / zoom,
      });
      circle.data = { helper: true, role: 'gpxWpt' };
      layer.addChild(circle);
      const label = new this.paper.PointText({
        point: [wp.pos.x + 6 / zoom, wp.pos.y - 5 / zoom],
        content: wp.name,
        fillColor: new this.paper.Color('#0b5fa5'),
        fontFamily: '"Segoe UI", "Microsoft YaHei", sans-serif',
        fontSize: 10.5 / zoom,
        fontWeight: '600',
      });
      label.data = { helper: true, role: 'gpxLabel' };
      layer.addChild(label);
    }
    layer.visible = true;
  }

  private updateRefAndGpxStyles(): void {
    const raster = this.getRefRaster();
    if (raster) raster.opacity = this.refOpacity;
    if (this.gpxData && this.hasGpx) this.redrawGpxLayer();
  }

  importGpxFile(file: File): void {
    if (!file) return;
    this.paper.activate();
    const reader = new FileReader();
    reader.onload = () => {
      if (this.destroyed) return;
      try {
        const data = this.parseGpxText(String(reader.result || ''));
        this.gpxData = data;
        this.hasGpx = true;
        this.redrawGpxLayer();
        const rect = this.paperCanvas.getBoundingClientRect();
        const bw = Math.max(20, data.bbox ? data.bbox.width : 20);
        const bh = Math.max(20, data.bbox ? data.bbox.height : 20);
        const zx = (rect.width - 180) / bw;
        const zy = (rect.height - 180) / bh;
        this.view.zoom = Math.max(0.3, Math.min(3.2, Math.min(zx, zy)));
        if (data.bbox) this.view.center = data.bbox.center.clone();
        this.afterViewChange(true);
        const ptCount = data.segments.reduce((a, s) => a + s.length, 0);
        this.toast(
          `已导入 GPX：${data.segments.length} 段轨迹 / ${ptCount} 个轨迹点，${data.waypoints.length} 个航点`,
          'ok',
        );
      } catch (err) {
        console.error(err);
        const message = err instanceof Error ? err.message : String(err);
        this.toast('GPX 解析失败：' + message, 'warn');
      }
    };
    reader.onerror = () => this.toast('读取 GPX 文件失败', 'warn');
    reader.readAsText(file);
  }

  private clearReferenceAndGpx(): void {
    this.layers.ref.removeChildren();
    this.layers.gpx.removeChildren();
    this.refImage = null;
    this.refOpacity = 0.65;
    this.refLocked = false;
    this.hasGpx = false;
    this.gpxData = null;
  }

  /* ───────── 矢量编辑：填充 / 仅描边 / 合并 / 挖洞裁剪 ───────── */

  private absArea(primary: paper.Item): number {
    try {
      if (primary instanceof this.paper.Path || primary instanceof this.paper.CompoundPath) {
        return Math.abs(primary.area || 0);
      }
      return 0;
    } catch {
      return 0;
    }
  }

  handleFillBorder(): void {
    this.paper.activate();
    if (this.selection.length !== 1) {
      this.toast('请先单选一个对象，再使用「填充 / 仅描边」', 'warn');
      return;
    }
    const obj = this.selection[0];
    const objSym = SYMBOLS[String(obj.data.symbolId)];
    const active = SYMBOLS[this.activeSymbolId];

    if (objSym.kind === 'area' && active.kind === 'line') {
      const primary = this.getPrimary(obj);
      const paths = this.primaryPathsOf(primary);
      if (!paths.length) {
        this.toast('对象没有可提取的轮廓', 'warn');
        return;
      }
      let outer = paths[0];
      let best = this.absArea(outer);
      for (const p of paths.slice(1)) {
        const a = this.absArea(p);
        if (a > best) {
          best = a;
          outer = p;
        }
      }
      const outline = this.cloneGeometry(outer) as paper.Path;
      outline.closed = true;
      const geom = this.primaryToGeom(outline);
      const snap = {
        id: this.nextObjId,
        symbolId: this.activeSymbolId,
        kind: 'line' as const,
        geometry: geom,
      };
      this.nextObjId += 1;
      try {
        obj.remove();
        const fresh = this.createObjectFromSnapshot(snap);
        this.selection = [fresh];
        this.selectedNode = null;
        this.pushHistory();
        this.renderOverlay();
        this.emit();
        this.toast(`已提取外轮廓并转为 ${active.code} ${active.name}`, 'ok');
      } catch (err) {
        console.error(err);
        this.toast('提取外轮廓失败', 'warn');
      }
      return;
    }

    if (objSym.kind === 'line' && active.kind === 'area') {
      const primary = this.getPrimary(obj);
      if (!(primary instanceof this.paper.Path) || !primary.closed) {
        this.toast('请先使用闭合线对象（Ctrl+单击闭合，或直角工具闭合）再填充为面', 'warn');
        return;
      }
      const geom = this.primaryToGeom(primary);
      if (!('closed' in geom)) return;
      geom.closed = true;
      const snap = {
        id: this.nextObjId,
        symbolId: this.activeSymbolId,
        kind: 'area' as const,
        geometry: geom,
      };
      this.nextObjId += 1;
      try {
        obj.remove();
        const fresh = this.createObjectFromSnapshot(snap);
        this.selection = [fresh];
        this.selectedNode = null;
        this.pushHistory();
        this.renderOverlay();
        this.emit();
        this.toast(`已填充为面 ${active.code} ${active.name}`, 'ok');
      } catch (err) {
        console.error(err);
        this.toast('填充为面失败', 'warn');
      }
      return;
    }

    if (objSym.kind === 'area' && active.kind === 'area') {
      this.toast('当前画笔是面符号；请先选择一个线符号，才能将面对象「仅描边」为轮廓线', 'warn');
    } else if (objSym.kind === 'line' && active.kind === 'line') {
      this.toast('当前画笔是线符号；请先选择一个面符号，才能将闭合线「填充」为面', 'warn');
    } else {
      this.toast(
        '「填充 / 仅描边」适用于：面对象 + 线符号（仅描边），或闭合线对象 + 面符号（填充为面）',
        'warn',
      );
    }
  }

  handleUnite(): void {
    this.paper.activate();
    if (this.selection.length < 2) {
      this.toast('请先选择至少 2 个面对象（Shift+单击多选）再执行「合并」', 'warn');
      return;
    }
    const areaObjs = this.selection.filter(
      (o) => SYMBOLS[String(o.data.symbolId)].kind === 'area',
    );
    if (areaObjs.length !== this.selection.length) {
      this.toast('「合并」仅支持面对象，请移除点 / 线对象后重试', 'warn');
      return;
    }
    const baseSymbolId = String(areaObjs[0].data.symbolId);
    let temp: paper.Layer | null = null;
    try {
      temp = new this.paper.Layer();
      temp.name = '__bool_unite';
      temp.visible = false;
      const work = areaObjs.map((o) => {
        const c = this.cloneGeometry(this.getPrimary(o)) as paper.PathItem;
        (c as unknown as { closed: boolean }).closed = true;
        temp!.addChild(c);
        return c;
      });
      let cur: paper.PathItem = work[0];
      for (let i = 1; i < work.length; i += 1) {
        const res = cur.unite(work[i], { insert: false });
        if (!res) throw new Error('unite returned null');
        cur = res;
      }
      const geom = this.primaryToGeom(cur);
      const emptyShape =
        (geom.compound && !geom.paths.length) ||
        (!geom.compound && !geom.segments.length);
      if (emptyShape) throw new Error('empty geometry');
      const snap = {
        id: this.nextObjId,
        symbolId: baseSymbolId,
        kind: 'area' as const,
        geometry: geom,
      };
      this.nextObjId += 1;
      for (const o of areaObjs) o.remove();
      const fresh = this.createObjectFromSnapshot(snap);
      this.selection = [fresh];
      this.selectedNode = null;
      this.pushHistory();
      this.renderOverlay();
      this.emit();
      const sym = SYMBOLS[baseSymbolId];
      this.toast(`已合并 ${areaObjs.length} 个面对象 → ${sym.code} ${sym.name}`, 'ok');
    } catch (err) {
      console.error(err);
      this.toast('多边形合并失败，请检查选中的面是否有效', 'warn');
    } finally {
      if (temp) {
        try {
          temp.remove();
        } catch {
          /* noop */
        }
      }
      this.view.update();
    }
  }

  handleSubtract(): void {
    this.paper.activate();
    if (this.selection.length < 2) {
      this.toast('请先选择至少 2 个面对象（先选基底，再 Shift+单击裁剪面）再执行「挖洞 / 裁剪」', 'warn');
      return;
    }
    const areaObjs = this.selection.filter(
      (o) => SYMBOLS[String(o.data.symbolId)].kind === 'area',
    );
    if (areaObjs.length !== this.selection.length) {
      this.toast('「挖洞 / 裁剪」仅支持面对象，请移除点 / 线对象后重试', 'warn');
      return;
    }
    const sorted = areaObjs
      .slice()
      .sort((a, b) => this.absArea(this.getPrimary(b)) - this.absArea(this.getPrimary(a)));
    const baseObj = sorted[0];
    const baseSymbolId = String(baseObj.data.symbolId);
    const cutters = sorted.slice(1);
    let temp: paper.Layer | null = null;
    try {
      temp = new this.paper.Layer();
      temp.name = '__bool_subtract';
      temp.visible = false;
      const baseClone = this.cloneGeometry(this.getPrimary(baseObj)) as paper.PathItem;
      (baseClone as unknown as { closed: boolean }).closed = true;
      temp.addChild(baseClone);
      let cur: paper.PathItem = baseClone;
      for (const cutterObj of cutters) {
        const cc = this.cloneGeometry(this.getPrimary(cutterObj)) as paper.PathItem;
        (cc as unknown as { closed: boolean }).closed = true;
        temp.addChild(cc);
        const res = cur.subtract(cc, { insert: false });
        if (!res) throw new Error('subtract returned null');
        cur = res;
      }
      const geom = this.primaryToGeom(cur);
      const emptyShape =
        (geom.compound && !geom.paths.length) ||
        (!geom.compound && !geom.segments.length);
      if (emptyShape) throw new Error('empty geometry');
      const snap = {
        id: this.nextObjId,
        symbolId: baseSymbolId,
        kind: 'area' as const,
        geometry: geom,
      };
      this.nextObjId += 1;
      for (const o of areaObjs) o.remove();
      const fresh = this.createObjectFromSnapshot(snap);
      this.selection = [fresh];
      this.selectedNode = null;
      this.pushHistory();
      this.renderOverlay();
      this.emit();
      const sym = SYMBOLS[baseSymbolId];
      this.toast(`已从 ${sym.code} ${sym.name} 中减去 ${cutters.length} 个面（挖洞 / 裁剪）`, 'ok');
    } catch (err) {
      console.error(err);
      this.toast('挖洞 / 裁剪失败，结果可能为空，请检查选中的面', 'warn');
    } finally {
      if (temp) {
        try {
          temp.remove();
        } catch {
          /* noop */
        }
      }
      this.view.update();
    }
  }

  /* ───────── 导出：SVG 文本 / PNG Blob / .omap XML ───────── */

  private withHelpersHidden<T>(fn: () => T): T {
    const saved: Array<{ layer: paper.Layer; children: paper.Item[]; visible: boolean }> = [];
    for (const id of HELPER_LAYER_IDS) {
      const layer = this.layers[id];
      if (!layer) continue;
      const children = layer.children.slice();
      for (const child of children) child.remove();
      saved.push({ layer, children, visible: layer.visible });
      layer.visible = false;
    }
    try {
      return fn();
    } finally {
      for (const h of saved) {
        for (const child of h.children) h.layer.addChild(child);
        h.layer.visible = h.visible;
      }
      this.view.update();
    }
  }

  private collectItemsWithData(item: paper.Item, out: paper.Item[]): void {
    if (item.data && Object.keys(item.data).length) out.push(item);
    if (item.children) {
      for (const child of item.children) this.collectItemsWithData(child, out);
    }
  }

  private withPlainItemData<T>(fn: () => T): T {
    const items: paper.Item[] = [];
    for (const layer of this.paper.project.layers) this.collectItemsWithData(layer, items);
    const saved = items.map((item) => ({ item, data: item.data }));
    for (const item of items) item.data = {};
    try {
      return fn();
    } finally {
      for (const s of saved) s.item.data = s.data;
    }
  }

  private withCourseDraftHidden<T>(enabled: boolean, fn: () => T): T {
    if (!enabled) return fn();
    const saved: Array<{ layer: paper.Layer; children: paper.Item[] }> = [];
    for (const id of EXPORT_LAYER_IDS) {
      const layer = this.layers[id];
      if (!layer) continue;
      const children = layer.children.slice();
      saved.push({ layer, children });
      for (const child of children) {
        if (
          child.data &&
          child.data.objId !== undefined &&
          (COURSE_DRAFT_SYMBOL_IDS as readonly string[]).includes(String(child.data.symbolId))
        ) {
          child.remove();
        }
      }
    }
    try {
      return fn();
    } finally {
      for (const s of saved) {
        s.layer.removeChildren();
        for (const child of s.children) s.layer.addChild(child);
      }
      this.view.update();
    }
  }

  private buildSvgString(stripCourseDraft: boolean): string | null {
    this.paper.activate();
    const all = this.getAllObjects();
    const included = stripCourseDraft
      ? all.filter(
          (item) =>
            !(COURSE_DRAFT_SYMBOL_IDS as readonly string[]).includes(
              String(item.data?.symbolId),
            ),
        )
      : all;
    if (!included.length) return null;
    // 顺序关键：先按 data.symbolId 剔除赛事草稿（此时 data 尚完整），
    // 再清空 data 做 SVG 序列化，最后逆序恢复；否则草稿对象会残留到底图中。
    return this.withHelpersHidden(() =>
      this.withCourseDraftHidden(stripCourseDraft, () =>
        this.withPlainItemData(() => {
          const svg = this.paper.project.exportSVG(EXPORT_BOUNDS_OPTIONS);
          return svg ? String(svg) : null;
        }),
      ),
    );
  }

  exportSvgString(): string | null {
    return this.buildSvgString(false);
  }

  exportOmapXml(): string | null {
    const snapshots = this.getAllSnapshots();
    if (!snapshots.length) return null;
    return buildOmapXml(snapshots, this.mapScale);
  }

  async exportPngBlob(
    factor: 2 | 3,
    options: { stripCourseDraft?: boolean; maxPixels?: number; maxSide?: number } = {},
  ): Promise<RenderedPng> {
    const strip = !!options.stripCourseDraft;
    const svg = this.buildSvgString(strip);
    if (!svg) {
      throw new Error(
        strip ? '画布中暂无可导出的地图对象（已剥离紫色赛事草稿）' : '画布为空，无可导出的图像内容',
      );
    }
    return svgTextToPngBlob(svg, factor, {
      maxSide: options.maxSide,
      maxPixels: options.maxPixels,
    });
  }

  /* ───────── 新建空白画布 / 示范校园 ───────── */

  private clearCanvasCore(): void {
    for (const id of EXPORT_LAYER_IDS) {
      try {
        this.layers[id].removeChildren();
      } catch {
        /* noop */
      }
    }
    this.clearReferenceAndGpx();
    this.clearOverlay();
    this.selection = [];
    this.selectedNode = null;
    this.draft = null;
    this.penDrag = null;
    this.circleDrag = null;
    this.nodeDrag = null;
    this.objDrag = null;
    this.panState = null;
    this.refDrag = null;
    this.hoverSnap = null;
    this.overlayHandles = [];
    this.pointPlace = false;
    this.lastClick = { time: 0, x: 0, y: 0 };
    this.nextObjId = 1;
    this.nextControlNumber = 1;
  }

  newBlankCanvas(scale?: number): void {
    this.paper.activate();
    if (typeof scale === 'number' && scale > 0) this.mapScale = scale;
    this.clearCanvasCore();
    this.docLabel = '空白画布';
    this.activeSymbolId = '521';
    this.tool = 'ortho';
    this.view.zoom = HOME_ZOOM;
    this.view.center = new this.paper.Point(HOME_CENTER.x, HOME_CENTER.y);
    this.resetHistory();
    this.afterViewChange(true);
    this.updateCanvasCursor();
    this.updateCoords(new this.paper.Point(HOME_CENTER.x, HOME_CENTER.y));
    this.emit();
    this.toast(`已新建 1:${this.mapScale} 空白画布`, 'ok');
  }

  loadDemoCampus(scale?: number): void {
    this.paper.activate();
    if (typeof scale === 'number' && scale > 0) this.mapScale = scale;
    this.clearCanvasCore();
    this.docLabel = '示范校园';
    const specs = buildDemoSpecs();
    for (const s of specs) {
      const id = this.nextObjId;
      this.nextObjId += 1;
      try {
        if (s.kind === 'point') {
          this.createObjectFromSnapshot({ ...s, id });
        } else {
          this.createObjectFromSnapshot({
            id,
            symbolId: s.symbolId,
            kind: s.kind ?? 'area',
            geometry: s.geometry,
          });
        }
      } catch (err) {
        console.error('demo object failed', err, s);
      }
    }
    this.selection = [];
    this.selectedNode = null;
    this.activeSymbolId = '521';
    this.tool = 'select';
    this.resetHistory();
    this.fitToContent();
    this.renderOverlay();
    this.updateCanvasCursor();
    this.emit();
    this.toast('已加载示范校园片段：可试用节点编辑、建筑挖洞、填充 / 仅描边与导出', 'ok');
  }
}
