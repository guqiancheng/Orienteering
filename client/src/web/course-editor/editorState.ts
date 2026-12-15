import {
  appendControl,
  courseRoute,
  insertControlAfter,
  removePoint,
  setFinish,
  setStart,
  type AddPointOptions,
  type CourseModel,
  type CoursePoint,
} from './model';

/**
 * Insert mode stores the anchor control id instead of an index so deleting an
 * earlier point cannot shift the insertion position (review M2-4 #04).
 */
export type EditorMode =
  | { type: 'append' }
  | { type: 'insert'; afterControlId: string }
  | { type: 'start' }
  | { type: 'finish' };

export const APPEND_MODE: EditorMode = { type: 'append' };

export interface MapClickResult {
  model: CourseModel;
  mode: EditorMode;
  added: CoursePoint | null;
}

export interface RemoveResult {
  model: CourseModel;
  mode: EditorMode;
}

function findAddedPoint(before: CourseModel, after: CourseModel): CoursePoint | null {
  const known = new Set(courseRoute(before).map((point) => point.id));
  return courseRoute(after).find((point) => !known.has(point.id)) ?? null;
}

/**
 * Applies one confirmed map click against the latest draft.  One-shot modes
 * (`start`/`finish`/`insert`) always fall back to append so a single click can
 * only be consumed once, even when several clicks arrive in one JS batch.
 */
export function reduceMapClick(
  model: CourseModel,
  mode: EditorMode,
  lng: number,
  lat: number,
  options: AddPointOptions = {},
): MapClickResult {
  if (mode.type === 'start') {
    const next = setStart(model, lng, lat);
    return { model: next, mode: APPEND_MODE, added: findAddedPoint(model, next) };
  }
  if (mode.type === 'finish') {
    const next = setFinish(model, lng, lat);
    return { model: next, mode: APPEND_MODE, added: findAddedPoint(model, next) };
  }
  if (mode.type === 'insert') {
    const index = model.controls.findIndex((control) => control.id === mode.afterControlId);
    if (index < 0) return { model, mode: APPEND_MODE, added: null };
    const next = insertControlAfter(model, index, lng, lat, options);
    return { model: next, mode: APPEND_MODE, added: findAddedPoint(model, next) };
  }
  const next = appendControl(model, lng, lat, options);
  return { model: next, mode: APPEND_MODE, added: findAddedPoint(model, next) };
}

/** Removing the insert anchor cancels the pending insert mode. */
export function reduceAfterRemove(model: CourseModel, id: string, mode: EditorMode): RemoveResult {
  const nextMode =
    mode.type === 'insert' && mode.afterControlId === id ? APPEND_MODE : mode;
  return { model: removePoint(model, id), mode: nextMode };
}
