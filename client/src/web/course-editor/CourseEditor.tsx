import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Crosshair, Map as MapIcon, Plus, Satellite, Trash2 } from 'lucide-react';

import type { LngLat } from '../../shared/geo/haversine';
import { Badge, Button, Input } from '../../shared/ui';
import { StatusPulse } from '../ui';
import { CourseMap, CoursePointSymbol, type MapMode } from './CourseMap';
import { APPEND_MODE, reduceAfterRemove, reduceMapClick, type EditorMode } from './editorState';
import {
  CHECKPOINT_FRICTION_LEVEL_LABELS,
  checkpointFrictionLabel,
  formatFrictionRate,
  sortCheckpointFrictionItems,
  type CheckpointFrictionItem,
  type CheckpointFrictionState,
} from './checkpointFriction';
import { diagnoseCourse, type CourseDiagnosis, type CourseDifficultyKey } from './diagnosis';
import {
  canAddControl,
  courseMetrics,
  courseRoute,
  courseToInput,
  createCourseModel,
  formatDistanceM,
  MAX_CONTROLS,
  movePoint,
  parseCoordinate,
  pointLabel,
  type CourseInput,
  type CourseMetrics,
  type CourseModel,
  type CoursePoint,
} from './model';

interface CourseEditorProps {
  /** Existing course draft; read once on mount (remount with `key` to reload). */
  initialCourse?: CourseInput;
  /** GPS tolerance radius from the event settings, in metres (5–100). */
  gpsRadiusM?: number;
  defaultCenter?: LngLat;
  /** Production AMap proxy host (08a); development uses the security code. */
  amapServiceHost?: string;
  /** Current saved course revision, shown in the telemetry HUD. */
  courseRevision?: number;
  /** Read-only friction health check from the cloned source event, when present. */
  friction?: CheckpointFrictionState;
  onChange?: (course: CourseInput, metrics: CourseMetrics) => void;
  className?: string;
}

const DIFFICULTY_TONES: Record<CourseDifficultyKey, 'neutral' | 'success' | 'warning' | 'danger'> = {
  PENDING: 'neutral',
  ROOKIE: 'success',
  INTERMEDIATE: 'neutral',
  CHALLENGE: 'warning',
  ELITE: 'danger',
};

