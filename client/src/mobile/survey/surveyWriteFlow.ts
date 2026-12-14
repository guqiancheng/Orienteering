import {
  appendSurveyPoint,
  recaptureSurveyPoint,
  setSurveyReferenceImage,
  type SurveyCollectionRecord,
  type SurveyFixInput,
  type SurveyMutationResult,
  type SurveyReferenceImageRecord,
} from '../../shared/storage/surveyStore';

/**
 * Serializes the long-running writes of the survey page (location capture and
 * the reference-image picker). A second entry is rejected instead of queued so
 * a double tap cannot queue two snapshots computed from the same old state.
 */
export interface SurveyWriteLock {
  tryEnter(): boolean;
  leave(): void;
  isBusy(): boolean;
}

export function createSurveyWriteLock(): SurveyWriteLock {
  let busy = false;
  return {
    tryEnter() {
      if (busy) return false;
      busy = true;
      return true;
    },
    leave() {
      busy = false;
    },
    isBusy() {
      return busy;
    },
  };
}

export interface SurveyLatestStateDeps {
  getCollections(): readonly SurveyCollectionRecord[];
  /** Persists the new snapshot; resolves false when the local save failed. */
  persist(next: SurveyCollectionRecord[]): Promise<boolean>;
}

export type SurveyMutationReason = NonNullable<SurveyMutationResult['reason']>;

export type SurveyWriteOutcome =
  | { status: 'ok'; collections: SurveyCollectionRecord[] }
  | { status: 'persist_failed'; collections: SurveyCollectionRecord[] }
  | { status: 'rejected'; reason: SurveyMutationReason };

/**
 * Applies a mutation to the newest snapshot at completion time, never to the
 * snapshot captured when a 15 s location fix (or the photo picker) started.
 * An uploaded or deleted target therefore wins instead of being overwritten.
 */
export async function applyLatestMutation(
  deps: SurveyLatestStateDeps,
  mutate: (latest: SurveyCollectionRecord[]) => SurveyMutationResult,
): Promise<SurveyWriteOutcome> {
  const latest = [...deps.getCollections()];
  const result = mutate(latest);
  if (!result.ok) {
    return { status: 'rejected', reason: result.reason ?? 'not_found' };
  }
  if (!(await deps.persist(result.collections))) {
    return { status: 'persist_failed', collections: result.collections };
  }
  return { status: 'ok', collections: result.collections };
}

export function capturePointIntoLatest(
  deps: SurveyLatestStateDeps,
  batchId: string,
  fix: SurveyFixInput,
): Promise<SurveyWriteOutcome> {
  return applyLatestMutation(deps, (latest) => appendSurveyPoint(latest, batchId, fix));
}

export function recapturePointIntoLatest(
  deps: SurveyLatestStateDeps,
  batchId: string,
  clientPointId: string,
  fix: SurveyFixInput,
): Promise<SurveyWriteOutcome> {
  return applyLatestMutation(deps, (latest) =>
    recaptureSurveyPoint(latest, batchId, clientPointId, fix),
  );
}

export function setReferenceIntoLatest(
  deps: SurveyLatestStateDeps,
  batchId: string,
  reference: SurveyReferenceImageRecord | null,
): Promise<SurveyWriteOutcome> {
  return applyLatestMutation(deps, (latest) =>
    setSurveyReferenceImage(latest, batchId, reference),
  );
}
