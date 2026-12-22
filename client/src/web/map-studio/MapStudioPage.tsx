import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '../../shared/ui';
import { SpotlightCard, StatusPulse, TacticalSelect } from '../ui';
import {
  clearImageDraftIntent,
  getAdminEvent,
  hasValidAdminToken,
  isDraftEventStatus,
  normalizeRenderMode,
  saveMapLibraryAsset,
  uploadEventBaseImage,
  type AdminEventDetail,
  type RenderMode,
} from '../pages/adminApi';
import { useAdminFailure } from '../pages/useAdminFailure';
import { WEB_ROUTES, eventCoursePath, eventDetailPath } from '../paths';
import { downloadBlob, exportFileName } from './exporters';
import {
  MapStudioEngine,
  type SnapKey,
  type StudioTool,
  type StudioUiState,
  type ToastKind,
} from './paperEngine';
import {
  escapeHtml,
  getToolHint,
  isEventSym,
  kindLabel,
  MM_PER_UNIT,
  SYMBOL_GROUPS,
  SYMBOLS,
  symbolIconHTML,
  type SymbolDef,
} from './symbols';
import './studio.css';

const SIDEBAR_WIDTH_KEY = 'ms-sidebar-width';
const SIDEBAR_WIDTH_DEFAULT = 360;
const SIDEBAR_WIDTH_MIN = 280;
const SIDEBAR_WIDTH_MAX = 560;

function clampSidebarWidth(value: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)));
}

/** 侧栏宽度 = 布局右缘 − 指针 X − 分割条半宽；使用布局右缘以兼容 scrollbar-gutter 造成的视口偏移。 */
export function computeSidebarWidth(workspaceRight: number, clientX: number): number {
  return clampSidebarWidth(workspaceRight - clientX - 3);
}

function readSidebarWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(raw) && raw > 0 ? clampSidebarWidth(raw) : SIDEBAR_WIDTH_DEFAULT;
  } catch {
    return SIDEBAR_WIDTH_DEFAULT;
  }
}

const INITIAL_UI: StudioUiState = {
  mapScale: 4000,
  activeSymbolId: '521',
  tool: 'ortho',
  pointPlace: false,
  selection: [],
  selectedNode: false,
  canUndo: false,
  canRedo: false,
  hasRefImage: false,
  refOpacity: 0.65,
  refLocked: false,
  hasGpx: false,
  snap: { endpoint: true, edge: true, grid: false },
  showGrid: true,
  showRuler: true,
  zoomPercent: 135,
  docLabel: '空白画布',
  collapsedGroups: {},
  controlNumber: null,
  handMode: false,
  draftPointCount: 0,
};

const TOOL_BUTTONS: Array<{
  id: StudioTool;
  label: string;
  kbd: string;
  title: string;
  icon: string;
}> = [
  {
    id: 'select',
    label: '选择',
    kbd: 'V',
    title: '选择 / 移动对象 (V)；Shift+单击多选',
    icon: '<path d="M5.5 3.8 18 12l-5.4.9 2.9 5.8-2.3 1.1-3-5.8-4.7 3.1V3.8Z"/>',
  },
  {
    id: 'node',
    label: '节点',
    kbd: 'A',
    title: '节点编辑 (A)；双击线段加点，Delete 删点',
    icon: '<path d="M5 18C7 8 15 8 19 10"/><rect x="3.4" y="16.4" width="3.4" height="3.4" fill="#fff"/><rect x="16.4" y="8.2" width="3.4" height="3.4" fill="#fff"/><circle cx="12" cy="9.6" r="1.7" fill="#fff"/>',
  },
  {
    id: 'pen',
    label: '曲线',
    kbd: 'P',
    title: '折线 / 贝塞尔曲线绘制 (P)；拖拽拉出平滑手柄',
    icon: '<path d="M4 19c3.5-1 4-8 8.5-8 3.8 0 4.5 3.8 7.5 2.4"/><circle cx="4" cy="19" r="1.7" fill="currentColor"/><circle cx="12.5" cy="11" r="1.7" fill="currentColor"/><circle cx="20" cy="13.4" r="1.7" fill="currentColor"/>',
  },
  {
    id: 'ortho',
    label: '直角',
    kbd: 'R',
    title: '正交直角绘制 (R)；自动吸附 90°，闭合时补垂直角',
    icon: '<path d="M5 18V8h11v10H8"/><path d="M5 12h3M12 8v3"/>',
  },
  {
    id: 'polygon',
    label: '多边形',
    kbd: 'G',
    title: '多边形面积绘制 (G)；双击 / Enter 自动闭合成面',
    icon: '<path d="m12 3.8 7.6 5.5-2.9 8.9H7.3L4.4 9.3 12 3.8Z"/><circle cx="12" cy="3.8" r="1.4" fill="currentColor"/><circle cx="19.6" cy="9.3" r="1.4" fill="currentColor"/><circle cx="7.3" cy="18.2" r="1.4" fill="currentColor"/>',
  },
  {
    id: 'circle',
    label: '圆形',
    kbd: 'C',
    title: '圆形工具 (C)；拖拽绘制圆（点符号时单击放置）',
    icon: '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/>',
  },
];

const SNAP_BUTTONS: Array<{ key: SnapKey; label: string; title: string }> = [
  { key: 'endpoint', label: '端点', title: '端点吸附：吸附到已有对象端点与锚点' },
  { key: 'edge', label: '边缘', title: '边缘吸附：吸附到已有线 / 面边界' },
  { key: 'grid', label: '吸附网格', title: '网格吸附：吸附到 10\u00A0m 网格' },
];

function toolDisabledFor(tool: StudioTool, sym: SymbolDef): boolean {
  if (sym.kind === 'point') return !(tool === 'select' || tool === 'circle');
  if (sym.kind === 'line') return tool === 'polygon';
  return false;
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err);
}

interface ConfirmState {
  title: string;
  body: string;
  okText: string;
  onOk: () => void;
}

export function resolveStudioGateStatus(status: AdminEventDetail['status']): 'ready' | 'blocked' {
  return isDraftEventStatus(status) ? 'ready' : 'blocked';
}

export type StudioBackTarget = 'event' | 'history' | 'events';

