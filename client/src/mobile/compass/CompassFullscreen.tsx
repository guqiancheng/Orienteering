import { useEffect, useRef } from 'react';
import { App } from '@capacitor/app';
import { ArrowLeft, Camera, Lock, Sun, Unlock } from 'lucide-react';
import type { CompassAvailability, CompassReading } from '../native/compass';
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
 * one-handed thumb reach.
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

  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let handle: { remove: () => Promise<void> } | null = null;
    void App.addListener('backButton', () => {
      onClose();
    })
      .then((listener) => {
        if (cancelled) {
          void listener.remove();
        } else {
          handle = listener;
        }
      })
      .catch(() => undefined);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
      if (handle) void handle.remove();
    };
  }, [onClose]);

  const warning = resolveCompassWarning(reading, availability);
  const status = describeLockStatus(guidance, canLock);
  const locked = shownLock !== null;
  const northIsTrue = reading?.northMode === 'true';
  const headingText = shownHeading === null ? '---°' : padDeg(shownHeading);
  const cardinal = shownHeading === null ? '' : cardinalZh(shownHeading);

  const bannerClass =
    status.tone === 'ok'
      ? 'border-[#16A34A]/40 bg-[#DCFCE7] text-[#166534]'
      : status.tone === 'warn'
        ? 'border-[#EA580C]/40 bg-[#FFEDD5] text-[#9A3412]'
        : status.tone === 'paused'
          ? 'border-[#F59E0B]/40 bg-[#FEF3C7] text-[#92400E]'
          : 'border-[#C8D3C9] bg-white text-[#465F59]';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="全屏指南针"
      className="fixed inset-0 z-50 flex flex-col bg-[#F4F6EF] text-[#172E2A]"
    >
      <header className="flex items-center justify-between bg-[#185B48] px-4 py-3 text-white">
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold">定向指南针</span>
          <span className="rounded bg-white/20 px-1.5 py-0.5 text-[11px] font-semibold">
            {northIsTrue ? '真北（已离线修正）' : '磁北（与地图正北可能存在偏差）'}
          </span>
        </div>
        <button
          type="button"
          ref={closeButtonRef}
          onClick={onClose}
          className="inline-flex items-center gap-1 rounded-lg bg-white/15 px-3 py-1 text-xs font-bold"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          返回打卡
        </button>
      </header>

      <div className="flex flex-1 flex-col justify-between p-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-[#14513C]">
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
              className="rounded-lg border border-[#F59E0B]/40 bg-[#FEF3C7] px-3 py-2 text-xs font-medium text-[#92400E]"
            >
              {warning.text}
            </p>
          ) : null}
        </div>

        <div className="my-2 flex flex-col items-center">
          <div className="mb-2 flex items-baseline gap-2">
            <span className="text-5xl font-extrabold tabular-nums text-[#172E2A]">{headingText}</span>
            <span className="text-lg font-bold text-[#185B48]">{cardinal}</span>
          </div>

          <p
            className={`mb-2 flex h-8 items-center justify-center rounded-full border px-3.5 text-xs font-bold ${bannerClass}`}
          >
            {status.text}
          </p>

          <div className="relative flex h-[240px] w-[240px] items-center justify-center">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-1 left-1/2 z-10 -translate-x-1/2"
              style={{
                borderLeft: '7px solid transparent',
                borderRight: '7px solid transparent',
                borderTop: '12px solid #DC2626',
              }}
            />
            <CompassDial
              size={240}
              displayAngle={displayAngle}
              shownHeading={shownHeading}
              shownLock={shownLock}
              reliable={Boolean(reading?.reliable)}
              ariaLabel={shownHeading === null ? '指南针读数暂不可用' : `当前朝向 ${headingText}`}
              className="h-[232px] w-[232px]"
            />
          </div>
        </div>

        <div className="space-y-2">
          <button
            type="button"
            onClick={onToggleLock}
            disabled={!locked && !canLock}
            className={`flex w-full items-center justify-center gap-2 rounded-xl py-3.5 text-sm font-bold shadow-sm transition ${
              locked
                ? 'border-2 border-[#185B48] bg-white text-[#172E2A]'
                : canLock
                  ? 'bg-[#185B48] text-white'
                  : 'cursor-not-allowed bg-[#CBD5E1] text-[#64748B]'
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
              className={`inline-flex items-center justify-center gap-1 rounded-xl border py-2.5 text-xs font-semibold ${
                keepAwake
                  ? 'border-[#F59E0B] bg-[#FEF3C7] font-bold text-[#92400E]'
                  : 'border-[#C8D3C9] bg-white text-[#172E2A]'
              }`}
            >
              <Sun size={14} aria-hidden="true" />
              保持亮屏：{keepAwake ? '开' : '关'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center justify-center gap-1 rounded-xl border border-[#C8D3C9] bg-white py-2.5 text-xs font-semibold text-[#172E2A]"
            >
              <Camera size={14} aria-hidden="true" />
              切回拍照打卡
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