function DiagnosisCard({ diagnosis }: { diagnosis: CourseDiagnosis }) {
  return (
    <section
      data-testid="course-diagnosis-card"
      aria-labelledby="course-diagnosis-title"
      className="rounded-xl border border-tactical-border bg-tactical-surface-2/70 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4
          id="course-diagnosis-title"
          className="text-xs font-bold uppercase tracking-wider text-tactical-muted"
        >
          路线难度与风格诊断
        </h4>
        <span className="rounded-md border border-tactical-border px-1.5 py-0.5 text-[10px] font-bold text-tactical-muted">
          平面米制
        </span>
      </div>
      {diagnosis.ready ? (
        <div className="mt-2 grid gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="neutral">{diagnosis.styleLabel}</Badge>
            <Badge tone={DIFFICULTY_TONES[diagnosis.difficultyKey]}>
              难度 {diagnosis.difficultyLabel} · {diagnosis.difficultyScore}/100
            </Badge>
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-tactical-muted">总长</dt>
              <dd className="font-mono tabular-nums">
                {formatDistanceM(diagnosis.totalDistanceM)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-tactical-muted">平均段距</dt>
              <dd className="font-mono tabular-nums">
                {formatDistanceM(diagnosis.averageLegM)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-tactical-muted">最长段</dt>
              <dd className="font-mono tabular-nums">
                {formatDistanceM(diagnosis.longestLegM)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-tactical-muted">最短段</dt>
              <dd className="font-mono tabular-nums">
                {formatDistanceM(diagnosis.shortestLegM)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-tactical-muted">每点间距</dt>
              <dd className="font-mono tabular-nums">
                {formatDistanceM(diagnosis.metersPerControl)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-tactical-muted">点标密度</dt>
              <dd className="font-mono tabular-nums">
                {diagnosis.controlsPerKm.toFixed(1)} 个/km
              </dd>
            </div>
          </dl>
          <ul className="grid gap-1 text-xs leading-5 text-tactical-muted">
            {diagnosis.reasons.map((reason) => (
              <li key={reason}>· {reason}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="mt-2 grid gap-1.5">
          <div>
            <Badge tone="neutral">{diagnosis.styleLabel}</Badge>
          </div>
          <p className="text-xs leading-5 text-tactical-muted">{diagnosis.styleHint}</p>
        </div>
      )}
      <p className="mt-2 text-[11px] leading-4 text-tactical-muted">
        仅按 GCJ-02 坐标平面直线距离（Haversine，米）评估，不含等高线爬升与地面障碍。
      </p>
    </section>
  );
}

function FrictionItemRow({ item }: { item: CheckpointFrictionItem }) {
  const tone =
    item.level === 'HIGH' ? 'danger' : item.level === 'WARNING' ? 'warning' : 'neutral';
  const borderClass =
    item.level === 'HIGH'
      ? 'border-tactical-danger/60'
      : item.level === 'WARNING'
        ? 'border-tactical-amber/60'
        : 'border-tactical-border';
  return (
    <li
      data-testid={`friction-item-${item.seq}`}
      data-level={item.level}
      className={`rounded-lg border p-2 text-xs leading-5 ${borderClass}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-bold text-tactical-ink">{checkpointFrictionLabel(item)}</span>
        <Badge tone={tone}>{CHECKPOINT_FRICTION_LEVEL_LABELS[item.level]}</Badge>
      </div>
      <p className="mt-1 text-tactical-muted tabular-nums">
        GPS 未通过 {formatFrictionRate(item.gps_fail_rate)} · 缺卡率{' '}
        {formatFrictionRate(item.missing_rate)} · 重拍 {item.retake_count} 次 · 申诉{' '}
        {item.appeal_count} 次（尝试 {item.total_attempts} 次）
      </p>
      {item.advice ? <p className="mt-1 text-tactical-ink">{item.advice}</p> : null}
    </li>
  );
}

function CheckpointFrictionCard({ friction }: { friction: CheckpointFrictionState }) {
  const response = friction.response;
  const items = sortCheckpointFrictionItems(response?.items ?? []);
  const attentionCount = items.filter((item) => item.level !== 'OK').length;
  return (
    <section
      data-testid="checkpoint-friction-card"
      aria-labelledby="checkpoint-friction-title"
      className="rounded-xl border border-tactical-border bg-tactical-surface-2/70 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4
          id="checkpoint-friction-title"
          className="text-xs font-bold uppercase tracking-wider text-tactical-muted"
        >
          克隆源检查点摩擦度体检
        </h4>
        {friction.status === 'ready' ? (
          <Badge tone={attentionCount > 0 ? 'warning' : 'success'}>
            {attentionCount > 0 ? `${attentionCount} 处需关注` : '未见明显摩擦'}
          </Badge>
        ) : null}
      </div>
      {friction.status === 'loading' ? (
        <p role="status" className="mt-2 text-xs text-tactical-muted">
          正在读取克隆源摩擦度…
        </p>
      ) : null}
      {friction.status === 'error' ? (
        <p role="status" className="mt-2 text-xs leading-5 text-tactical-muted">
          摩擦度体检暂不可用，不影响当前路线编辑与保存。
        </p>
      ) : null}
      {friction.status === 'ready' && response ? (
        response.source_event_id == null ? (
          <p className="mt-2 text-xs leading-5 text-tactical-muted">
            当前赛事没有克隆来源赛事，暂无摩擦度体检数据。
          </p>
        ) : items.length === 0 ? (
          <p className="mt-2 text-xs leading-5 text-tactical-muted">
            克隆源赛事 #{response.source_event_id} 暂无检查点摩擦度记录。
          </p>
        ) : (
          <div className="mt-2 grid gap-2">
            <p className="text-xs leading-5 text-tactical-muted">
              来源赛事 #{response.source_event_id} 上次运行统计，仅供参考，不改动本次路线。
            </p>
            <ul className="grid gap-2">
              {items.map((item) => (
                <FrictionItemRow key={`${item.seq}-${item.code ?? ''}`} item={item} />
              ))}
            </ul>
          </div>
        )
      ) : null}
    </section>
  );
}

const DEFAULT_CENTER: LngLat = [116.397428, 39.90923];

function modeHint(mode: EditorMode, model: CourseModel): string {
  if (mode.type === 'start') return '点击地图设置起点（无序号空心三角形 △），按 Esc 取消。';
  if (mode.type === 'finish') return '点击地图设置终点（细线双圆环 ◎），按 Esc 取消。';
  if (mode.type === 'insert') {
    const index = model.controls.findIndex((control) => control.id === mode.afterControlId);
    if (index < 0) return '插入位置已失效，请重新选择。';
    return `点击地图，在第 ${index + 1} 点之后插入新的打卡点，按 Esc 取消。`;
  }
  if (!canAddControl(model)) {
    return `已达 ${MAX_CONTROLS} 个打卡点上限，删除点位后可继续添加。`;
  }
  return '点击地图依次添加打卡点（细线单圆环，序号在圈外）；拖动标记可微调位置。';
}

function CoordinateFields({
  point,
  label,
  onApply,
}: {
  point: CoursePoint;
  label: string;
  onApply: (lng: number, lat: number) => void;
}) {
  const errorId = useRef(`coordinate-error-${point.id}`).current;
  const [lng, setLng] = useState(point.lng.toFixed(6));
  const [lat, setLat] = useState(point.lat.toFixed(6));
  const [error, setError] = useState('');

  useEffect(() => {
    setLng(point.lng.toFixed(6));
    setLat(point.lat.toFixed(6));
    setError('');
  }, [point.id, point.lng, point.lat]);

  const apply = () => {
    const lngResult = parseCoordinate(lng, 'lng');
    if (!lngResult.ok) {
      setError(lngResult.error);
      return;
    }
    const latResult = parseCoordinate(lat, 'lat');
    if (!latResult.ok) {
      setError(latResult.error);
      return;
    }
    setError('');
    onApply(lngResult.value, latResult.value);
  };

  return (
    <form
      className="grid gap-3 rounded-xl border border-tactical-border bg-tactical-glass p-4"
      onSubmit={(event) => {
        event.preventDefault();
        apply();
      }}
    >
      <p className="text-sm font-bold text-tactical-ink">微调{label}</p>
      <p className="text-xs leading-5 text-tactical-muted">
        可直接拖动地图标记，或在下方输入 GCJ-02 经纬度后应用，两种方式任选其一。
      </p>
      <div className="grid grid-cols-2 gap-3">
        <label className="grid gap-1 text-sm font-bold text-tactical-ink">
          经度
          <Input
            inputMode="decimal"
            value={lng}
            onChange={(event) => setLng(event.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
          />
        </label>
        <label className="grid gap-1 text-sm font-bold text-tactical-ink">
          纬度
          <Input
            inputMode="decimal"
            value={lat}
            onChange={(event) => setLat(event.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
          />
        </label>
      </div>
      <p id={errorId} role="alert" className="text-sm font-bold text-tactical-danger">
        {error}
      </p>
      <Button type="submit" variant="secondary">
        应用坐标
      </Button>
    </form>
  );
}

/**
 * Interactive AMap course editor.  It owns only the draft route; saving and
 * rendering stay with the event detail page (M2-5 and the backend).
 */
export function CourseEditor({
  initialCourse,
  gpsRadiusM = 25,
  defaultCenter = DEFAULT_CENTER,
  amapServiceHost,
  courseRevision,
  friction,
  onChange,
  className = '',
}: CourseEditorProps) {
  const [model, setModel] = useState<CourseModel>(() => createCourseModel(initialCourse));
  const modelRef = useRef(model);
  const [mode, setMode] = useState<EditorMode>(APPEND_MODE);
  const modeRef = useRef<EditorMode>(APPEND_MODE);
  const [mapMode, setMapMode] = useState<MapMode>('standard');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [fitToken, setFitToken] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(true);

  const metrics = useMemo(() => courseMetrics(model, gpsRadiusM), [model, gpsRadiusM]);
  const diagnosis = useMemo(() => diagnoseCourse(model, metrics), [model, metrics]);
  const route = courseRoute(model);
  const legDistanceById = useMemo(
    () => new Map(metrics.legs.map((leg) => [leg.to.id, leg.distanceM])),
    [metrics.legs],
  );
  const selectedPoint = route.find((point) => point.id === selectedId) ?? null;
  const canAdd = canAddControl(model);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Only route/radius changes notify the host; a new inline callback identity
  // from a parent re-render must not restart the notification (review #02).
  useEffect(() => {
    onChangeRef.current?.(courseToInput(model), metrics);
  }, [model, metrics]);

  useEffect(() => {
    if (mode.type === 'append') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        modeRef.current = APPEND_MODE;
        setMode(APPEND_MODE);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode.type]);

  const commitModel = (next: CourseModel) => {
    modelRef.current = next;
    setModel(next);
  };

  const commitMode = (next: EditorMode) => {
    modeRef.current = next;
    setMode(next);
  };

  const handleMapClick = (lngLat: LngLat) => {
    // Refs guarantee same-batch clicks build on the latest draft (#03).
    const result = reduceMapClick(modelRef.current, modeRef.current, lngLat[0], lngLat[1]);
    commitModel(result.model);
    commitMode(result.mode);
    if (result.added) setSelectedId(result.added.id);
  };

  const handleRemove = (id: string) => {
    const result = reduceAfterRemove(modelRef.current, id, modeRef.current);
    commitModel(result.model);
    commitMode(result.mode);
    setSelectedId((current) => (current === id ? null : current));
  };

  const handleMove = (id: string, lng: number, lat: number) => {
    commitModel(movePoint(modelRef.current, id, lng, lat));
  };

  const startInsertAfter = (controlId: string) => {
    commitMode({ type: 'insert', afterControlId: controlId });
  };

  return (
    <section
      aria-labelledby="course-editor-title"
      className={`relative flex h-full min-h-0 flex-col bg-tactical-bg text-tactical-ink ${className}`}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-tactical-border bg-[var(--tactical-glass-strong,rgba(17,19,24,0.88))] px-4 py-2 backdrop-blur-xl">
        <div className="min-w-0 shrink-0 pr-1">
          <h2 id="course-editor-title" className="text-sm font-bold text-tactical-ink">
            路线编辑器
          </h2>
        </div>

        <span aria-hidden="true" className="hidden h-5 w-px bg-tactical-border sm:block" />

        {/* 分组 1：底图样式分段控制器（中性选中态，避免与布点工具主色冲突） */}
        <div
          role="group"
          aria-label="底图样式"
          className="inline-flex shrink-0 items-center rounded-lg border border-tactical-border bg-tactical-surface-2/80 p-0.5"
        >
          <button
            type="button"
            aria-pressed={mapMode === 'standard'}
            onClick={() => setMapMode('standard')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus ${
              mapMode === 'standard'
                ? 'border border-tactical-border-strong bg-tactical-bg text-tactical-ink shadow-sm'
                : 'border border-transparent text-tactical-muted hover:text-tactical-ink'
            }`}
          >
            <MapIcon size={14} aria-hidden="true" />
            平面图
          </button>
          <button
            type="button"
            aria-pressed={mapMode === 'satellite'}
            onClick={() => setMapMode('satellite')}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus ${
              mapMode === 'satellite'
                ? 'border border-tactical-border-strong bg-tactical-bg text-tactical-ink shadow-sm'
                : 'border border-transparent text-tactical-muted hover:text-tactical-ink'
            }`}
          >
            <Satellite size={14} aria-hidden="true" />
            卫星图
          </button>
        </div>

        <span aria-hidden="true" className="hidden h-5 w-px bg-tactical-border sm:block" />

        {/* 分组 2：布点工具（全栏唯一主色高亮当前激活工具） */}
        <div role="group" aria-label="布点工具" className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={mode.type === 'append' ? 'primary' : 'secondary'}
            aria-pressed={mode.type === 'append'}
            disabled={!canAdd && mode.type === 'append'}
            className="!min-h-9 !px-3 !text-xs"
            onClick={() => commitMode(APPEND_MODE)}
          >
            <Plus size={14} aria-hidden="true" />
            打卡点
          </Button>
          <Button
            variant={mode.type === 'start' ? 'primary' : 'secondary'}
            aria-pressed={mode.type === 'start'}
            className="!min-h-9 !px-3 !text-xs"
            onClick={() => commitMode({ type: 'start' })}
          >
            {model.start ? '更新起点' : '设置起点'}
          </Button>
          <Button
            variant={mode.type === 'finish' ? 'primary' : 'secondary'}
            aria-pressed={mode.type === 'finish'}
            className="!min-h-9 !px-3 !text-xs"
            onClick={() => commitMode({ type: 'finish' })}
          >
            {model.finish ? '更新终点' : '设置终点'}
          </Button>
          {mode.type !== 'append' ? (
            <Button
              variant="secondary"
              className="!min-h-9 !px-2.5 !text-xs"
              onClick={() => commitMode(APPEND_MODE)}
            >
              取消
            </Button>
          ) : null}
        </div>

        {/* 分组 3：视图与抽屉控制（右侧对齐） */}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button
            variant="secondary"
            disabled={route.length === 0}
            className="!min-h-9 !px-2.5 !text-xs"
            title={
              route.length === 0
                ? '暂无点位可缩放，请先在地图上放置点位'
                : '将地图视图适配到全部路线点位'
            }
            onClick={() => setFitToken((token) => token + 1)}
          >
            <Crosshair size={14} aria-hidden="true" />
            缩放到全部点
          </Button>

          <span aria-hidden="true" className="h-5 w-px bg-tactical-border" />

          <button
            type="button"
            aria-expanded={drawerOpen}
            aria-controls="course-points-drawer"
            title={drawerOpen ? '收起点位与参数抽屉' : '展开点位与参数抽屉'}
            className="inline-flex h-9 items-center gap-1 rounded-lg border border-tactical-border tac-control-surface px-2.5 text-xs font-bold text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            onClick={() => setDrawerOpen((open) => !open)}
          >
            {drawerOpen ? (
              <ChevronRight size={15} aria-hidden="true" />
            ) : (
              <ChevronLeft size={15} aria-hidden="true" />
            )}
            {drawerOpen ? '收起抽屉' : '展开抽屉'}
          </button>
        </div>
      </div>

      <p
        aria-live="polite"
        className="shrink-0 border-b border-tactical-border bg-tactical-glass px-4 py-2 text-sm text-tactical-ink"
      >
        {modeHint(mode, model)}
      </p>

      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1 overflow-hidden">
          <CourseMap
            model={model}
            allowedRadiusM={gpsRadiusM}
            selectedId={selectedId}
            mapMode={mapMode}
            fitToken={fitToken}
            defaultCenter={defaultCenter}
            amapServiceHost={amapServiceHost}
            onMapClick={handleMapClick}
            onSelect={setSelectedId}
            onDragPoint={(id, lngLat) => handleMove(id, lngLat[0], lngLat[1])}
          />

          {metrics.overlaps.length > 0 ? (
            <div
              role="status"
              className="absolute left-3 top-3 z-10 max-h-[45%] w-[min(420px,calc(100%-1.5rem))] overflow-y-auto rounded-xl border border-tactical-amber bg-tactical-glass p-3 text-tactical-ink shadow-xl backdrop-blur-xl"
            >
              <p className="text-sm font-bold text-tactical-amber">相邻点容许圆重叠提醒（仅提醒）</p>
              <ul className="mt-2 grid gap-1 text-xs leading-5">
                {metrics.overlaps.map((overlap) => (
                  <li key={`${overlap.fromId}-${overlap.toId}`} className="tabular-nums">
                    {overlap.fromLabel} ↔ {overlap.toLabel}：相距{' '}
                    {formatDistanceM(overlap.distanceM)}，小于容许圆直径{' '}
                    {formatDistanceM(overlap.allowedDiameterM)}。
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        {drawerOpen ? (
          <aside
            id="course-points-drawer"
            aria-labelledby="course-points-title"
            className="flex h-full w-[min(360px,86vw)] shrink-0 flex-col border-l border-tactical-border bg-tactical-glass backdrop-blur-xl"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-tactical-border px-4 py-3">
              <h3 id="course-points-title" className="text-sm font-bold text-tactical-ink">
                点位列表（按经过顺序）
              </h3>
              <Badge tone={model.controls.length === 0 ? 'warning' : 'success'}>
                {route.length} 个点位
              </Badge>
            </div>

            <div className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-4">
              <DiagnosisCard diagnosis={diagnosis} />
              {friction && friction.status !== 'idle' ? (
                <CheckpointFrictionCard friction={friction} />
              ) : null}
              {route.length === 0 ? (
                <p className="rounded-xl border border-dashed border-tactical-border p-4 text-sm leading-6 text-tactical-muted">
                  还没有点位。点击地图放置第一个打卡点，或先设置起点。
                </p>
              ) : (
                <ol className="grid gap-2">
                  {route.map((point) => {
                    const controlIndex = model.controls.findIndex(
                      (control) => control.id === point.id,
                    );
                    const legDistance = legDistanceById.get(point.id);
                    const label = pointLabel(model, point);
                    const selected = selectedId === point.id;
                    return (
                      <li
                        key={point.id}
                        data-testid={`course-point-${point.id}`}
                        data-kind={point.kind}
                        className={`rounded-xl border p-3 ${
                          selected
                            ? 'border-tactical-border-strong bg-[var(--tactical-accent-soft,rgba(217,70,239,0.14))]'
                            : 'border-tactical-border bg-tactical-glass'
                        }`}
                      >
                        <div className="flex items-start gap-3">
                          <CoursePointSymbol
                            kind={point.kind}
                            controlNumber={controlIndex < 0 ? undefined : controlIndex + 1}
                            selected={selected}
                          />
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
                            aria-pressed={selected}
                            onClick={() => setSelectedId(point.id)}
                          >
                            <span className="block truncate text-base font-bold text-tactical-ink">
                              {label}
                            </span>
                            <span className="block text-xs text-tactical-muted tabular-nums">
                              {legDistance === undefined
                                ? '路线起点'
                                : `距上一点 ${formatDistanceM(legDistance)}`}
                              {' · '}
                              {point.lng.toFixed(6)}, {point.lat.toFixed(6)}
                            </span>
                          </button>
                          <span
                            data-testid="course-point-code"
                            aria-hidden={point.code ? undefined : true}
                            className="flex w-12 shrink-0 justify-end pt-0.5"
                          >
                            {point.code ? (
                              <Badge tone="neutral" className="max-w-full truncate">
                                {point.code}
                              </Badge>
                            ) : null}
                          </span>
                        </div>
                        <div
                          data-testid="course-point-actions"
                          className="mt-3 grid grid-cols-2 gap-2"
                        >
                          {point.kind === 'CONTROL' ? (
                            <Button
                              variant="secondary"
                              className="w-full whitespace-nowrap !px-2"
                              disabled={!canAdd}
                              onClick={() => startInsertAfter(point.id)}
                            >
                              在此后插入
                            </Button>
                          ) : (
                            <span aria-hidden="true" className="min-h-12" />
                          )}
                          <Button
                            variant="danger"
                            className="w-full whitespace-nowrap !px-2"
                            onClick={() => handleRemove(point.id)}
                          >
                            <Trash2 size={16} aria-hidden="true" />
                            删除
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}

              {selectedPoint ? (
                <CoordinateFields
                  key={selectedPoint.id}
                  point={selectedPoint}
                  label={pointLabel(model, selectedPoint)}
                  onApply={(lng, lat) => handleMove(selectedPoint.id, lng, lat)}
                />
              ) : (
                <p className="text-xs leading-5 text-tactical-muted">
                  在列表中选择一个点位后，可输入经纬度微调，无需拖动。
                </p>
              )}

              <div
                role="group"
                aria-label="点位图例"
                className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-tactical-border pt-3 text-xs font-bold text-tactical-muted"
              >
                <span className="flex items-center gap-1">
                  <CoursePointSymbol kind="START" />
                  起点（无序号）
                </span>
                <span className="flex items-center gap-1">
                  <CoursePointSymbol kind="CONTROL" controlNumber={1} />
                  打卡点（圈外序号）
                </span>
                <span className="flex items-center gap-1">
                  <CoursePointSymbol kind="FINISH" />
                  终点
                </span>
                <span className="flex items-center gap-2">
                  <span className="oe-gps-legend" aria-hidden="true" />
                  GPS 容许范围（灰色虚线）
                </span>
              </div>
            </div>
          </aside>
        ) : null}
      </div>

      <footer
        aria-label="路线遥测"
        className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-t border-tactical-border bg-[var(--tactical-glass-strong,rgba(17,19,24,0.88))] px-4 py-2 text-xs backdrop-blur-xl"
      >
        <span className="flex items-baseline gap-2">
          <span className="font-semibold uppercase tracking-widest text-tactical-muted">
            路线总长
          </span>
          <strong className="font-mono text-base font-bold tabular-nums text-tactical-ink">
            {formatDistanceM(metrics.totalDistanceM)}
          </strong>
        </span>
        <Badge tone="neutral" className="tabular-nums">
          {model.controls.length} 个打卡点
        </Badge>
        <Badge tone="neutral" className="tabular-nums">
          容许半径 {gpsRadiusM} m
        </Badge>
        <StatusPulse
          tone={metrics.canSave ? 'success' : 'warning'}
          pulse={false}
          label={metrics.canSave ? '可保存' : '草稿未达保存条件'}
        />
        {courseRevision !== undefined ? (
          <span className="font-mono tabular-nums text-tactical-muted">版本 {courseRevision}</span>
        ) : null}
        {selectedPoint ? (
          <span className="font-mono tabular-nums text-tactical-muted">
            选中 {pointLabel(model, selectedPoint)} · {selectedPoint.lng.toFixed(5)},{' '}
            {selectedPoint.lat.toFixed(5)}
          </span>
        ) : null}
      </footer>
    </section>
  );
}
