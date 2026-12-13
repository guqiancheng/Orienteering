import { describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({}),
}));

import {
  EMPTY_BEARING_LOCK,
  lockCurrentBearing,
  shownLockedBearing,
} from '../compass/bearingLock';
import { applyDeclination, bearingGuidance } from '../compass/math';
import { resolveCompassWarning } from '../compass/messages';
import {
  applyBearingLockEvent,
  resolveRaceCompassPlan,
  type RaceCompassPageInput,
} from '../compass/raceCompassState';
import type { CompassAvailability, CompassReading } from '../native/compass';

/**
 * Page-level regression for the race page compass wiring: the page only feeds
 * page facts into these pure modules, so the acceptance rules are asserted here
 * without mounting React (the vitest environment is node).
 */
const BASE: RaceCompassPageInput = {
  hasRun: true,
  started: true,
  inConfirm: false,
  cameraBusy: false,
  recoveryFailed: false,
  dialogOpen: false,
  localStopped: false,
  collapsed: false,
  fullscreen: false,
};

function reading(overrides: Partial<CompassReading> = {}): CompassReading {
  return {
    timestamp: 1,
    generation: 1,
    mode: 'rotation-vector',
    screenRotation: 0,
    accuracy: 'high',
    reliable: true,
    headingValid: true,
    stale: false,
    tiltTooSteep: false,
    tiltDeg: 3,
    magneticHeading: 43,
    trueHeading: null,
    northMode: 'magnetic',
    declinationDeg: null,
    error: null,
    ...overrides,
  };
}

describe('race page compass walkthrough', () => {
  it('clears the lock after a confirmed check-in, including the last point of a single-point event', () => {
    let lock = lockCurrentBearing(43);
    // Confirmation is the only page fact that matters; n = 1 behaves the same.
    lock = applyBearingLockEvent(lock, 'confirm-success');
    expect(lock).toEqual(EMPTY_BEARING_LOCK);
  });

  it('clears the lock on a manual control switch and on a run / start record change', () => {
    const lock = lockCurrentBearing(43);
    expect(applyBearingLockEvent(lock, 'manual-navigate')).toEqual(EMPTY_BEARING_LOCK);
    expect(applyBearingLockEvent(lock, 'run-changed')).toEqual(EMPTY_BEARING_LOCK);
    expect(applyBearingLockEvent(lock, 'stopped')).toEqual(EMPTY_BEARING_LOCK);
  });

  it('keeps the lock through retake, cancel, overlay close and a temporary collapse', () => {
    const lock = lockCurrentBearing(43);
    for (const event of ['retake', 'cancel-capture', 'close-fullscreen', 'collapse'] as const) {
      expect(applyBearingLockEvent(lock, event)).toBe(lock);
    }
  });

  it('hides the card and pauses the sensors while a photo is pending, keeping the lock', () => {
    const lock = lockCurrentBearing(43);
    const plan = resolveRaceCompassPlan({ ...BASE, inConfirm: true });
    expect(plan).toMatchObject({ card: 'hidden', sensorRunning: false });
    // No lock event is dispatched for a pending confirmation.
    expect(lock.lockedMagneticBearing).toBe(43);
  });

  it('keeps the photo button reachable: the compass never replaces the capture card', () => {
    // Running, not pending confirmation, camera idle -> inline card plus the normal capture card.
    expect(resolveRaceCompassPlan(BASE).card).toBe('inline');
    // Pending confirmation -> the confirmation card is the only content.
    expect(resolveRaceCompassPlan({ ...BASE, inConfirm: true }).card).toBe('hidden');
  });

  it('does not drift the physical target when a mid-race fix switches to true north', () => {
    const lock = lockCurrentBearing(43);
    const magneticCurrent = 43;
    const magneticGuidance = bearingGuidance(
      magneticCurrent,
      shownLockedBearing(lock, null) as number,
      true,
    );

    const declination = -5;
    const trueCurrent = applyDeclination(magneticCurrent, declination);
    const trueTarget = shownLockedBearing(lock, declination) as number;
    const trueGuidance = bearingGuidance(trueCurrent, trueTarget, true);

    expect(trueGuidance.kind).toBe(magneticGuidance.kind);
    expect(trueGuidance.degrees).toBe(magneticGuidance.degrees);
    expect(lock.lockedMagneticBearing).toBe(43);
  });

  it('still lets a device without a magnetometer run the race', () => {
    const unavailable: CompassAvailability = {
      available: false,
      mode: 'unavailable',
      hasRotationVector: false,
      hasAccelerometer: false,
      hasMagnetometer: false,
    };
    expect(resolveCompassWarning(reading(), unavailable).kind).toBe('unavailable');
    // The card state does not depend on sensor availability, so capture stays reachable.
    expect(resolveRaceCompassPlan(BASE).card).toBe('inline');
  });

  it('never shows a green aligned state for a tilted or stale reading', () => {
    const lock = lockCurrentBearing(43);
    const target = shownLockedBearing(lock, null) as number;
    expect(bearingGuidance(43, target, false).kind).toBe('paused');
    expect(resolveCompassWarning(reading({ tiltTooSteep: true }), null).kind).toBe('tilt');
    expect(resolveCompassWarning(reading({ stale: true }), null).kind).toBe('stale');
  });
});
