import { COMPASS_FULLSCREEN_RATE_HZ, COMPASS_INLINE_RATE_HZ } from '../native/compass';
import { EMPTY_BEARING_LOCK, type BearingLockState } from './bearingLock';

/**
 * Lock lifecycle. Clearing events are explicit page facts instead of fragile
 * `currentSeq` bookkeeping, and nothing here touches the race store.
 */
export type BearingLockEvent =
  | 'unlock'
  | 'confirm-success'
  | 'manual-navigate'
  | 'run-changed'
  | 'stopped'
  | 'retake'
  | 'cancel-capture'
  | 'close-fullscreen'
  | 'collapse';

/** Events that drop the locked target. */
export const CLEARING_LOCK_EVENTS: readonly BearingLockEvent[] = [
  'unlock',
  'confirm-success',
  'manual-navigate',
  'run-changed',
  'stopped',
];

/** Events that must keep the locked target (temporary interruptions only). */
export const RETAINING_LOCK_EVENTS: readonly BearingLockEvent[] = [
  'retake',
  'cancel-capture',
  'close-fullscreen',
  'collapse',
];

export function applyBearingLockEvent(
  state: BearingLockState,
  event: BearingLockEvent,
): BearingLockState {
  return (CLEARING_LOCK_EVENTS as readonly string[]).includes(event) ? EMPTY_BEARING_LOCK : state;
}

export interface RaceCompassUiState {
  collapsed: boolean;
  fullscreen: boolean;
  keepAwake: boolean;
}

export const INITIAL_UI_STATE: RaceCompassUiState = {
  collapsed: false,
  fullscreen: false,
  keepAwake: false,
};

export type RaceCompassUiEvent =
  | 'collapse'
  | 'expand'
  | 'open-fullscreen'
  | 'close-fullscreen'
  | 'toggle-keep-awake'
  | 'release-keep-awake'
  | 'reset';

export function applyUiEvent(state: RaceCompassUiState, event: RaceCompassUiEvent): RaceCompassUiState {
  switch (event) {
    case 'collapse':
      // Collapsing stops the sensors, so the screen no longer needs to stay on.
      return { collapsed: true, fullscreen: false, keepAwake: false };
    case 'expand':
      return { ...state, collapsed: false };
    case 'open-fullscreen':
      return { ...state, fullscreen: true };
    case 'close-fullscreen':
      return { ...state, fullscreen: false };
    case 'toggle-keep-awake':
      return { ...state, keepAwake: !state.keepAwake };
    case 'release-keep-awake':
      return state.keepAwake ? { ...state, keepAwake: false } : state;
    case 'reset':
      return INITIAL_UI_STATE;
    default:
      return state;
  }
}

export interface RaceCompassPageInput {
  hasRun: boolean;
  started: boolean;
  inConfirm: boolean;
  /** Camera is being launched: keep the card slot, pause the sensors. */
  cameraBusy: boolean;
  /** Photo lost / recovery failed: recovery actions take priority over the compass. */
  recoveryFailed: boolean;
  /** Stop / abandon confirmation dialog is open. */
  dialogOpen: boolean;
  localStopped: boolean;
  collapsed: boolean;
  fullscreen: boolean;
}

export type CompassCardMode = 'hidden' | 'placeholder' | 'collapsed' | 'inline' | 'fullscreen';

export interface RaceCompassPlan {
  card: CompassCardMode;
  sensorRunning: boolean;
  /** 0 when the sensors must stay stopped. */
  rateHz: number;
  allowKeepAwake: boolean;
  interactionPaused: boolean;
}

const STOPPED_PLAN: RaceCompassPlan = {
  card: 'hidden',
  sensorRunning: false,
  rateHz: 0,
  allowKeepAwake: false,
  interactionPaused: false,
};

/**
 * Maps the race page state to the compass behaviour matrix:
 * hidden + sensors stopped for no run / not started / stopped / pending
 * confirmation / recovery failure, placeholder while the camera is launching,
 * collapsed strip when the runner folds the card, inline 10-15 Hz by default
 * and fullscreen 20-25 Hz.
 */
export function resolveRaceCompassPlan(input: RaceCompassPageInput): RaceCompassPlan {
  if (!input.hasRun || !input.started || input.localStopped) return STOPPED_PLAN;
  if (input.inConfirm || input.recoveryFailed) return STOPPED_PLAN;
  if (input.collapsed) return { ...STOPPED_PLAN, card: 'collapsed' };
  const card: CompassCardMode = input.fullscreen ? 'fullscreen' : 'inline';
  if (input.cameraBusy) {
    return {
      card: input.fullscreen ? 'fullscreen' : 'placeholder',
      sensorRunning: false,
      rateHz: 0,
      allowKeepAwake: false,
      interactionPaused: true,
    };
  }
  if (input.dialogOpen) {
    return {
      card,
      sensorRunning: false,
      rateHz: 0,
      allowKeepAwake: false,
      interactionPaused: true,
    };
  }
  return {
    card,
    sensorRunning: true,
    rateHz: input.fullscreen ? COMPASS_FULLSCREEN_RATE_HZ : COMPASS_INLINE_RATE_HZ,
    allowKeepAwake: true,
    interactionPaused: false,
  };
}
