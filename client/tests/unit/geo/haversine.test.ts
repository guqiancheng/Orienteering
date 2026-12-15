import { describe, expect, it } from 'vitest';
import fixture from '../../../../fixtures/geo_cases.json';
import { EARTH_RADIUS_M, haversineM, routeDistanceM, type LngLat } from '../../../src/shared/geo/haversine';

const toPoint = (value: number[]): LngLat => [value[0], value[1]];

describe('haversine', () => {
  it('uses the shared Earth radius and matches every fixture vector', () => {
    expect(EARTH_RADIUS_M).toBe(fixture.meta.earth_radius_m);

    for (const testCase of fixture.haversine_cases) {
      const actual = haversineM(toPoint(testCase.a), toPoint(testCase.b));
      expect(actual, testCase.name).toBeCloseTo(testCase.distance_m, 2);
    }
  });

  it('is symmetric and returns zero for identical points', () => {
    const first = fixture.haversine_cases[0];
    const a = toPoint(first.a);
    const b = toPoint(first.b);

    expect(haversineM(b, a)).toBeCloseTo(haversineM(a, b), 9);
    expect(haversineM(a, a)).toBe(0);
    expect(haversineM(b, b)).toBe(0);
  });

  it('sums ordered route legs and handles short routes', () => {
    const a: LngLat = [116.39745, 39.90923];
    const b: LngLat = [116.40745, 39.90923];
    const c: LngLat = [116.40745, 39.91923];

    expect(routeDistanceM([])).toBe(0);
    expect(routeDistanceM([a])).toBe(0);
    expect(routeDistanceM([a, b])).toBeCloseTo(haversineM(a, b), 9);
    expect(routeDistanceM([a, b, c])).toBeCloseTo(haversineM(a, b) + haversineM(b, c), 9);
  });
});
