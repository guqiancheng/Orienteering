import {
  appendSurveyPoint,
  createSurveyCollection,
  recaptureSurveyPoint,
  recoverInterruptedUpload,
  setSurveyReferenceImage,
  type SurveyCollectionRecord,
  type SurveyCollectionsRepository,
  type SurveyFixInput,
  type SurveyMutationResult,
  type SurveyReferenceImageRecord,
} from '../../shared/storage/surveyStore';

/**
 * Serializes the long-running UI pickers of a single survey page (location
 * capture and reference-image picker) so a double tap cannot start two fixes.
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

export type SurveyWriteRepository = Pick<SurveyCollectionsRepository, 'update'>;

export type SurveyMutationReason = NonNullable<SurveyMutationResult['reason']>;

export type SurveyWriteOutcome =
  | { status: 'ok'; collections: SurveyCollectionRecord[] }
  | { status: 'persist_failed'; collections: SurveyCollectionRecord[] }
  | { status: 'rejected'; reason: SurveyMutationReason };

/**
 * Applies a mutation inside the shared serialized repository queue so it
 * always reads and writes against the latest persisted state across page
 * instances and background uploads.
 */
export async function applyLatestMutation(
  repository: SurveyWriteRepository,
  mutate: (latest: SurveyCollectionRecord[]) => SurveyMutationResult,
): Promise<SurveyWriteOutcome> {
  let pendingCollections: SurveyCollectionRecord[] = [];
  try {
    return await repository.update<SurveyWriteOutcome>((latest) => {
      const result = mutate(latest);
      if (!result.ok) {
        return {
          collections: latest,
          persist: false,
          result: { status: 'rejected', reason: result.reason ?? 'not_found' },
        };
      }
      pendingCollections = result.collections;
      return {
        collections: result.collections,
        persist: true,
        result: { status: 'ok', collections: result.collections },
      };
    });
  } catch {
    return { status: 'persist_failed', collections: pendingCollections };
  }
}

export function capturePointIntoLatest(
  repository: SurveyWriteRepository,
  batchId: string,
  fix: SurveyFixInput,
): Promise<SurveyWriteOutcome> {
  return applyLatestMutation(repository, (latest) => appendSurveyPoint(latest, batchId, fix));
}

export function recapturePointIntoLatest(
  repository: SurveyWriteRepository,
  batchId: string,
  clientPointId: string,
  fix: SurveyFixInput,
): Promise<SurveyWriteOutcome> {
  return applyLatestMutation(repository, (latest) =>
    recaptureSurveyPoint(latest, batchId, clientPointId, fix),
  );
}

export function setReferenceIntoLatest(
  repository: SurveyWriteRepository,
  batchId: string,
  reference: SurveyReferenceImageRecord | null,
): Promise<SurveyWriteOutcome> {
  return applyLatestMutation(repository, (latest) =>
    setSurveyReferenceImage(latest, batchId, reference),
  );
}

export function selectOfflineSurveyCollections(
  collections: readonly SurveyCollectionRecord[],
  eventId: number | null,
  serverKey: string | null,
  legacyServerKey: string | null = null,
): SurveyCollectionRecord[] {
  return collections.filter((collection) =>
    collection.eventId === eventId && isInOfflineScope(collection, serverKey, legacyServerKey),
  );
}

function isInOfflineScope(
  collection: SurveyCollectionRecord,
  serverKey: string | null,
  legacyServerKey: string | null = null,
): boolean {
  return !collection.serverKey ||
    collection.serverKey === serverKey ||
    collection.serverKey === legacyServerKey;
}

export interface PrepareSurveyCollectionsOptions {
  repository: SurveyWriteRepository;
  eventId: number;
  serverKey: string | null;
  legacyServerKey?: string | null;
  isUploadActive?: (collection: SurveyCollectionRecord) => boolean;
  now?: number;
}

export interface PrepareSurveyCollectionsResult {
  collections: SurveyCollectionRecord[];
  eventCollections: SurveyCollectionRecord[];
  hadInterrupted: boolean;
}

/**
 * Loads collections atomically, recovers only `uploading` records that are not
 * actively running in this process, and ensures the current event has at
 * least one collection. Records with unknown ownership stay unassigned.
 */
export function prepareSurveyCollections(
  options: PrepareSurveyCollectionsOptions,
): Promise<PrepareSurveyCollectionsResult> {
  const isUploadActive = options.isUploadActive ?? (() => false);
  return options.repository.update((stored) => {
    let changed = false;
    let hadInterrupted = false;

    let next = stored.map((collection) => {
      if (collection.state !== 'uploading' || isUploadActive(collection)) {
        return collection;
      }
      changed = true;
      if (
        collection.eventId === options.eventId &&
        isInOfflineScope(collection, options.serverKey, options.legacyServerKey)
      ) {
        hadInterrupted = true;
      }
      return recoverInterruptedUpload(collection);
    });

    let eventCollections = selectOfflineSurveyCollections(
      next, options.eventId, options.serverKey, options.legacyServerKey,
    );
    if (eventCollections.length === 0) {
      const created = createSurveyCollection(next, options.eventId, {
        serverKey: options.serverKey,
        now: options.now,
      });
      next = created.collections;
      eventCollections = [created.collection];
      changed = true;
    }

    return {
      collections: next,
      persist: changed,
      result: {
        collections: next,
        eventCollections,
        hadInterrupted,
      },
    };
  });
}
