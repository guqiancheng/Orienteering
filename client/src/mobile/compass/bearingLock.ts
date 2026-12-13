import { isReliableCompassReading, type CompassReading } from '../native/compass';
import { applyDeclination, normalizeDeg } from './math';

/**
 * Bearing lock state. The locked direction is always stored against magnetic
 * north; the shown target applies the same declination as the current heading,
 * so switching between magnetic and true north cannot move the physical target.
 */
export interface BearingLockState {
  readonly lockedMagneticBearing: number | null;
}

export const EMPTY_BEARING_LOCK: BearingLockState = { lockedMagneticBearing: null };

/**
 * A new lock is only allowed while the reading is trustworthy: fresh, accurate
 * enough, not over-tilted and carrying a real heading. Unlocking is always allowed.
 */
export function canLockFromReading(
  reading: CompassReading | null | undefined,
  nowMs = Date.now(),
): boolean {
  return Boolean(
    reading &&
      isReliableCompassReading(reading, nowMs) &&
      !reading.tiltTooSteep &&
      (reading.accuracy === 'high' || reading.accuracy === 'medium') &&
      typeof reading.magneticHeading === 'number',
  );
}

export function lockCurrentBearing(magneticHeadingDeg: number): BearingLockState {
  const normalized = normalizeDeg(magneticHeadingDeg);
  if (!Number.isFinite(normalized)) return EMPTY_BEARING_LOCK;
  return { lockedMagneticBearing: normalized };
}

/** Shown target in the current north mode, or null when nothing is locked. */
export function shownLockedBearing(
  state: BearingLockState,
  declinationDeg: number | null,
): number | null {
  if (state.lockedMagneticBearing === null) return null;
  return applyDeclination(state.lockedMagneticBearing, declinationDeg);
}
