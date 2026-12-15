import { describe, expect, it } from 'vitest';

import { isValidCode, ALL_CODES } from '../../shared/codes';
import { haversineM } from '../../shared/geo/haversine';
import {
  appendControl,
  courseDisplaySegments,
  courseMetrics,
  courseRoute,
  courseToInput,
  createCourseModel,
  formatDistanceM,
  insertControlAfter,
  MAX_CONTROLS,
  movePoint,
  parseCoordinate,
  pickControlCode,
  pointLabel,
  removePoint,
  setFinish,
  setStart,
  usedCodes,
} from './model';

const BASE: readonly [number, number] = [116.397428, 39.90923];

/** Rough eastward offset; assertions always use the returned Haversine value. */
function offsetEast(meters: number): [number, number] {
  const degrees = meters / (111_320 * Math.cos((BASE[1] * Math.PI) / 180));
  return [BASE[0] + degrees, BASE[1]];
}

function control(code: string, lngLat: readonly [number, number]) {
  return { lng: lngLat[0], lat: lngLat[1], code };
}

describe('createCourseModel', () => {
  it('keeps the running order start → controls → finish', () => {
    const model = createCourseModel({
      start: { lng: BASE[0], lat: BASE[1] },
      controls: [control('A3', offsetEast(60)), control('7K', offsetEast(140))],
      finish: { lng: offsetEast(220)[0], lat: offsetEast(220)[1] },
    });

    expect(courseRoute(model).map((point) => point.kind)).toEqual([
      'START',
      'CONTROL',
      'CONTROL',
      'FINISH',
    ]);
    expect(model.controls.map((point) => point.code)).toEqual(['A3', '7K']);
    expect(pointLabel(model, model.controls[0])).toBe('第 1 点');
    expect(pointLabel(model, model.controls[1])).toBe('第 2 点');
    expect(pointLabel(model, model.start!)).toBe('起点');
    expect(pointLabel(model, model.finish!)).toBe('终点');
  });

  it('round-trips through the API payload shape', () => {
    const input = {
      start: { lng: BASE[0], lat: BASE[1] },
      controls: [control('A3', offsetEast(80)), control('C4', offsetEast(160))],
      finish: { lng: offsetEast(240)[0], lat: offsetEast(240)[1] },
    };
    expect(courseToInput(createCourseModel(input))).toEqual(input);
  });
});

describe('courseMetrics', () => {
  it('sums the ordered legs and reports the same total as the shared helper', () => {
    const route = [BASE, offsetEast(100), offsetEast(260), offsetEast(420)] as const;
    const model = createCourseModel({
      start: { lng: route[0][0], lat: route[0][1] },
      controls: [control('A3', route[1]), control('C4', route[2])],
      finish: { lng: route[3][0], lat: route[3][1] },
    });

    const expected =
      haversineM(route[0], route[1]) +
      haversineM(route[1], route[2]) +
      haversineM(route[2], route[3]);
    const metrics = courseMetrics(model, 15);

    expect(metrics.legs).toHaveLength(3);
    expect(metrics.totalDistanceM).toBeCloseTo(expected, 6);
  });

  it('flags adjacent allowed circles that overlap and clears them with a smaller radius', () => {
    const far = offsetEast(28);
    const model = createCourseModel({
      controls: [control('A3', BASE), control('C4', far)],
    });
    const distance = haversineM(BASE, far);
    expect(distance).toBeGreaterThan(25);
    expect(distance).toBeLessThan(31);

    const overlapping = courseMetrics(model, distance / 2 + 1);
    expect(overlapping.overlaps).toHaveLength(1);
    expect(overlapping.overlaps[0].fromLabel).toBe('第 1 点');
    expect(overlapping.overlaps[0].toLabel).toBe('第 2 点');
    expect(overlapping.overlaps[0].allowedDiameterM).toBeCloseTo(distance + 2, 6);

    expect(courseMetrics(model, distance / 2 - 1).overlaps).toHaveLength(0);
    expect(courseMetrics(model, 0).overlaps).toHaveLength(0);
  });

  it('includes the optional start and finish legs in the overlap check', () => {
    const model = createCourseModel({
      start: { lng: BASE[0], lat: BASE[1] },
      controls: [control('A3', offsetEast(20))],
      finish: { lng: offsetEast(40)[0], lat: offsetEast(40)[1] },
    });

    expect(courseMetrics(model, 15).overlaps).toHaveLength(2);
  });
});

