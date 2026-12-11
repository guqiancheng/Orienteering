import { useEffect, useMemo, useRef, useState } from 'react';
import { Crosshair, Map as MapIcon, Plus, Satellite, Trash2 } from 'lucide-react';

import type { LngLat } from '../../shared/geo/haversine';
import { Badge, Button, Card, Input } from '../../shared/ui';
import { CourseMap, type MapMode } from './CourseMap';
import {
  appendControl,
  courseMetrics,
  courseRoute,
  courseToInput,
  createCourseModel,
  formatDistanceM,
  insertControlAfter,
  movePoint,
  pointLabel,
  removePoint,
  setFinish,
  setStart,
  type CourseInput,
  type CourseMetrics,
  type CourseModel,
  type CoursePoint,
} from './model';

export interface CourseEditorProps {
  /** Existing course draft; read once on mount (remount with `key` to reload). */
  initialCourse?: CourseInput;
  /** GPS tolerance radius from the event settings, in metres (5–100). */
  gpsRadiusM?: number;
  defaultCenter?: LngLat;
  onChange?: (course: CourseInput, metrics: CourseMetrics) => void;
  className?: string;
}

type EditorMode =
  | { type: 'append' }
  | { type: 'insert'; afterControlIndex: number }
  | { type: 'start' }
  | { type: 'finish' };

const DEFAULT_CENTER: LngLat = [116.397428, 39.90923];

function modeHint(mode: EditorMode, model: CourseModel): string {
  if (mode.type === 'start') return '点击地图设置起点（△），按 Esc 取消。';
  if (mode.type === 'finish') return '点击地图设置终点（◎），按 Esc 取消。';
  if (mode.type === 'insert') {
    const anchor = model.controls[mode.afterControlIndex];
    return anchor
      ? `点击地图，在第 ${mode.afterControlIndex + 1} 点之后插入新的打卡点，按 Esc 取消。`
      : '点击地图在最前面插入新的打卡点，按 Esc 取消。';
  }
  return '点击地图依次添加打卡点；拖动标记可微调位置。';
}

function findAddedPoint(before: CourseModel, after: CourseModel): CoursePoint | null {
  const known = new Set(courseRoute(before).map((point) => point.id));
  return courseRoute(after).find((point) => !known.has(point.id)) ?? null;
}

