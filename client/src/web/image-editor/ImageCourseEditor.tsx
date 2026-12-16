import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Hand,
  ImageIcon,
  MapPin,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  Save,
  Scan,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { StatusPulse } from '../ui';
import {
  fetchEventBaseImage,
  getSurveyCollection,
  listSurveyCollections,
  saveEventImageCoursePoints,
  updateEventDistanceStyle,
  type AdminEventDetail,
  type DistanceStyle,
  type SurveyCollectionSummary,
  type SurveyPoint,
} from '../pages/adminApi';
import { useAdminFailure } from '../pages/useAdminFailure';
import { formatTimestamp } from '../pages/view';
import { DistanceStyleForm } from './DistanceStyleForm';
import {
  bindRoutePoint,
  clampViewport,
  DEFAULT_DISTANCE_STYLE,
  deleteRoutePoint,
  fitStageSize,
  formatPaperCm,
  legLabelAnchor,
  moveRouteLabel,
  moveRoutePoint,
  normalizePoint,
  offsetFromDrag,
  orderRoutePoints,
  paperCmBetween,
  placeRoutePoint,
  previewLabelStyle,
  printedSizeMm,
  routeLegs,
  routePointPayload,
  routePointsFromCheckpoints,
  routePointsView,
  surveyBoundElsewhere,
  unboundRoutePointLabels,
  zoomAround,
  type ImagePointKind,
  type RoutePoint,
  type RoutePointView,
  type StageSize,
  type Viewport,
} from './imageModel';

const RENDER_MODE_LABELS: Record<'BASE_MAP' | 'FINISHED_MAP', string> = {
  BASE_MAP: 'A · 纯净底图',
  FINISHED_MAP: 'B · 成品图',
};

const PLACE_KINDS: Array<{ kind: ImagePointKind; label: string; hint: string }> = [
  { kind: 'START', label: '起点', hint: '三角形，整条路线仅 1 个' },
  { kind: 'CONTROL', label: '打卡点', hint: '圆圈，可连续添加多个' },
  { kind: 'FINISH', label: '终点', hint: '双圆圈，整条路线仅 1 个' },
];

const KIND_LABELS: Record<ImagePointKind, string> = {
  START: '起点',
  CONTROL: '打卡点',
  FINISH: '终点',
};

interface ImageCourseEditorProps {
  event: AdminEventDetail;
  onChanged: () => void | Promise<void>;
}

function surveyLabel(point: SurveyPoint): string {
  return `点位 ${point.seq + 1}`;
}

function surveyCoord(point: SurveyPoint): string {
  return `${point.lng_wgs84.toFixed(5)}, ${point.lat_wgs84.toFixed(5)}`;
}

function collectionLabel(collection: SurveyCollectionSummary): string {
  const name = collection.name?.trim() || `采集批次 ${collection.batch_id.slice(0, 6)}`;
  return `${name}（${collection.point_count} 点）`;
}

function checkpointSignature(event: AdminEventDetail): string {
  return (event.checkpoints ?? [])
    .map((checkpoint) =>
      [
        checkpoint.id,
        checkpoint.seq,
        checkpoint.kind,
        checkpoint.code ?? '',
        checkpoint.bound_survey_point_id ?? '',
        checkpoint.lng_gcj02 ?? '',
        checkpoint.lat_gcj02 ?? '',
        checkpoint.image_marker
          ? `${checkpoint.image_marker.x},${checkpoint.image_marker.y},${checkpoint.image_marker.label_dx_mm},${checkpoint.image_marker.label_dy_mm}`
          : '-',
      ].join(':'),
    )
    .join('|');
}

/** Marker glyph: purple solid when bound, orange dashed while unbound. */
export function MarkerGlyph({
  kind,
  bound,
  finished,
  selected = false,
}: {
  kind: ImagePointKind;
  bound: boolean;
  finished: boolean;
  selected?: boolean;
}) {
  const stroke = !bound ? '#f59e0b' : finished ? '#38bdf8' : '#a626aa';
  const dash = !bound || finished ? '4 3' : undefined;
  const common = {
    fill: 'none',
    stroke,
    strokeWidth: 2.6,
    strokeDasharray: dash,
    strokeLinejoin: 'round' as const,
    strokeLinecap: 'round' as const,
  };
  const filter = selected
    ? 'drop-shadow(0 1px 4px rgba(0, 0, 0, 0.55)) drop-shadow(0 0 5px rgba(173, 91, 0, 0.95))'
    : 'drop-shadow(0 1px 4px rgba(0, 0, 0, 0.55))';
  return (
    <svg viewBox="0 0 40 40" className="h-10 w-10" style={{ filter }} aria-hidden="true">
      {kind === 'START' ? <polygon points="20,4 36,34 4,34" {...common} /> : null}
      {kind === 'CONTROL' ? <circle cx="20" cy="20" r="13" {...common} /> : null}
      {kind === 'FINISH' ? (
        <>
          <circle cx="20" cy="20" r="14" {...common} />
          <circle cx="20" cy="20" r="7" {...common} />
        </>
      ) : null}
    </svg>
  );
}

/**
 * V1.7 IMAGE-mode unified editor: left picture canvas + right linked blocks
 * (① route points and GPS binding table, ② mobile survey point pool).
 * Supports drawing first and binding later: saving a draft allows unbound
 * points and reports how many are still missing a real coordinate.
 */