describe('editing operations', () => {
  it('appends controls with distinct legal codes', () => {
    let model = createCourseModel();
    for (const meters of [0, 60, 120, 180]) {
      const [lng, lat] = offsetEast(meters);
      model = appendControl(model, lng, lat, { random: () => 0 });
    }

    const codes = model.controls.map((point) => point.code ?? '');
    expect(codes.every(isValidCode)).toBe(true);
    expect(new Set(codes).size).toBe(4);
  });

  it('inserts after a control and supports inserting before the first one', () => {
    let model = createCourseModel({
      controls: [control('A3', offsetEast(0)), control('C4', offsetEast(100))],
    });

    model = insertControlAfter(model, 0, ...offsetEast(50), { code: 'K7' });
    expect(model.controls.map((point) => point.code)).toEqual(['A3', 'K7', 'C4']);

    model = insertControlAfter(model, -1, ...offsetEast(-50), { code: 'P3' });
    expect(model.controls.map((point) => point.code)).toEqual(['P3', 'A3', 'K7', 'C4']);
  });

  it('moves and removes start, controls and finish', () => {
    const model = createCourseModel({
      start: { lng: BASE[0], lat: BASE[1] },
      controls: [control('A3', offsetEast(50))],
      finish: { lng: offsetEast(90)[0], lat: offsetEast(90)[1] },
    });

    const moved = movePoint(model, model.start!.id, ...offsetEast(-30));
    expect(moved.start!.lng).toBeCloseTo(offsetEast(-30)[0], 9);
    expect(moved.controls[0].lng).toBeCloseTo(offsetEast(50)[0], 9);

    const movedFinish = setFinish(model, ...offsetEast(120));
    expect(movedFinish.finish!.id).toBe(model.finish!.id);
    expect(movedFinish.finish!.lng).toBeCloseTo(offsetEast(120)[0], 9);

    const withoutControl = removePoint(model, model.controls[0].id);
    expect(withoutControl.controls).toHaveLength(0);
    expect(withoutControl.start).not.toBeNull();

    const withoutFinish = removePoint(model, model.finish!.id);
    expect(withoutFinish.finish).toBeNull();

    const reusedStart = setStart(model, ...offsetEast(10));
    expect(reusedStart.start!.id).toBe(withoutFinish.start!.id);

    const withoutStart = removePoint(model, model.start!.id);
    const freshStart = setStart(withoutStart, ...offsetEast(10));
    expect(freshStart.start!.id).not.toBe(model.start!.id);
  });
});

describe('codes and formatting', () => {
  it('never reuses a code already assigned to a control', () => {
    const model = createCourseModel({ controls: [control('A3', BASE)] });

    expect(usedCodes(model).has('A3')).toBe(true);
    const picked = pickControlCode(model, () => 0);
    expect(picked).not.toBe('A3');
    expect(isValidCode(picked)).toBe(true);
  });

  it('formats metres and kilometres for the live total', () => {
    expect(formatDistanceM(0)).toBe('0 m');
    expect(formatDistanceM(356.4)).toBe('356 m');
    expect(formatDistanceM(1234)).toBe('1.23 km');
  });
});

describe('control cap and save boundary', () => {
  function modelWith(codeList: string[]) {
    return createCourseModel({
      controls: codeList.map((code, index) => ({
        lng: offsetEast(index * 30)[0],
        lat: offsetEast(index * 30)[1],
        code,
      })),
    });
  }

  it('caps appends and inserts at 30 controls and frees up after a delete', () => {
    const full = modelWith(ALL_CODES.slice(0, MAX_CONTROLS));

    expect(appendControl(full, ...offsetEast(50))).toBe(full);
    expect(insertControlAfter(full, 0, ...offsetEast(50))).toBe(full);

    const afterRemove = removePoint(full, full.controls[0].id);
    expect(appendControl(afterRemove, ...offsetEast(50)).controls).toHaveLength(MAX_CONTROLS);
  });

  it('only reports canSave for a legal 1–30 control payload', () => {
    expect(courseMetrics(createCourseModel(), 15).canSave).toBe(false);
    expect(courseMetrics(modelWith(['A3']), 15).canSave).toBe(true);
    expect(courseMetrics(modelWith(ALL_CODES.slice(0, MAX_CONTROLS)), 15).canSave).toBe(true);
    expect(courseMetrics(modelWith(ALL_CODES.slice(0, MAX_CONTROLS + 1)), 15).canSave).toBe(false);
    expect(courseMetrics(modelWith(['A3', 'A3']), 15).canSave).toBe(false);
    expect(courseMetrics(modelWith(['ZZ']), 15).canSave).toBe(false);
  });
});

describe('parseCoordinate', () => {
  it('rejects blank input instead of treating it as zero', () => {
    expect(parseCoordinate('', 'lng')).toEqual({ ok: false, error: '请输入经度。' });
    expect(parseCoordinate('   ', 'lng')).toEqual({ ok: false, error: '请输入经度。' });
    expect(parseCoordinate('\t', 'lat')).toEqual({ ok: false, error: '请输入纬度。' });
  });

  it('accepts zero and rejects out-of-range or non-numeric input', () => {
    expect(parseCoordinate('0', 'lat')).toEqual({ ok: true, value: 0 });
    expect(parseCoordinate('-180', 'lng')).toEqual({ ok: true, value: -180 });
    expect(parseCoordinate('181', 'lng').ok).toBe(false);
    expect(parseCoordinate('-91', 'lat').ok).toBe(false);
    expect(parseCoordinate('abc', 'lat').ok).toBe(false);
  });
});

describe('courseDisplaySegments', () => {
  it('trims both ends of each leg so the line stops at the control circle', () => {
    const target = offsetEast(100);
    const model = createCourseModel({
      start: { lng: BASE[0], lat: BASE[1] },
      controls: [control('A3', target)],
    });

    const segments = courseDisplaySegments(model, 10);
    expect(segments).toHaveLength(1);
    expect(segments[0].from[0]).toBeGreaterThan(BASE[0]);
    expect(segments[0].to[0]).toBeLessThan(target[0]);
    const trimmedLength = haversineM(segments[0].from, segments[0].to);
    expect(trimmedLength).toBeGreaterThan(78);
    expect(trimmedLength).toBeLessThan(82);

    const untrimmed = courseDisplaySegments(model, 0);
    expect(haversineM(untrimmed[0].from, untrimmed[0].to)).toBeCloseTo(100, 0);
  });

  it('skips legs shorter than the two trims', () => {
    const model = createCourseModel({
      controls: [control('A3', BASE), control('C4', offsetEast(15))],
    });
    expect(courseDisplaySegments(model, 10)).toHaveLength(0);
  });
});
