import { describe, expect, it } from 'vitest';
import { terrainHeight, traceContourCell } from '../../../src/web/ui/contours';

function trace(values: readonly [number, number, number, number]) {
  const points: number[][] = [];
  traceContourCell({
    moveTo: (x, y) => points.push([x, y]),
    lineTo: (x, y) => points.push([x, y]),
  }, values, 0, 10, 20, 8);
  return points;
}

describe('topographic contours', () => {
  it('interpolates the threshold crossing and skips cells outside the level', () => {
    expect(trace([-1, 3, 3, -1])).toEqual([[12, 20], [12, 28]]);
    expect(trace([1, 2, 3, 4])).toEqual([]);
  });

  it('connects ambiguous saddles along the dominant diagonal', () => {
    expect(trace([3, -1, 3, -1])).toEqual([
      [16, 20], [18, 22], [12, 28], [10, 26],
    ]);
    expect(trace([1, -3, 1, -3])).toEqual([
      [12, 20], [10, 22], [18, 26], [16, 28],
    ]);
  });

  it('changes the field smoothly across space and animation time', () => {
    const height = terrainHeight(0.2, 0.4, 0);
    const nearby = terrainHeight(0.201, 0.399, 0);
    const later = terrainHeight(0.2, 0.4, 1 / 30);
    expect(Math.abs(nearby - height)).toBeLessThan(0.01);
    expect(Math.abs(later - height)).toBeGreaterThan(0);
    expect(Math.abs(later - height)).toBeLessThan(0.1);
  });
});
