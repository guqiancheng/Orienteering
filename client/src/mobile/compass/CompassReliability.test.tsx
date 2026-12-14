import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({}),
}));

vi.mock('@capacitor/app', () => ({
  App: { addListener: vi.fn(async () => ({ remove: async () => undefined })) },
}));

import type { CompassReading } from '../native/compass';
import {
  canLockFromReading,
  EMPTY_BEARING_LOCK,
  lockCurrentBearing,
  shownLockedBearing,
} from './bearingLock';
import { bearingGuidance } from './math';
import CompassCard from './CompassCard';
import CompassFullscreen from './CompassFullscreen';

/**
 * The JS guard retracts a reading after 1500 ms (the only stale watchdog left), but a React
 * re-render can happen while the expiry timer has not run yet. Both dials must take their
 * lock-marker colour from the same freshness / accuracy judgement (`canLock`) as the guidance
 * line and the lock button; the raw `reading.reliable` flag still describes the moment the frame
 * was received and lies there.
 */
const NOW = 1_700_000_000_000;
const JS_STALE_MS = 1_500;
const ALIGN_COLOR = '#16A34A';
const CORRECT_COLOR = '#EA580C';
const PAUSED_COLOR = '#94A3B8';

function frame(ageMs: number): CompassReading {
  return {
    timestamp: NOW - ageMs,
    generation: 4,
    mode: 'rotation-vector',
    screenRotation: 0,
    accuracy: 'high',
    reliable: true,
    headingValid: true,
    stale: false,
    tiltTooSteep: false,
    tiltDeg: 2,
    magneticHeading: 43,
    trueHeading: null,
    northMode: 'magnetic',
    declinationDeg: null,
    error: null,
  };
}

function dialProps(reading: CompassReading, locked: boolean) {
  const lock = locked ? lockCurrentBearing(43) : EMPTY_BEARING_LOCK;
  const shownLock = shownLockedBearing(lock, null);
  const canLock = canLockFromReading(reading, NOW);
  return {
    reading,
    availability: null,
    shownHeading: 43,
    shownLock,
    displayAngle: 43,
    guidance: shownLock === null ? null : bearingGuidance(43, shownLock, canLock),
    canLock,
    keepAwake: false,
  };
}

function renderCard(props: ReturnType<typeof dialProps>): string {
  return renderToStaticMarkup(
    <CompassCard
      {...props}
      mode="inline"
      interactionPaused={false}
      onToggleLock={() => undefined}
      onCollapse={() => undefined}
      onExpand={() => undefined}
      onOpenFullscreen={() => undefined}
      onToggleKeepAwake={() => undefined}
    />,
  );
}

function renderFullscreen(props: ReturnType<typeof dialProps>): string {
  return renderToStaticMarkup(
    <CompassFullscreen
      {...props}
      onToggleLock={() => undefined}
      onToggleKeepAwake={() => undefined}
      onClose={() => undefined}
    />,
  );
}

/** Colours of the dashed lock marker only, not the tick ring or the red forward pointer. */
function markerColors(markup: string): string[] {
  const group = markup.match(/<g data-testid="compass-lock-marker">([\s\S]*?)<\/g>/);
  if (!group) throw new Error('compass lock marker missing');
  return Array.from(group[1].matchAll(/(?:fill|stroke)="(#[0-9A-Fa-f]{6})"/g), (item) =>
    item[1].toUpperCase(),
  );
}

function disabledCount(markup: string): number {
  return (markup.match(/disabled=""/g) ?? []).length;
}

describe('compass dial freshness', () => {
  it('compact dial pauses its marker at 1501 ms even though the frame still says reliable', () => {
    const stale = frame(JS_STALE_MS + 1);
    // The timer has not fired yet: the stored frame is still flagged reliable.
    expect(stale.reliable).toBe(true);
    const props = dialProps(stale, true);
    expect(props.canLock).toBe(false);

    const markup = renderCard(props);
    const colors = markerColors(markup);
    expect(colors).toContain(PAUSED_COLOR);
    expect(colors).not.toContain(ALIGN_COLOR);
    expect(colors).not.toContain(CORRECT_COLOR);
    expect(markup).toContain('姿态/精度恢复后继续纠偏');
  });

  it('compact dial keeps alignment at the 1500 ms boundary and after a new frame', () => {
    const boundary = dialProps(frame(JS_STALE_MS), true);
    expect(boundary.canLock).toBe(true);
    expect(markerColors(renderCard(boundary))).toContain(ALIGN_COLOR);

    // A fresh frame replaces the expired one: the green signal returns.
    const recovered = dialProps(frame(0), true);
    expect(recovered.canLock).toBe(true);
    const markup = renderCard(recovered);
    expect(markerColors(markup)).toContain(ALIGN_COLOR);
    expect(markup).toContain('方向对准');
  });

  it('fullscreen dial shares the same freshness guard', () => {
    const stale = dialProps(frame(JS_STALE_MS + 1), true);
    expect(stale.canLock).toBe(false);
    expect(markerColors(renderFullscreen(stale))).toContain(PAUSED_COLOR);

    const boundary = dialProps(frame(JS_STALE_MS), true);
    expect(boundary.canLock).toBe(true);
    expect(markerColors(renderFullscreen(boundary))).toContain(ALIGN_COLOR);
  });

  it('an expired target can still be unlocked on both dials', () => {
    const props = dialProps(frame(JS_STALE_MS + 1), true);
    expect(props.canLock).toBe(false);

    const card = renderCard(props);
    expect(card).toContain('解锁（已锁 043°）');
    expect(disabledCount(card)).toBe(0);

    const fullscreen = renderFullscreen(props);
    expect(fullscreen).toContain('解锁目标方向（043°）');
    expect(disabledCount(fullscreen)).toBe(0);
  });

  it('an expired frame cannot start a new lock on either dial', () => {
    const props = dialProps(frame(JS_STALE_MS + 1), false);
    expect(props.canLock).toBe(false);
    expect(props.shownLock).toBeNull();

    const card = renderCard(props);
    expect(card).toContain('暂不可锁定方向');
    expect(disabledCount(card)).toBe(1);

    expect(disabledCount(renderFullscreen(props))).toBe(1);
  });
});

describe('compass fullscreen layout', () => {
  it('keeps the dial and every bottom action inside the scrollable body', () => {
    // 横屏手机仅剩约 300 px 高：240 px 表盘加上底部操作区放不进一屏。表盘与底部
    // 按钮必须同处滚动容器内，否则横屏时下半部分会被视口直接裁掉且无法滚动。
    const markup = renderFullscreen(dialProps(frame(0), false));
    const scroller = markup.indexOf('overflow-y-auto');
    expect(scroller).toBeGreaterThan(-1);
    // 标题栏固定，不参与滚动。
    expect(markup.indexOf('返回打卡')).toBeLessThan(scroller);
    expect(markup.indexOf('role="img"')).toBeGreaterThan(scroller);
    expect(markup.indexOf('锁定当前方向')).toBeGreaterThan(scroller);
    expect(markup.indexOf('切回拍照打卡')).toBeGreaterThan(scroller);
  });
});
