import { describe, expect, it } from 'vitest';
import {
  ALIGN_TOLERANCE_DEG,
  applyDeclination,
  bearingGuidance,
  cardinalZh,
  nextDisplayAngle,
  normalizeDeg,
  padDeg,
  roundDeg,
  shortestDiff,
} from './math';

describe('angle helpers', () => {
  it('normalizes into [0, 360) and never renders 360°', () => {
    expect(normalizeDeg(-1)).toBe(359);
    expect(normalizeDeg(360)).toBe(0);
    expect(normalizeDeg(725)).toBe(5);
    expect(roundDeg(359.6)).toBe(0);
    expect(roundDeg(-1.4)).toBe(359);
    expect(padDeg(359.6)).toBe('000°');
    expect(padDeg(38.4)).toBe('038°');
    expect(Number.isNaN(normalizeDeg(Number.NaN))).toBe(true);
  });

  it('takes the shortest way across the 359 <-> 0 seam', () => {
    expect(shortestDiff(358, 2)).toBe(4);
    expect(shortestDiff(2, 358)).toBe(-4);
    expect(shortestDiff(0, 180)).toBe(180);
    expect(shortestDiff(181, 2)).toBe(-179);
  });

  it('names the eight Chinese cardinal directions', () => {
    expect(cardinalZh(0)).toBe('正北');
    expect(cardinalZh(38)).toBe('东北');
    expect(cardinalZh(135)).toBe('东南');
    expect(cardinalZh(359)).toBe('正北');
  });
});

describe('continuous display angle', () => {
  it('never spins backwards across 359 -> 0 -> 1', () => {
    let angle = 358;
    let heading = 358;

    const step = (next: number) => {
      angle = nextDisplayAngle(angle, heading, next);
      heading = next;
      return angle;
    };

    expect(step(359)).toBe(359);
    expect(step(0)).toBe(360);
    expect(step(1)).toBe(361);
    // Going back the other way is symmetric and still continuous.
    expect(step(359)).toBe(359);
    expect(step(358)).toBe(358);
  });

  it('keeps the accumulated angle when a reading is missing', () => {
    expect(nextDisplayAngle(120, 120, Number.NaN)).toBe(120);
    expect(nextDisplayAngle(120, 120, 121)).toBe(121);
  });
});

describe('true north composition', () => {
  it('shifts the magnetic heading by the declination and wraps', () => {
    expect(applyDeclination(10, 5)).toBe(15);
    expect(applyDeclination(0, -5)).toBe(355);
    expect(applyDeclination(357, 5)).toBe(2);
    expect(applyDeclination(10, null)).toBe(10);
  });
});

describe('bearing guidance', () => {
  it('shows aligned at or below the tolerance and a direction above it', () => {
    expect(bearingGuidance(100, 100 + ALIGN_TOLERANCE_DEG, true).kind).toBe('aligned');
    expect(bearingGuidance(100, 100 + ALIGN_TOLERANCE_DEG + 1, true)).toMatchObject({
      kind: 'right',
      degrees: 11,
    });
    expect(bearingGuidance(100, 100 - 25, true)).toMatchObject({ kind: 'left', degrees: 25 });
  });

  it('handles the zero seam and the +-180 boundary', () => {
    expect(bearingGuidance(355, 10, true)).toMatchObject({ kind: 'right', degrees: 15 });
    expect(bearingGuidance(10, 355, true)).toMatchObject({ kind: 'left', degrees: 15 });
    expect(bearingGuidance(0, 180, true)).toMatchObject({ kind: 'right', degrees: 180 });
    expect(bearingGuidance(180, 0, true)).toMatchObject({ kind: 'right', degrees: 180 });
  });

  it('pauses instead of claiming alignment when the reading is unreliable', () => {
    const paused = bearingGuidance(100, 100, false);
    expect(paused.kind).toBe('paused');
    expect(paused.degrees).toBe(0);
    expect(bearingGuidance(Number.NaN, 100, true).kind).toBe('paused');
  });

  it('judges alignment on the raw angle and agrees with the dial marker', () => {
    // Exactly +/-10 stays inside the band, in both directions.
    expect(bearingGuidance(100, 110, true).kind).toBe('aligned');
    expect(bearingGuidance(110, 100, true).kind).toBe('aligned');

    // Just outside the band used to round to 10 and show a false green light.
    expect(bearingGuidance(100, 110.4, true).kind).toBe('right');
    expect(bearingGuidance(110.4, 100, true).kind).toBe('left');
    expect(bearingGuidance(100, 89.6, true).kind).toBe('left');
    expect(bearingGuidance(100, 110.5, true)).toMatchObject({ kind: 'right', degrees: 11 });

    // The same rule on both sides of north.
    expect(bearingGuidance(359.6, 0, true).kind).toBe('aligned');
    expect(bearingGuidance(0.4, 0, true).kind).toBe('aligned');
    expect(bearingGuidance(350, 0.4, true).kind).toBe('right');
    expect(bearingGuidance(0, 349.6, true).kind).toBe('left');

    // The shown number is rounded only for display.
    expect(bearingGuidance(100, 105.6, true).degrees).toBe(6);
  });

  it('rounds the target into [0, 359]', () => {
    expect(bearingGuidance(0, 359.6, true).targetDeg).toBe(0);
  });
});