function pointGlyph(point: CoursePoint, controlIndex: number): string {
  if (point.kind === 'START') return '△';
  if (point.kind === 'FINISH') return '◎';
  return String(controlIndex + 1);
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
    const lngValue = Number(lng);
    const latValue = Number(lat);
    if (!Number.isFinite(lngValue) || lngValue < -180 || lngValue > 180) {
      setError('经度需为 -180 到 180 之间的数字。');
      return;
    }
    if (!Number.isFinite(latValue) || latValue < -90 || latValue > 90) {
      setError('纬度需为 -90 到 90 之间的数字。');
      return;
    }
    setError('');
    onApply(lngValue, latValue);
  };

  return (
    <form
      className="grid gap-3 rounded-lg border border-[#9aaa9f] bg-white p-4"
      onSubmit={(event) => {
        event.preventDefault();
        apply();
      }}
    >
      <p className="text-sm font-bold text-[#172E2A]">微调{label}</p>
      <p className="text-xs leading-5 text-[#465F59]">
        可直接拖动地图标记，或在下方输入 GCJ-02 经纬度后应用，两种方式任选其一。
      </p>
      <div className="grid grid-cols-2 gap-3">
        <label className="grid gap-1 text-sm font-bold text-[#172E2A]">
          经度
          <Input
            inputMode="decimal"
            value={lng}
            onChange={(event) => setLng(event.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
          />
        </label>
        <label className="grid gap-1 text-sm font-bold text-[#172E2A]">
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
      <p id={errorId} role="alert" className="text-sm font-bold text-[#A22D25]">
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
  onChange,
  className = '',
}: CourseEditorProps) {
  const [model, setModel] = useState<CourseModel>(() => createCourseModel(initialCourse));
  const [mode, setMode] = useState<EditorMode>({ type: 'append' });
  const [mapMode, setMapMode] = useState<MapMode>('standard');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [fitToken, setFitToken] = useState(0);

  const metrics = useMemo(() => courseMetrics(model, gpsRadiusM), [model, gpsRadiusM]);
  const route = courseRoute(model);
  const legDistanceById = useMemo(
    () => new Map(metrics.legs.map((leg) => [leg.to.id, leg.distanceM])),
    [metrics.legs],
  );
  const selectedPoint = route.find((point) => point.id === selectedId) ?? null;

  useEffect(() => {
    onChange?.(courseToInput(model), metrics);
  }, [model, metrics, onChange]);

  useEffect(() => {
    if (mode.type === 'append') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMode({ type: 'append' });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode.type]);

  const selectAfterChange = (before: CourseModel, after: CourseModel) => {
    const added = findAddedPoint(before, after);
    if (added) setSelectedId(added.id);
  };

  const handleMapClick = (lngLat: LngLat) => {
    const [lng, lat] = lngLat;
    let next: CourseModel;
    if (mode.type === 'start') {
      next = setStart(model, lng, lat);
    } else if (mode.type === 'finish') {
      next = setFinish(model, lng, lat);
    } else if (mode.type === 'insert') {
      next = insertControlAfter(model, mode.afterControlIndex, lng, lat);
    } else {
      next = appendControl(model, lng, lat);
    }
    setModel(next);
    selectAfterChange(model, next);
    if (mode.type !== 'append') setMode({ type: 'append' });
  };

  const handleRemove = (id: string) => {
    setModel(removePoint(model, id));
    if (selectedId === id) setSelectedId(null);
  };

  const handleMove = (id: string, lng: number, lat: number) => {
    setModel((current) => movePoint(current, id, lng, lat));
  };

  const startInsertAfter = (controlIndex: number) => {
    setMode({ type: 'insert', afterControlIndex: controlIndex });
  };

  return (
    <Card className={`grid gap-4 ${className}`} aria-labelledby="course-editor-title">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id="course-editor-title" className="text-xl font-bold text-[#172E2A]">
            路线编辑器
          </h2>
          <p className="mt-1 text-sm leading-6 text-[#465F59]">
            按经过顺序放置起点、打卡点与终点；地图标记与右侧列表保持同步。
          </p>
        </div>
        <div role="group" aria-label="底图样式" className="flex gap-2">
          <Button
            variant={mapMode === 'standard' ? 'primary' : 'secondary'}
            aria-pressed={mapMode === 'standard'}
            onClick={() => setMapMode('standard')}
          >
            <MapIcon size={18} aria-hidden="true" />
            平面图
          </Button>
          <Button
            variant={mapMode === 'satellite' ? 'primary' : 'secondary'}
            aria-pressed={mapMode === 'satellite'}
            onClick={() => setMapMode('satellite')}
          >
            <Satellite size={18} aria-hidden="true" />
            卫星图
          </Button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <p className="flex items-baseline gap-2">
          <span className="text-xs font-bold uppercase tracking-widest text-[#465F59]">
            路线总长
          </span>
          <strong className="text-2xl tabular-nums text-[#172E2A]">
            {formatDistanceM(metrics.totalDistanceM)}
          </strong>
        </p>
        <Badge>{model.controls.length} 个打卡点</Badge>
        <Badge>容许半径 {gpsRadiusM} m</Badge>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          variant={mode.type === 'append' ? 'primary' : 'secondary'}
          aria-pressed={mode.type === 'append'}
          onClick={() => setMode({ type: 'append' })}
        >
          <Plus size={18} aria-hidden="true" />
          添加打卡点
        </Button>
        <Button
          variant={mode.type === 'start' ? 'primary' : 'secondary'}
          aria-pressed={mode.type === 'start'}
          onClick={() => setMode({ type: 'start' })}
        >
          {model.start ? '更新起点' : '设置起点'}
        </Button>
        <Button
          variant={mode.type === 'finish' ? 'primary' : 'secondary'}
          aria-pressed={mode.type === 'finish'}
          onClick={() => setMode({ type: 'finish' })}
        >
          {model.finish ? '更新终点' : '设置终点'}
        </Button>
        <Button
          variant="secondary"
          disabled={route.length === 0}
          onClick={() => setFitToken((token) => token + 1)}
        >
          <Crosshair size={18} aria-hidden="true" />
          缩放到全部点
        </Button>
        {mode.type !== 'append' ? (
          <Button variant="secondary" onClick={() => setMode({ type: 'append' })}>
            取消放置
          </Button>
        ) : null}
      </div>

      <p aria-live="polite" className="rounded-lg bg-[#E7EEE8] px-4 py-3 text-sm text-[#172E2A]">
        {modeHint(mode, model)}
      </p>

      {metrics.overlaps.length > 0 ? (
        <div role="status" className="rounded-lg border-2 border-[#744400] bg-[#FFF0CB] p-4">
          <p className="text-sm font-bold text-[#744400]">相邻点容许圆重叠提醒（仅提醒）</p>
          <ul className="mt-2 grid gap-1 text-sm leading-6 text-[#172E2A]">
            {metrics.overlaps.map((overlap) => (
              <li key={`${overlap.fromId}-${overlap.toId}`}>
                {overlap.fromLabel} ↔ {overlap.toLabel}：相距 {formatDistanceM(overlap.distanceM)}，小于
                容许圆直径 {formatDistanceM(overlap.allowedDiameterM)}。
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <CourseMap
          model={model}
          allowedRadiusM={gpsRadiusM}
          selectedId={selectedId}
          mapMode={mapMode}
          fitToken={fitToken}
          defaultCenter={defaultCenter}
          onMapClick={handleMapClick}
          onSelect={setSelectedId}
          onDragPoint={(id, lngLat) => handleMove(id, lngLat[0], lngLat[1])}
        />

        <aside aria-labelledby="course-points-title" className="grid content-start gap-3">
          <div className="flex items-center justify-between gap-2">
            <h3 id="course-points-title" className="text-base font-bold text-[#172E2A]">
              点位列表（按经过顺序）
            </h3>
            <Badge tone={model.controls.length === 0 ? 'warning' : 'success'}>
              {route.length} 个点位
            </Badge>
          </div>

          {route.length === 0 ? (
            <p className="rounded-lg border border-dashed border-[#9aaa9f] p-4 text-sm leading-6 text-[#465F59]">
              还没有点位。点击地图放置第一个打卡点，或先设置起点。
            </p>
          ) : (
            <ol className="grid gap-2">
              {route.map((point) => {
                const controlIndex = model.controls.findIndex((control) => control.id === point.id);
                const legDistance = legDistanceById.get(point.id);
                const label = pointLabel(model, point);
                const selected = selectedId === point.id;
                return (
                  <li
                    key={point.id}
                    className={`rounded-lg border p-3 ${
                      selected ? 'border-[#AD5B00] bg-[#FFF7E8]' : 'border-[#C9D4CB] bg-white'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <span
                        aria-hidden="true"
                        className="grid h-8 w-8 shrink-0 place-items-center rounded-full border-2 border-[#A626A4] text-sm font-bold text-[#A626A4]"
                      >
                        {pointGlyph(point, controlIndex)}
                      </span>
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        aria-pressed={selected}
                        onClick={() => setSelectedId(point.id)}
                      >
                        <span className="block text-base font-bold text-[#172E2A]">{label}</span>
                        <span className="block text-xs text-[#465F59]">
                          {legDistance === undefined
                            ? '路线起点'
                            : `距上一点 ${formatDistanceM(legDistance)}`}
                          {' · '}
                          {point.lng.toFixed(6)}, {point.lat.toFixed(6)}
                        </span>
                      </button>
                      {point.code ? <Badge tone="neutral">{point.code}</Badge> : null}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {point.kind === 'CONTROL' ? (
                        <Button variant="secondary" onClick={() => startInsertAfter(controlIndex)}>
                          在此后插入
                        </Button>
                      ) : null}
                      <Button variant="danger" onClick={() => handleRemove(point.id)}>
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
            <p className="text-xs leading-5 text-[#465F59]">
              在列表中选择一个点位后，可输入经纬度微调，无需拖动。
            </p>
          )}
        </aside>
      </div>
    </Card>
  );
}
