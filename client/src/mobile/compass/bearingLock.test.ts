import { describe, expect, it } from 'vitest';
import type { CompassReading } from '../native/compass';
import {
  canLockFromReading,
  EMPTY_BEARING_LOCK,
  lockCurrentBearing,
  shownLockedBearing,
} from './bearingLock';
import { applyDeclination, bearingGuidance } from './math';

function reading(overrides: Partial<CompassReading> = {}): CompassReading {
  return {
    timestamp: Date.now(),
    generation: 1,
    mode: 'rotation-vector',
    screenRotation: 0,
    accuracy: 'high',
    reliable: true,
    headingValid: true,
    stale: false,
    tiltTooSteep: false,
    tiltDeg: 3,
    magneticHeading: 10,
    trueHeading: null,
    northMode: 'magnetic',
    declinationDeg: null,
    error: null,
    ...overrides,
  };
}

describe('canLockFromReading', () => {
  it('checks age again at tap time even before the watchdog runs', () => {
    const sample = reading({ timestamp: 1000 });
    // One freshness window for the whole app: the same 1500 ms the stale watchdog uses.
    expect(canLockFromReading(sample, 2500)).toBe(true);
    expect(canLockFromReading(sample, 2501)).toBe(false);
    expect(canLockFromReading(sample, 999)).toBe(false);
  });

  it('only allows a new lock on a fresh, accurate, level reading', () => {
    expect(canLockFromReading(reading())).toBe(true);
    expect(canLockFromReading(reading({ stale: true }))).toBe(false);
    expect(canLockFromReading(reading({ tiltTooSteep: true }))).toBe(false);
    expect(canLockFromReading(reading({ accuracy: 'low' }))).toBe(false);
    expect(canLockFromReading(reading({ reliable: false }))).toBe(false);
    expect(canLockFromReading(reading({ headingValid: false, magneticHeading: null }))).toBe(false);
    expect(canLockFromReading(null)).toBe(false);
  });
});

describe('magnetic-base lock', () => {
  it('stores the locked direction normalized against magnetic north', () => {
    expect(lockCurrentBearing(370).lockedMagneticBearing).toBe(10);
    expect(lockCurrentBearing(-5).lockedMagneticBearing).toBe(355);
    expect(lockCurrentBearing(Number.NaN)).toEqual(EMPTY_BEARING_LOCK);
  });

  it('keeps the physical target when the north mode switches to true north', () => {
    const lock = lockCurrentBearing(10);

    // Magnetic mode: nothing to correct.
    expect(shownLockedBearing(lock, null)).toBe(10);

    // True north arrives: current heading and target shift by the same declination.
    const declination = -5;
    const shownTarget = shownLockedBearing(lock, declination);
    const shownHeading = applyDeclination(10, declination);
    expect(shownTarget).toBe(5);
    expect(shownHeading).toBe(5);
    expect(bearingGuidance(shownHeading, shownTarget as number, true).kind).toBe('aligned');

    // The stored physical direction never moved.
    expect(lock.lockedMagneticBearing).toBe(10);
  });

  it('returns null when nothing is locked', () => {
    expect(shownLockedBearing(EMPTY_BEARING_LOCK, -5)).toBeNull();
  });
});

describe('accuracy recovery judgement', () => {
  it('pauses the correction while accuracy is still unreliable', () => {
    const unreliable = reading({ accuracy: 'unreliable', reliable: false, magneticHeading: 0 });
    expect(canLockFromReading(unreliable)).toBe(false);
    expect(bearingGuidance(0, 0, canLockFromReading(unreliable)).kind).toBe('paused');
  });

  it('judges the recovered frame by its real direction instead of the old north tail', () => {
    // The native side rebuilds its smoother before the first reliable frame, so JS receives the
    // measured east heading instead of a north/east blend. A north-ish target must therefore
    // report a correction, never the green aligned state.
    const recoveredEast = reading({ accuracy: 'medium', reliable: true, magneticHeading: 90 });
    expect(canLockFromReading(recoveredEast)).toBe(true);
    const eastGuidance = bearingGuidance(
      recoveredEast.magneticHeading as number,
      60,
      canLockFromReading(recoveredEast),
    );
    expect(eastGuidance.kind).toBe('left');
    expect(eastGuidance.degrees).toBe(30);

    // A due-south recovery is the worst case: it must not be judged against north either.
    const recoveredSouth = reading({ accuracy: 'high', reliable: true, magneticHeading: 180 });
    expect(canLockFromReading(recoveredSouth)).toBe(true);
    expect(bearingGuidance(180, 0, canLockFromReading(recoveredSouth)).kind).not.toBe('aligned');
  });

  it('keeps the magnetic lock across an accuracy drop and resumes after recovery', () => {
    const lock = lockCurrentBearing(60);
    const unreliable = reading({ accuracy: 'low', reliable: false });
    const shownLock = shownLockedBearing(lock, null);
    expect(shownLock).toBe(60);
    expect(bearingGuidance(90, shownLock as number, canLockFromReading(unreliable)).kind).toBe(
      'paused',
    );

    const recovered = reading({ accuracy: 'high', reliable: true, magneticHeading: 90 });
    expect(canLockFromReading(recovered)).toBe(true);
    const guidance = bearingGuidance(90, shownLock as number, canLockFromReading(recovered));
    expect(guidance.kind).toBe('left');
    // The physical target never moved while the judgement was paused.
    expect(lock.lockedMagneticBearing).toBe(60);
  });
});
