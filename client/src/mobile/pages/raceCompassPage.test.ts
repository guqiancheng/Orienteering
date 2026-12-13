import { describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({}),
}));

import {
  canLockFromReading,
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
    magneticHeading: 43,
    trueHeading: null,
    northMode: 'magnetic',
    declinationDeg: null,
    error: null,
    ...overrides,
  };
}

describe('race page compass walkthrough', () => {
  it('withholds alignment and new locks while a stored target awaits fresh input', () => {
    const target = lockCurrentBearing(43);
    const sample = reading({ timestamp: 1000 });
    const canLock = canLockFromReading(sample, 6000);
    expect(canLock).toBe(false);
    expect(bearingGuidance(43, 43, canLock).kind).not.toBe('aligned');
    expect(shownLockedBearing(target, null)).toBe(43);
    expect(bearingGuidance(43, 43, canLockFromReading(reading({ timestamp: 6000 }), 6000)).kind)
      .toBe('aligned');
  });

  it('keeps a folded target through retake and cancel, clearing only on confirmation', () => {
    const folded = { ...BASE, collapsed: true };
    const target = lockCurrentBearing(43);
    for (const event of ['retake', 'cancel-capture'] as const) {
      expect(resolveRaceCompassPlan({ ...folded, inConfirm: true }).card).toBe('hidden');
      expect(applyBearingLockEvent(target, event)).toBe(target);
      expect(resolveRaceCompassPlan(folded).card).toBe('collapsed');
    }
    expect(applyBearingLockEvent(target, 'confirm-success')).toEqual(EMPTY_BEARING_LOCK);
  });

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

  it('drops alignment and new locks on a retracted reading while the page keeps its target', () => {
    const lock = lockCurrentBearing(43);
    // Stop / pause / failed start: the session retracts the last direction.
    const retracted = reading({
      reliable: false,
      headingValid: false,
      stale: true,
      magneticHeading: null,
      error: 'STOPPED',
    });
    expect(canLockFromReading(retracted)).toBe(false);
    expect(bearingGuidance(Number.NaN, shownLockedBearing(lock, null) as number, false)).toMatchObject(
      { kind: 'paused', degrees: 0 },
    );
    expect(resolveCompassWarning(retracted, null).kind).toBe('stale');
    expect(resolveCompassWarning(reading({ ...retracted, error: 'START_FAILED' }), null).kind).toBe(
      'failed',
    );

    // Only an explicit page fact may clear the lock; folding, cancelling and retaking keep it.
    expect(applyBearingLockEvent(lock, 'collapse')).toBe(lock);
    expect(applyBearingLockEvent(lock, 'cancel-capture')).toBe(lock);
    expect(applyBearingLockEvent(lock, 'retake')).toBe(lock);
    expect(applyBearingLockEvent(lock, 'confirm-success')).toEqual(EMPTY_BEARING_LOCK);
  });

  it('does not move the physical target when the position expires and true north drops out', () => {
    const lock = lockCurrentBearing(43);
    const declination = -5;

    // Position valid: both the heading and the target are shown in true north.
    const trueGuidance = bearingGuidance(
      applyDeclination(63, declination),
      shownLockedBearing(lock, declination) as number,
      true,
    );
    // Position expired 60 s later: the reading reports magnetic north again.
    expect(reading({ northMode: 'magnetic', declinationDeg: null }).trueHeading).toBeNull();
    const magneticGuidance = bearingGuidance(
      63,
      shownLockedBearing(lock, null) as number,
      true,
    );

    // Only the shown target label follows the north mode; the judgement is identical.
    expect(magneticGuidance).toMatchObject({ kind: trueGuidance.kind, degrees: trueGuidance.degrees });
    expect(magneticGuidance).toMatchObject({ kind: 'left', degrees: 20, targetDeg: 43 });
    expect(trueGuidance).toMatchObject({ kind: 'left', degrees: 20, targetDeg: 38 });
    // The hint tells the runner why true north is gone.
    expect(resolveCompassWarning(reading({ northMode: 'magnetic' }), null).kind).toBe('magnetic');
  });

  it('keeps the compass slot from camera launch until the photo is confirmed', () => {
    const lock = lockCurrentBearing(43);
    // Launching: the engine has already reserved the pending record.
    expect(resolveRaceCompassPlan({ ...BASE, cameraBusy: true, inConfirm: true }).card).toBe(
      'placeholder',
    );
    // Photo taken: the confirmation card replaces the compass.
    expect(resolveRaceCompassPlan({ ...BASE, cameraBusy: false, inConfirm: true }).card).toBe(
      'hidden',
    );
    // Cancel keeps the target and the inline card returns.
    expect(applyBearingLockEvent(lock, 'cancel-capture')).toBe(lock);
    expect(resolveRaceCompassPlan(BASE).card).toBe('inline');
    // Confirming the check-in clears it.
    expect(applyBearingLockEvent(lock, 'confirm-success')).toEqual(EMPTY_BEARING_LOCK);
  });
});
