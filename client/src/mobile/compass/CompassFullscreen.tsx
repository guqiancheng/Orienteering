import { useEffect, useRef } from 'react';
import { App } from '@capacitor/app';
import { ArrowLeft, Camera, Lock, Sun, Unlock } from 'lucide-react';
import type { CompassAvailability, CompassReading } from '../native/compass';
import { bindOverlayClose } from './backButton';
import CompassDial from './CompassDial';
import { cardinalZh, padDeg, type BearingGuidance } from './math';
import { describeLockStatus, resolveCompassWarning } from './messages';

export interface CompassFullscreenProps {
  reading: CompassReading | null;
  availability: CompassAvailability | null;
  shownHeading: number | null;
  shownLock: number | null;
  displayAngle: number;
  guidance: BearingGuidance | null;
  canLock: boolean;
  keepAwake: boolean;
  onToggleLock: () => void;
  onToggleKeepAwake: () => void;
  /** Closes the overlay; the caller restores focus to the trigger. */
  onClose: () => void;
}

/**
 * Fullscreen dial overlay. Handles the Android back button and Escape so the
 * runner never loses the race page, and moves focus to the close button on
 * open. Lock, keep-awake and "back to capture" sit in the lower half for
 * one-handed thumb reach. In landscape the dial takes the left column and the
 * body scrolls, so the dial and every button stay reachable on short viewports.
 */
export default function CompassFullscreen({
  reading,
  availability,
  shownHeading,
  shownLock,
  displayAngle,
  guidance,
  canLock,
  keepAwake,
  onToggleLock,
  onToggleKeepAwake,
  onClose,
}: CompassFullscreenProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // Latest close handler without making the subscription depend on it.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useEffect(
    () => bindOverlayClose(App, typeof window === 'undefined' ? null : window, () => onCloseRef.current),
    [],
  );

  const warning = resolveCompassWarning(reading, availability);
  const status = describeLockStatus(guidance, canLock);
  const locked = shownLock !== null;
  const northIsTrue = reading?.northMode === 'true';
  const headingText = shownHeading === null ? '---°' : padDeg(shownHeading);
  const cardinal = shownHeading === null ? '' : cardinalZh(shownHeading);

  const bannerClass =
    status.tone === 'ok'
      ? 'border-mobile-success-border bg-mobile-success-surface text-mobile-success-ink'
      : status.tone === 'warn'
        ? 'border-mobile-warning-border bg-mobile-warning-surface text-mobile-warning'
        : status.tone === 'paused'
          ? 'border-mobile-warning-border bg-mobile-warning-surface text-mobile-warning'
          : 'border-mobile-divider bg-mobile-surface text-mobile-muted';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="全屏指南针"
      className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-mobile-bg text-mobile-ink"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 bg-mobile-primary px-4 py-2.5 text-mobile-on-primary">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-sm font-bold">定向指南针</span>
          <span className="truncate rounded bg-white/20 px-1.5 py-0.5 text-[11px] font-semibold">
            {northIsTrue ? '真北（已离线修正）' : '磁北（与地图正北可能存在偏差）'}
          </span>
        </div>
        <button
          type="button"
          ref={closeButtonRef}
          onClick={onClose}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white/15 px-3 py-1 text-xs font-bold"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          返回打卡
        </button>
      </header>

      {/*
       * Landscape phones leave roughly 300 px of height, so the 240 px dial plus the
       * bottom actions no longer fit and used to be clipped. The body scrolls as a
       * safety net; in landscape the dial moves to its own left column so the whole
       * layout (dial and every button) still fits without scrolling.
       */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="flex min-h-full flex-col justify-between gap-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-3 landscape:grid landscape:grid-cols-[minmax(0,1fr)_minmax(0,44%)] landscape:grid-rows-[auto_1fr] landscape:gap-x-4 landscape:gap-y-2 landscape:pb-[max(0.5rem,env(safe-area-inset-bottom))] landscape:pt-2">
          <div className="space-y-1.5 landscape:col-start-2 landscape:row-start-1">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-mobile-success-ink">
                传感器精度：
                {reading?.accuracy === 'high'
                  ? '高'
                  : reading?.accuracy === 'medium'
                    ? '中'
                    : '低（请画 8 字校准）'}
              </span>
            </div>
            {warning.text ? (
              <p
                role="status"
                className="rounded-lg border border-mobile-warning-border bg-mobile-warning-surface px-3 py-2 text-xs font-medium text-mobile-warning"
              >
                {warning.text}
              </p>
            ) : null}
          </div>

          <div className="flex flex-col items-center gap-1.5 landscape:col-start-1 landscape:row-span-2 landscape:row-start-1 landscape:justify-center">
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-5xl font-extrabold tabular-nums text-mobile-ink landscape:text-4xl">
                {headingText}
              </span>
              <span className="text-lg font-bold text-mobile-primary">{cardinal}</span>
            </div>

            <p
              className={`flex h-8 items-center justify-center rounded-full border px-3.5 text-xs font-bold ${bannerClass}`}
            >
              {status.text}
            </p>

            <div className="relative flex h-[min(240px,38vh)] w-[min(240px,38vh)] shrink-0 items-center justify-center landscape:h-[min(260px,52vh)] landscape:w-[min(260px,52vh)]">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -top-1 left-1/2 z-10 -translate-x-1/2"
                style={{
                  borderLeft: '7px solid transparent',
                  borderRight: '7px solid transparent',
                  borderTop: '12px solid var(--mobile-danger)',
                }}
              />
              <CompassDial
                size={240}
                displayAngle={displayAngle}
                shownHeading={shownHeading}
                shownLock={shownLock}
                // Same freshness / accuracy judgement as the compact card and the lock button.
                reliable={canLock}
                ariaLabel={shownHeading === null ? '指南针读数暂不可用' : `当前朝向 ${headingText}`}
                className="h-full w-full"
              />
            </div>
          </div>

          <div className="space-y-2 landscape:col-start-2 landscape:row-start-2 landscape:self-center">
            <button
              type="button"
              onClick={onToggleLock}
              disabled={!locked && !canLock}
              className={`flex w-full items-center justify-center gap-2 rounded-xl py-3.5 text-sm font-bold shadow-sm transition landscape:py-2.5 ${
                locked
                  ? 'border-2 border-mobile-primary bg-mobile-surface text-mobile-ink'
                  : canLock
                    ? 'bg-mobile-primary text-mobile-on-primary'
                    : 'cursor-not-allowed bg-mobile-surface-2 text-mobile-muted'
              }`}
            >
              {locked ? (
                <>
                  <Unlock size={16} aria-hidden="true" />
                  解锁目标方向（{padDeg(shownLock)}）
                </>
              ) : (
                <>
                  <Lock size={16} aria-hidden="true" />
                  {canLock ? '锁定当前方向' : '暂不可锁定方向'}
                </>
              )}
            </button>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onToggleKeepAwake}
                aria-pressed={keepAwake}
                className={`inline-flex items-center justify-center gap-1 rounded-xl border py-2.5 text-xs font-semibold landscape:py-2 ${
                  keepAwake
                    ? 'border-mobile-warning-border bg-mobile-warning-surface font-bold text-mobile-warning'
                    : 'border-mobile-divider bg-mobile-surface text-mobile-ink'
                }`}
              >
                <Sun size={14} aria-hidden="true" />
                保持亮屏：{keepAwake ? '开' : '关'}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-mobile-divider bg-mobile-surface py-2.5 text-xs font-semibold text-mobile-ink landscape:py-2"
              >
                <Camera size={14} aria-hidden="true" />
                切回拍照打卡
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
