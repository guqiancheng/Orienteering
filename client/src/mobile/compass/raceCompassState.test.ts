import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({}),
}));

import { COMPASS_FULLSCREEN_RATE_HZ, COMPASS_INLINE_RATE_HZ } from '../native/compass';
import { EMPTY_BEARING_LOCK, lockCurrentBearing } from './bearingLock';
import {
  applyBearingLockEvent,
  applyUiEvent,
  CLEARING_LOCK_EVENTS,
  INITIAL_UI_STATE,
  resolveRaceCompassPlan,
  RETAINING_LOCK_EVENTS,
  type RaceCompassPageInput,
} from './raceCompassState';

const RUNNING: RaceCompassPageInput = {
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

beforeEach(() => {
  vi.clearAllMocks();
});

describe('race page state matrix', () => {
  it('hides the card and stops the sensors without a run, before the start or after stopping', () => {
    expect(resolveRaceCompassPlan({ ...RUNNING, hasRun: false })).toMatchObject({
      card: 'hidden',
      sensorRunning: false,
      rateHz: 0,
    });
    expect(resolveRaceCompassPlan({ ...RUNNING, started: false })).toMatchObject({
      card: 'hidden',
      sensorRunning: false,
    });
    expect(resolveRaceCompassPlan({ ...RUNNING, localStopped: true })).toMatchObject({
      card: 'hidden',
      sensorRunning: false,
      allowKeepAwake: false,
    });
  });

  it('hides the card while a photo is pending or recovery failed, without touching the lock', () => {
    expect(resolveRaceCompassPlan({ ...RUNNING, inConfirm: true })).toMatchObject({
      card: 'hidden',
      sensorRunning: false,
    });
    expect(resolveRaceCompassPlan({ ...RUNNING, recoveryFailed: true })).toMatchObject({
      card: 'hidden',
      sensorRunning: false,
    });
  });

  it('keeps a placeholder while the camera is launching so the page cannot jump', () => {
    expect(resolveRaceCompassPlan({ ...RUNNING, cameraBusy: true })).toMatchObject({
      card: 'placeholder',
      sensorRunning: false,
      interactionPaused: true,
    });
  });

  it('pauses sensors and interaction while a stop / abandon dialog is open', () => {
    expect(resolveRaceCompassPlan({ ...RUNNING, dialogOpen: true })).toMatchObject({
      card: 'inline',
      sensorRunning: false,
      interactionPaused: true,
    });
  });

  it('stops the sensors and releases keep-awake when the runner collapses the card', () => {
    expect(resolveRaceCompassPlan({ ...RUNNING, collapsed: true })).toMatchObject({
      card: 'collapsed',
      sensorRunning: false,
      rateHz: 0,
      allowKeepAwake: false,
    });
  });

  it('runs the inline card at 10-15 Hz and the fullscreen dial at 20-25 Hz', () => {
    const inline = resolveRaceCompassPlan(RUNNING);
    expect(inline).toMatchObject({ card: 'inline', sensorRunning: true, allowKeepAwake: true });
    expect(inline.rateHz).toBe(COMPASS_INLINE_RATE_HZ);
    expect(inline.rateHz).toBeGreaterThanOrEqual(10);
    expect(inline.rateHz).toBeLessThanOrEqual(15);

    const fullscreen = resolveRaceCompassPlan({ ...RUNNING, fullscreen: true });
    expect(fullscreen).toMatchObject({ card: 'fullscreen', sensorRunning: true });
    expect(fullscreen.rateHz).toBe(COMPASS_FULLSCREEN_RATE_HZ);
    expect(fullscreen.rateHz).toBeGreaterThanOrEqual(20);
    expect(fullscreen.rateHz).toBeLessThanOrEqual(25);
  });
});

describe('bearing lock lifecycle', () => {
  const locked = lockCurrentBearing(120);

  it('clears the lock on unlock, confirmed check-in, manual navigation, run change and stop', () => {
    for (const event of CLEARING_LOCK_EVENTS) {
      expect(applyBearingLockEvent(locked, event)).toEqual(EMPTY_BEARING_LOCK);
    }
  });

  it('keeps the lock on retake, cancel, closing the overlay and collapsing', () => {
    for (const event of RETAINING_LOCK_EVENTS) {
      expect(applyBearingLockEvent(locked, event)).toBe(locked);
    }
  });
});

describe('ui state', () => {
  it('releases keep-awake and closes the overlay when collapsing', () => {
    const state = { collapsed: false, fullscreen: true, keepAwake: true };
    expect(applyUiEvent(state, 'collapse')).toEqual({
      collapsed: true,
      fullscreen: false,
      keepAwake: false,
    });
  });

  it('keeps keep-awake and the lock when only the overlay closes', () => {
    const state = { collapsed: false, fullscreen: true, keepAwake: true };
    expect(applyUiEvent(state, 'close-fullscreen')).toEqual({
      collapsed: false,
      fullscreen: false,
      keepAwake: true,
    });
  });

  it('toggles and releases keep-awake explicitly', () => {
    const on = applyUiEvent(INITIAL_UI_STATE, 'toggle-keep-awake');
    expect(on.keepAwake).toBe(true);
    expect(applyUiEvent(on, 'release-keep-awake').keepAwake).toBe(false);
    expect(applyUiEvent(on, 'toggle-keep-awake').keepAwake).toBe(false);
  });
});
