import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Compass } from 'lucide-react';
import {
  createCompassSession,
  type CompassAvailability,
  type CompassReading,
} from '../native/compass';
import { getCachedNonMockFix } from '../native/location';
import CompassDial from './CompassDial';
import { applyDeclination, cardinalZh, nextDisplayAngle, padDeg } from './math';
import { describeAccuracy, resolveCompassWarning } from './messages';
import { resumesAfterLifecycle } from './raceCompassState';

const CALIBRATION_HINT = '如使用磁吸手机壳/支架，请取下后画 8 字校准。';

/**
 * Pre-race compass self-check. Collapsed by default (sensors stopped); expanding
 * starts a short live check so the runner can see whether the device has a
 * usable sensor and whether it needs calibration.
 */
export default function LobbyCompassCard() {
  const [expanded, setExpanded] = useState(false);
  const [reading, setReading] = useState<CompassReading | null>(null);
  const [availability, setAvailability] = useState<CompassAvailability | null>(null);
  const [displayAngle, setDisplayAngle] = useState(0);
  const previousHeadingRef = useRef<number | null>(null);
  const expandedRef = useRef(false);
  const [session] = useState(() =>
    createCompassSession({
      onReading: (next) => {
        setReading(next);
        if (!next.headingValid || next.magneticHeading === null) return;
        const shown = applyDeclination(
          next.magneticHeading,
          next.northMode === 'true' ? next.declinationDeg : null,
        );
        const previous = previousHeadingRef.current;
        setDisplayAngle((current) =>
          previous === null ? shown : nextDisplayAngle(current, previous, shown),
        );
        previousHeadingRef.current = shown;
      },
      onLifecycle: (state) => {
        // The native side stops the sensors in the background; only a self-check
        // that is still expanded picks up again when the runner comes back.
        if (resumesAfterLifecycle(expandedRef.current, state)) {
          void session.start();
        }
      },
    }),
  );

  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);

  useEffect(() => {
    let cancelled = false;
    void session.getAvailability().then((result) => {
      if (!cancelled) setAvailability(result);
    });
    return () => {
      cancelled = true;
    };
  }, [session]);

  useEffect(() => {
    if (expanded) {
      void session.start();
      const cached = getCachedNonMockFix();
      if (cached) void session.applyLocation(cached);
    } else {
      void session.stop();
      setReading(null);
      setDisplayAngle(0);
      previousHeadingRef.current = null;
    }
  }, [expanded, session]);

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
  const warning = resolveCompassWarning(reading, availability);
  const northIsTrue = reading?.northMode === 'true';

  return (
    <section className="rounded-2xl border border-mobile-divider bg-mobile-surface p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Compass size={18} className="text-mobile-primary" aria-hidden="true" />
          <h2 className="text-base font-bold text-mobile-ink">赛前指南针自检与校准</h2>
        </div>
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          className="inline-flex items-center gap-1 rounded-lg border border-mobile-divider bg-mobile-surface-2 px-3 py-1.5 text-xs font-semibold text-mobile-ink"
        >
          {expanded ? (
            <>
              <ChevronUp size={14} aria-hidden="true" />
              收起
            </>
          ) : (
            <>
              <ChevronDown size={14} aria-hidden="true" />
              展开自检
            </>
          )}
        </button>
      </div>

      {expanded ? (
        <div className="mt-3 space-y-3">
          <p className="rounded-lg bg-mobile-surface-2 p-3 text-sm leading-6 text-mobile-muted">
            {CALIBRATION_HINT}
          </p>

          {availability && !availability.available ? (
            <p className="rounded-lg border border-mobile-warning-border bg-mobile-warning-surface px-3 py-2 text-xs font-medium text-mobile-warning">
              当前设备没有可用的指南针传感器，请使用实体指北针。
            </p>
          ) : (
            <div className="flex items-center gap-3">
              <div className="relative flex h-[124px] w-[124px] shrink-0 items-center justify-center rounded-full border border-mobile-divider bg-mobile-surface-2">
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute left-1/2 top-0 z-10 -translate-x-1/2"
                  style={{
                    borderLeft: '5px solid transparent',
                    borderRight: '5px solid transparent',
                    borderTop: '8px solid var(--mobile-danger)',
                  }}
                />
                <CompassDial
                  size={160}
                  displayAngle={displayAngle}
                  shownHeading={shownHeading}
                  shownLock={null}
                  reliable={Boolean(reading?.reliable)}
                  ariaLabel={shownHeading === null ? '指南针读数暂不可用' : `当前朝向 ${padDeg(shownHeading)}`}
                  className="h-[120px] w-[120px]"
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-1.5">
                  <span className="font-mono text-3xl font-extrabold leading-none tabular-nums text-mobile-ink">
                    {shownHeading === null ? '---°' : padDeg(shownHeading)}
                  </span>
                  <span className="text-sm font-bold text-mobile-primary">
                    {shownHeading === null ? '' : cardinalZh(shownHeading)}
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                      northIsTrue ? 'bg-mobile-success-surface text-mobile-success-ink' : 'bg-mobile-warning-surface text-mobile-warning'
                    }`}
                  >
                    {northIsTrue ? '真北' : '磁北'}
                  </span>
                  <span className="rounded bg-mobile-success-surface px-1.5 py-0.5 text-[11px] font-semibold text-mobile-muted">
                    {describeAccuracy(reading)}
                  </span>
                </div>
              </div>
            </div>
          )}

          {warning.text ? (
            <p
              role="status"
              className="rounded-lg border border-mobile-warning-border bg-mobile-warning-surface px-3 py-2 text-xs font-medium text-mobile-warning"
            >
              {warning.text}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="mt-2 text-sm leading-6 text-mobile-muted">
          展开后可检查本机指南针是否可用、是否需要校准。默认收起以节省电量。
        </p>
      )}
    </section>
  );
}
