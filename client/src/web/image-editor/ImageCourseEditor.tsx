import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Hand,
  ImageIcon,
  Maximize2,
  Minus,
  Move,
  Plus,
  Upload,
} from 'lucide-react';
import { Badge, Button, Card } from '../../shared/ui';
import { StatusPulse } from '../ui';
import {
  fetchEventBaseImage,
  updateEventDistanceStyle,
  updateEventImageMarkers,
  uploadEventBaseImage,
  type AdminEventDetail,
  type DistanceStyle,
} from '../pages/adminApi';
import { useAdminFailure } from '../pages/useAdminFailure';
import { formatTimestamp } from '../pages/view';
import { DistanceStyleForm } from './DistanceStyleForm';
import { SurveyLoadPanel } from './SurveyLoadPanel';
import {
  changedMarkerPayload,
  clampViewport,
  DEFAULT_DISTANCE_STYLE,
  formatPaperCm,
  imageCourseStatus,
  imageLegs,
  imagePointsFromCheckpoints,
  legLabelAnchor,
  markerAt,
  missingMarkerLabels,
  normalizePoint,
  offsetFromDrag,
  paperCmBetween,
  previewLabelStyle,
  printedSizeMm,
  zoomAround,
  type ImageMarker,
  type ImagePoint,
  type StageSize,
  type Viewport,
} from './imageModel';

const RENDER_MODE_LABELS: Record<'BASE_MAP' | 'FINISHED_MAP', string> = {
  BASE_MAP: '旧底图（系统绘制点圈）',
  FINISHED_MAP: '成品图（保留原图）',
};

const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png'];

function isAcceptedImage(file: File): boolean {
  const type = file.type.toLowerCase();
  if (ACCEPTED_IMAGE_TYPES.includes(type)) return true;
  // Some Windows pickers report an empty MIME type; fall back to the extension.
  return /\.(jpe?g|png)$/i.test(file.name);
}

interface ImageCourseEditorProps {
  event: AdminEventDetail;
  onChanged: () => Promise<void> | void;
}

/**
 * IMAGE-mode course editor: mark every checkpoint centre on the uploaded
 * picture, load an offline survey collection, style the leg-distance labels
 * and drag them aside.  Every accepted edit is persisted immediately, so the
 * backend bumps `course_revision` and stale artifacts can never be published.
 */
