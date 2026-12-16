import { describe, expect, it } from 'vitest';

import type { components } from '../../shared/api/schema';
import {
  changedMarkerPayload,
  clampViewport,
  DEFAULT_DISTANCE_STYLE,
  fitStageSize,
  imageCourseStatus,
  imageLegs,
  imagePointsFromCheckpoints,
  legLabelAnchor,
  markerPayload,
  missingMarkerLabels,
  normalizePoint,
  offsetFromDrag,
  paperCmBetween,
  previewLabelStyle,
  printedSizeMm,
  zoomAround,
  type ImageMarker,
} from './imageModel';

type Checkpoint = components['schemas']['CheckpointResponse'];

function checkpoint(
  id: number,
  kind: Checkpoint['kind'],
  seq: number,
  marker?: ImageMarker | null,
  code: string | null = null,
): Checkpoint {
  return {
    id,
    event_id: 1,
    kind,
    seq,
    lng_gcj02: 116.4,
    lat_gcj02: 39.9,
    code,
    image_marker: marker ?? null,
  };
}

const MARK: ImageMarker = { x: 0.25, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 };

describe('imagePointsFromCheckpoints', () => {
  it('orders points and prints running control numbers', () => {
    const points = imagePointsFromCheckpoints([
      checkpoint(4, 'FINISH', 3, MARK),
      checkpoint(1, 'START', 0, MARK),
      checkpoint(3, 'CONTROL', 2, MARK, 'B2'),
      checkpoint(2, 'CONTROL', 1, MARK, 'A3'),
    ]);

    expect(points.map((point) => point.id)).toEqual([1, 2, 3, 4]);
    expect(points.map((point) => point.label)).toEqual(['起点', '第 1 点', '第 2 点', '终点']);
    expect(points.map((point) => point.shortLabel)).toEqual(['起', '01', '02', '终']);
    expect(points[1].code).toBe('A3');
  });

  it('exposes consecutive legs only', () => {
    const points = imagePointsFromCheckpoints([
      checkpoint(1, 'START', 0, MARK),
      checkpoint(2, 'CONTROL', 1, MARK),
      checkpoint(3, 'FINISH', 2, MARK),
    ]);
    expect(imageLegs(points).map((leg) => [leg.from.id, leg.to.id])).toEqual([
      [1, 2],
      [2, 3],
    ]);
    expect(imageLegs(points.slice(0, 1))).toEqual([]);
  });
});

describe('marker payload and missing centres', () => {
  const points = imagePointsFromCheckpoints([
    checkpoint(1, 'START', 0, null),
    checkpoint(2, 'CONTROL', 1, MARK, 'A3'),
    checkpoint(3, 'CONTROL', 2, null, 'C4'),
    checkpoint(4, 'FINISH', 3, null),
  ]);

  it('lists printed labels of unmarked points in backend order', () => {
    expect(missingMarkerLabels(points)).toEqual(['起', '02', '终']);
  });

  it('sends only marked points and defaults the drag offsets', () => {
    expect(markerPayload(points)).toEqual([
      { checkpoint_id: 2, x: 0.25, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 },
    ]);
  });

  it('reports empty, incomplete and ready states from the real markers', () => {
    expect(imageCourseStatus([])).toBe('EMPTY');
    expect(imageCourseStatus(points)).toBe('MISSING');
    expect(imageCourseStatus(points.filter((point) => point.id === 2))).toBe('READY');
  });
});

