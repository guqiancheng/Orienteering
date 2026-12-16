import { describe, expect, it } from 'vitest';

import type { LngLat } from '../../shared/geo/haversine';
import { boundsOfLngLats, fitRouteView } from './mapFit';

describe('boundsOfLngLats', () => {
  it('returns null for empty or invalid inputs', () => {
    expect(boundsOfLngLats([])).toBeNull();
    expect(boundsOfLngLats([[Number.NaN, 39.9]])).toBeNull();
  });

  it('computes the axis-aligned bounds over all valid points', () => {
    const points: LngLat[] = [
      [116.4, 39.91],
      [116.39, 39.9],
      [116.405, 39.905],
    ];
    expect(boundsOfLngLats(points)).toEqual({
      minLng: 116.39,
      maxLng: 116.405,
      minLat: 39.9,
      maxLat: 39.91,
    });
  });
});

describe('fitRouteView', () => {
  it('returns null without points and a readable zoom for a single point', () => {
    expect(fitRouteView([], { width: 800, height: 600 })).toBeNull();
    expect(fitRouteView([[116.4, 39.9]], { width: 800, height: 600 })).toEqual({
      center: [116.4, 39.9],
      zoom: 17,
      single: true,
    });
  });

  it('computes integer Web-Mercator zoom that fits the span inside padding', () => {
    const viewport = { width: 1128, height: 600 };
    // With padding 64 the usable width is 1000px; 1 degree of longitude spans
    // 256/360 px at zoom 0, so zoom 10 fits (≈727px) and zoom 11 overflows.
    const view = fitRouteView(
      [
        [0, 0],
        [1, 0],
      ],
      viewport,
      64,
    );
    expect(view).toMatchObject({ center: [0.5, 0], zoom: 10, single: false });
  });

  it('fits a small campus route at a high but bounded zoom', () => {
    const view = fitRouteView(
      [
        [116.397, 39.909],
        [116.399, 39.911],
      ],
      { width: 900, height: 600 },
      64,
    );
    expect(view).not.toBeNull();
    expect(view!.zoom).toBeGreaterThanOrEqual(10);
    expect(view!.zoom).toBeLessThanOrEqual(18);
    expect(view!.center[0]).toBeCloseTo(116.398, 6);
    expect(view!.center[1]).toBeCloseTo(39.91, 6);
  });

  it('clamps extreme spans to the supported zoom range', () => {
    const wide = fitRouteView(
      [
        [-170, -10],
        [170, 10],
      ],
      { width: 400, height: 300 },
      64,
    );
    expect(wide!.zoom).toBe(3);

    const tiny = fitRouteView(
      [
        [116.4, 39.9],
        [116.4000001, 39.9000001],
      ],
      { width: 1200, height: 800 },
      64,
    );
    expect(tiny!.zoom).toBe(18);
  });
});
