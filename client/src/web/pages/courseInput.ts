import type { LngLat } from '../../shared/geo/haversine';
import type { CourseInput } from '../course-editor/model';
import type { components } from '../../shared/api/schema';

type Checkpoint = components['schemas']['CheckpointResponse'];

function coordinateOf(checkpoint: Checkpoint): { lng: number; lat: number } | null {
  if (checkpoint.lng_gcj02 == null || checkpoint.lat_gcj02 == null) return null;
  return { lng: checkpoint.lng_gcj02, lat: checkpoint.lat_gcj02 };
}

/** Server checkpoints in running order → the editor's initial draft. */
export function checkpointsToCourseInput(checkpoints: Checkpoint[] | undefined): CourseInput {
  const list = checkpoints ?? [];
  const start = list.find((checkpoint) => checkpoint.kind === 'START');
  const finish = list.find((checkpoint) => checkpoint.kind === 'FINISH');
  return {
    start: start ? coordinateOf(start) : null,
    controls: list
      .filter((checkpoint) => checkpoint.kind === 'CONTROL')
      .sort((left, right) => left.seq - right.seq)
      .flatMap((checkpoint) => {
        const coordinate = coordinateOf(checkpoint);
        if (!coordinate) return [];
        return [{ ...coordinate, code: checkpoint.code ?? '' }];
      }),
    finish: finish ? coordinateOf(finish) : null,
  };
}

/** Centre of the saved course, so the editor opens on the existing route. */
export function courseCenter(checkpoints: Checkpoint[] | undefined): LngLat | undefined {
  const coordinates = (checkpoints ?? []).flatMap((checkpoint) => {
    const coordinate = coordinateOf(checkpoint);
    return coordinate ? [coordinate] : [];
  });
  if (coordinates.length === 0) return undefined;
  const lng = coordinates.reduce((sum, point) => sum + point.lng, 0) / coordinates.length;
  const lat = coordinates.reduce((sum, point) => sum + point.lat, 0) / coordinates.length;
  return [lng, lat];
}