describe('changed-point marker payload', () => {
  const stale: ImageMarker = { x: 0.1, y: 0.1, label_dx_mm: 0, label_dy_mm: 0 };
  const points = imagePointsFromCheckpoints([
    checkpoint(1, 'START', 0, stale),
    checkpoint(2, 'CONTROL', 1, { x: 0.6, y: 0.7, label_dx_mm: 4, label_dy_mm: -3 }, 'A3'),
    checkpoint(3, 'CONTROL', 2, null, 'C4'),
    checkpoint(4, 'FINISH', 3, stale),
  ]);

  it('submits only the edited point and never the stale neighbours', () => {
    expect(changedMarkerPayload(points, 2)).toEqual([
      { checkpoint_id: 2, x: 0.6, y: 0.7, label_dx_mm: 4, label_dy_mm: -3 },
    ]);
  });

  it('keeps the label offset when the centre moves', () => {
    const moved = points.map((point) =>
      point.id === 2 && point.marker
        ? { ...point, marker: { ...point.marker, x: 0.8, y: 0.2 } }
        : point,
    );
    expect(changedMarkerPayload(moved, 2)).toEqual([
      { checkpoint_id: 2, x: 0.8, y: 0.2, label_dx_mm: 4, label_dy_mm: -3 },
    ]);
  });

  it('keeps the centre when only the label offset is dragged', () => {
    const dragged = points.map((point) =>
      point.id === 2 && point.marker
        ? { ...point, marker: { ...point.marker, label_dx_mm: -6, label_dy_mm: 2 } }
        : point,
    );
    expect(changedMarkerPayload(dragged, 2)).toEqual([
      { checkpoint_id: 2, x: 0.6, y: 0.7, label_dx_mm: -6, label_dy_mm: 2 },
    ]);
  });

  it('sends nothing when the edited point has no centre yet', () => {
    expect(changedMarkerPayload(points, 3)).toEqual([]);
    expect(changedMarkerPayload(points, 99)).toEqual([]);
  });
});

describe('printed geometry', () => {
  it('fits landscape, portrait and square pictures into the 180 mm square', () => {
    expect(printedSizeMm(1800, 900)).toEqual({ widthMm: 180, heightMm: 90 });
    expect(printedSizeMm(900, 1800)).toEqual({ widthMm: 90, heightMm: 180 });
    expect(printedSizeMm(1000, 1000)).toEqual({ widthMm: 180, heightMm: 180 });
    expect(printedSizeMm(0, 900)).toEqual({ widthMm: 0, heightMm: 0 });
  });

  it('converts a drag into printed millimetres', () => {
    const printed = printedSizeMm(1800, 900);
    const rect = { left: 0, top: 0, width: 900, height: 450 };
    const moved = offsetFromDrag({ label_dx_mm: 2, label_dy_mm: -1 }, { x: 50, y: -20 }, rect, printed);
    expect(moved.label_dx_mm).toBe(12);
    expect(moved.label_dy_mm).toBe(-5);
  });

  it('clamps drag offsets to the backend limit', () => {
    const printed = printedSizeMm(1800, 900);
    const rect = { left: 0, top: 0, width: 900, height: 450 };
    expect(offsetFromDrag({ label_dx_mm: 0, label_dy_mm: 0 }, { x: 1e6, y: -1e6 }, rect, printed)).toEqual({
      label_dx_mm: 100,
      label_dy_mm: -100,
    });
  });

  it('places the automatic label beside the leg and honours the drag offset', () => {
    const printed = printedSizeMm(1800, 900);
    const from: ImageMarker = { x: 0.2, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 };
    const to: ImageMarker = { x: 0.8, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 };
    const anchor = legLabelAnchor(from, to, printed);
    expect(anchor.x).toBeCloseTo(0.5, 6);
    // The renderer's first candidate uses the normal (-dy, dx): below a rightward leg.
    expect(anchor.y).toBeCloseTo(0.5 + 2.6 / 90, 6);

    const dragged = legLabelAnchor({ ...from, label_dy_mm: 9 }, to, printed);
    expect(dragged.y).toBeCloseTo(0.5 + 2.6 / 90 + 9 / 90, 6);
  });

  it('reports player-version paper centimetres', () => {
    const printed = printedSizeMm(1800, 900);
    const from: ImageMarker = { x: 0.2, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 };
    const to: ImageMarker = { x: 0.8, y: 0.5, label_dx_mm: 0, label_dy_mm: 0 };
    expect(paperCmBetween(from, to, printed)).toBeCloseTo(10.8, 6);
  });

  it('maps the saved label style onto the preview at picture scale', () => {
    const printed = printedSizeMm(1800, 900); // 180 mm wide
    const style = {
      ...DEFAULT_DISTANCE_STYLE,
      font_size_pt: 18,
      stroke_width_px: 4,
      color: '#FEDCBA',
      stroke_color: '#123456',
      backdrop: 'DARK' as const,
      show_leg_table: false,
    };
    const preview = previewLabelStyle(style, printed, 360);
    expect(preview.fontPx).toBeCloseTo(18 * (25.4 / 72) * 2, 6);
    expect(preview.strokePx).toBeCloseTo(4 * 2 / (300 / 25.4), 6);
    expect(preview.padPx).toBeCloseTo(1.6, 6);
    expect(preview.backgroundColor).toBe('#202020');
    expect(preview.borderColor).toBe('#6E6E6E');
    expect(preview.color).toBe('#FEDCBA');
    expect(preview.strokeColor).toBe('#123456');
  });

  it('falls back to a light plate and zero sizes before the picture is measured', () => {
    const preview = previewLabelStyle(DEFAULT_DISTANCE_STYLE, printedSizeMm(1800, 900), 0);
    expect(preview.fontPx).toBe(0);
    expect(preview.strokePx).toBe(0);
    expect(preview.backgroundColor).toBe('#FFFFFF');
    expect(preview.borderColor).toBe('#969696');
  });
});