/** Event-bound entry returns to the event; standalone entry goes back or to the event list. */
export function resolveStudioBackTarget(
  eventId: number | null,
  historyIndex: number,
): StudioBackTarget {
  if (eventId !== null) return 'event';
  return historyIndex > 0 ? 'history' : 'events';
}

export function MapStudioBlockedCard({
  eventName,
  status,
  onBackToEvent,
  onBackToEvents,
}: {
  eventName: string;
  status: 'PUBLISHED' | 'ENDED';
  onBackToEvent: () => void;
  onBackToEvents: () => void;
}) {
  return (
    <main className="web-tactical relative flex min-h-screen items-center justify-center overflow-hidden bg-tactical-bg px-6 py-10 text-tactical-ink">
      <SpotlightCard
        interactive={false}
        data-testid="map-studio-guard"
        className="relative z-10 w-full max-w-xl p-6"
      >
        <div className="grid gap-4">
          <h1 className="text-xl font-bold">当前赛事已发布或已结束，无法打开 Web 制图工作台</h1>
          <p className="text-sm leading-6 text-tactical-muted">
            Web 制图工作台仅支持草稿赛事。「{eventName}」当前为
            {status === 'PUBLISHED' ? '已发布' : '已结束'}
            状态，不能修改赛场底图。如需修改，请先在赛事详情撤回发布（仅限尚无选手报名时），或新建草稿赛事。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={onBackToEvent}>返回赛事详情</Button>
            <Button variant="secondary" onClick={onBackToEvents}>
              返回赛事列表
            </Button>
          </div>
        </div>
      </SpotlightCard>
    </main>
  );
}

type EventStudioGateState =
  | { phase: 'loading' }
  | { phase: 'ready' }
  | { phase: 'blocked'; eventName: string; status: 'PUBLISHED' | 'ENDED' }
  | { phase: 'error'; message: string };

