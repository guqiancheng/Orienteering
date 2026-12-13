import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createCompassSession,
  type CompassAvailability,
  type CompassReading,
} from '../native/compass';
import { getCachedNonMockFix, type GeoFix } from '../native/location';
import {
  applyDeclination,
  bearingGuidance,
  nextDisplayAngle,
  type BearingGuidance,
} from './math';
import {
  canLockFromReading,
  EMPTY_BEARING_LOCK,
  lockCurrentBearing,
  shownLockedBearing,
  type BearingLockState,
} from './bearingLock';
import {
  applyBearingLockEvent,
  applyUiEvent,
  INITIAL_UI_STATE,
  nextUiAfterLifecycle,
  resolveRaceCompassPlan,
  resumesAfterLifecycle,
  type BearingLockEvent,
  type RaceCompassPlan,
  type RaceCompassUiEvent,
  type RaceCompassUiState,
} from './raceCompassState';

export interface UseRaceCompassInput {
  hasRun: boolean;
  started: boolean;
  inConfirm: boolean;
  cameraBusy: boolean;
  recoveryFailed: boolean;
  dialogOpen: boolean;
  localStopped: boolean;
  /** Identity of the run / start record; a change clears the lock. */
  runKey: string | null;
}

export interface RaceCompassController {
  reading: CompassReading | null;
  availability: CompassAvailability | null;
  plan: RaceCompassPlan;
  ui: RaceCompassUiState;
  lock: BearingLockState;
  shownHeading: number | null;
  shownLock: number | null;
  displayAngle: number;
  guidance: BearingGuidance | null;
  canLock: boolean;
  toggleLock: () => void;
  dispatchUi: (event: RaceCompassUiEvent) => void;
  dispatchLockEvent: (event: BearingLockEvent) => void;
  applyFix: (fix: GeoFix | null) => void;
}

/**
 * Owns the whole race-page compass state. It must stay mounted for the whole
 * page lifetime: hiding the card during photo confirmation may only pause the
 * sensors, never unmount this hook, otherwise a temporary retake would lose
 * the locked bearing.
 */