export function ImageCourseEditor({ event, onChanged }: ImageCourseEditorProps) {
  const reportFailure = useAdminFailure();
  const imageMeta = event.image_meta ?? null;
  const renderMode = imageMeta?.render_mode ?? 'BASE_MAP';
  const finishedMode = renderMode === 'FINISHED_MAP';
  const printed = printedSizeMm(imageMeta?.width_px ?? 0, imageMeta?.height_px ?? 0);
  const imageAspect =
    imageMeta && imageMeta.width_px > 0 && imageMeta.height_px > 0
      ? imageMeta.height_px / imageMeta.width_px
      : 1;
  const canEdit = event.status === 'DRAFT';

  const [points, setPoints] = useState<RoutePoint[]>(() =>
    routePointsFromCheckpoints(event.checkpoints ?? []),
  );
  const [revision, setRevision] = useState(event.course_revision);
  const [style, setStyle] = useState<DistanceStyle>(
    event.distance_style ?? DEFAULT_DISTANCE_STYLE,
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [placeKind, setPlaceKind] = useState<ImagePointKind>('CONTROL');
  const [pendingSurveyId, setPendingSurveyId] = useState<number | null>(null);
  const [previewToggle, setPreviewToggle] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState('');
  const [viewportSize, setViewportSize] = useState<StageSize>({ width: 0, height: 0 });
  const [fullscreen, setFullscreen] = useState(false);
  const [view, setView] = useState<Viewport>({ zoom: 1, panX: 0, panY: 0 });
  const [panMode, setPanMode] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [surveyCollections, setSurveyCollections] = useState<SurveyCollectionSummary[] | null>(
    null,
  );
  const [surveyCollectionId, setSurveyCollectionId] = useState<number | null>(null);
  const [surveyPoints, setSurveyPoints] = useState<SurveyPoint[]>([]);
  const [surveyLoading, setSurveyLoading] = useState(false);
  const [surveyError, setSurveyError] = useState('');
  const [surveyReloadToken, setSurveyReloadToken] = useState(0);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const localKeyRef = useRef(0);
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const mountedEventIdRef = useRef(event.id);
  const lastSignatureRef = useRef('');
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
    zoom: number;
    moved: boolean;
  } | null>(null);
  const pointDragRef = useRef<{ key: string; pointerId: number; moved: boolean } | null>(null);
  const labelDragRef = useRef<{
    key: string;
    pointerId: number;
    startX: number;
    startY: number;
    startDx: number;
    startDy: number;
    moved: boolean;
  } | null>(null);

  const signature = checkpointSignature(event);
  const previewActive = finishedMode && previewToggle;

  const measureBoxes = (): { viewport: StageSize; stage: StageSize } => {
    const viewport = {
      width: viewportRef.current?.clientWidth ?? 0,
      height: viewportRef.current?.clientHeight ?? 0,
    };
    return { viewport, stage: fitStageSize(viewport, imageAspect) };
  };

  const nextLocalKey = () => {
    localKeyRef.current += 1;
    return `local-${localKeyRef.current}`;
  };

  /* Sync server checkpoints only when there are no unsaved local edits, so
     saving distance style (which reloads the event) never wipes local points. */
  useEffect(() => {
    if (mountedEventIdRef.current !== event.id) {
      mountedEventIdRef.current = event.id;
      lastSignatureRef.current = signature;
      setPoints(routePointsFromCheckpoints(event.checkpoints ?? []));
      setSelectedKey(null);
      setDirty(false);
      setPendingSurveyId(null);
      setPreviewToggle(false);
      return;
    }
    if (lastSignatureRef.current === signature) {
      setRevision(event.course_revision);
      return;
    }
    lastSignatureRef.current = signature;
    setRevision(event.course_revision);
    if (!dirtyRef.current) {
      const next = routePointsFromCheckpoints(event.checkpoints ?? []);
      setPoints(next);
      setSelectedKey((current) =>
        current && next.some((point) => point.key === current) ? current : null,
      );
    }
  }, [event.id, event.checkpoints, event.course_revision, signature]);

  useEffect(() => {
    lastSignatureRef.current = signature;
    // Run only for the initial mount signature.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setStyle(event.distance_style ?? DEFAULT_DISTANCE_STYLE);
  }, [event.distance_style]);

  useEffect(() => {
    const sha = imageMeta?.sha256;
    if (!sha) {
      setImageUrl(null);
      setImageError('');
      return undefined;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setImageError('');
    fetchEventBaseImage(event.id)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setImageUrl(objectUrl);
      })
      .catch((err: unknown) => {
        if (!cancelled) setImageError(reportFailure(err));
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [event.id, imageMeta?.sha256, reportFailure]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return undefined;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setViewportSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [imageUrl, imageMeta?.sha256]);

  useEffect(() => {
    const onChange = () => {
      setFullscreen(document.fullscreenElement === editorRef.current);
    };
    document.addEventListener('fullscreenchange', onChange);
    onChange();
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return undefined;
    const onWheel = (nativeEvent: WheelEvent) => {
      if (previewActive) return;
      nativeEvent.preventDefault();
      const rect = element.getBoundingClientRect();
      const viewport = {
        width: element.clientWidth,
        height: element.clientHeight,
      };
      const stage = fitStageSize(viewport, imageAspect);
      setView((current) =>
        zoomAround(
          current,
          nativeEvent.deltaY < 0 ? 1.15 : 1 / 1.15,
          nativeEvent.clientX - rect.left,
          nativeEvent.clientY - rect.top,
          viewport,
          stage,
        ),
      );
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [previewActive, imageUrl, imageAspect]);

  useEffect(() => {
    if (viewportSize.width <= 0 || viewportSize.height <= 0) return;
    const stage = fitStageSize(viewportSize, imageAspect);
    setView((current) => {
      const next = clampViewport(current, viewportSize, stage);
      return next.zoom === current.zoom && next.panX === current.panX && next.panY === current.panY
        ? current
        : next;
    });
  }, [viewportSize, imageAspect]);

  /* ── Survey point pool (collections + points) ── */
  useEffect(() => {
    let cancelled = false;
    setSurveyError('');
    listSurveyCollections(event.id)
      .then((items) => {
        if (cancelled) return;
        setSurveyCollections(items);
        setSurveyCollectionId((previous) => {
          if (previous !== null && items.some((item) => item.id === previous)) return previous;
          return items.length > 0 ? items[items.length - 1].id : null;
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSurveyCollections([]);
        setSurveyCollectionId(null);
        const message = reportFailure(err);
        if (message) setSurveyError(message);
      });
    return () => {
      cancelled = true;
    };
  }, [event.id, surveyReloadToken, reportFailure]);

  useEffect(() => {
    if (surveyCollectionId === null) {
      setSurveyPoints([]);
      setSurveyLoading(false);
      return undefined;
    }
    let cancelled = false;
    setSurveyLoading(true);
    setSurveyError('');
    getSurveyCollection(event.id, surveyCollectionId)
      .then((detail) => {
        if (!cancelled) setSurveyPoints(detail.points ?? []);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setSurveyPoints([]);
          const message = reportFailure(err);
          if (message) setSurveyError(message);
        }
      })
      .finally(() => {
        if (!cancelled) setSurveyLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [event.id, surveyCollectionId, surveyReloadToken, reportFailure]);

  const views = useMemo(() => routePointsView(points), [points]);
  const legs = useMemo(() => routeLegs(points), [points]);
  const surveyPool = useMemo(
    () => [...surveyPoints].sort((left, right) => left.seq - right.seq),
    [surveyPoints],
  );
  const surveyById = useMemo(() => {
    const map = new Map<number, SurveyPoint>();
    for (const point of surveyPool) map.set(point.id, point);
    return map;
  }, [surveyPool]);
  const unboundLabels = useMemo(() => unboundRoutePointLabels(points), [points]);
  const boundCount = views.length - unboundLabels.length;
  const selectedView = views.find((item) => item.key === selectedKey) ?? null;
  const stageBox = fitStageSize(viewportSize, imageAspect);
  const previewLabel = previewLabelStyle(style, printed, stageBox.width);

  const bindingCoord = (view: RoutePointView): string | null => {
    if (view.surveyPointId !== null) {
      const survey = surveyById.get(view.surveyPointId);
      if (survey) return surveyCoord(survey);
    }
    if (view.lng !== null && view.lat !== null) {
      return `${view.lng.toFixed(5)}, ${view.lat.toFixed(5)}`;
    }
    return null;
  };

  /* ── Draft save & binding edits ── */
  const saveDraft = async () => {
    if (!canEdit || busy !== '') return;
    const ordered = orderRoutePoints(pointsRef.current);
    if (ordered.length === 0) {
      setError('请先在左侧画布上至少放置一个点位（起点、打卡点或终点）再保存草稿。');
      return;
    }
    const selectedIndex =
      selectedKey === null ? -1 : ordered.findIndex((point) => point.key === selectedKey);
    setBusy('save');
    setError('');
    setNotice('');
    try {
      const response = await saveEventImageCoursePoints(event.id, routePointPayload(ordered));
      const next = routePointsFromCheckpoints(response.checkpoints ?? []);
      setPoints(next);
      setDirty(false);
      setRevision(response.course_revision);
      const missing = unboundRoutePointLabels(next);
      if (selectedIndex >= 0 && next[selectedIndex]) {
        setSelectedKey(next[selectedIndex].key);
      } else if (selectedKey !== null && !next.some((point) => point.key === selectedKey)) {
        setSelectedKey(null);
      }
      if (missing.length > 0) {
        setNotice(
          `已保存草稿，路线版本 ${response.course_revision}：共 ${next.length} 个点位，其中 ${missing.length} 个待绑定真实坐标（${missing.join('、')}）。出图前需补齐绑定。`,
        );
      } else {
        setNotice(
          `已保存草稿，路线版本 ${response.course_revision}：共 ${next.length} 个点位，全部已绑定真实坐标。`,
        );
      }
      await onChanged();
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  const handleBindingChange = (key: string, rawValue: string) => {
    if (!canEdit || busy !== '') return;
    const surveyPointId = rawValue === '' ? null : Number(rawValue);
    if (
      surveyPointId !== null &&
      surveyBoundElsewhere(pointsRef.current, surveyPointId, key)
    ) {
      setError('该手机采集点已绑定到其他路线点位，请先解绑或改绑后再试。');
      return;
    }
    setPoints((current) => bindRoutePoint(current, key, surveyPointId));
    setDirty(true);
    setError('');
    setPendingSurveyId((current) => (current === surveyPointId ? null : current));
    setNotice(
      surveyPointId === null
        ? '已解绑真实坐标，点击「保存草稿」生效。'
        : '已绑定真实坐标，点击「保存草稿」生效。',
    );
  };

  const handleDeletePoint = (key: string) => {
    if (!canEdit || busy !== '') return;
    setPoints((current) => deleteRoutePoint(current, key));
    setSelectedKey((current) => (current === key ? null : current));
    setDirty(true);
    setError('');
    setNotice('已从草稿移除该点位，点击「保存草稿」生效。');
  };

  /* ── Canvas placement, dragging & pan/zoom ── */
  const handleStageClick = (clickEvent: React.MouseEvent<HTMLDivElement>) => {
    if (panRef.current?.moved) {
      panRef.current = null;
      return;
    }
    if (busy !== '' || panMode) return;
    if (previewActive) {
      setNotice('当前为出图实效预览模式，关闭「出图实效预览」后可继续布点与拖拽。');
      return;
    }
    if (!canEdit) return;
    const rect = clickEvent.currentTarget.getBoundingClientRect();
    const { x, y } = normalizePoint(clickEvent.clientX, clickEvent.clientY, rect);
    const current = pointsRef.current;
    const existing =
      placeKind === 'CONTROL'
        ? null
        : current.find((point) => point.kind === placeKind) ?? null;
    if (
      pendingSurveyId !== null &&
      surveyBoundElsewhere(current, pendingSurveyId, existing?.key ?? '')
    ) {
      setError('该手机采集点已绑定到其他路线点位，请先解绑或改绑后再落点。');
      setPendingSurveyId(null);
      return;
    }
    const surveyPointId = pendingSurveyId ?? (existing ? existing.surveyPointId : null);
    const key = nextLocalKey();
    const next = placeRoutePoint(current, {
      key,
      kind: placeKind,
      x,
      y,
      surveyPointId,
    });
    setPoints(next);
    setSelectedKey(existing ? existing.key : key);
    setDirty(true);
    setError('');
    if (pendingSurveyId !== null) {
      const survey = surveyById.get(pendingSurveyId);
      setNotice(
        `已在画布落点并绑定采集点「${survey ? surveyLabel(survey) : `#${pendingSurveyId}`}」，点击「保存草稿」生效。`,
      );
      setPendingSurveyId(null);
    } else {
      setNotice(
        `已在画布添加${KIND_LABELS[placeKind]}，可拖动圆心微调；点击「保存草稿」生效。`,
      );
    }
  };

  const startPan = (pointerEvent: React.PointerEvent<HTMLDivElement>) => {
    if (busy !== '' || (!panMode && pointerEvent.button !== 1)) return;
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    panRef.current = {
      pointerId: pointerEvent.pointerId,
      startX: pointerEvent.clientX,
      startY: pointerEvent.clientY,
      panX: view.panX,
      panY: view.panY,
      zoom: view.zoom,
      moved: false,
    };
  };

  const movePan = (pointerEvent: React.PointerEvent<HTMLDivElement>) => {
    const drag = panRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    const dx = pointerEvent.clientX - drag.startX;
    const dy = pointerEvent.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    const { viewport, stage } = measureBoxes();
    setView(
      clampViewport(
        { zoom: drag.zoom, panX: drag.panX + dx, panY: drag.panY + dy },
        viewport,
        stage,
      ),
    );
  };

  const endPan = (pointerEvent: React.PointerEvent<HTMLDivElement>) => {
    const drag = panRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
    if (drag.moved) {
      // Keep `moved` until the upcoming click is suppressed, then clear even if no click fired.
      window.setTimeout(() => {
        if (panRef.current === drag) panRef.current = null;
      }, 0);
    } else {
      panRef.current = null;
    }
  };

  const zoomBy = (factor: number) => {
    const { viewport, stage } = measureBoxes();
    setView((current) =>
      zoomAround(current, factor, viewport.width / 2, viewport.height / 2, viewport, stage),
    );
  };

  const fitToWindow = () => {
    const element = viewportRef.current;
    if (element) {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setViewportSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    }
    setView({ zoom: 1, panX: 0, panY: 0 });
  };

  const toggleFullscreen = async () => {
    // The whole editor goes fullscreen so the toolbar (and this exit button) stays reachable.
    const element = editorRef.current;
    if (!element) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (typeof element.requestFullscreen === 'function') {
        await element.requestFullscreen();
      } else {
        setNotice('当前浏览器不支持全屏显示。');
      }
    } catch (err) {
      setNotice(`全屏切换失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const startPointDrag = (
    pointerEvent: React.PointerEvent<HTMLButtonElement>,
    point: RoutePointView,
  ) => {
    if (busy !== '' || panMode || previewActive || !canEdit) return;
    pointerEvent.stopPropagation();
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    setSelectedKey(point.key);
    pointDragRef.current = { key: point.key, pointerId: pointerEvent.pointerId, moved: false };
  };

  const movePoint = (
    pointerEvent: React.PointerEvent<HTMLButtonElement>,
    point: RoutePointView,
  ) => {
    const drag = pointDragRef.current;
    if (!drag || drag.key !== point.key || drag.pointerId !== pointerEvent.pointerId) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const { x, y } = normalizePoint(pointerEvent.clientX, pointerEvent.clientY, rect);
    drag.moved = true;
    setPoints((current) => moveRoutePoint(current, point.key, x, y));
  };

  const endPointDrag = (
    pointerEvent: React.PointerEvent<HTMLButtonElement>,
    point: RoutePointView,
  ) => {
    const drag = pointDragRef.current;
    if (!drag || drag.key !== point.key || drag.pointerId !== pointerEvent.pointerId) return;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
    pointDragRef.current = null;
    if (!drag.moved) return;
    setDirty(true);
    setNotice(`已微调${point.label}圆心，点击「保存草稿」生效。`);
  };

  const startLabelDrag = (
    pointerEvent: React.PointerEvent<HTMLButtonElement>,
    legFrom: RoutePointView,
  ) => {
    if (busy !== '' || panMode || previewActive || !canEdit) return;
    pointerEvent.stopPropagation();
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    labelDragRef.current = {
      key: legFrom.key,
      pointerId: pointerEvent.pointerId,
      startX: pointerEvent.clientX,
      startY: pointerEvent.clientY,
      startDx: legFrom.label_dx_mm,
      startDy: legFrom.label_dy_mm,
      moved: false,
    };
  };

  const moveLabel = (
    pointerEvent: React.PointerEvent<HTMLButtonElement>,
    legFrom: RoutePointView,
  ) => {
    const drag = labelDragRef.current;
    if (!drag || drag.key !== legFrom.key || drag.pointerId !== pointerEvent.pointerId) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const offset = offsetFromDrag(
      { label_dx_mm: drag.startDx, label_dy_mm: drag.startDy },
      { x: pointerEvent.clientX - drag.startX, y: pointerEvent.clientY - drag.startY },
      rect,
      printed,
    );
    drag.moved = true;
    setPoints((current) =>
      moveRouteLabel(current, legFrom.key, offset.label_dx_mm, offset.label_dy_mm),
    );
  };

  const endLabelDrag = (
    pointerEvent: React.PointerEvent<HTMLButtonElement>,
    legFrom: RoutePointView,
  ) => {
    const drag = labelDragRef.current;
    if (!drag || drag.key !== legFrom.key || drag.pointerId !== pointerEvent.pointerId) return;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
    labelDragRef.current = null;
    if (!drag.moved) return;
    setDirty(true);
    setNotice('已微调分段距离标签位置，点击「保存草稿」生效。');
  };

  /* ── Distance style persistence ── */
  const saveTextStyle = async (
    nextText: Omit<DistanceStyle, 'show_leg_table'>,
  ): Promise<boolean> => {
    setBusy('style');
    setError('');
    setNotice('');
    try {
      const payload: DistanceStyle = {
        font_size_pt: nextText.font_size_pt,
        stroke_width_px: nextText.stroke_width_px,
        color: nextText.color,
        stroke_color: nextText.stroke_color,
        backdrop: nextText.backdrop,
        show_leg_table: style.show_leg_table,
      };
      const saved = await updateEventDistanceStyle(event.id, payload);
      setStyle(saved);
      await onChanged();
      setNotice('已保存分段距离文字样式，画布预览已更新；路线版本递增，需重新生成整套产物。');
      return true;
    } catch (err) {
      setError(reportFailure(err));
      return false;
    } finally {
      setBusy('');
    }
  };

  const saveLegTable = async (show: boolean): Promise<boolean> => {
    setBusy('style');
    setError('');
    setNotice('');
    try {
      const payload: DistanceStyle = {
        font_size_pt: style.font_size_pt,
        stroke_width_px: style.stroke_width_px,
        color: style.color,
        stroke_color: style.stroke_color,
        backdrop: style.backdrop,
        show_leg_table: show,
      };
      const saved = await updateEventDistanceStyle(event.id, payload);
      setStyle(saved);
      await onChanged();
      return true;
    } catch (err) {
      setError(reportFailure(err));
      return false;
    } finally {
      setBusy('');
    }
  };

  if (!imageMeta) {
    return (
      <Card className="grid gap-3">
        <h2 className="text-xl font-bold text-tactical-ink">图片制图编辑器</h2>
        <p className="text-sm leading-6 text-tactical-muted">
          该赛事尚未导入图片底图。请先在赛事详情导入 A 纯净底图或 B 成品图，再回到这里布点并绑定真实坐标。
        </p>
      </Card>
    );
  }

  const statusTone =
    views.length === 0
      ? 'idle'
      : unboundLabels.length === 0
        ? 'success'
        : 'warning';

  return (
    <section
      ref={editorRef}
      aria-labelledby="image-editor-title"
      className="flex h-full min-h-0 flex-1 flex-col bg-tactical-surface text-tactical-ink [&:fullscreen]:h-screen [&:fullscreen]:w-screen"
    >
      <header className="flex shrink-0 flex-col gap-2 border-b border-tactical-border bg-tactical-glass px-4 py-3 backdrop-blur-xl sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="image-editor-title" className="text-lg font-bold">
              图片制图编辑器
            </h2>
            <Badge tone="success">图片制图</Badge>
            <Badge tone={finishedMode ? 'warning' : 'neutral'}>
              {RENDER_MODE_LABELS[renderMode]}
            </Badge>
            <span className="font-mono text-xs tabular-nums text-tactical-muted">
              路线版本 {revision}
            </span>
            {dirty ? (
              <Badge tone="warning" data-testid="editor-dirty-badge">
                有未保存修改
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={!canEdit || busy !== ''}
              onClick={() => void saveDraft()}
            >
              <Save size={18} aria-hidden="true" />
              {busy === 'save' ? '正在保存草稿…' : '保存草稿'}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <div
            role="group"
            aria-label="放置点位类型"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span className="text-tactical-muted">放置类型</span>
            {PLACE_KINDS.map((option) => (
              <button
                key={option.kind}
                type="button"
                title={option.hint}
                aria-pressed={placeKind === option.kind}
                disabled={!canEdit || busy !== '' || previewActive}
                className={`rounded-lg border px-2.5 py-1.5 font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus disabled:opacity-50 ${
                  placeKind === option.kind
                    ? 'border-tactical-accent bg-[var(--tactical-accent-soft,rgba(217,70,239,0.14))] text-tactical-accent'
                    : 'border-tactical-border bg-tactical-surface-2 text-tactical-muted hover:text-tactical-ink'
                }`}
                onClick={() => setPlaceKind(option.kind)}
              >
                {option.label}
              </button>
            ))}
          </div>

          {finishedMode ? (
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-tactical-border bg-tactical-surface-2 px-2.5 py-1.5 font-bold text-tactical-ink">
              <input
                id="image-preview-toggle"
                type="checkbox"
                checked={previewToggle}
                onChange={(changeEvent) => setPreviewToggle(changeEvent.target.checked)}
                className="h-4 w-4"
              />
              {previewToggle ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
              出图实效预览（点线透明，仅保留原图与分段距离）
            </label>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-label="缩小画布"
              className="grid h-8 w-8 place-items-center rounded-lg border border-tactical-border bg-tactical-surface-2 text-tactical-ink hover:border-tactical-border-strong disabled:opacity-50"
              disabled={previewActive || view.zoom <= 1}
              onClick={() => zoomBy(1 / 1.25)}
            >
              <Minus size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="放大画布"
              className="grid h-8 w-8 place-items-center rounded-lg border border-tactical-border bg-tactical-surface-2 text-tactical-ink hover:border-tactical-border-strong disabled:opacity-50"
              disabled={previewActive || view.zoom >= 8}
              onClick={() => zoomBy(1.25)}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="适应窗口"
              title="适应窗口：重新计算并显示完整底图"
              data-testid="image-editor-fit-window"
              className="grid h-8 w-8 place-items-center rounded-lg border border-tactical-border bg-tactical-surface-2 text-tactical-ink hover:border-tactical-border-strong disabled:opacity-50"
              disabled={previewActive}
              onClick={fitToWindow}
            >
              <Scan size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={fullscreen ? '退出全屏' : '进入全屏'}
              aria-pressed={fullscreen}
              title={fullscreen ? '退出全屏' : '进入全屏查看底图'}
              data-testid="image-editor-fullscreen"
              className="grid h-8 w-8 place-items-center rounded-lg border border-tactical-border bg-tactical-surface-2 text-tactical-ink hover:border-tactical-border-strong disabled:opacity-50"
              onClick={() => void toggleFullscreen()}
            >
              {fullscreen ? (
                <Minimize2 size={15} aria-hidden="true" />
              ) : (
                <Maximize2 size={15} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              aria-pressed={panMode}
              disabled={previewActive}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 font-bold disabled:opacity-50 ${
                panMode
                  ? 'border-tactical-accent bg-[var(--tactical-accent-soft,rgba(217,70,239,0.14))] text-tactical-accent'
                  : 'border-tactical-border bg-tactical-surface-2 text-tactical-muted hover:text-tactical-ink'
              }`}
              onClick={() => setPanMode((current) => !current)}
            >
              <Hand size={14} aria-hidden="true" />
              平移模式
            </button>
          </div>

          <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-tactical-muted">
            <span>底图 {imageMeta.width_px}×{imageMeta.height_px} px</span>
            <span>上传于 {formatTimestamp(imageMeta.uploaded_at)}</span>
          </span>
        </div>
      </header>

      <div className="grid shrink-0 gap-1.5 border-b border-tactical-border bg-tactical-surface px-4 py-2 text-xs leading-5 sm:px-6">
        {!canEdit ? (
          <p className="rounded-lg bg-tactical-surface-2 px-3 py-2 text-sm leading-6 text-tactical-ink">
            赛事已发布或已结束，图片路线点位与坐标绑定已锁定。
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm font-bold text-tactical-danger">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-sm font-bold text-tactical-green">
            {notice}
          </p>
        ) : null}
        {imageError ? (
          <p role="alert" className="text-sm font-bold text-tactical-danger">
            底图加载失败：{imageError}
          </p>
        ) : null}
        {pendingSurveyId !== null ? (
          <div
            role="status"
            data-testid="pending-survey-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-tactical-amber bg-tactical-surface-2 px-3 py-2 text-sm text-tactical-amber"
          >
            <span className="flex items-center gap-2">
              <MapPin size={16} aria-hidden="true" />
              待落点采集点：
              {surveyById.get(pendingSurveyId)
                ? surveyLabel(surveyById.get(pendingSurveyId)!)
                : `#${pendingSurveyId}`}
              （{surveyById.get(pendingSurveyId) ? surveyCoord(surveyById.get(pendingSurveyId)!) : '坐标未知'}）
              —— 请在左侧底图对应位置点击，一步完成画点连线与坐标绑定（当前放置类型：
              {KIND_LABELS[placeKind]}）。
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md border border-tactical-amber px-2 py-1 text-xs font-bold"
              onClick={() => setPendingSurveyId(null)}
            >
              <X size={13} aria-hidden="true" />
              取消落点
            </button>
          </div>
        ) : null}
        {previewActive ? (
          <p
            role="status"
            data-testid="finished-preview-banner"
            className="rounded-lg border border-tactical-accent/60 bg-tactical-surface-2 px-3 py-2 text-sm font-bold text-tactical-accent"
          >
            出图实效预览：点圈与连线已透明，仅保留原图与分段距离；关闭「出图实效预览」后可继续布点与绑定。
          </p>
        ) : null}
        {unboundLabels.length > 0 ? (
          <p
            role="status"
            data-testid="editor-unbound-warning"
            className="rounded-lg border border-tactical-amber bg-tactical-surface-2 px-3 py-2 text-sm text-tactical-amber"
          >
            当前有 {unboundLabels.length} 个路线点位待绑定真实坐标（{unboundLabels.join('、')}）。可保存草稿稍后补绑，但出图与发布前必须全部绑定。
          </p>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="min-h-0 min-w-0 flex-1 p-3">
          <div
            ref={viewportRef}
            data-testid="image-editor-viewport"
            className="relative h-full min-h-[320px] w-full overflow-hidden rounded-xl border border-tactical-border bg-[#0b0d10]"
            style={{
              touchAction: 'none',
              cursor: panMode
                ? 'grab'
                : previewActive
                  ? 'default'
                  : canEdit
                    ? 'crosshair'
                    : 'default',
            }}
          >
            {imageUrl ? (
              <div
                ref={stageRef}
                className="absolute left-1/2 top-1/2 select-none"
                style={{
                  width: stageBox.width > 0 ? `${stageBox.width}px` : '100%',
                  height: stageBox.height > 0 ? `${stageBox.height}px` : undefined,
                  transform: `translate(-50%, -50%) translate(${view.panX}px, ${view.panY}px) scale(${view.zoom})`,
                  transformOrigin: 'center center',
                }}
                onClick={handleStageClick}
                onPointerDown={startPan}
                onPointerMove={movePan}
                onPointerUp={endPan}
                onPointerCancel={endPan}
              >
                <img
                  src={imageUrl}
                  alt={`赛事 ${event.name} 的图片底图`}
                  className={`block w-full select-none ${stageBox.height > 0 ? 'h-full' : ''}`}
                  draggable={false}
                />

                {!previewActive ? (
                  <svg
                    className="pointer-events-none absolute inset-0 h-full w-full"
                    viewBox={`0 0 1000 ${Math.round(1000 * imageAspect)}`}
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    {legs.map(({ from, to }, index) => (
                      <line
                        key={`leg-${from.key}-${to.key}-${index}`}
                        x1={from.x * 1000}
                        y1={from.y * 1000 * imageAspect}
                        x2={to.x * 1000}
                        y2={to.y * 1000 * imageAspect}
                        stroke={finishedMode ? '#38bdf8' : '#a626aa'}
                        strokeWidth={2}
                        strokeDasharray={finishedMode ? '6 4' : undefined}
                        vectorEffect="non-scaling-stroke"
                      />
                    ))}
                  </svg>
                ) : null}

                {!previewActive
                  ? views.map((point) => {
                      const active = point.key === selectedKey;
                      const bound = point.surveyPointId !== null;
                      return (
                        <button
                          key={`marker-${point.key}`}
                          type="button"
                          data-testid={`route-marker-${point.shortLabel}`}
                          aria-label={`${point.label}圆心（${
                            bound ? '已绑真实坐标' : '待绑定真实坐标'
                          }），拖动可微调`}
                          aria-pressed={active}
                          className={`absolute grid h-10 w-10 place-items-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus ${
                            canEdit ? 'cursor-grab active:cursor-grabbing' : 'cursor-default'
                          }`}
                          style={{
                            left: `${point.x * 100}%`,
                            top: `${point.y * 100}%`,
                            transform: `translate(-50%, -50%) scale(${1 / view.zoom})`,
                          }}
                          title={`${point.label} · ${bound ? '已绑真实坐标' : '待绑定真实坐标'}`}
                          onPointerDown={(pointerEvent) => startPointDrag(pointerEvent, point)}
                          onPointerMove={(pointerEvent) => movePoint(pointerEvent, point)}
                          onPointerUp={(pointerEvent) => endPointDrag(pointerEvent, point)}
                          onPointerCancel={(pointerEvent) => endPointDrag(pointerEvent, point)}
                          onClick={(clickEvent) => {
                            clickEvent.stopPropagation();
                            setSelectedKey(point.key);
                          }}
                        >
                          <MarkerGlyph
                            kind={point.kind}
                            bound={bound}
                            finished={finishedMode}
                            selected={active}
                          />
                          <span
                            className="pointer-events-none absolute top-full mt-0.5 whitespace-nowrap rounded bg-black/70 px-1 font-mono text-[10px] font-bold leading-4 text-white"
                            style={{ transform: `scale(${1 / 1})` }}
                          >
                            {point.shortLabel}
                            {bound ? '' : ' 待绑'}
                          </span>
                        </button>
                      );
                    })
                  : null}

                {legs.map(({ from, to }, index) => {
                  const anchor = legLabelAnchor(
                    {
                      x: from.x,
                      y: from.y,
                      label_dx_mm: from.label_dx_mm,
                      label_dy_mm: from.label_dy_mm,
                    },
                    {
                      x: to.x,
                      y: to.y,
                      label_dx_mm: to.label_dx_mm,
                      label_dy_mm: to.label_dy_mm,
                    },
                    printed,
                  );
                  return (
                    <button
                      key={`label-${from.key}-${to.key}-${index}`}
                      type="button"
                      data-testid={`route-leg-label-${index}`}
                      aria-label={`${from.label}到${to.label}的分段距离，拖动可避让`}
                      className={`absolute whitespace-nowrap font-bold ${
                        previewActive ? 'cursor-default' : 'cursor-move'
                      }`}
                      style={{
                        left: `${anchor.x * 100}%`,
                        top: `${anchor.y * 100}%`,
                        transform: `translate(-50%, -50%) scale(${1 / view.zoom})`,
                        fontSize: `${previewLabel.fontPx > 0 ? previewLabel.fontPx : 11}px`,
                        lineHeight: 1.05,
                        color: previewLabel.color,
                        backgroundColor: previewLabel.backgroundColor,
                        border: `${previewLabel.borderPx}px solid ${previewLabel.borderColor}`,
                        borderRadius: `${previewLabel.radiusPx}px`,
                        padding: `${previewLabel.padPx}px`,
                        WebkitTextStroke:
                          previewLabel.strokePx > 0
                            ? `${previewLabel.strokePx}px ${previewLabel.strokeColor}`
                            : undefined,
                        paintOrder: 'stroke fill',
                      }}
                      onPointerDown={(pointerEvent) => startLabelDrag(pointerEvent, from)}
                      onPointerMove={(pointerEvent) => moveLabel(pointerEvent, from)}
                      onPointerUp={(pointerEvent) => endLabelDrag(pointerEvent, from)}
                      onPointerCancel={(pointerEvent) => endLabelDrag(pointerEvent, from)}
                      onClick={(clickEvent) => clickEvent.stopPropagation()}
                    >
                      {formatPaperCm(paperCmBetween(from, to, printed))}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="grid h-full min-h-64 place-items-center p-6 text-sm text-tactical-muted">
                <span className="flex items-center gap-2">
                  <ImageIcon size={18} aria-hidden="true" />
                  {imageError ? '底图加载失败' : '正在加载图片底图…'}
                </span>
              </div>
            )}

            {!previewActive ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute bottom-2 left-2 grid gap-1 rounded-lg border border-tactical-border bg-black/65 px-2.5 py-2 text-[11px] leading-4 text-tactical-ink backdrop-blur"
              >
                <span className="flex items-center gap-2">
                  <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-[#a626aa]" />
                  实线紫圈 = 已绑真实坐标
                </span>
                <span className="flex items-center gap-2">
                  <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-dashed border-[#f59e0b]" />
                  虚线橙圈 = 待绑定（可拖圆心微调）
                </span>
              </div>
            ) : null}
          </div>
        </div>

        <aside
          id="image-points-drawer"
          aria-labelledby="image-points-title"
          className="flex min-h-0 w-full shrink-0 flex-col border-t border-tactical-border bg-tactical-glass backdrop-blur-xl lg:h-full lg:w-[min(420px,44vw)] lg:border-l lg:border-t-0"
        >
          <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4">
            <section aria-labelledby="image-points-title" className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="image-points-title" className="text-sm font-bold text-tactical-ink">
                  ① 路线点位 & 坐标绑定
                </h3>
                <Badge tone={views.length > 0 && boundCount === views.length ? 'success' : 'warning'}>
                  {views.length === 0 ? '尚无点位' : `${boundCount} / ${views.length} 已绑`}
                </Badge>
              </div>
              <p className="text-xs leading-5 text-tactical-muted">
                与左侧画布实时同步。先画后绑：点击画布添加点位，再点选下方手机采集点落点，或在此表解绑 / 改绑真实坐标；修改后统一点上方「保存草稿」。
              </p>
              {selectedView ? (
                <p className="rounded-lg border border-tactical-border-strong bg-[var(--tactical-accent-soft,rgba(217,70,239,0.14))] px-3 py-2 text-xs leading-5 text-tactical-ink">
                  已选中{selectedView.label}
                  {selectedView.code ? `（符号 ${selectedView.code}）` : ''}：可拖动左侧圆心微调，或在下方管理真实坐标绑定。
                </p>
              ) : null}
              {views.length === 0 ? (
                <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                  画布还没有路线点位。先在左侧选择「起点 / 打卡点 / 终点」，再点击底图对应位置落点并自动连线。
                </p>
              ) : (
                <ol className="grid gap-2">
                  {views.map((view) => {
                    const active = view.key === selectedKey;
                    const bound = view.surveyPointId !== null;
                    const survey = view.surveyPointId !== null ? surveyById.get(view.surveyPointId) : undefined;
                    const coord = bindingCoord(view);
                    return (
                      <li
                        key={view.key}
                        data-testid={`route-point-row-${view.shortLabel}`}
                        className={`grid gap-2 rounded-xl border p-2.5 ${
                          active
                            ? 'border-tactical-border-strong bg-[var(--tactical-accent-soft,rgba(217,70,239,0.14))]'
                            : 'border-tactical-border bg-tactical-surface'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <button
                            type="button"
                            aria-pressed={active}
                            className="flex min-w-0 flex-1 items-start gap-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                            onClick={() => setSelectedKey(view.key)}
                          >
                            <span className="grid h-8 w-8 flex-none place-items-center rounded-full border-2 border-tactical-accent font-mono text-xs font-bold text-tactical-ink">
                              {view.shortLabel}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 items-center gap-1.5 text-sm font-bold text-tactical-ink">
                                <span className="truncate">{view.label}</span>
                                <Badge
                                  tone={bound ? 'success' : 'warning'}
                                  className="shrink-0 whitespace-nowrap"
                                >
                                  {bound ? '已绑坐标' : '待绑定'}
                                </Badge>
                              </span>
                              <span className="block text-xs tabular-nums text-tactical-muted">
                                圆心 {(view.x * 100).toFixed(1)}% / {(view.y * 100).toFixed(1)}%
                              </span>
                            </span>
                          </button>
                          <span
                            data-testid="image-point-code"
                            aria-hidden={view.code ? undefined : true}
                            className="flex w-12 shrink-0 justify-end pt-1"
                          >
                            {view.code ? (
                              <Badge tone="neutral" className="max-w-full truncate font-mono">
                                {view.code}
                              </Badge>
                            ) : null}
                          </span>
                          <button
                            type="button"
                            aria-label={`删除${view.label}`}
                            disabled={!canEdit || busy !== ''}
                            className="grid h-8 w-8 flex-none place-items-center rounded-lg border border-tactical-border text-tactical-muted hover:border-tactical-danger hover:text-tactical-danger disabled:opacity-50"
                            onClick={() => handleDeletePoint(view.key)}
                          >
                            <Trash2 size={15} aria-hidden="true" />
                          </button>
                        </div>

                        <label className="grid gap-1 text-xs text-tactical-muted">
                          <span>真实 GPS 坐标绑定</span>
                          <select
                            aria-label={`${view.label}真实坐标绑定`}
                            value={view.surveyPointId === null ? '' : String(view.surveyPointId)}
                            disabled={!canEdit || busy !== ''}
                            className="min-h-9 w-full rounded-lg border border-tactical-border bg-tactical-surface-2 px-2 text-sm text-tactical-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus disabled:opacity-50"
                            onChange={(changeEvent) =>
                              handleBindingChange(view.key, changeEvent.target.value)
                            }
                          >
                            <option value="">未绑定（待绑定真实坐标）</option>
                            {view.surveyPointId !== null && !survey ? (
                              <option value={String(view.surveyPointId)}>
                                采集点 #{view.surveyPointId}（不在当前采集集合）
                              </option>
                            ) : null}
                            {surveyPool.map((candidate) => {
                              const usedElsewhere = surveyBoundElsewhere(
                                points,
                                candidate.id,
                                view.key,
                              );
                              return (
                                <option
                                  key={candidate.id}
                                  value={String(candidate.id)}
                                  disabled={usedElsewhere}
                                >
                                  {surveyLabel(candidate)}
                                  {candidate.note ? ` · ${candidate.note}` : ''}（
                                  {surveyCoord(candidate)}）
                                  {usedElsewhere ? ' · 已绑定其他点位' : ''}
                                </option>
                              );
                            })}
                          </select>
                        </label>

                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs leading-5">
                          {bound ? (
                            <>
                              <span className="text-tactical-ink">
                                {survey ? `${surveyLabel(survey)} · ` : ''}
                                真实坐标：
                                <span className="font-mono tabular-nums">{coord ?? '已绑定'}</span>
                              </span>
                              <button
                                type="button"
                                disabled={!canEdit || busy !== ''}
                                className="inline-flex items-center gap-1 rounded-md border border-tactical-border px-2 py-1 font-bold text-tactical-muted hover:border-tactical-amber hover:text-tactical-amber disabled:opacity-50"
                                onClick={() => handleBindingChange(view.key, '')}
                              >
                                <Unlink size={13} aria-hidden="true" />
                                解绑
                              </button>
                            </>
                          ) : (
                            <span className="text-tactical-amber">
                              待绑定：从下方采集点池选择并落点，或在此下拉改绑真实坐标。
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>

            <section
              aria-labelledby="survey-pool-title"
              className="grid gap-2 border-t border-tactical-border pt-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="survey-pool-title" className="text-sm font-bold text-tactical-ink">
                  ② 手机采集点池
                </h3>
                <button
                  type="button"
                  aria-label="刷新采集点池"
                  disabled={surveyLoading || busy !== ''}
                  className="inline-flex items-center gap-1 rounded-lg border border-tactical-border bg-tactical-surface-2 px-2 py-1 text-xs font-bold text-tactical-muted hover:text-tactical-ink disabled:opacity-50"
                  onClick={() => setSurveyReloadToken((current) => current + 1)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  {surveyLoading ? '读取中…' : '刷新'}
                </button>
              </div>
              <p className="text-xs leading-5 text-tactical-muted">
                点选下方未使用的采集点，再点击左侧底图对应位置，一步完成画点连线与真实坐标绑定；已绑定的采集点会显示对应路线点位。
              </p>

              {surveyCollections && surveyCollections.length > 0 ? (
                <label className="grid gap-1 text-xs text-tactical-muted">
                  <span>采集集合</span>
                  <select
                    aria-label="选择手机采集集合"
                    value={surveyCollectionId === null ? '' : String(surveyCollectionId)}
                    disabled={busy !== ''}
                    className="min-h-9 w-full rounded-lg border border-tactical-border bg-tactical-surface-2 px-2 text-sm text-tactical-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus disabled:opacity-50"
                    onChange={(changeEvent) =>
                      setSurveyCollectionId(
                        changeEvent.target.value === '' ? null : Number(changeEvent.target.value),
                      )
                    }
                  >
                    {surveyCollections.map((collection) => (
                      <option key={collection.id} value={String(collection.id)}>
                        {collectionLabel(collection)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              {surveyError ? (
                <p role="alert" className="text-xs font-bold text-tactical-danger">
                  {surveyError}
                </p>
              ) : null}

              {surveyCollections === null ? (
                <p className="text-sm leading-6 text-tactical-muted">正在读取手机采集集合…</p>
              ) : surveyCollections.length === 0 ? (
                <p className="rounded-xl border border-dashed border-tactical-border p-3 text-sm leading-6 text-tactical-muted">
                  尚无手机采集点集合。请回到赛事详情打开「草稿采点入口」，用 App
                  扫码采点并确认上传后再刷新。
                </p>
              ) : surveyLoading ? (
                <p className="text-sm leading-6 text-tactical-muted">正在读取采集点…</p>
              ) : surveyPool.length === 0 ? (
                <p className="rounded-xl border border-dashed border-tactical-border p-3 text-sm leading-6 text-tactical-muted">
                  当前采集集合没有点位。
                </p>
              ) : (
                <ul className="grid gap-2">
                  {surveyPool.map((survey) => {
                    const boundView = views.find((view) => view.surveyPointId === survey.id);
                    const pending = pendingSurveyId === survey.id;
                    return (
                      <li
                        key={survey.id}
                        data-testid={`survey-point-${survey.id}`}
                        className={`flex items-start justify-between gap-2 rounded-xl border p-2.5 ${
                          pending
                            ? 'border-tactical-amber bg-tactical-surface-2'
                            : 'border-tactical-border bg-tactical-surface'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="flex flex-wrap items-center gap-1.5 text-sm font-bold text-tactical-ink">
                            {surveyLabel(survey)}
                            {survey.note ? (
                              <span className="font-normal text-tactical-muted">· {survey.note}</span>
                            ) : null}
                            {boundView ? (
                              <Badge tone="success">→ {boundView.label}</Badge>
                            ) : pending ? (
                              <Badge tone="warning">等待落点</Badge>
                            ) : (
                              <Badge tone="neutral">未使用</Badge>
                            )}
                          </p>
                          <p className="font-mono text-xs tabular-nums text-tactical-muted">
                            {surveyCoord(survey)}
                          </p>
                        </div>
                        {boundView ? null : (
                          <Button
                            variant={pending ? 'secondary' : 'primary'}
                            className="min-h-9 flex-none px-2.5 text-xs"
                            disabled={!canEdit || busy !== ''}
                            onClick={() => {
                              setPendingSurveyId(pending ? null : survey.id);
                              setError('');
                              setNotice(
                                pending
                                  ? ''
                                  : `已选择采集点「${surveyLabel(survey)}」，请在左侧底图对应位置点击完成落点并绑定。`,
                              );
                            }}
                          >
                            {pending ? '取消落点' : '落点并绑定'}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <details className="rounded-xl border border-tactical-border bg-tactical-surface p-3">
              <summary className="cursor-pointer text-sm font-bold text-tactical-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus">
                分段距离样式（展开编辑）
              </summary>
              <div className="mt-3 grid gap-3">
                <DistanceStyleForm
                  style={style}
                  disabled={!canEdit || busy !== ''}
                  onSaveTextStyle={saveTextStyle}
                  onSaveLegTable={saveLegTable}
                />
                <p className="text-xs leading-5 text-tactical-muted">
                  分段距离字默认排在连线旁，拖动后可避让点位与图面要素；画布按已保存样式预览字号、文字/描边颜色、描边宽度与衬底。最终以服务端排版成品图为准。
                </p>
              </div>
            </details>

            <p className="text-xs leading-5 text-tactical-muted">
              提示：滚轮缩放或点「适应窗口」恢复整图可见，放大后开启「平移模式」可拖动画布；画布上的圆心与分段距离标签拖动后需点「保存草稿」统一持久化并递增路线版本。
            </p>
          </div>
        </aside>
      </div>

      <footer
        aria-label="图片制图遥测"
        className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-t border-tactical-border bg-tactical-surface px-4 py-2 text-xs backdrop-blur-xl"
      >
        <span className="text-tactical-muted">
          已绑真实坐标{' '}
          <strong className="font-mono text-base font-bold tabular-nums text-tactical-ink">
            {boundCount}
          </strong>{' '}
          / <span className="font-mono tabular-nums text-tactical-ink">{views.length}</span>
        </span>
        <StatusPulse
          tone={statusTone}
          pulse={false}
          label={
            views.length === 0
              ? '尚未布点'
              : unboundLabels.length === 0
                ? '全部点位已绑定真实坐标'
                : `还有 ${unboundLabels.length} 个点位待绑定`
          }
        />
        <span className="font-mono tabular-nums text-tactical-muted">路线版本 {revision}</span>
        <span className="font-mono tabular-nums text-tactical-muted">
          缩放 {view.zoom.toFixed(2)}×
        </span>
        {previewActive ? (
          <span className="font-bold text-tactical-accent">出图实效预览中</span>
        ) : null}
      </footer>
    </section>
  );
}
