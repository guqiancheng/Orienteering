import { describe, expect, it } from 'vitest';

import { APPEND_MODE, reduceAfterRemove, reduceMapClick } from './editorState';
import { courseRoute, createCourseModel, MAX_CONTROLS, type CourseModel } from './model';

const BASE: [number, number] = [116.397428, 39.90923];

function point(index: number): [number, number] {
  return [BASE[0] + index * 0.0005, BASE[1]];
}

function modelWithControls(count: number): CourseModel {
  return createCourseModel({
    controls: Array.from({ length: count }, (_, index) => ({
      lng: point(index)[0],
      lat: point(index)[1],
      code: `A${index}`,
    })),
  });
}

describe('reduceMapClick', () => {
  it('applies two clicks from the same batch to the latest draft', () => {
    let model = createCourseModel();
    const first = reduceMapClick(model, APPEND_MODE, ...point(0), { id: 'c1', code: 'A3' });
    model = first.model;
    const second = reduceMapClick(model, first.mode, ...point(1), { id: 'c2', code: 'C4' });

    expect(second.model.controls.map((control) => control.id)).toEqual(['c1', 'c2']);
    expect(second.added?.id).toBe('c2');
  });

  it('consumes a one-shot start mode exactly once', () => {
    const model = createCourseModel();
    const first = reduceMapClick(model, { type: 'start' }, ...point(0), {});
    expect(first.mode.type).toBe('append');
    expect(first.model.start).not.toBeNull();

    const second = reduceMapClick(first.model, first.mode, ...point(1), { id: 'c1', code: 'A3' });
    expect(second.model.controls).toHaveLength(1);
    expect(second.model.start?.lng).toBe(point(0)[0]);
  });

  it('inserts after the anchor even after an earlier point was deleted', () => {
    const model = createCourseModel({
      controls: [
        { lng: point(0)[0], lat: point(0)[1], code: 'A3' },
        { lng: point(1)[0], lat: point(1)[1], code: 'C4' },
        { lng: point(2)[0], lat: point(2)[1], code: 'K7' },
      ],
    });
    const [a, b] = model.controls;

    const afterRemoval = reduceAfterRemove(model, a.id, {
      type: 'insert',
      afterControlId: b.id,
    });
    expect(afterRemoval.mode).toEqual({ type: 'insert', afterControlId: b.id });

    const result = reduceMapClick(
      afterRemoval.model,
      afterRemoval.mode,
      ...point(3),
      { id: 'd1', code: 'P3' },
    );
    expect(result.model.controls.map((control) => control.id)).toEqual([b.id, 'd1', model.controls[2].id]);
  });

  it('cancels insert mode when the anchor itself is deleted', () => {
    const model = modelWithControls(2);
    const anchor = model.controls[0];
    const result = reduceAfterRemove(model, anchor.id, {
      type: 'insert',
      afterControlId: anchor.id,
    });

    expect(result.mode.type).toBe('append');
    expect(courseRoute(result.model)).toHaveLength(1);
  });

  it('does not add a control past the 30 point cap', () => {
    const model = modelWithControls(MAX_CONTROLS);
    const result = reduceMapClick(model, APPEND_MODE, ...point(40), { id: 'nope', code: 'P7' });

    expect(result.model).toBe(model);
    expect(result.added).toBeNull();
    expect(result.model.controls).toHaveLength(MAX_CONTROLS);
  });
});
