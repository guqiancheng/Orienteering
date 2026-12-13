import type { RefObject } from 'react';
import { Lock, Maximize2, Minimize2, Sun, Unlock } from 'lucide-react';
import type { CompassAvailability, CompassReading } from '../native/compass';
import CompassDial from './CompassDial';
import { cardinalZh, padDeg, type BearingGuidance } from './math';
import { describeAccuracy, describeLockStatus, resolveCompassWarning } from './messages';

export interface CompassCardProps {
  mode: 'inline' | 'collapsed' | 'placeholder';
  reading: CompassReading | null;
  availability: CompassAvailability | null;
  shownHeading: number | null;
  shownLock: number | null;
  displayAngle: number;
  guidance: BearingGuidance | null;
  canLock: boolean;
  keepAwake: boolean;
  interactionPaused: boolean;
  onToggleLock: () => void;
  onCollapse: () => void;
  onExpand: () => void;
  onOpenFullscreen: () => void;
  onToggleKeepAwake: () => void;
  /** Restored focus target after the fullscreen overlay closes. */
  expandButtonRef?: RefObject<HTMLButtonElement>;
}

const CARD_CLASS = 'rounded-2xl border border-[#C8D3C9] bg-white p-3';

export default function CompassCard({
  mode,
  reading,
  availability,
  shownHeading,
  shownLock,
  displayAngle,
  guidance,
  canLock,
  keepAwake,
  interactionPaused,
  onToggleLock,
  onCollapse,
  onExpand,
  onOpenFullscreen,
  onToggleKeepAwake,
  expandButtonRef,
}: CompassCardProps) {
  if (mode === 'collapsed') {
    return (
      <section className="rounded-2xl border border-[#C8D3C9] bg-white px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-bold text-[#172E2A]">定向指南针已收起</p>
            <p className="text-[11px] text-[#465F59]">
              {shownLock !== null
                ? `传感器已暂停省电 · 已保留锁角目标 ${padDeg(shownLock)}`
                : '传感器已暂停省电 · 点击展开查看方向'}
            </p>
          </div>
          <button
            type="button"
            disabled={interactionPaused}
            onClick={onExpand}
            className="shrink-0 rounded-lg bg-[#185B48] px-3 py-1.5 text-xs font-bold text-white"
          >
            展开指南针
          </button>
        </div>
      </section>
    );
  }

  if (mode === 'placeholder') {
    // Same footprint as the live card so launching the camera cannot make the page jump.
    return (
      <section className={`${CARD_CLASS} min-h-[168px]`} aria-live="polite">
        <p className="text-xs font-bold text-[#172E2A]">定向指南针</p>
        <p className="mt-2 text-xs leading-5 text-[#465F59]">
          拍照期间已暂停指南针传感器，锁角目标保持不变。
        </p>
      </section>
    );
  }

  const warning = resolveCompassWarning(reading, availability);
  const status = describeLockStatus(guidance, canLock);
  const locked = shownLock !== null;
  const northIsTrue = reading?.northMode === 'true';
  const needsCalibration = reading?.accuracy === 'low' || reading?.accuracy === 'unreliable';
  const headingText = shownHeading === null ? '---°' : padDeg(shownHeading);
  const cardinal = shownHeading === null ? '' : cardinalZh(shownHeading);

  const toneClass =
    status.tone === 'ok'
      ? 'text-[#15803D] font-bold'
      : status.tone === 'warn'
        ? 'text-[#C2410C] font-bold'
        : status.tone === 'paused'
          ? 'text-[#92400E] font-medium'
          : 'text-[#465F59]';

  const lockDisabled = interactionPaused || (!locked && !canLock);

  return (
    <section className={CARD_CLASS} aria-label="定向指南针">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-bold text-[#172E2A]">定向指南针</span>
        <span
          className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
            northIsTrue ? 'bg-[#D9EEE3] text-[#14513C]' : 'bg-[#FEF3C7] text-[#92400E]'
          }`}
        >
          {northIsTrue ? '真北' : '磁北'}
        </span>
        <span
          className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
            needsCalibration ? 'bg-[#FEF3C7] text-[#92400E]' : 'bg-[#EBF3EE] text-[#465F59]'
          }`}
        >
          {describeAccuracy(reading)}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1">
        <button
          type="button"
          onClick={onToggleKeepAwake}
          disabled={interactionPaused}
          aria-pressed={keepAwake}
          className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium ${
            keepAwake
              ? 'border border-[#F59E0B] bg-[#FEF3C7] font-semibold text-[#92400E]'
              : 'border border-[#C8D3C9] text-[#465F59]'
          } disabled:opacity-60`}
        >
          <Sun size={12} aria-hidden="true" />
          亮屏:{keepAwake ? '开' : '关'}
        </button>
        <button
          type="button"
          ref={expandButtonRef}
          onClick={onOpenFullscreen}
          disabled={interactionPaused}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-[#C8D3C9] bg-[#F4F6EF] px-2 py-1 text-[11px] font-semibold text-[#172E2A] disabled:opacity-60"
        >
          <Maximize2 size={12} aria-hidden="true" />
          放大
        </button>
        <button
          type="button"
          onClick={onCollapse}
          disabled={interactionPaused}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-[#C8D3C9] bg-[#F4F6EF] px-2 py-1 text-[11px] font-semibold text-[#465F59] disabled:opacity-60"
        >
          <Minimize2 size={12} aria-hidden="true" />
          收起
        </button>
      </div>

      {warning.text ? (
        <p
          role="status"
          className="mt-2 rounded-lg border border-[#F59E0B]/40 bg-[#FEF3C7] px-2.5 py-1.5 text-xs font-medium text-[#92400E]"
        >
          {warning.text}
        </p>
      ) : null}

      <div className="mt-2 flex items-center gap-3">
        <div className="relative flex h-[124px] w-[124px] shrink-0 items-center justify-center">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-1/2 top-0 z-10 -translate-x-1/2"
            style={{
              borderLeft: '5px solid transparent',
              borderRight: '5px solid transparent',
              borderTop: '8px solid #DC2626',
            }}
          />
          <CompassDial
            size={160}
            displayAngle={displayAngle}
            shownHeading={shownHeading}
            shownLock={shownLock}
            // Reuse the same freshness / accuracy judgement as the guidance and lock button:
            // between the frame expiring and the JS guard firing, a green marker would lie.
            reliable={canLock}
            ariaLabel={shownHeading === null ? '指南针读数暂不可用' : `当前朝向 ${headingText}`}
            className="h-[120px] w-[120px]"
          />
        </div>

        <div className="min-w-0 flex-1 space-y-2">
          <div>
            <div className="flex items-baseline gap-1.5">
              <span className="text-3xl font-extrabold leading-none tabular-nums text-[#172E2A]">
                {headingText}
              </span>
              <span className="text-sm font-bold text-[#185B48]">{cardinal}</span>
            </div>
            <p className={`mt-1 text-xs leading-snug ${toneClass}`}>{status.text}</p>
          </div>

          <button
            type="button"
            onClick={onToggleLock}
            disabled={lockDisabled}
            className={`flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition ${
              locked
                ? 'border border-[#185B48] bg-[#F4F6EF] text-[#172E2A]'
                : canLock
                  ? 'bg-[#185B48] text-white'
                  : 'cursor-not-allowed bg-[#CBD5E1] text-[#64748B]'
            } disabled:opacity-60`}
          >
            {locked ? (
              <>
                <Unlock size={14} aria-hidden="true" />
                解锁（已锁 {padDeg(shownLock)}）
              </>
            ) : (
              <>
                <Lock size={14} aria-hidden="true" />
                {canLock ? '锁定当前方向' : '暂不可锁定方向'}
              </>
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
