import { createStore, type StoreApi } from 'zustand/vanilla';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { StateStorage } from 'zustand/middleware';
import {
  createPreferencesStorage,
  createTrackedStorage,
  RACE_STORAGE_KEY,
  RACE_STORAGE_VERSION,
} from './persistence';
import { createRaceActions, type RaceState } from './raceActions';
import { defaultIdFactory, normalizeRaceData, pickRaceData } from './raceData';
import { createInitialRaceData, type RaceData } from './types';

export { RaceStoreError } from './raceErrors';
export { pickRaceData, normalizeRaceData } from './raceData';
export {
  attemptsForSeq,
  latestAttempt,
  canFinishRun,
  pendingUploadAttempts,
  conflictingUploadAttempts,
} from './raceSelectors';
export type { RaceState } from './raceActions';

export type RaceStore = StoreApi<RaceState>;

export interface RaceStoreOptions {
  storage?: StateStorage;
  storageKey?: string;
  now?: () => number;
  idFactory?: () => string;
}

export interface RaceStoreHandle {
  store: RaceStore;
  /** Resolves after persisted state is merged, or rejects if hydration fails. */
  ready: Promise<void>;
  /** Returns the hydration error if initial storage loading or parsing failed. */
  getHydrationError(): unknown | null;
  /** Resolves once queued writes are durable (rejects if the write failed). */
  flush(): Promise<void>;
  /** Clears persisted state and resets the in-memory store. */
  clearPersisted(): Promise<void>;
}

/**
 * Persisted projection. Transient queue progress is normalized so a run that
 * was killed mid-upload resumes from `idle` rather than a stale `running`.
 */
function snapshotPersisted(state: RaceData): RaceData {
  const data = pickRaceData(state);
  const status = data.upload.status;
  return {
    ...data,
    upload: {
      status: status === 'running' || status === 'waiting' ? 'idle' : status,
      failures: 0,
      lastError: data.upload.lastError,
      nextRetryAt: null,
      lastSyncedAt: data.upload.lastSyncedAt,
    },
  };
}

export function createRaceStore(options: RaceStoreOptions = {}): RaceStoreHandle {
  const now = options.now ?? (() => Date.now());
  const idFactory = options.idFactory ?? defaultIdFactory;
  const tracked = createTrackedStorage(options.storage ?? createPreferencesStorage());

  let hydrationError: unknown | null = null;
  let resolveReady: () => void = () => undefined;
  let rejectReady: (error: unknown) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => undefined);

  const store = createStore<RaceState>()(
    persist(
      (set, get) => ({
        ...createInitialRaceData(now()),
        ...createRaceActions({ get, set, now, idFactory }),
      }),
      {
        name: options.storageKey ?? RACE_STORAGE_KEY,
        version: RACE_STORAGE_VERSION,
        storage: createJSONStorage(() => tracked),
        partialize: (state) => snapshotPersisted(state),
        merge: (persisted, current) => ({
          ...current,
          ...normalizeRaceData(persisted, now()),
        }),
        migrate: (persisted, _version) => normalizeRaceData(persisted, now()),
        onRehydrateStorage: () => (_state, error) => {
          if (error !== undefined) {
            hydrationError = error;
            rejectReady(error);
            return;
          }
          resolveReady();
        },
      },
    ),
  );

  return {
    store,
    ready,
    getHydrationError: () => hydrationError,
    flush: () => tracked.flush(),
    async clearPersisted(): Promise<void> {
      store.getState().resetAll();
      await tracked.flush();
      await tracked.removeItem(options.storageKey ?? RACE_STORAGE_KEY);
      await tracked.flush();
    },
  };
}

// ---------------------------------------------------------------------------
// Lazy app singleton (avoids touching Preferences in unit tests)
// ---------------------------------------------------------------------------

let defaultHandle: RaceStoreHandle | null = null;

export function getRaceStore(): RaceStoreHandle {
  if (!defaultHandle) {
    defaultHandle = createRaceStore();
  }
  return defaultHandle;
}
