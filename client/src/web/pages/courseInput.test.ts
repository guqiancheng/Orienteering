import { describe, expect, it } from 'vitest';

import type { components } from '../../shared/api/schema';
import { checkpointsToCourseInput, courseCenter } from './courseInput';

type Checkpoint = components['schemas']['CheckpointResponse'];

function checkpoint(overrides: Partial<Checkpoint> & Pick<Checkpoint, 'id' | 'kind' | 'seq'>): Checkpoint {
  return {
    event_id: 1,
    lng_gcj02: 116.397,
    lat_gcj02: 39.909,
    code: null,
    ...overrides,
  };
}

describe('checkpointsToCourseInput', () => {
  it('maps checkpoints into start, ordered controls and finish', () => {
    const input = checkpointsToCourseInput([
      checkpoint({ id: 3, kind: 'CONTROL', seq: 2, code: 'K3', lng_gcj02: 116.4, lat_gcj02: 39.92 }),
      checkpoint({ id: 1, kind: 'START', seq: 0, lng_gcj02: 116.39, lat_gcj02: 39.9 }),
      checkpoint({ id: 4, kind: 'FINISH', seq: 3, lng_gcj02: 116.41, lat_gcj02: 39.93 }),
      checkpoint({ id: 2, kind: 'CONTROL', seq: 1, code: 'A7' }),
    ]);

    expect(input.start).toEqual({ lng: 116.39, lat: 39.9 });
    expect(input.finish).toEqual({ lng: 116.41, lat: 39.93 });
    expect(input.controls).toEqual([
      { lng: 116.397, lat: 39.909, code: 'A7' },
      { lng: 116.4, lat: 39.92, code: 'K3' },
    ]);
  });

  it('keeps an empty course saveable-shaped but without controls', () => {
    expect(checkpointsToCourseInput(undefined)).toEqual({ start: null, controls: [], finish: null });
  });
});

describe('courseCenter', () => {
  it('averages the saved points and stays undefined for an empty course', () => {
    expect(courseCenter(undefined)).toBeUndefined();
    expect(
      courseCenter([
        checkpoint({ id: 1, kind: 'CONTROL', seq: 1, lng_gcj02: 116, lat_gcj02: 39 }),
        checkpoint({ id: 2, kind: 'CONTROL', seq: 2, lng_gcj02: 118, lat_gcj02: 41 }),
      ]),
    ).toEqual([117, 40]);
  });
});
