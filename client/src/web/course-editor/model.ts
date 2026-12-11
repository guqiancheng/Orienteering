/**
 * Pure course-editing model shared by the map component and the side panel.
 *
 * Route order is always `START? → controls 1..n → FINISH?`; the control index
 * (not the stored code) defines the running order.  Coordinates are GCJ-02
 * because they come from the AMap click/drag events, so the live total can use
 * the shared Haversine helper (TECH_PLAN 4.1).
 */

import { ALL_CODES, isValidCode } from '../../shared/codes';
import { haversineM, routeDistanceM, type LngLat } from '../../shared/geo/haversine';

export const MAX_CONTROLS = 30;

export type CoursePointKind = 'START' | 'CONTROL' | 'FINISH';

export interface CoursePoint {
  id: string;
  kind: CoursePointKind;
  /** Two-character control code; only CONTROL points carry one. */
  code: string | null;
  lng: number;
  lat: number;
}

export interface CourseModel {
  start: CoursePoint | null;
  controls: CoursePoint[];
  finish: CoursePoint | null;
}

/**
 * Editor draft shape.  It mirrors `UpdateCourseRequest` but stays editable
 * while empty; only the save payload requires 1–30 controls with legal unique
 * codes, which `CourseMetrics.canSave` reports (M2-5 assembles the request).
 */
export interface CourseInput {
  start?: { lng: number; lat: number } | null;
  controls?: Array<{ lng: number; lat: number; code: string }>;
  finish?: { lng: number; lat: number } | null;
}

export interface CourseLeg {
  from: CoursePoint;
  to: CoursePoint;
  distanceM: number;
}

export interface AdjacentOverlap {
  fromId: string;
  toId: string;
  fromLabel: string;
  toLabel: string;
  distanceM: number;
  /** Allowed-circle diameter, i.e. `2 × gps_radius_m`. */
  allowedDiameterM: number;
}

export interface CourseMetrics {
  totalDistanceM: number;
  legs: CourseLeg[];
  overlaps: AdjacentOverlap[];
  /** Whether the draft can be turned into a legal 1–30 control save request. */
  canSave: boolean;
}

export interface AddPointOptions {
  id?: string;
  code?: string;
  random?: () => number;
}

let pointSequence = 0;

function nextPointId(kind: CoursePointKind): string {
  pointSequence += 1;
  return `${kind.toLowerCase()}-${Date.now().toString(36)}-${pointSequence}`;
}

export function emptyCourse(): CourseModel {
  return { start: null, controls: [], finish: null };
}

export function createCourseModel(input: CourseInput = {}): CourseModel {
  const controls = (input.controls ?? []).map((control) => ({
    id: nextPointId('CONTROL'),
    kind: 'CONTROL' as const,
    code: control.code,
    lng: control.lng,
    lat: control.lat,
  }));
  return {
    start: input.start
      ? { id: nextPointId('START'), kind: 'START', code: null, lng: input.start.lng, lat: input.start.lat }
      : null,
    controls,
    finish: input.finish
      ? { id: nextPointId('FINISH'), kind: 'FINISH', code: null, lng: input.finish.lng, lat: input.finish.lat }
      : null,
  };
}

/** Points in running order, including the optional start and finish. */
export function courseRoute(model: CourseModel): CoursePoint[] {
  return [
    ...(model.start ? [model.start] : []),
    ...model.controls,
    ...(model.finish ? [model.finish] : []),
  ];
}

export function courseLngLats(model: CourseModel): LngLat[] {
  return courseRoute(model).map((point) => [point.lng, point.lat] as const);
}

export function pointLabel(model: CourseModel, point: CoursePoint): string {
  if (point.kind === 'START') return '起点';
  if (point.kind === 'FINISH') return '终点';
  const index = model.controls.findIndex((control) => control.id === point.id);
  return index >= 0 ? `第 ${index + 1} 点` : '打卡点';
}

