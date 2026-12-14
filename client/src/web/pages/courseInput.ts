import type { LngLat } from '../../shared/geo/haversine';
import type { CourseInput } from '../course-editor/model';
import type { components } from '../../shared/api/schema';

type Checkpoint = components['schemas']['CheckpointResponse'];

/** Server checkpoints in running order → the editor's initial draft. */
export function checkpointsToCourseInput(checkpoints: Checkpoint[] | undefined): CourseInput {
  const list = checkpoints ?? [];
  const start = list.find((checkpoint) => checkpoint.kind === 'START');
  const finish = list.find((checkpoint) => checkpoint.kind === 'FINISH');
  return {
    start: start ? { lng: start.lng_gcj02, lat: start.lat_gcj02 } : null,
    controls: list
      .filter((checkpoint) => checkpoint.kind === 'CONTROL')
      .sort((left, right) => left.seq - right.seq)
      .map((checkpoint) => ({
        lng: checkpoint.lng_gcj02,
        lat: checkpoint.lat_gcj02,
        code: checkpoint.code ?? '',
      })),
    finish: finish ? { lng: finish.lng_gcj02, lat: finish.lat_gcj02 } : null,
  };
}

/** Centre of the saved course, so the editor opens on the existing route. */
export function courseCenter(checkpoints: Checkpoint[] | undefined): LngLat | undefined {
  const list = checkpoints ?? [];
  if (list.length === 0) return undefined;
  const lng = list.reduce((sum, checkpoint) => sum + checkpoint.lng_gcj02, 0) / list.length;
  const lat = list.reduce((sum, checkpoint) => sum + checkpoint.lat_gcj02, 0) / list.length;
  return [lng, lat];
}