export function useRaceCompass(input: UseRaceCompassInput): RaceCompassController {
  const [reading, setReading] = useState<CompassReading | null>(null);
  const [availability, setAvailability] = useState<CompassAvailability | null>(null);
  const [ui, setUi] = useState<RaceCompassUiState>(INITIAL_UI_STATE);
  const [lock, setLock] = useState<BearingLockState>(EMPTY_BEARING_LOCK);
  const [displayAngle, setDisplayAngle] = useState(0);

  const readingRef = useRef<CompassReading | null>(null);
  const planRef = useRef<RaceCompassPlan | null>(null);
  const displayRef = useRef<{ angle: number; heading: number | null }>({
    angle: 0,
    heading: null,
  });

  const [session] = useState(() =>
    createCompassSession({
      onReading: (next) => {
        readingRef.current = next;
        setReading(next);
      },
      onLifecycle: (state) => {
        // The native side force-stopped the sensors and cleared keep-screen-on
        // on pause: mirror that so the toggle never shows a stale "on".
        setUi((current) => nextUiAfterLifecycle(current));
        // Resume only when the current page state still wants live readings.
        if (resumesAfterLifecycle(planRef.current?.sensorRunning === true, state)) {
          void session.start(planRef.current?.rateHz);
        }
      },
    }),
  );

  const plan = useMemo(
    () =>
      resolveRaceCompassPlan({
        hasRun: input.hasRun,
        started: input.started,
        inConfirm: input.inConfirm,
        cameraBusy: input.cameraBusy,
        recoveryFailed: input.recoveryFailed,
        dialogOpen: input.dialogOpen,
        localStopped: input.localStopped,
        collapsed: ui.collapsed,
        fullscreen: ui.fullscreen,
      }),
    [
      input.hasRun,
      input.started,
      input.inConfirm,
      input.cameraBusy,
      input.recoveryFailed,
      input.dialogOpen,
      input.localStopped,
      ui.collapsed,
      ui.fullscreen,
    ],
  );

  useEffect(() => {
    planRef.current = plan;
  }, [plan]);

  useEffect(() => {
    // The overlay cannot outlive a hidden / collapsed card; the lock itself is kept.
    if (plan.card !== 'hidden' && plan.card !== 'collapsed') return;
    setUi((current) => (current.fullscreen ? applyUiEvent(current, 'close-fullscreen') : current));
  }, [plan.card]);

  useEffect(() => {
    let cancelled = false;
    void session.getAvailability().then((result) => {
      if (!cancelled) setAvailability(result);
    });
    // A cached real fix is enough to correct true north before the first watch fix arrives.
    const cached = getCachedNonMockFix();
    if (cached) void session.applyLocation(cached);
    return () => {
      cancelled = true;
    };
  }, [session]);

  useEffect(() => {
    if (plan.sensorRunning) {
      void session.start(plan.rateHz);
    } else {
      void session.stop();
    }
  }, [plan.sensorRunning, plan.rateHz, session]);

  useEffect(() => {
    if (plan.allowKeepAwake) return;
    setUi((current) => applyUiEvent(current, 'release-keep-awake'));
  }, [plan.allowKeepAwake]);

  useEffect(() => {
    void session.setKeepScreenOn(ui.keepAwake);
  }, [ui.keepAwake, session]);

  useEffect(() => {
    setLock((current) => applyBearingLockEvent(current, 'run-changed'));
  }, [input.runKey]);

  useEffect(() => {
    if (input.localStopped) {
      setLock((current) => applyBearingLockEvent(current, 'stopped'));
    }
  }, [input.localStopped]);

  useEffect(() => {
    return () => {
      void session.dispose();
    };
  }, [session]);

  const declination = reading && reading.northMode === 'true' ? reading.declinationDeg : null;
  const shownHeading =
    reading && reading.headingValid && reading.magneticHeading !== null
      ? applyDeclination(reading.magneticHeading, declination)
      : null;
  const shownLock = shownLockedBearing(lock, declination);

  useEffect(() => {
    if (shownHeading === null) return;
    const previous = displayRef.current;
    const nextAngle =
      previous.heading === null
        ? shownHeading
        : nextDisplayAngle(previous.angle, previous.heading, shownHeading);
    displayRef.current = { angle: nextAngle, heading: shownHeading };
    setDisplayAngle(nextAngle);
  }, [shownHeading]);

  const guidance = useMemo(() => {
    if (shownLock === null) return null;
    return bearingGuidance(
      shownHeading ?? Number.NaN,
      shownLock,
      Boolean(reading && reading.reliable),
    );
  }, [shownLock, shownHeading, reading]);

  const canLock = canLockFromReading(reading);

  const toggleLock = useCallback(() => {
    setLock((current) => {
      if (current.lockedMagneticBearing !== null) {
        return applyBearingLockEvent(current, 'unlock');
      }
      const latest = readingRef.current;
      if (!canLockFromReading(latest) || !latest || latest.magneticHeading === null) {
        return current;
      }
      return lockCurrentBearing(latest.magneticHeading);
    });
  }, []);

  const dispatchUi = useCallback((event: RaceCompassUiEvent) => {
    setUi((current) => applyUiEvent(current, event));
  }, []);

  const dispatchLockEvent = useCallback((event: BearingLockEvent) => {
    setLock((current) => applyBearingLockEvent(current, event));
  }, []);

  const applyFix = useCallback(
    (fix: GeoFix | null) => {
      void session.applyLocation(fix);
    },
    [session],
  );

  return {
    reading,
    availability,
    plan,
    ui,
    lock,
    shownHeading,
    shownLock,
    displayAngle,
    guidance,
    canLock,
    toggleLock,
    dispatchUi,
    dispatchLockEvent,
    applyFix,
  };
}