export function courseMetrics(model: CourseModel, allowedRadiusM: number): CourseMetrics {
  const route = courseRoute(model);
  const legs: CourseLeg[] = [];
  for (let index = 0; index + 1 < route.length; index += 1) {
    const from = route[index];
    const to = route[index + 1];
    legs.push({
      from,
      to,
      distanceM: haversineM([from.lng, from.lat], [to.lng, to.lat]),
    });
  }

  const allowedDiameterM = Math.max(0, allowedRadiusM) * 2;
  const overlaps: AdjacentOverlap[] =
    allowedRadiusM > 0
      ? legs
          .filter((leg) => leg.distanceM < allowedDiameterM)
          .map((leg) => ({
            fromId: leg.from.id,
            toId: leg.to.id,
            fromLabel: pointLabel(model, leg.from),
            toLabel: pointLabel(model, leg.to),
            distanceM: leg.distanceM,
            allowedDiameterM,
          }))
      : [];

  return {
    totalDistanceM: routeDistanceM(courseLngLats(model)),
    legs,
    overlaps,
    canSave: isCourseSaveable(model),
  };
}

export function canAddControl(model: CourseModel): boolean {
  return model.controls.length < MAX_CONTROLS;
}

function isFinitePoint(point: { lng: number; lat: number } | null): boolean {
  if (!point) return true;
  return (
    Number.isFinite(point.lng) &&
    Number.isFinite(point.lat) &&
    point.lng >= -180 &&
    point.lng <= 180 &&
    point.lat >= -90 &&
    point.lat <= 90
  );
}

/** Mirrors the `UpdateCourseRequest` contract for the 1–30 control payload. */
export function isCourseSaveable(model: CourseModel): boolean {
  if (model.controls.length < 1 || model.controls.length > MAX_CONTROLS) return false;
  if (!isFinitePoint(model.start) || !isFinitePoint(model.finish)) return false;
  const seen = new Set<string>();
  for (const control of model.controls) {
    if (!control.code || !isValidCode(control.code) || seen.has(control.code)) return false;
    if (!isFinitePoint(control)) return false;
    seen.add(control.code);
  }
  return true;
}

export type CoordinateAxis = 'lng' | 'lat';

export type CoordinateParseResult =
  | { ok: true; value: number }
  | { ok: false; error: string };

/** Rejects blank input instead of letting `Number('')` silently become 0. */
export function parseCoordinate(text: string, axis: CoordinateAxis): CoordinateParseResult {
  const trimmed = text.trim();
  const name = axis === 'lng' ? '经度' : '纬度';
  if (!trimmed) return { ok: false, error: `请输入${name}。` };
  const value = Number(trimmed);
  const min = axis === 'lng' ? -180 : -90;
  const max = axis === 'lng' ? 180 : 90;
  if (!Number.isFinite(value) || value < min || value > max) {
    return { ok: false, error: `${name}需为 ${min} 到 ${max} 之间的数字。` };
  }
  return { ok: true, value };
}

export interface DisplaySegment {
  from: LngLat;
  to: LngLat;
}

/**
 * Route polyline legs shortened by `trimM` at both ends so the line stops at
 * the printed control circle instead of running through its centre (PRD 3.1).
 * Legs shorter than the two trims are skipped.
 */
export function courseDisplaySegments(model: CourseModel, trimM: number): DisplaySegment[] {
  const route = courseRoute(model);
  const trim = Number.isFinite(trimM) && trimM > 0 ? trimM : 0;
  const segments: DisplaySegment[] = [];
  for (let index = 0; index + 1 < route.length; index += 1) {
    const from = route[index];
    const to = route[index + 1];
    const distance = haversineM([from.lng, from.lat], [to.lng, to.lat]);
    if (distance <= trim * 2) continue;
    const ratio = trim / distance;
    segments.push({
      from: [
        from.lng + (to.lng - from.lng) * ratio,
        from.lat + (to.lat - from.lat) * ratio,
      ],
      to: [
        to.lng + (from.lng - to.lng) * ratio,
        to.lat + (from.lat - to.lat) * ratio,
      ],
    });
  }
  return segments;
}