export function ImageCourseEditor({ event, onChanged }: ImageCourseEditorProps) {
  const reportFailure = useAdminFailure();
  const imageMeta = event.image_meta ?? null;
  const renderMode = imageMeta?.render_mode ?? 'BASE_MAP';
  const printed = printedSizeMm(imageMeta?.width_px ?? 0, imageMeta?.height_px ?? 0);

  const [points, setPoints] = useState<ImagePoint[]>(() =>
    imagePointsFromCheckpoints(event.checkpoints ?? []),
  );
  const [revision, setRevision] = useState(event.course_revision);
  const [style, setStyle] = useState<DistanceStyle>(event.distance_style ?? DEFAULT_DISTANCE_STYLE);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState('');
  const [stageWidth, setStageWidth] = useState(0);
  const [view, setView] = useState<Viewport>({ zoom: 1, panX: 0, panY: 0 });
  const [panMode, setPanMode] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(true);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  // Pointermove updates state; keep the newest points for the pointerup save.
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
    moved: boolean;
  } | null>(null);
  const markerDragRef = useRef<{ id: number; pointerId: number; moved: boolean } | null>(null);
  const labelDragRef = useRef<{
    id: number;
    pointerId: number;
    startX: number;
    startY: number;
    startMarker: ImageMarker;
    moved: boolean;
  } | null>(null);

  const stageSize = (): StageSize => ({
    width: stageRef.current?.offsetWidth ?? 0,
    height: stageRef.current?.offsetHeight ?? 0,
  });

  useEffect(() => {
    setPoints(imagePointsFromCheckpoints(event.checkpoints ?? []));
    setRevision(event.course_revision);
    setStyle(event.distance_style ?? DEFAULT_DISTANCE_STYLE);
  }, [event.checkpoints, event.course_revision, event.distance_style]);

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
    const element = stageRef.current;
    if (!imageUrl || !element) {
      setStageWidth(0);
      return undefined;
    }
    const updateWidth = () => setStageWidth(element.offsetWidth);
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, [imageUrl]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return undefined;
    const onWheel = (nativeEvent: WheelEvent) => {
      nativeEvent.preventDefault();
      const rect = element.getBoundingClientRect();
      const stage = {
        width: stageRef.current?.offsetWidth ?? 0,
        height: stageRef.current?.offsetHeight ?? 0,
      };
      setView((current) =>
        zoomAround(
          current,
          nativeEvent.deltaY < 0 ? 1.15 : 1 / 1.15,
          nativeEvent.clientX - rect.left,
          nativeEvent.clientY - rect.top,
          stage,
        ),
      );
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  const selectedPoint = points.find((point) => point.id === selectedId) ?? null;
  const missing = missingMarkerLabels(points);
  const markedCount = points.length - missing.length;
  const status = imageCourseStatus(points);
  const legs = imageLegs(points);
  const previewLabel = previewLabelStyle(style, printed, stageWidth);
  const canEdit = event.status === 'DRAFT';

  const replacePoints = (next: ImagePoint[]) => setPoints(next);

  const persistMarker = useCallback(
    async (nextPoints: ImagePoint[], changedId: number, message: string): Promise<boolean> => {
      // Submit only the point edited in this gesture; the backend writes every
      // item, so the rest of the page state (possibly stale) must not be sent.
      const payload = changedMarkerPayload(nextPoints, changedId);
      if (payload.length === 0) return false;
      setBusy('markers');
      setError('');
      try {
        const response = await updateEventImageMarkers(event.id, payload);
        setPoints(imagePointsFromCheckpoints(response.checkpoints ?? []));
        setRevision(response.course_revision);
        setNotice(`${message}，路线版本 ${response.course_revision}。`);
        await onChanged();
        return true;
      } catch (err) {
        setError(reportFailure(err));
        await Promise.resolve(onChanged()).catch(() => undefined);
        return false;
      } finally {
        setBusy('');
      }
    },
    [event.id, onChanged, reportFailure],
  );

  const updateMarker = (id: number, marker: ImageMarker, message: string) => {
    const next = pointsRef.current.map((point) =>
      point.id === id ? { ...point, marker } : point,
    );
    replacePoints(next);
    void persistMarker(next, id, message);
  };

  const handleStageClick = (mouseEvent: React.MouseEvent<HTMLDivElement>) => {
    if (busy !== '' || panMode) return;
    if (panRef.current?.moved) {
      panRef.current = null;
      return;
    }
    if (!selectedPoint) {
      setNotice('先在右侧点位列表选择一个实地采集点，再点击图片上对应的圆心位置。');
      return;
    }
    const rect = mouseEvent.currentTarget.getBoundingClientRect();
    const { x, y } = normalizePoint(mouseEvent.clientX, mouseEvent.clientY, rect);
    updateMarker(selectedPoint.id, markerAt(x, y, selectedPoint.marker), `已更新${selectedPoint.label}的圆心`);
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
      moved: false,
    };
  };

  const movePan = (pointerEvent: React.PointerEvent<HTMLDivElement>) => {
    const drag = panRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    const dx = pointerEvent.clientX - drag.startX;
    const dy = pointerEvent.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    setView(
      clampViewport({ zoom: view.zoom, panX: drag.panX + dx, panY: drag.panY + dy }, stageSize()),
    );
  };

  const endPan = (pointerEvent: React.PointerEvent<HTMLDivElement>) => {
    const drag = panRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
    // Keep the flag until the click that follows this pointerup is swallowed.
    if (!drag.moved) panRef.current = null;
  };

  const zoomBy = (factor: number) => {
    const stage = stageSize();
    setView((current) =>
      zoomAround(current, factor, stage.width / 2, stage.height / 2, stage),
    );
  };

  const resetView = () => setView({ zoom: 1, panX: 0, panY: 0 });

  const startMarkerDrag = (pointerEvent: React.PointerEvent<HTMLButtonElement>, point: ImagePoint) => {
    if (busy !== '' || panMode || !point.marker) return;
    pointerEvent.stopPropagation();
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    setSelectedId(point.id);
    markerDragRef.current = { id: point.id, pointerId: pointerEvent.pointerId, moved: false };
  };

  const moveMarker = (pointerEvent: React.PointerEvent<HTMLButtonElement>, point: ImagePoint) => {
    const drag = markerDragRef.current;
    if (!drag || drag.id !== point.id || drag.pointerId !== pointerEvent.pointerId) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const { x, y } = normalizePoint(pointerEvent.clientX, pointerEvent.clientY, rect);
    drag.moved = true;
    setPoints((current) =>
      current.map((item) =>
        item.id === point.id ? { ...item, marker: markerAt(x, y, item.marker) } : item,
      ),
    );
  };

  const endMarkerDrag = (pointerEvent: React.PointerEvent<HTMLButtonElement>, point: ImagePoint) => {
    const drag = markerDragRef.current;
    if (!drag || drag.id !== point.id || drag.pointerId !== pointerEvent.pointerId) return;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
    markerDragRef.current = null;
    if (!drag.moved) return;
    void persistMarker(pointsRef.current, point.id, `已移动${point.label}的圆心`);
  };

  const startLabelDrag = (
    pointerEvent: React.PointerEvent<HTMLButtonElement>,
    legFrom: ImagePoint,
  ) => {
    if (busy !== '' || panMode || !legFrom.marker) return;
    pointerEvent.stopPropagation();
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    labelDragRef.current = {
      id: legFrom.id,
      pointerId: pointerEvent.pointerId,
      startX: pointerEvent.clientX,
      startY: pointerEvent.clientY,
      startMarker: legFrom.marker,
      moved: false,
    };
  };

  const moveLabel = (pointerEvent: React.PointerEvent<HTMLButtonElement>, legFrom: ImagePoint) => {
    const drag = labelDragRef.current;
    if (!drag || drag.id !== legFrom.id || drag.pointerId !== pointerEvent.pointerId) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const offset = offsetFromDrag(
      drag.startMarker,
      { x: pointerEvent.clientX - drag.startX, y: pointerEvent.clientY - drag.startY },
      rect,
      printed,
    );
    drag.moved = true;
    setPoints((current) =>
      current.map((item) =>
        item.id === legFrom.id && item.marker
          ? { ...item, marker: { ...item.marker, ...offset } }
          : item,
      ),
    );
  };

  const endLabelDrag = (pointerEvent: React.PointerEvent<HTMLButtonElement>, legFrom: ImagePoint) => {
    const drag = labelDragRef.current;
    if (!drag || drag.id !== legFrom.id || drag.pointerId !== pointerEvent.pointerId) return;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
    labelDragRef.current = null;
    if (!drag.moved) return;
    void persistMarker(pointsRef.current, legFrom.id, '已保存分段距离标签位置');
  };

  const replacePicture = async (file: File) => {
    if (!isAcceptedImage(file)) {
      setError('仅支持 JPG 或 PNG 图片；PDF 请先转成图片再上传。');
      return;
    }
    setBusy('image');
    setError('');
    setNotice('');
    try {
      await uploadEventBaseImage(event.id, file, renderMode);
      await onChanged();
      setNotice('底图已更换；请逐一复核全部圆心与分段距离标签。');
    } catch (err) {
      setError(reportFailure(err));
    } finally {
      setBusy('');
    }
  };

  const saveTextStyle = async (nextText: Omit<DistanceStyle, 'show_leg_table'>): Promise<boolean> => {
    setBusy('style');
    setError('');
    setNotice('');
    try {
      // Merge the already-saved leg-table value so the sibling draft can never
      // clobber this one's untouched field.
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
      // Merge the already-saved text-style fields so this single-field edit
      // can never roll back an uncommitted text-style draft.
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
        <h2 className="text-xl font-bold text-tactical-ink">图片路线编辑器</h2>
        <p className="text-sm leading-6 text-tactical-muted">
          该赛事尚未上传图片底图。请先在赛事详情上传 JPG 或 PNG 底图并选择出图方式，再回到这里标注圆心。
        </p>
      </Card>
    );
  }

  const imageAspect = imageMeta.height_px / imageMeta.width_px;

  return (
    <section
      aria-labelledby="image-editor-title"
      className="flex h-full min-h-0 w-full flex-col bg-tactical-bg text-tactical-ink"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-tactical-border bg-[var(--tactical-glass-strong,rgba(17,19,24,0.88))] px-4 py-2.5 backdrop-blur-xl">
        <div className="min-w-0 flex-1">
          <h2 id="image-editor-title" className="text-base font-bold text-tactical-ink">
            图片路线编辑器
          </h2>
          <p className="mt-0.5 text-xs leading-5 text-tactical-muted sm:text-sm">
            选择实地采集点，点击图片上对应圆心；拖动标记微调，拖动分段距离字避让。所有改动立即保存。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge>地图模式 图片制图</Badge>
          <Badge tone="neutral">{RENDER_MODE_LABELS[renderMode]}</Badge>
          <Badge tone="success">路线版本 {revision}</Badge>
        </div>
        <button
          type="button"
          aria-expanded={drawerOpen}
          aria-controls="image-points-drawer"
          title={drawerOpen ? '收起点位与参数抽屉' : '展开点位与参数抽屉'}
          className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-tactical-border bg-tactical-surface-2 px-3 text-xs font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
          onClick={() => setDrawerOpen((open) => !open)}
        >
          {drawerOpen ? (
            <ChevronRight size={16} aria-hidden="true" />
          ) : (
            <ChevronLeft size={16} aria-hidden="true" />
          )}
          {drawerOpen ? '收起点位抽屉' : '展开点位抽屉'}
        </button>
      </header>

      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-tactical-border bg-tactical-glass px-4 py-2 backdrop-blur-xl">
        <div
          role="group"
          aria-label="缩放与平移"
          className="flex flex-wrap gap-2"
        >
          <Button
            variant="secondary"
            className="px-3"
            disabled={view.zoom >= 8}
            onClick={() => zoomBy(1.25)}
          >
            <Plus size={16} aria-hidden="true" />
            放大
          </Button>
          <Button
            variant="secondary"
            className="px-3"
            disabled={view.zoom <= 1}
            onClick={() => zoomBy(1 / 1.25)}
          >
            <Minus size={16} aria-hidden="true" />
            缩小
          </Button>
          <Button variant="secondary" className="px-3" onClick={resetView}>
            <Maximize2 size={16} aria-hidden="true" />
            适应窗口
          </Button>
          <Button
            variant={panMode ? 'primary' : 'secondary'}
            className="px-3"
            aria-pressed={panMode}
            onClick={() => setPanMode((current) => !current)}
          >
            <Hand size={16} aria-hidden="true" />
            平移模式
          </Button>
        </div>
        <label
          className={`inline-flex min-h-12 cursor-pointer items-center gap-2 rounded-lg border-2 border-tactical-border bg-tactical-surface-2 px-4 font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong focus-within:outline focus-within:outline-[3px] focus-within:outline-offset-[3px] focus-within:outline-tactical-focus ${
            busy !== '' || !canEdit ? 'pointer-events-none opacity-50' : ''
          }`}
        >
          <Upload size={18} aria-hidden="true" />
          {busy === 'image' ? '正在上传…' : '更换底图'}
          <input
            type="file"
            accept="image/jpeg,image/png"
            className="sr-only"
            disabled={busy !== '' || !canEdit}
            onChange={(inputEvent) => {
              const file = inputEvent.target.files?.[0];
              inputEvent.target.value = '';
              if (file) void replacePicture(file);
            }}
          />
        </label>
        <p className="min-w-0 flex-1 text-xs leading-5 text-tactical-muted">
          滚轮缩放，开启「平移模式」后拖动画布；缩放{' '}
          <span className="font-mono tabular-nums">{view.zoom.toFixed(2)}×</span>。
        </p>
        <span className="text-xs text-tactical-muted tabular-nums">
          底图 {imageMeta.width_px}×{imageMeta.height_px} px ·{' '}
          {imageMeta.mime_type === 'image/png' ? 'PNG' : 'JPG'}
        </span>
        <span className="text-xs text-tactical-muted">
          上传于 {formatTimestamp(imageMeta.uploaded_at)}
        </span>
      </div>

      <div className="grid shrink-0 gap-1.5 border-b border-tactical-border bg-tactical-surface px-4 py-2 text-xs leading-5 sm:px-6">
        {!canEdit ? (
          <p className="rounded-lg bg-tactical-surface-2 px-3 py-2 text-sm leading-6 text-tactical-ink">
            赛事已发布或已结束，图片路线与圆心已锁定。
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
        {status === 'EMPTY' ? (
          <p className="rounded-lg bg-tactical-surface-2 px-3 py-2 text-sm leading-6 text-tactical-muted">
            尚未载入点位。请先在右侧「载入手机采集集合」刷新、选择并确认载入，或在赛事详情设置路线；载入并配齐全部圆心后才能生成整套产物。
          </p>
        ) : status === 'MISSING' ? (
          <div
            role="status"
            className="rounded-lg border border-tactical-amber bg-tactical-surface-2 p-3"
          >
            <p className="text-sm font-bold text-tactical-amber">
              还有 {missing.length} 个点位未标圆心：{missing.join('、')}
            </p>
            <p className="mt-1 text-sm leading-6 text-tactical-ink">
              配齐全部圆心前无法生成整套产物；服务端也会拦截。请在右侧选中点位后点击图片上的实际圆心。
            </p>
          </div>
        ) : (
          <p className="rounded-lg bg-tactical-surface-2 px-3 py-2 text-sm leading-6 text-tactical-muted">
            全部点位已标圆心，可到「产物与发布」点「生成整套产物」。
          </p>
        )}
      </div>

      <div className="relative flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 p-3">
          <div
            ref={viewportRef}
            data-testid="image-editor-viewport"
            className="relative h-full w-full overflow-hidden rounded-xl border border-tactical-border bg-[#0b0d10]"
            style={{ touchAction: 'none', cursor: panMode ? 'grab' : selectedPoint ? 'crosshair' : 'default' }}
          >
            {imageUrl ? (
              <div
                ref={stageRef}
                className="relative w-full origin-top-left select-none"
                style={{
                  transform: `translate(${view.panX}px, ${view.panY}px) scale(${view.zoom})`,
                  transformOrigin: '0 0',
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
                  className="block w-full select-none"
                  draggable={false}
                />

                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  viewBox={`0 0 1000 ${Math.round(1000 * imageAspect)}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {legs.map(({ from, to }) => {
                    if (!from.marker || !to.marker) return null;
                    return (
                      <line
                        key={`leg-${from.id}`}
                        x1={from.marker.x * 1000}
                        y1={from.marker.y * 1000 * imageAspect}
                        x2={to.marker.x * 1000}
                        y2={to.marker.y * 1000 * imageAspect}
                        stroke="#A626A4"
                        strokeWidth={2}
                        vectorEffect="non-scaling-stroke"
                      />
                    );
                  })}
                </svg>

                {points.map((point) =>
                  point.marker ? (
                    <button
                      key={`marker-${point.id}`}
                      type="button"
                      aria-label={`${point.label}的圆心，拖动可微调`}
                      aria-pressed={point.id === selectedId}
                      className={`absolute grid h-9 w-9 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border-2 text-xs font-bold shadow ${
                        point.id === selectedId
                          ? 'border-[#AD5B00] bg-[#FFF7E8] text-[#AD5B00]'
                          : 'border-[#A626A4] bg-white/90 text-[#70216F]'
                      }`}
                      style={{
                        left: `${point.marker.x * 100}%`,
                        top: `${point.marker.y * 100}%`,
                        transform: `translate(-50%, -50%) scale(${1 / view.zoom})`,
                      }}
                      onPointerDown={(pointerEvent) => startMarkerDrag(pointerEvent, point)}
                      onPointerMove={(pointerEvent) => moveMarker(pointerEvent, point)}
                      onPointerUp={(pointerEvent) => endMarkerDrag(pointerEvent, point)}
                      onPointerCancel={(pointerEvent) => endMarkerDrag(pointerEvent, point)}
                      onClick={(clickEvent) => {
                        clickEvent.stopPropagation();
                        setSelectedId(point.id);
                      }}
                    >
                      {point.shortLabel}
                    </button>
                  ) : null,
                )}

                {legs.map(({ from, to }) => {
                  if (!from.marker || !to.marker) return null;
                  const anchor = legLabelAnchor(from.marker, to.marker, printed);
                  return (
                    <button
                      key={`label-${from.id}`}
                      type="button"
                      aria-label={`${from.label}到${to.label}的分段距离，拖动可避让`}
                      className="absolute cursor-move whitespace-nowrap font-bold"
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
                      {formatPaperCm(paperCmBetween(from.marker, to.marker, printed))}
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
          </div>
        </div>

        {drawerOpen ? (
          <aside
            id="image-points-drawer"
            aria-labelledby="image-points-title"
            className="flex h-full w-[min(400px,88vw)] shrink-0 flex-col border-l border-tactical-border bg-tactical-glass backdrop-blur-xl"
          >
            <div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 id="image-points-title" className="text-sm font-bold text-tactical-ink">
                  点位列表（按经过顺序）
                </h3>
                <Badge
                  tone={status === 'READY' ? 'success' : status === 'MISSING' ? 'warning' : 'neutral'}
                >
                  {status === 'EMPTY' ? '尚未载入点位' : `${markedCount} / ${points.length} 已标圆心`}
                </Badge>
              </div>

              {selectedPoint ? (
                <p className="rounded-lg border border-tactical-border-strong bg-[var(--tactical-accent-soft,rgba(217,70,239,0.14))] px-3 py-2 text-sm leading-6 text-tactical-ink">
                  已选中{selectedPoint.label}
                  {selectedPoint.code ? `（符号 ${selectedPoint.code}）` : ''}：点击图片上的圆心定位；拖动已有标记可微调。
                </p>
              ) : (
                <p className="rounded-lg border border-dashed border-tactical-border px-3 py-2 text-sm leading-6 text-tactical-muted">
                  先选择一个点位，再点击图片上的实际圆心。
                </p>
              )}

              {points.length === 0 ? (
                <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                  还没有正式点位。请先在下方载入手机采集集合，或在详情页按原流程设置路线。
                </p>
              ) : (
                <ol className="grid gap-2">
                  {points.map((point) => {
                    const active = point.id === selectedId;
                    return (
                      <li
                        key={point.id}
                        className={`rounded-xl border p-2 ${
                          active
                            ? 'border-tactical-border-strong bg-[var(--tactical-accent-soft,rgba(217,70,239,0.14))]'
                            : 'border-tactical-border bg-tactical-surface'
                        }`}
                      >
                        <button
                          type="button"
                          className="flex w-full items-center gap-3 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                          aria-pressed={active}
                          onClick={() => setSelectedId(point.id)}
                        >
                          <span className="grid h-8 w-8 flex-none place-items-center rounded-full border-2 border-tactical-accent font-mono text-xs font-bold text-tactical-ink">
                            {point.shortLabel}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-bold text-tactical-ink">
                              {point.label}
                              {point.code ? ` · ${point.code}` : ''}
                            </span>
                            <span className="block text-xs text-tactical-muted tabular-nums">
                              {point.marker
                                ? `圆心 ${(point.marker.x * 100).toFixed(1)}% / ${(point.marker.y * 100).toFixed(1)}%`
                                : '尚未标注圆心'}
                            </span>
                          </span>
                          <Badge tone={point.marker ? 'success' : 'warning'}>
                            {point.marker ? '已标' : '待标'}
                          </Badge>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              )}

              <SurveyLoadPanel event={event} disabled={!canEdit || busy !== ''} onLoaded={async (result) => {
                setPoints(imagePointsFromCheckpoints(result.checkpoints ?? []));
                setRevision(result.course_revision);
                setSelectedId(null);
                setNotice(
                  `已确认载入采集集合：${result.control_count} 个打卡点，路线版本 ${result.course_revision}；请复核保留的圆心。`,
                );
                await onChanged();
              }} />

              <DistanceStyleForm
                style={style}
                disabled={!canEdit || busy !== ''}
                onSaveTextStyle={saveTextStyle}
                onSaveLegTable={saveLegTable}
              />

              <p className="flex items-start gap-2 text-xs leading-5 text-tactical-muted">
                <Move size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
                分段距离字默认排在连线旁；拖动后可避让点位与图面要素。画布按已保存样式预览字号、文字/描边颜色、描边宽度与衬底；选手版底部分段表开关在右侧「分段距离样式」方框底部，仅影响生成产物，不显示在画布中。预览位置仅供定位参考，最终以服务端排版的成品图为准。
              </p>
              <p className="flex items-start gap-2 text-xs leading-5 text-tactical-muted">
                <Crosshair size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
                所有圆心与底表开关改动立即保存，文字样式需点击「保存距离样式」；每次保存都会递增路线版本，发布前需重新生成整套产物。
              </p>
            </div>
          </aside>
        ) : null}
      </div>

      <footer
        aria-label="图片制图遥测"
        className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-t border-tactical-border bg-tactical-surface px-4 py-2 text-xs backdrop-blur-xl"
      >
        <span className="text-tactical-muted">
          已标圆心{' '}
          <strong className="font-mono text-base font-bold tabular-nums text-tactical-ink">
            {markedCount}
          </strong>{' '}
          / <span className="font-mono tabular-nums text-tactical-ink">{points.length}</span>
        </span>
        <StatusPulse
          tone={status === 'READY' ? 'success' : status === 'MISSING' ? 'warning' : 'idle'}
          pulse={false}
          label={
            status === 'READY'
              ? '全部点位已标圆心'
              : status === 'MISSING'
                ? `还有 ${missing.length} 个点位未标圆心`
                : '尚未载入点位'
          }
        />
        <span className="font-mono tabular-nums text-tactical-muted">路线版本 {revision}</span>
        <span className="font-mono tabular-nums text-tactical-muted">
          缩放 {view.zoom.toFixed(2)}×
        </span>
      </footer>
    </section>
  );
}