describe('viewport maths', () => {
  const stage = { width: 400, height: 300 };

  it('fits tall and wide pictures completely inside the viewport', () => {
    // imageAspect is height / width.
    expect(fitStageSize(stage, 1.5)).toEqual({ width: 200, height: 300 });
    expect(fitStageSize(stage, 0.5)).toEqual({ width: 400, height: 200 });
    expect(fitStageSize(stage, 1)).toEqual({ width: 300, height: 300 });
    expect(fitStageSize({ width: 0, height: 0 }, 1)).toEqual({ width: 0, height: 0 });
    expect(fitStageSize(stage, 0)).toEqual({ width: 0, height: 0 });
  });

  it('clamps pointer positions into the picture', () => {
    const rect = { left: 10, top: 20, width: 200, height: 100 };
    expect(normalizePoint(110, 70, rect)).toEqual({ x: 0.5, y: 0.5 });
    expect(normalizePoint(-50, 500, rect)).toEqual({ x: 0, y: 1 });
    expect(normalizePoint(0, 0, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 });
  });

  it('keeps zoom in range and allows pan only when the scaled picture overflows', () => {
    expect(clampViewport({ zoom: 99, panX: 100, panY: -100 }, stage)).toEqual({
      zoom: 8,
      panX: 100,
      panY: -100,
    });
    expect(clampViewport({ zoom: 0.1, panX: -50, panY: 50 }, stage)).toEqual({
      zoom: 1,
      panX: 0,
      panY: 0,
    });
    expect(clampViewport({ zoom: 2, panX: -500, panY: -500 }, stage)).toEqual({
      zoom: 2,
      panX: -200,
      panY: -150,
    });

    // A fitted portrait picture stays horizontally centred, but pans vertically.
    const portrait = fitStageSize(stage, 1.5);
    expect(clampViewport({ zoom: 2, panX: 120, panY: -400 }, stage, portrait)).toEqual({
      zoom: 2,
      panX: 0,
      panY: -150,
    });
  });

  it('keeps the picture point under the cursor fixed while zooming', () => {
    const pointer = { x: 100, y: 60 };
    const next = zoomAround({ zoom: 1, panX: 0, panY: 0 }, 2, pointer.x, pointer.y, stage);
    expect(next.zoom).toBe(2);
    expect(next.panX).toBe(100);
    expect(next.panY).toBe(90);
    // Centred transform: x = center + pan + local * zoom must map back to the pointer.
    const localX = (pointer.x - stage.width / 2 - next.panX) / next.zoom;
    const localY = (pointer.y - stage.height / 2 - next.panY) / next.zoom;
    expect(stage.width / 2 + next.panX + localX * next.zoom).toBe(pointer.x);
    expect(stage.height / 2 + next.panY + localY * next.zoom).toBe(pointer.y);
  });
});
