import { Preferences } from '@capacitor/preferences';
import { parseSurveyStore, serializeSurveyStore } from './surveyParsing';
import {
  SURVEY_STORE_KEY,
  type MemorySurveyKeyValueStore,
  type SurveyCollectionRecord,
  type SurveyCollectionsListener,
  type SurveyKeyValueStore,
  type SurveyStoreUpdateResult,
} from './surveyTypes';

/**
 * Offline survey collections of an IMAGE-mode draft event.
 *
 * Everything here is local-first: the only network call in the whole feature is
 * the explicit upload (see `uploadSurvey.ts`). The three persistent states are
 * `local` (never confirmed by the server), `uploading` (request in flight) and
 * `uploaded` (server receipt stored, collection locked read-only).
 */

export { SURVEY_MAX_NOTE_LENGTH, SURVEY_MAX_POINTS, SURVEY_STORE_KEY, SURVEY_STORE_VERSION } from './surveyTypes';
export type {
  CopySurveyCollectionOptions,
  CreateSurveyCollectionOptions,
  MemorySurveyKeyValueStore,
  NewSurveyPointInput,
  SurveyCollectionRecord,
  SurveyCollectionState,
  SurveyCollectionTarget,
  SurveyCollectionsListener,
  SurveyFixInput,
  SurveyKeyValueStore,
  SurveyMutationResult,
  SurveyPointRecord,
  SurveyReferenceImageRecord,
  SurveyStoreUpdateResult,
  SurveyUploadPayload,
  SurveyUploadPlan,
  SurveyUploadReceipt,
} from './surveyTypes';
export {
  bindLegacySurveyCollections,
  createSurveyBatchId,
  createSurveyPointId,
  isSameSurveyCollectionTarget,
  isSurveyCollectionOnServer,
  normalizeSurveyServerKey,
  parseSurveyStore,
  selectSurveyCollections,
  serializeSurveyStore,
  surveyCollectionTargetKey,
} from './surveyParsing';
export {
  INTERRUPTED_UPLOAD_NOTICE,
  appendSurveyPoint,
  beginSurveyUpload,
  buildSurveyUploadPayload,
  completeSurveyUpload,
  copySurveyCollection,
  createSurveyCollection,
  deleteSurveyCollection,
  deleteSurveyPoint,
  failSurveyUpload,
  isSurveyCollectionEditable,
  recaptureSurveyPoint,
  recoverInterruptedUpload,
  renameSurveyCollection,
  setSurveyReferenceImage,
  updateSurveyPointNote,
} from './surveyMutations';

function createPreferencesSurveyKeyValueStore(): SurveyKeyValueStore {
  return {
    async get(key: string): Promise<string | null> {
      const { value } = await Preferences.get({ key });
      return value ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      await Preferences.set({ key, value });
    },
  };
}

export function createMemorySurveyKeyValueStore(
  initial: Record<string, string> = {},
): MemorySurveyKeyValueStore {
  const data = new Map(Object.entries(initial));
  return {
    async get(key: string): Promise<string | null> {
      return data.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      data.set(key, value);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(data.entries());
    },
  };
}

export class SurveyCollectionsRepository {
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<SurveyCollectionsListener>();

  constructor(private readonly store: SurveyKeyValueStore = createPreferencesSurveyKeyValueStore()) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async readRaw(): Promise<SurveyCollectionRecord[]> {
    const raw = await this.store.get(SURVEY_STORE_KEY);
    return parseSurveyStore(raw);
  }

  private async writeRaw(collections: readonly SurveyCollectionRecord[]): Promise<void> {
    await this.store.set(SURVEY_STORE_KEY, serializeSurveyStore(collections));
    const snapshot = [...collections];
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  subscribe(listener: SurveyCollectionsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Returns the raw persisted state. Recovery of an interrupted `uploading`
   * marker is a caller concern (`recoverInterruptedUpload`) so the caller can
   * distinguish active in-process uploads from process-restart leftovers.
   */
  load(): Promise<SurveyCollectionRecord[]> {
    return this.enqueue(() => this.readRaw());
  }

  save(collections: readonly SurveyCollectionRecord[]): Promise<void> {
    return this.enqueue(() => this.writeRaw(collections));
  }

  /**
   * Serializes read-modify-write across all callers and page instances so a
   * slow operation never overwrites newer writes from another instance.
   */
  update<T>(
    mutate: (current: SurveyCollectionRecord[]) => SurveyStoreUpdateResult<T>,
  ): Promise<T> {
    return this.enqueue(async () => {
      const current = await this.readRaw();
      const { collections, persist = true, result } = mutate(current);
      if (persist) {
        await this.writeRaw(collections);
      }
      return result;
    });
  }
}

export function createSurveyCollectionsRepository(
  store?: SurveyKeyValueStore,
): SurveyCollectionsRepository {
  return new SurveyCollectionsRepository(store);
}

let sharedSurveyCollectionsRepository: SurveyCollectionsRepository | null = null;

/** Process-wide shared repository so page logout/re-login and uploads share one queue. */
export function getSharedSurveyCollectionsRepository(): SurveyCollectionsRepository {
  if (!sharedSurveyCollectionsRepository) {
    sharedSurveyCollectionsRepository = new SurveyCollectionsRepository(
      createPreferencesSurveyKeyValueStore(),
    );
  }
  return sharedSurveyCollectionsRepository;
}