function EventStudioGate() {
  const { eventId } = useParams();
  const numericEventId = Number(eventId);
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();
  const [state, setState] = useState<EventStudioGateState>({ phase: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setState({ phase: 'loading' });
    if (!Number.isInteger(numericEventId) || numericEventId <= 0) {
      setState({ phase: 'error', message: '赛事编号无效。' });
      return undefined;
    }
    getAdminEvent(numericEventId)
      .then((event) => {
        if (cancelled) return;
        if (resolveStudioGateStatus(event.status) === 'ready') {
          setState({ phase: 'ready' });
        } else {
          setState({
            phase: 'blocked',
            eventName: event.name,
            status: event.status === 'ENDED' ? 'ENDED' : 'PUBLISHED',
          });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = reportFailure(err);
        setState({ phase: 'error', message });
      });
    return () => {
      cancelled = true;
    };
  }, [numericEventId, reportFailure]);

  if (state.phase === 'loading') {
    return (
      <main className="web-tactical flex min-h-screen items-center justify-center bg-tactical-bg px-6 text-sm text-tactical-muted">
        <StatusPulse tone="live" label="正在核对赛事状态…" />
      </main>
    );
  }
  if (state.phase === 'ready') return <StudioWorkbench />;
  if (state.phase === 'blocked') {
    return (
      <MapStudioBlockedCard
        eventName={state.eventName}
        status={state.status}
        onBackToEvent={() => navigate(eventDetailPath(numericEventId))}
        onBackToEvents={() => navigate(WEB_ROUTES.EVENTS)}
      />
    );
  }
  return (
    <main className="web-tactical relative flex min-h-screen items-center justify-center overflow-hidden bg-tactical-bg px-6 py-10 text-tactical-ink">
      <SpotlightCard
        interactive={false}
        data-testid="map-studio-guard"
        className="relative z-10 w-full max-w-xl p-6"
      >
        <div className="grid gap-4">
          <h1 className="text-xl font-bold">无法打开 Web 制图工作台</h1>
          <p role="alert" className="text-sm leading-6 text-tactical-danger">
            {state.message || '无法读取赛事信息，请返回赛事详情后重试。'}
          </p>
          <div className="flex flex-wrap gap-2">
            {Number.isInteger(numericEventId) && numericEventId > 0 ? (
              <Button onClick={() => navigate(eventDetailPath(numericEventId))}>返回赛事详情</Button>
            ) : null}
            <Button variant="secondary" onClick={() => navigate(WEB_ROUTES.EVENTS)}>
              返回赛事列表
            </Button>
          </div>
        </div>
      </SpotlightCard>
    </main>
  );
}

function StudioWorkbench() {
  const { eventId } = useParams();
  const numericEventId = Number(eventId);
  const validEventId =
    eventId !== undefined && Number.isInteger(numericEventId) && numericEventId > 0
      ? numericEventId
      : null;
  const [searchParams] = useSearchParams();
  const renderMode = normalizeRenderMode(searchParams.get('render_mode'));
  const navigate = useNavigate();
  const reportFailure = useAdminFailure();

  const stageRef = useRef<HTMLDivElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(readSidebarWidth);
  const [resizing, setResizing] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const applySidebarWidth = useCallback((next: number, persist: boolean) => {
    const width = clampSidebarWidth(next);
    setSidebarWidth(width);
    if (persist) {
      try {
        window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
      } catch {
        /* 存储不可用时仅本次会话生效 */
      }
    }
    window.dispatchEvent(new Event('resize'));
  }, []);
  const onResizerPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const target = event.currentTarget;
      target.setPointerCapture(event.pointerId);
      setResizing(true);
      const widthAt = (clientX: number) =>
        computeSidebarWidth(
          workspaceRef.current?.getBoundingClientRect().right ?? window.innerWidth,
          clientX,
        );
      const move = (e: PointerEvent) => applySidebarWidth(widthAt(e.clientX), false);
      const up = (e: PointerEvent) => {
        target.removeEventListener('pointermove', move);
        target.removeEventListener('pointerup', up);
        target.removeEventListener('pointercancel', up);
        setResizing(false);
        applySidebarWidth(widthAt(e.clientX), true);
      };
      target.addEventListener('pointermove', move);
      target.addEventListener('pointerup', up);
      target.addEventListener('pointercancel', up);
    },
    [applySidebarWidth],
  );
  const exportMenuRef = useRef<HTMLDetailsElement | null>(null);
  const gridRef = useRef<HTMLCanvasElement | null>(null);
  const paperRef = useRef<HTMLCanvasElement | null>(null);
  const hudRef = useRef<HTMLCanvasElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const gpxInputRef = useRef<HTMLInputElement | null>(null);
  const engineRef = useRef<MapStudioEngine | null>(null);
  const toastTimer = useRef<number | null>(null);

  const [ui, setUi] = useState<StudioUiState>(INITIAL_UI);
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);
  const [toast, setToast] = useState<{ message: string; kind: ToastKind } | null>(null);
  const [modal, setModal] = useState<ConfirmState | null>(null);
  const [pngScale, setPngScale] = useState<'2' | '3'>('2');
  const [savingBaseMap, setSavingBaseMap] = useState(false);
  const [controlInput, setControlInput] = useState('');
  const [librarySaveOpen, setLibrarySaveOpen] = useState(false);
  const [libraryName, setLibraryName] = useState('');
  const [libraryType, setLibraryType] = useState<RenderMode>('BASE_MAP');
  const [librarySaveBusy, setLibrarySaveBusy] = useState(false);
  const [librarySaveError, setLibrarySaveError] = useState('');

  const showToast = useCallback((message: string, kind: ToastKind = '') => {
    setToast({ message, kind });
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 2600);
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    const gridCanvas = gridRef.current;
    const paperCanvas = paperRef.current;
    const hudCanvas = hudRef.current;
    if (!stage || !gridCanvas || !paperCanvas || !hudCanvas) return undefined;
    const engine = new MapStudioEngine({
      stage,
      gridCanvas,
      paperCanvas,
      hudCanvas,
      onUpdate: setUi,
      onCoords: setCoords,
      onToast: showToast,
    });
    engineRef.current = engine;
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
  }, [showToast]);

  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  useEffect(() => {
    setControlInput(ui.controlNumber ?? '');
  }, [ui.controlNumber, ui.selection]);

  useEffect(() => {
    if (!modal && !librarySaveOpen) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        if (librarySaveOpen && !librarySaveBusy) {
          setLibrarySaveOpen(false);
        } else if (!librarySaveOpen) {
          setModal(null);
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [modal, librarySaveOpen, librarySaveBusy]);

  const openLibrarySaveModal = () => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    setLibraryName(`新制赛场图 ${hh}:${mm}`);
    setLibraryType('BASE_MAP');
    setLibrarySaveError('');
    setLibrarySaveOpen(true);
  };

  const confirmSaveToLibrary = async () => {
    const engine = engineRef.current;
    if (!engine || librarySaveBusy) return;
    const name = libraryName.trim();
    if (!name) {
      setLibrarySaveError('请填写底图名称。');
      return;
    }
    setLibrarySaveBusy(true);
    setLibrarySaveError('');
    try {
      const rendered = await engine.exportPngBlob(3, {
        stripCourseDraft: libraryType === 'BASE_MAP',
        maxPixels: 20_000_000,
      });
      const safeName = name.replace(/[\\/:*?"<>|]/g, '_');
      const file = new File([rendered.blob], `${safeName}.png`, { type: 'image/png' });
      const saved = await saveMapLibraryAsset(file, name, libraryType);
      setLibrarySaveOpen(false);
      showToast(
        `已保存到线上底图库：「${saved.name}」（${saved.render_mode === 'BASE_MAP' ? '纯净底图' : '成品图'}，${saved.width_px}×${saved.height_px}px）`,
        'ok',
      );
    } catch (err) {
      const message = reportFailure(err) || errorText(err);
      setLibrarySaveError(message);
    } finally {
      setLibrarySaveBusy(false);
    }
  };

  const activeSym = useMemo(
    () => SYMBOLS[ui.activeSymbolId] ?? SYMBOLS['521'],
    [ui.activeSymbolId],
  );

  const runReplace = (title: string, body: string, okText: string, onOk: () => void) => {
    const engine = engineRef.current;
    if (!engine) return;
    if (engine.isCanvasDirty()) setModal({ title, body, okText, onOk });
    else onOk();
  };

  const handleNewBlank = () => {
    const engine = engineRef.current;
    if (!engine) return;
    const scale = ui.mapScale;
    runReplace(
      '新建空白画布',
      `当前画布内容、参考底图与历史记录将被清空，并新建 1:${scale} 空白画布。是否继续？`,
      '清空并新建',
      () => engine.newBlankCanvas(scale),
    );
  };

  const handleLoadDemo = () => {
    const engine = engineRef.current;
    if (!engine) return;
    const scale = ui.mapScale;
    runReplace(
      '加载示范校园片段',
      '将用示范校园片段替换当前画布内容（含参考底图与历史记录）。是否继续？',
      '加载示范',
      () => engine.loadDemoCampus(scale),
    );
  };

  const handleExportPng = async () => {
    const engine = engineRef.current;
    if (!engine) return;
    const factor = pngScale === '3' ? 3 : 2;
    try {
      const { blob, width, height } = await engine.exportPngBlob(factor as 2 | 3);
      downloadBlob(blob, exportFileName('web-ocad-lite', 'png'));
      showToast(`已导出 PNG（${factor}× · ${width}×${height}px，白底无辅助线）`, 'ok');
    } catch (err) {
      console.error(err);
      showToast('PNG 导出失败：' + errorText(err), 'warn');
    }
  };

  const handleExportSvg = () => {
    const engine = engineRef.current;
    if (!engine) return;
    try {
      const svg = engine.exportSvgString();
      if (!svg) {
        showToast('画布为空，无可导出的矢量对象', 'warn');
        return;
      }
      downloadBlob(
        new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }),
        exportFileName('web-ocad-lite', 'svg'),
      );
      showToast('已导出 SVG 矢量文件（' + Math.round(svg.length / 1024) + ' KB）', 'ok');
    } catch (err) {
      console.error(err);
      showToast('SVG 导出失败：' + errorText(err), 'warn');
    }
  };

  const handleExportOmap = () => {
    const engine = engineRef.current;
    if (!engine) return;
    try {
      const xml = engine.exportOmapXml();
      if (!xml) {
        showToast('画布为空，无可导出的对象', 'warn');
        return;
      }
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) {
        throw new Error('生成的 XML 未通过解析校验');
      }
      downloadBlob(
        new Blob([xml], { type: 'application/xml;charset=utf-8' }),
        exportFileName('web-ocad-lite', 'omap'),
      );
      showToast('已导出 .omap（OpenOrienteering Mapper XML 基本结构）', 'ok');
    } catch (err) {
      console.error(err);
      showToast('omap 导出失败：' + errorText(err), 'warn');
    }
  };

  const handleSaveBaseMap = async () => {
    const engine = engineRef.current;
    if (!engine || validEventId === null || savingBaseMap) return;
    setSavingBaseMap(true);
    try {
      // 自动隐藏网格/辅助线（导出不含 helper 层）：旧底图剥离 701/702/706/704 紫色赛事草稿，
      // 成品图保留画布紫色点位与连线；限制在 2000 万像素内，确保不超过后端底图上传 24MP / 20MB 限制。
      const rendered = await engine.exportPngBlob(3, {
        stripCourseDraft: renderMode === 'BASE_MAP',
        maxPixels: 20_000_000,
      });
      const file = new File([rendered.blob], `event-${validEventId}-map-studio.png`, {
        type: 'image/png',
      });
      await uploadEventBaseImage(validEventId, file, renderMode);
      clearImageDraftIntent(validEventId);
      showToast(
        `已保存为赛事底图（${renderMode === 'FINISHED_MAP' ? '成品图' : '旧底图'}，${rendered.width}×${rendered.height}px），正在前往布点…`,
        'ok',
      );
      navigate(eventCoursePath(validEventId));
    } catch (err) {
      const message = reportFailure(err);
      if (message) showToast('保存底图失败：' + message, 'warn');
    } finally {
      setSavingBaseMap(false);
    }
  };

  const closeModal = (confirmed: boolean) => {
    const action = modal;
    setModal(null);
    if (confirmed && action) action.onOk();
  };

  const allSelectedAreas = ui.selection.every((s) => s.kind === 'area');
  const zoomText = `${ui.zoomPercent}%`;
  const coordMmX = coords ? coords.x * MM_PER_UNIT : 0;
  const coordMmY = coords ? coords.y * MM_PER_UNIT : 0;
  const coordMX = coords ? (coordMmX * ui.mapScale) / 1000 : 0;
  const coordMY = coords ? (coordMmY * ui.mapScale) / 1000 : 0;

  const handleBack = () => {
    const rawIndex =
      typeof window === 'undefined'
        ? 0
        : Number((window.history.state as { idx?: number } | null)?.idx ?? 0);
    const target = resolveStudioBackTarget(
      validEventId,
      Number.isFinite(rawIndex) ? rawIndex : 0,
    );
    if (target === 'event' && validEventId !== null) {
      navigate(eventDetailPath(validEventId));
    } else if (target === 'history') {
      navigate(-1);
    } else {
      navigate(WEB_ROUTES.EVENTS);
    }
  };

  const engine = engineRef.current;

  return (
    <div
      className={`ms-root web-tactical${mobileSheetOpen ? ' ms-sheet-open' : ''}`}
      data-testid="map-studio-root"
    >
      {/* 移动端精简顶栏（< 1024px 生效，桌面端隐藏） */}
      <header className="ms-mobile-topbar" aria-label="移动端制图顶栏">
        <button
          type="button"
          className="ms-m-icon-btn"
          aria-label="返回"
          onClick={handleBack}
        >
          ←
        </button>
        <select
          aria-label="地图比例尺"
          className="ms-m-scale"
          value={String(ui.mapScale)}
          onChange={(e) => engine?.changeMapScale(Number(e.target.value) || 4000)}
        >
          <option value="4000">1:4000</option>
          <option value="5000">1:5000</option>
        </select>
        <div className="ms-m-spacer" />
        <button
          type="button"
          className="ms-m-icon-btn"
          aria-label="撤销"
          disabled={!ui.canUndo}
          onClick={() => engine?.undo()}
        >
          ↶
        </button>
        <button
          type="button"
          className="ms-m-icon-btn"
          aria-label="重做"
          disabled={!ui.canRedo}
          onClick={() => engine?.redo()}
        >
          ↷
        </button>
        <button
          type="button"
          className={`ms-m-icon-btn${mobileMenuOpen ? ' active' : ''}`}
          aria-label="更多操作"
          aria-expanded={mobileMenuOpen}
          onClick={() => {
            setMobileMenuOpen((v) => !v);
            setMobileSheetOpen(false);
          }}
        >
          ⋯
        </button>
      </header>

      {mobileMenuOpen ? (
        <>
          <div
            className="ms-mobile-menu-backdrop"
            aria-hidden="true"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="ms-mobile-menu" role="menu" aria-label="制图操作菜单">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                handleNewBlank();
              }}
            >
              新建空白画布
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                handleLoadDemo();
              }}
            >
              加载示范校园
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                imageInputRef.current?.click();
              }}
            >
              导入底图
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                gpxInputRef.current?.click();
              }}
            >
              导入 GPX 轨迹
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                engine?.toggleGrid();
              }}
            >
              {ui.showGrid ? '隐藏网格' : '显示网格'}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                engine?.fitToContent();
              }}
            >
              适配画布
            </button>
            <button
              type="button"
              role="menuitem"
              className="primary"
              onClick={() => {
                setMobileMenuOpen(false);
                openLibrarySaveModal();
              }}
            >
              存至线上底图库
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                void handleExportPng();
              }}
            >
              导出 PNG
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMobileMenuOpen(false);
                handleExportSvg();
              }}
            >
              导出 SVG
            </button>
          </div>
        </>
      ) : null}

      <header className="topbar">
        <div className="topbar-row topbar-main">
          <button
            className="btn"
            data-testid="map-studio-back"
            title={
              validEventId !== null
                ? '返回赛事详情'
                : '返回上一页（没有上一页时返回赛事列表）'
            }
            onClick={handleBack}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M14.5 5 7.5 12l7 7" />
            </svg>
            {validEventId !== null ? '返回赛事' : '返回'}
          </button>
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              <svg
                aria-hidden="true"
                width="19"
                height="19"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M4 6.5 9.5 4l5 2.5L20 4v13.5L14.5 20l-5-2.5L4 20V6.5Z" />
                <path d="m9.5 4 0 13.5M14.5 6.5V20" />
              </svg>
            </div>
            <div className="brand-text">
              <div className="brand-title">
                Web-OCAD <span>Lite</span>
              </div>
              <div className="brand-sub">ISSprOM 2019-2 · 校园短距离制图工作台</div>
            </div>
          </div>

          <div className="topgroup">
            <button className="btn" title="新建空白画布（使用右侧比例尺）" onClick={handleNewBlank}>
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
              新建空白
            </button>
            <TacticalSelect
              className="compact h-[29px] min-h-0 min-w-[82px] rounded-md px-2 text-xs"
              title="地图比例尺"
              aria-label="地图比例尺"
              size="sm"
              value={String(ui.mapScale)}
              options={[
                { value: '4000', label: '1:4000' },
                { value: '5000', label: '1:5000' },
              ]}
              onChange={(next) => engine?.changeMapScale(Number(next) || 4000)}
            />
            <button className="btn purple" title="一键加载示范校园片段" onClick={handleLoadDemo}>
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 3.5 14.2 9l5.8.4-4.4 3.7 1.4 5.6L12 15.7 7 18.7l1.4-5.6L4 9.5 9.8 9 12 3.5Z" />
              </svg>
              示范校园
            </button>
          </div>

          <div className="topgroup divider-left">
            <button
              className="btn"
              title="导入本地参考底图（PNG / JPG / WebP）"
              onClick={() => imageInputRef.current?.click()}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
                <circle cx="8.5" cy="9.5" r="1.5" />
                <path d="m5 17 4.8-4.7 3.3 3 2.4-2.2L19 17" />
              </svg>
              导入底图
            </button>
            <button
              className="btn"
              title="导入 .gpx 轨迹作为参考描图线"
              onClick={() => gpxInputRef.current?.click()}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5 18c2.5-6 5.5-9 7.5-9 2.3 0 2.3 4.5 4.5 4.5 1.3 0 2.2-1 3-2.5" />
                <circle cx="5" cy="18" r="1.6" />
                <circle cx="17" cy="11.5" r="1.4" />
              </svg>
              导入 GPX
            </button>
            <div className="ref-controls" title="参考底图透明度与锁定">
              <label htmlFor="refOpacity">底图</label>
              <input
                type="range"
                id="refOpacity"
                min="0"
                max="100"
                value={Math.round(ui.refOpacity * 100)}
                disabled={!ui.hasRefImage}
                onChange={(e) => engine?.setRefOpacity(Number.parseInt(e.target.value, 10) || 0)}
              />
              <span className="ref-opacity-val">{Math.round(ui.refOpacity * 100)}%</span>
              <button
                className={`btn ghost icon-only${ui.refLocked ? ' lock-on' : ''}`}
                disabled={!ui.hasRefImage}
                aria-label={ui.refLocked ? '解锁参考底图' : '锁定参考底图'}
                title={ui.refLocked ? '参考底图已锁定（点击解锁）' : '锁定参考底图（锁定后不可拖动）'}
                onClick={() => engine?.toggleRefLock()}
              >
                {ui.refLocked ? (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="5" y="10.5" width="14" height="10" rx="2" />
                    <path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7" />
                  </svg>
                ) : (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="5" y="10.5" width="14" height="10" rx="2" />
                    <path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 6.7-1.4" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          <div className="spacer" />

          <div className="topgroup">
            <button
              className="btn icon-only"
              aria-label="撤销"
              title="撤销 (Ctrl+Z)"
              disabled={!ui.canUndo}
              onClick={() => engine?.undo()}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M9 7 4.5 11.5 9 16" />
                <path d="M5 11.5h8.2a5 5 0 0 1 0 10h-2" />
              </svg>
            </button>
            <button
              className="btn icon-only"
              aria-label="重做"
              title="重做 (Ctrl+Y)"
              disabled={!ui.canRedo}
              onClick={() => engine?.redo()}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m15 7 4.5 4.5L15 16" />
                <path d="M19 11.5h-8.2a5 5 0 0 0 0 10h2" />
              </svg>
            </button>
          </div>

          <div className="topgroup divider-left">
            <TacticalSelect
              className="compact h-[29px] min-h-0 min-w-[64px] rounded-md px-2 text-xs"
              title="PNG 导出倍率"
              aria-label="PNG 导出倍率"
              size="sm"
              value={pngScale}
              options={[
                { value: '2', label: '2×' },
                { value: '3', label: '3×' },
              ]}
              onChange={(next) => setPngScale(next === '3' ? '3' : '2')}
            />
            <details ref={exportMenuRef} className="relative">
              <summary
                className="btn primary list-none cursor-pointer"
                title="导出 PNG / SVG / .omap"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 4v11M8 11.5l4 4 4-4" />
                  <path d="M5 19.5h14" />
                </svg>
                导出 ▾
              </summary>
              <div
                className="ms-export-menu absolute right-0 top-full z-50 mt-1 grid min-w-[140px] gap-1 rounded-lg p-1.5 shadow-xl"
                role="menu"
                aria-label="导出格式"
              >
                <button
                  className="btn justify-start"
                  role="menuitem"
                  title="按白色纸张背景导出高清 PNG"
                  onClick={() => {
                    if (exportMenuRef.current) exportMenuRef.current.open = false;
                    void handleExportPng();
                  }}
                >
                  导出 PNG ({pngScale}×)
                </button>
                <button
                  className="btn justify-start"
                  role="menuitem"
                  title="导出矢量 SVG（Paper.js exportSVG）"
                  onClick={() => {
                    if (exportMenuRef.current) exportMenuRef.current.open = false;
                    handleExportSvg();
                  }}
                >
                  导出 SVG
                </button>
                <button
                  className="btn justify-start"
                  role="menuitem"
                  title="导出 OpenOrienteering Mapper XML (.omap)"
                  onClick={() => {
                    if (exportMenuRef.current) exportMenuRef.current.open = false;
                    handleExportOmap();
                  }}
                >
                  导出 .omap
                </button>
              </div>
            </details>
            <button
              className="btn purple"
              title="导出高清白底 PNG 并保存到线上底图库，供图片底图模式赛事一键导入"
              onClick={openLibrarySaveModal}
            >
              保存到线上底图库
            </button>
          </div>

          {validEventId !== null ? (
            <div className="topgroup divider-left">
              <button
                className="btn purple"
                disabled={savingBaseMap}
                title={
                  renderMode === 'FINISHED_MAP'
                    ? '自动隐藏网格与辅助线，保留画布紫色起点、终点、点圈与连线，导出高清白底 PNG 并作为成品图底图保存，随后进入路线布点'
                    : '自动隐藏网格与辅助线，剥离临时紫色赛事草稿（701/702/706/704），导出高清白底 PNG 并作为旧底图保存，随后进入路线布点'
                }
                onClick={() => void handleSaveBaseMap()}
              >
                {savingBaseMap ? '正在保存底图…' : '保存为赛场底图并去布点'}
              </button>
            </div>
          ) : null}
        </div>

        <div className="topbar-row topbar-tools">
          <span className="tools-row-label">绘图</span>
          {TOOL_BUTTONS.map((tool) => (
            <button
              key={tool.id}
              className={`tool-btn${ui.tool === tool.id ? ' active' : ''}`}
              title={tool.title}
              disabled={toolDisabledFor(tool.id, activeSym)}
              onClick={() => engine?.setTool(tool.id)}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                dangerouslySetInnerHTML={{ __html: tool.icon }}
              />
              {tool.label}
              <span className="kbd">{tool.kbd}</span>
            </button>
          ))}

          <span className="v-divider" />
          <span className="tools-row-label">矢量</span>
          <button
            className="tool-btn vector-op"
            title="填充 / 仅描边：面对象 → 当前线符号轮廓；闭合线对象 → 当前面符号填充"
            onClick={() => engine?.handleFillBorder()}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinejoin="round"
            >
              <path d="M5 5h14v14H5z" strokeDasharray="3 2.4" />
              <path d="M8.5 8.5h7v7h-7z" fill="currentColor" stroke="none" opacity=".72" />
            </svg>
            <span>填充 / 仅描边</span>
          </button>
          <button
            className="tool-btn vector-op"
            title="多边形合并（Unite）：将选中的多个面对象合并为一个面"
            onClick={() => engine?.handleUnite()}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <rect x="3.5" y="6.5" width="10" height="10" rx="1" />
              <rect x="10.5" y="7.5" width="10" height="10" rx="1" />
            </svg>
            <span>合并</span>
          </button>
          <button
            className="tool-btn vector-op"
            title="多边形挖洞 / 裁剪（Subtract）：从最大选中面中减去其余选中面"
            onClick={() => engine?.handleSubtract()}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <rect x="4" y="5.5" width="14" height="13" rx="1" />
              <rect
                x="10"
                y="9.2"
                width="6"
                height="5.6"
                rx="1"
                fill="#fff"
                strokeDasharray="2.4 1.8"
              />
            </svg>
            <span>挖洞 / 裁剪</span>
          </button>

          <span className="v-divider" />
          <span className="tools-row-label">吸附</span>
          {SNAP_BUTTONS.map((item) => (
            <button
              key={item.key}
              className={`tool-btn toggle${ui.snap[item.key] ? ' on' : ''}`}
              title={item.title}
              onClick={() => engine?.toggleSnap(item.key)}
            >
              <span className="dot" />
              {item.label}
            </button>
          ))}

          <span className="v-divider" />
          <button
            className={`tool-btn toggle${ui.showGrid ? ' on' : ''}`}
            title="显示 / 隐藏参考网格"
            onClick={() => engine?.toggleGrid()}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M4 4h16v16H4zM4 9.3h16M4 14.7h16M9.3 4v16M14.7 4v16" />
            </svg>
            显示网格
          </button>
          <button
            className={`tool-btn toggle${ui.showRuler ? ' on' : ''}`}
            title="显示 / 隐藏比例尺与标尺"
            onClick={() => engine?.toggleRuler()}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
            >
              <path d="M4 16.5h16M4 16.5V12M8 16.5v-2.4M12 16.5V12M16 16.5v-2.4M20 16.5V12" />
            </svg>
            比例尺
          </button>
        </div>
      </header>

      <div
        className="workspace"
        ref={workspaceRef}
        style={{ '--ms-sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
      >
        <main className="stage" id="stage" ref={stageRef}>
          <canvas id="gridCanvas" ref={gridRef} aria-hidden="true" />
          <canvas id="paperCanvas" ref={paperRef} aria-label="制图画布" />
          <canvas id="hudCanvas" ref={hudRef} aria-hidden="true" />
          <div className="stage-badge">
            <span className="live-dot" />
            <span>
              {ui.docLabel} · 1:{ui.mapScale}
            </span>
          </div>
          <div className="zoom-cluster" title="缩放（滚轮以鼠标为中心缩放）">
            <button aria-label="缩小" title="缩小" onClick={() => engine?.zoomBy(0.8)}>
              −
            </button>
            <span className="zoom-value">{zoomText}</span>
            <button aria-label="放大" title="放大" onClick={() => engine?.zoomBy(1.25)}>
              +
            </button>
            <button className="zoom-fit" title="适应全部对象" onClick={() => engine?.fitToContent()}>
              适应
            </button>
          </div>
        </main>

        <div
          className={`sidebar-resizer${resizing ? ' active' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整符号栏宽度（双击恢复默认）"
          aria-valuemin={SIDEBAR_WIDTH_MIN}
          aria-valuemax={SIDEBAR_WIDTH_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onPointerDown={onResizerPointerDown}
          onDoubleClick={() => applySidebarWidth(SIDEBAR_WIDTH_DEFAULT, true)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') applySidebarWidth(sidebarWidth + 16, true);
            else if (event.key === 'ArrowRight') applySidebarWidth(sidebarWidth - 16, true);
          }}
        />
        <aside className="sidebar">
          <div className="sidebar-head">
            <div className="sidebar-title-row">
              <div className="sidebar-title">ISSprOM 2019-2 符号栏</div>
              <span className="group-count">24 符号</span>
            </div>
            <div className="layer-legend">
              <span className="legend-pill i-earth">地表</span>
              <span className="legend-arrow">→</span>
              <span className="legend-pill i-line">线条</span>
              <span className="legend-arrow">→</span>
              <span className="legend-pill i-build">建筑</span>
              <span className="legend-arrow">→</span>
              <span className="legend-pill i-event">赛事紫</span>
            </div>
            <div className="sidebar-sub">
              按 IOF 压盖层级自动分层渲染；点击符号切换画笔，选中对象时点击同类型符号可直接转换。
            </div>
          </div>

          <div className="inspector">
            <div className="insp-row">
              <div
                className="insp-icon"
                dangerouslySetInnerHTML={{ __html: symbolIconHTML(activeSym) }}
              />
              <div className="insp-meta">
                <div className="insp-kicker">当前画笔 / 符号</div>
                <div className="insp-name">
                  <span className="code">{escapeHtml(activeSym.code)}</span>
                  {escapeHtml(activeSym.name)}
                </div>
              </div>
              <span
                className={`kind-tag ${activeSym.kind}${isEventSym(activeSym) ? ' event' : ''}`}
              >
                {kindLabel(activeSym)}
              </span>
            </div>
            <div className="selection-box">
              <div className="selection-title">
                <span>选中对象</span>
                <strong>
                  {ui.selection.length === 0
                    ? '未选中'
                    : ui.selection.length === 1
                      ? '1 个对象'
                      : `${ui.selection.length} 个对象`}
                </strong>
              </div>
              {ui.selection.length === 0 ? (
                <div className="selection-empty">
                  单击画布对象进行选择；Shift+单击可多选，用于合并 / 挖洞。
                </div>
              ) : ui.selection.length === 1 ? (
                <div>
                  <div className="selection-detail">
                    已选：
                    <strong>
                      {escapeHtml(SYMBOLS[ui.selection[0].symbolId]?.code ?? '')}{' '}
                      {escapeHtml(SYMBOLS[ui.selection[0].symbolId]?.name ?? '')}
                    </strong>
                    （{kindLabel(SYMBOLS[ui.selection[0].symbolId] ?? activeSym)}）
                  </div>
                  {ui.selection[0].symbolId === '702' ? (
                    <label className="control-num-field">
                      检查点编号{' '}
                      <input
                        id="controlNumInput"
                        type="text"
                        maxLength={4}
                        value={controlInput}
                        title="编辑检查点编号后按 Enter 或失焦保存"
                        onChange={(e) => setControlInput(e.target.value)}
                        onBlur={(e) => engine?.updateControlNumber(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            (e.target as HTMLInputElement).blur();
                          }
                          e.stopPropagation();
                        }}
                      />
                    </label>
                  ) : null}
                  <div className="selection-actions">
                    <button className="mini-btn" onClick={() => engine?.clearSelection()}>
                      取消选择
                    </button>
                    <button className="mini-btn danger" onClick={() => engine?.deleteSelection()}>
                      删除对象
                    </button>
                  </div>
                </div>
              ) : (
                <div>
                  <div className="selection-detail">
                    已选 {ui.selection.length} 个对象：
                    <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {ui.selection.map((item, idx) => {
                        const sym = SYMBOLS[item.symbolId];
                        return (
                          <span key={`${item.id}-${idx}`} className="legend-pill">
                            {escapeHtml(sym?.code ?? item.symbolId)}{' '}
                            {escapeHtml(sym?.name ?? '')}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                  <div
                    className="selection-detail"
                    style={{
                      color: allSelectedAreas ? 'var(--green)' : 'var(--amber)',
                    }}
                  >
                    {allSelectedAreas
                      ? '可执行「合并」或「挖洞 / 裁剪」（挖洞时自动以最大面为基底）。'
                      : '合并 / 裁剪仅支持面对象，请仅选择面对象。'}
                  </div>
                  <div className="selection-actions">
                    <button className="mini-btn" onClick={() => engine?.clearSelection()}>
                      取消选择
                    </button>
                    <button className="mini-btn danger" onClick={() => engine?.deleteSelection()}>
                      删除所选
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="symbol-list">
            {SYMBOL_GROUPS.map((group) => {
              const collapsed = !!ui.collapsedGroups[group.id];
              return (
                <section
                  key={group.id}
                  className={`symbol-group${collapsed ? ' collapsed' : ''}`}
                  data-group={group.id}
                >
                  <button
                    type="button"
                    className="group-header"
                    onClick={() => engine?.toggleGroupCollapsed(group.id)}
                  >
                    <span className="group-swatch" style={{ background: group.swatch }} />
                    <span className="group-title">{group.title}</span>
                    <span className="group-count">
                      {group.note} · {group.symbols.length}
                    </span>
                    <svg
                      aria-hidden="true"
                      className="group-chevron"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                  <div className="group-body">
                    {group.symbols.map((id) => {
                      const sym = SYMBOLS[id];
                      return (
                        <button
                          key={id}
                          type="button"
                          className={`symbol-row${group.id === 'course' ? ' event-sym' : ''}${
                            ui.activeSymbolId === id ? ' active' : ''
                          }`}
                          data-symbol={id}
                          title={`${sym.code} ${sym.name} · ${kindLabel(sym)} · ${sym.desc || ''}`}
                          onClick={() => {
                            engine?.setActiveSymbol(id);
                            engine?.setHandMode(false);
                            setMobileSheetOpen(false);
                          }}
                        >
                          <span
                            className="sym-icon"
                            dangerouslySetInnerHTML={{ __html: symbolIconHTML(sym) }}
                          />
                          <span className="sym-text">
                            <span className="sym-line1">
                              <span className="sym-code">{sym.code}</span>
                              <span className="sym-name">{sym.name}</span>
                            </span>
                            <span className="sym-desc">{sym.desc || ''}</span>
                          </span>
                          <span className={`sym-kind-dot ${sym.kind}`} title={kindLabel(sym)} />
                        </button>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        </aside>
      </div>

      <footer className="statusbar">
        <div
          className="status-hint"
          dangerouslySetInnerHTML={{
            __html: getToolHint(ui.tool, ui.pointPlace, activeSym),
          }}
        />
        <div className="status-sep" />
        <div className="status-coords">
          <span>
            <span className="coord-label">X</span> {coordMmX.toFixed(1)} mm / {coordMX.toFixed(1)} m
          </span>
          <span>
            <span className="coord-label">Y</span> {coordMmY.toFixed(1)} mm / {coordMY.toFixed(1)} m
          </span>
        </div>
        <div className="status-sep" />
        <div className="status-symbol">
          <span className="code">{activeSym.code}</span>
          <span>
            {activeSym.name} · {kindLabel(activeSym)}
          </span>
          {ui.selection.length === 1 && ui.selection[0].symbolId !== ui.activeSymbolId ? (
            <>
              <span style={{ color: 'var(--muted)' }}>｜已选</span>
              <span className="code code-selected">
                {SYMBOLS[ui.selection[0].symbolId]?.code}
              </span>
            </>
          ) : ui.selection.length > 1 ? (
            <span style={{ color: 'var(--muted)' }}>
              ｜已选 {ui.selection.length}
            </span>
          ) : null}
        </div>
        <div className="status-sep" />
        <div className="status-zoom">{zoomText}</div>
      </footer>

      <div className={`toast${toast ? ' show ' + toast.kind : ''}`}>{toast?.message ?? ''}</div>

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => {
          const file = e.target.files && e.target.files[0];
          if (file) engineRef.current?.importReferenceImage(file);
          e.target.value = '';
        }}
      />
      <input
        ref={gpxInputRef}
        type="file"
        accept=".gpx,application/gpx+xml,application/xml,text/xml"
        hidden
        onChange={(e) => {
          const file = e.target.files && e.target.files[0];
          if (file) engineRef.current?.importGpxFile(file);
          e.target.value = '';
        }}
      />

      {modal ? (
        <div
          id="ms-modal"
          className="modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeModal(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ms-modal-title">
            <div className="modal-head" id="ms-modal-title">
              {modal.title}
            </div>
            <div className="modal-body">{modal.body}</div>
            <div className="modal-actions">
              <button className="btn" onClick={() => closeModal(false)}>
                取消
              </button>
              <button className="btn primary" onClick={() => closeModal(true)}>
                {modal.okText}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {librarySaveOpen ? (
        <div
          id="ms-library-modal"
          className="modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget && !librarySaveBusy) setLibrarySaveOpen(false);
          }}
        >
          <div
            className="modal ms-library-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ms-library-modal-title"
          >
            <div className="modal-head" id="ms-library-modal-title">
              保存到线上底图库
            </div>
            <div className="modal-body ms-form">
              <label className="ms-field" htmlFor="ms-library-name">
                <span>底图名称</span>
                <input
                  id="ms-library-name"
                  type="text"
                  className="ms-input"
                  maxLength={200}
                  value={libraryName}
                  disabled={librarySaveBusy}
                  onChange={(e) => setLibraryName(e.target.value)}
                  placeholder="例如：清华园西区纯净底图"
                />
              </label>
              <fieldset className="ms-field">
                <legend>保存类型</legend>
                <div className="ms-radio-row">
                  <label className="ms-radio-card">
                    <input
                      type="radio"
                      name="ms-library-type"
                      value="BASE_MAP"
                      aria-label="纯净底图 自动剥离紫色路线"
                      checked={libraryType === 'BASE_MAP'}
                      disabled={librarySaveBusy}
                      onChange={() => setLibraryType('BASE_MAP')}
                    />
                    <span>
                      <strong>纯净底图</strong>
                      <small>自动剥离紫色路线</small>
                    </span>
                  </label>
                  <label className="ms-radio-card">
                    <input
                      type="radio"
                      name="ms-library-type"
                      value="FINISHED_MAP"
                      aria-label="成品图 保留紫色点圈连线"
                      checked={libraryType === 'FINISHED_MAP'}
                      disabled={librarySaveBusy}
                      onChange={() => setLibraryType('FINISHED_MAP')}
                    />
                    <span>
                      <strong>成品图</strong>
                      <small>保留紫色点圈连线</small>
                    </span>
                  </label>
                </div>
              </fieldset>
              {librarySaveError ? (
                <p role="alert" className="ms-form-error">
                  {librarySaveError}
                </p>
              ) : null}
            </div>
            <div className="modal-actions">
              <button
                className="btn"
                disabled={librarySaveBusy}
                onClick={() => setLibrarySaveOpen(false)}
              >
                取消
              </button>
              <button
                className="btn primary"
                disabled={librarySaveBusy}
                onClick={() => void confirmSaveToLibrary()}
              >
                {librarySaveBusy ? '正在保存…' : '确认入库'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 移动端：符号抽屉遮罩 + 绘制完成操作条 + 底部拇指工具坞（< 1024px） */}
      {mobileSheetOpen ? (
        <div
          className="ms-mobile-sheet-backdrop"
          aria-hidden="true"
          onClick={() => setMobileSheetOpen(false)}
        />
      ) : null}

      {ui.draftPointCount > 0 ? (
        <div className="ms-mobile-draft-bar" role="toolbar" aria-label="当前绘制操作">
          <button type="button" onClick={() => engine?.undoActiveDraftPoint()}>
            撤一点
          </button>
          <button type="button" className="primary" onClick={() => engine?.finishActiveDraft()}>
            ✓ 完成 ({ui.draftPointCount})
          </button>
          <button type="button" className="danger" onClick={() => engine?.cancelActiveDraft()}>
            取消
          </button>
        </div>
      ) : null}

      <nav className="ms-mobile-dock" aria-label="移动端绘图工具坞">
        {(
          [
            { id: 'select', label: '选择' },
            { id: 'pen', label: '曲线' },
            { id: 'ortho', label: '直角' },
            { id: 'polygon', label: '多边形' },
            { id: 'circle', label: '圆形' },
          ] as Array<{ id: StudioTool; label: string }>
        ).map((item) => {
          const disabled = toolDisabledFor(item.id, SYMBOLS[ui.activeSymbolId]);
          const active = !ui.handMode && ui.tool === item.id;
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              className={`ms-dock-btn${active ? ' active' : ''}`}
              onClick={() => {
                engine?.setHandMode(false);
                engine?.setTool(item.id);
              }}
            >
              {item.label}
            </button>
          );
        })}
        <button
          type="button"
          className={`ms-dock-btn${ui.handMode ? ' active' : ''}`}
          onClick={() => engine?.toggleHandMode()}
        >
          平移
        </button>
        <button
          type="button"
          className={`ms-dock-btn accent${mobileSheetOpen ? ' active' : ''}`}
          onClick={() => {
            setMobileMenuOpen(false);
            setMobileSheetOpen((v) => !v);
          }}
        >
          符号
        </button>
      </nav>
    </div>
  );
}

export function MapStudioPage() {
  const location = useLocation();
  const { eventId } = useParams();
  if (!hasValidAdminToken()) {
    return <Navigate to={WEB_ROUTES.LOGIN} replace state={{ from: location.pathname }} />;
  }
  return eventId !== undefined ? <EventStudioGate /> : <StudioWorkbench />;
}
