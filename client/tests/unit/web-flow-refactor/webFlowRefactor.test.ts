import { describe, expect, it } from 'vitest';
import {
  bindRoutePoint,
  deleteRoutePoint,
  moveRoutePoint,
  orderRoutePoints,
  placeRoutePoint,
  routeLegs,
  routePointPayload,
  routePointsFromCheckpoints,
  routePointsView,
  surveyBoundElsewhere,
  unboundRoutePointLabels,
  type RoutePoint,
} from '../../../src/web/image-editor/imageModel';
import { describeApiError } from '../../../src/web/pages/adminApi';
import { ApiClientError } from '../../../src/shared/api/client';

function point(overrides: Partial<RoutePoint> & Pick<RoutePoint, 'key' | 'kind'>): RoutePoint {
  return {
    id: null,
    x: 0.5,
    y: 0.5,
    label_dx_mm: 0,
    label_dy_mm: 0,
    code: null,
    surveyPointId: null,
    lng: null,
    lat: null,
    ...overrides,
  };
}

describe('IMAGE unified route point model', () => {
  it('orders START → CONTROL → FINISH and keeps control order stable', () => {
    const raw = [
      point({ key: 'finish', kind: 'FINISH' }),
      point({ key: 'c2', kind: 'CONTROL' }),
      point({ key: 'start', kind: 'START' }),
      point({ key: 'c1', kind: 'CONTROL' }),
    ];
    expect(orderRoutePoints(raw).map((item) => item.key)).toEqual([
      'start',
      'c2',
      'c1',
      'finish',
    ]);
  });

  it('adds controls in order and replaces singleton START/FINISH', () => {
    let points: RoutePoint[] = [];
    points = placeRoutePoint(points, {
      key: 'start-1',
      kind: 'START',
      x: 0.1,
      y: 0.1,
      surveyPointId: 11,
    });
    points = placeRoutePoint(points, {
      key: 'control-1',
      kind: 'CONTROL',
      x: 0.3,
      y: 0.3,
      surveyPointId: null,
    });
    points = placeRoutePoint(points, {
      key: 'finish-1',
      kind: 'FINISH',
      x: 0.9,
      y: 0.9,
      surveyPointId: null,
    });
    points = placeRoutePoint(points, {
      key: 'control-2',
      kind: 'CONTROL',
      x: 0.5,
      y: 0.5,
      surveyPointId: 12,
    });
    expect(points.map((item) => item.kind)).toEqual(['START', 'CONTROL', 'CONTROL', 'FINISH']);

    points = placeRoutePoint(points, {
      key: 'start-2',
      kind: 'START',
      x: 0.2,
      y: 0.25,
      surveyPointId: 13,
    });
    const starts = points.filter((item) => item.kind === 'START');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      key: 'start-1',
      x: 0.2,
      y: 0.25,
      surveyPointId: 13,
      lng: null,
      lat: null,
    });
  });

  it('supports drawing first, then binding / rebinding / unbinding', () => {
    const drawn = placeRoutePoint([], {
      key: 'local-1',
      kind: 'CONTROL',
      x: 0.4,
      y: 0.6,
      surveyPointId: null,
    });
    expect(unboundRoutePointLabels(drawn)).toEqual(['00']);

    const bound = bindRoutePoint(drawn, 'local-1', 21);
    expect(bound[0].surveyPointId).toBe(21);
    expect(unboundRoutePointLabels(bound)).toEqual([]);
    expect(surveyBoundElsewhere(bound, 21, 'other')).toBe(true);
    expect(surveyBoundElsewhere(bound, 21, 'local-1')).toBe(false);

    const rebound = bindRoutePoint(bound, 'local-1', 22);
    expect(rebound[0].surveyPointId).toBe(22);
    expect(surveyBoundElsewhere(rebound, 21, 'other')).toBe(false);

    const unbound = bindRoutePoint(rebound, 'local-1', null);
    expect(unbound[0].surveyPointId).toBeNull();
    expect(unboundRoutePointLabels(unbound)).toEqual(['00']);
  });

  it('moves canvas centres and deletes local points', () => {
    const start = placeRoutePoint([], {
      key: 's',
      kind: 'START',
      x: 0.1,
      y: 0.1,
      surveyPointId: null,
    });
    const moved = moveRoutePoint(start, 's', 1.4, -0.2);
    expect(moved[0].x).toBe(1);
    expect(moved[0].y).toBe(0);
    expect(deleteRoutePoint(moved, 's')).toEqual([]);
  });

  it('converts checkpoints to route points and back to payload', () => {
    const points = routePointsFromCheckpoints([
      {
        id: 9,
        event_id: 4,
        kind: 'CONTROL',
        seq: 1,
        code: 'AB',
        lng_gcj02: null,
        lat_gcj02: null,
        bound_survey_point_id: 31,
        image_marker: { x: 0.3, y: 0.7, label_dx_mm: 2, label_dy_mm: -1 },
      },
      {
        id: 8,
        event_id: 4,
        kind: 'START',
        seq: 0,
        code: null,
        lng_gcj02: null,
        lat_gcj02: null,
        bound_survey_point_id: null,
        image_marker: null,
      },
    ]);

    expect(points.map((item) => item.key)).toEqual(['ck-8', 'ck-9']);
    // A checkpoint without a saved centre is kept at the picture centre.
    expect(points[0]).toMatchObject({ x: 0.5, y: 0.5, surveyPointId: null });
    expect(points[1]).toMatchObject({ code: 'AB', surveyPointId: 31 });

    const payload = routePointPayload(points);
    expect(payload).toEqual([
      { kind: 'START', x: 0.5, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 },
      {
        kind: 'CONTROL',
        x: 0.3,
        y: 0.7,
        label_dx_mm: 2,
        label_dy_mm: -1,
        code: 'AB',
        survey_point_id: 31,
      },
    ]);
  });

  it('builds labels and legs in running order', () => {
    const points = placeRoutePoint(
      placeRoutePoint(
        placeRoutePoint([], {
          key: 's',
          kind: 'START',
          x: 0.1,
          y: 0.1,
          surveyPointId: 1,
        }),
        { key: 'c', kind: 'CONTROL', x: 0.4, y: 0.4, surveyPointId: null },
      ),
      { key: 'f', kind: 'FINISH', x: 0.8, y: 0.8, surveyPointId: 3 },
    );
    const views = routePointsView(points);
    expect(views.map((item) => item.label)).toEqual(['起点', '第 1 点', '终点']);
    expect(views.map((item) => item.shortLabel)).toEqual(['起', '01', '终']);
    expect(routeLegs(points)).toHaveLength(2);
  });
});

describe('Chinese unbound error mapping', () => {
  it('turns backend unbound validation errors into actionable Chinese text', () => {
    const message = describeApiError(
      new ApiClientError(409, 'IMAGE_COORDINATES_UNBOUND', 'IMAGE_COORDINATES_UNBOUND', {
        missing: ['起', '02'],
      }),
    );
    expect(message).toContain('未绑定真实 GPS 坐标');
    expect(message).toContain('起、02');
    expect(message).toContain('请先在图片制图编辑器完成坐标绑定后再出图或发布');
  });

  it('maps missing centres and missing base image to Chinese guidance', () => {
    expect(
      describeApiError(
        new ApiClientError(409, 'IMAGE_MARKERS_INCOMPLETE', 'IMAGE_MARKERS_INCOMPLETE', {
          missing: ['01'],
        }),
      ),
    ).toContain('未标圆心');
    expect(
      describeApiError(
        new ApiClientError(409, 'IMAGE_NOT_UPLOADED', 'IMAGE_NOT_UPLOADED'),
      ),
    ).toContain('尚未导入底图');
  });
});
