/**
 * Pure heading math shared by the compass UI and the native bridge wrapper.
 * All angles are degrees clockwise from north.
 */

/** |diff| at or below this shows the green "aligned" state. */
export const ALIGN_TOLERANCE_DEG = 10;

const CARDINALS_ZH = ['正北', '东北', '正东', '东南', '正南', '西南', '正西', '西北'] as const;

/** Normalizes any finite angle into [0, 360). Non-finite input stays NaN. */
export function normalizeDeg(deg: number): number {
  if (!Number.isFinite(deg)) return Number.NaN;
  let result = deg % 360;
  if (result < 0) result += 360;
  if (result >= 360) result -= 360;
  return result;
}

/** Shortest signed rotation from `fromDeg` to `toDeg`, in (-180, 180]. */
export function shortestDiff(fromDeg: number, toDeg: number): number {
  const delta = normalizeDeg(toDeg - fromDeg);
  if (!Number.isFinite(delta)) return Number.NaN;
  return delta > 180 ? delta - 360 : delta;
}

/** Rounds for display and folds back into [0, 359] so `360°` can never be rendered. */
export function roundDeg(deg: number): number {
  if (!Number.isFinite(deg)) return Number.NaN;
  return normalizeDeg(Math.round(deg));
}

export function padDeg(deg: number): string {
  const value = roundDeg(deg);
  if (!Number.isFinite(value)) return '---°';
  return `${String(value).padStart(3, '0')}°`;
}

export function cardinalZh(deg: number): string {
  const value = normalizeDeg(deg);
  if (!Number.isFinite(value)) return '';
  return CARDINALS_ZH[Math.round(value / 45) % 8];
}

/**
 * Continuous accumulated angle for the dial transform. Feeding a normalized
 * 0..359 value straight into a CSS transition would spin the dial backwards
 * across the 359 -> 0 seam; accumulating the shortest delta avoids that.
 */
export function nextDisplayAngle(
  prevDisplayAngle: number,
  prevHeadingDeg: number,
  nextHeadingDeg: number,
): number {
  if (!Number.isFinite(prevDisplayAngle)) return Number.NaN;
  if (!Number.isFinite(prevHeadingDeg) || !Number.isFinite(nextHeadingDeg)) {
    return prevDisplayAngle;
  }
  const delta = shortestDiff(prevHeadingDeg, nextHeadingDeg);
  if (!Number.isFinite(delta)) return prevDisplayAngle;
  return prevDisplayAngle + delta;
}

/** Shifts a magnetic heading to the shown (true north) heading; null declination keeps magnetic north. */
export function applyDeclination(magneticHeadingDeg: number, declinationDeg: number | null): number {
  if (!Number.isFinite(magneticHeadingDeg)) return Number.NaN;
  if (declinationDeg === null || !Number.isFinite(declinationDeg)) {
    return normalizeDeg(magneticHeadingDeg);
  }
  return normalizeDeg(magneticHeadingDeg + declinationDeg);
}

export type GuidanceKind = 'aligned' | 'left' | 'right' | 'paused';

export interface BearingGuidance {
  kind: GuidanceKind;
  /** Rounded absolute correction in degrees (0 when paused). */
  degrees: number;
  /** Shown (north-mode applied) target, rounded into [0, 359]. */
  targetDeg: number;
}

/**
 * Correction prompt for a locked target. `reliable === false` (stale reading,
 * unreliable accuracy or tilt too steep) pauses the judgement instead of
 * showing a green "aligned" state.
 */
export function bearingGuidance(
  currentShownDeg: number,
  targetShownDeg: number,
  reliable: boolean,
): BearingGuidance {
  const targetDeg = roundDeg(targetShownDeg);
  if (!reliable || !Number.isFinite(currentShownDeg) || !Number.isFinite(targetShownDeg)) {
    return { kind: 'paused', degrees: 0, targetDeg };
  }
  const diff = shortestDiff(currentShownDeg, targetShownDeg);
  // The judgement uses the raw angle; rounding only shapes the shown number,
  // so 10.4 degrees can never be announced as aligned inside a 10 degree band.
  const absoluteDiff = Math.abs(diff);
  const degrees = Math.round(absoluteDiff);
  if (absoluteDiff <= ALIGN_TOLERANCE_DEG) {
    return { kind: 'aligned', degrees, targetDeg };
  }
  return { kind: diff < 0 ? 'left' : 'right', degrees, targetDeg };
}
