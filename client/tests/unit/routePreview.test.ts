import { describe, expect, it } from 'vitest';
import { projectRoute } from '../../src/web/pages/RoutePreview';
import type { AdminEventDetail } from '../../src/web/pages/adminApi';

const event = (map_mode: 'IMAGE' | 'ONLINE', checkpoints: NonNullable<AdminEventDetail['checkpoints']>) => ({ map_mode, checkpoints }) as AdminEventDetail;
const point = (seq: number, x: number | null, y: number | null) => ({ id: seq, event_id: 1, seq, kind: 'CONTROL' as const, lng_gcj02: x, lat_gcj02: y, image_marker: x == null || y == null ? null : { x, y, label_dx_mm: 0, label_dy_mm: 0 } });

describe('route preview projection', () => {
  it('orders points, preserves missing positions and maps north upwards', () => {
    const result = projectRoute(event('ONLINE', [point(3, 2, 2), point(2, null, null), point(1, 1, 1)]));
    expect(result.map(p => p?.seq ?? null)).toEqual([1, null, 3]);
    expect(result[0]!.y).toBeGreaterThan(result[2]!.y);
  });
  it('uses image positions even when geographic bindings are absent', () => {
    const p = { ...point(1, 0.25, 0.75), lng_gcj02: null, lat_gcj02: null };
    expect(projectRoute(event('IMAGE', [p]))[0]).toMatchObject({ x: 160, y: 100 });
  });
  it('handles an empty or coincident route without non-finite coordinates', () => {
    expect(projectRoute(event('IMAGE', []))).toEqual([]);
    const result = projectRoute(event('IMAGE', [point(1, 0.5, 0.5), point(2, 0.5, 0.5)]));
    expect(result.every(p => p && Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });
});