export function usedCodes(model: CourseModel): Set<string> {
  return new Set(model.controls.flatMap((control) => (control.code ? [control.code] : [])));
}

/** Draws a legal code that is not used by the current controls. */
export function pickControlCode(model: CourseModel, random: () => number = Math.random): string {
  const used = usedCodes(model);
  const available = ALL_CODES.filter((code) => !used.has(code));
  if (available.length === 0) {
    throw new Error('可用点标符号已用尽，无法继续添加打卡点。');
  }
  const index = Math.min(available.length - 1, Math.floor(random() * available.length));
  return available[index];
}

function makeControl(
  model: CourseModel,
  lng: number,
  lat: number,
  options: AddPointOptions,
): CoursePoint {
  return {
    id: options.id ?? nextPointId('CONTROL'),
    kind: 'CONTROL',
    code: options.code ?? pickControlCode(model, options.random),
    lng,
    lat,
  };
}

export function appendControl(
  model: CourseModel,
  lng: number,
  lat: number,
  options: AddPointOptions = {},
): CourseModel {
  if (!canAddControl(model)) return model;
  return { ...model, controls: [...model.controls, makeControl(model, lng, lat, options)] };
}

/** Inserts after `controlIndex`; use `-1` for the very first control. */
export function insertControlAfter(
  model: CourseModel,
  controlIndex: number,
  lng: number,
  lat: number,
  options: AddPointOptions = {},
): CourseModel {
  if (!canAddControl(model)) return model;
  const insertionIndex = Math.min(Math.max(controlIndex + 1, 0), model.controls.length);
  const controls = [...model.controls];
  controls.splice(insertionIndex, 0, makeControl(model, lng, lat, options));
  return { ...model, controls };
}

export function movePoint(model: CourseModel, id: string, lng: number, lat: number): CourseModel {
  return {
    start: model.start && model.start.id === id ? { ...model.start, lng, lat } : model.start,
    finish: model.finish && model.finish.id === id ? { ...model.finish, lng, lat } : model.finish,
    controls: model.controls.map((control) =>
      control.id === id ? { ...control, lng, lat } : control,
    ),
  };
}

export function removePoint(model: CourseModel, id: string): CourseModel {
  return {
    start: model.start?.id === id ? null : model.start,
    finish: model.finish?.id === id ? null : model.finish,
    controls: model.controls.filter((control) => control.id !== id),
  };
}

export function setStart(
  model: CourseModel,
  lng: number,
  lat: number,
  id?: string,
): CourseModel {
  return {
    ...model,
    start: {
      id: id ?? model.start?.id ?? nextPointId('START'),
      kind: 'START',
      code: null,
      lng,
      lat,
    },
  };
}

export function setFinish(
  model: CourseModel,
  lng: number,
  lat: number,
  id?: string,
): CourseModel {
  return {
    ...model,
    finish: {
      id: id ?? model.finish?.id ?? nextPointId('FINISH'),
      kind: 'FINISH',
      code: null,
      lng,
      lat,
    },
  };
}

export function courseToInput(model: CourseModel): CourseInput {
  return {
    ...(model.start ? { start: { lng: model.start.lng, lat: model.start.lat } } : {}),
    controls: model.controls.map((control) => ({
      lng: control.lng,
      lat: control.lat,
      code: control.code ?? '',
    })),
    ...(model.finish ? { finish: { lng: model.finish.lng, lat: model.finish.lat } } : {}),
  };
}

export function formatDistanceM(distanceM: number): string {
  if (!Number.isFinite(distanceM) || distanceM <= 0) return '0 m';
  if (distanceM < 1000) return `${Math.round(distanceM)} m`;
  return `${(distanceM / 1000).toFixed(2)} km`;
}
