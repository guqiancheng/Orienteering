import { Preferences } from '@capacitor/preferences';
import type { StateStorage } from 'zustand/middleware';

export const RACE_STORAGE_KEY = 'orienteering.race.state';
export const RACE_STORAGE_VERSION = 1;

export interface TrackedStateStorage extends StateStorage {
  /** Resolves once every queued write has hit the underlying storage. */
  flush(): Promise<void>;
}

/**
 * Serializes writes so a later snapshot can never land before an earlier one.
 * Zustand's persist middleware fires writes without awaiting them; the race
 * engine awaits `flush()` before it unlocks a checkpoint or launches the camera.
 */
export function createTrackedStorage(inner: StateStorage): TrackedStateStorage {
  let tail: Promise<void> = Promise.resolve();

  return {
    getItem(name: string): Promise<string | null> | string | null {
      return inner.getItem(name);
    },
    setItem(name: string, value: string): Promise<void> {
      const write = (async () => {
        await tail.catch(() => undefined);
        await inner.setItem(name, value);
      })();
      tail = write;
      return write;
    },
    removeItem(name: string): Promise<void> | void {
      return inner.removeItem(name);
    },
    async flush(): Promise<void> {
      await tail.catch(() => undefined);
    },
  };
}

/** Capacitor Preferences keeps the run usable across process death and reboot. */
export function createPreferencesStorage(): StateStorage {
  return {
    async getItem(name: string): Promise<string | null> {
      const { value } = await Preferences.get({ key: name });
      return value ?? null;
    },
    async setItem(name: string, value: string): Promise<void> {
      await Preferences.set({ key: name, value });
    },
    async removeItem(name: string): Promise<void> {
      await Preferences.remove({ key: name });
    },
  };
}

export interface MemoryStateStorage extends StateStorage {
  dump(): Record<string, string>;
  failNextSet(error?: Error): void;
}

/** Test double; async so it exercises the same hydration path as Preferences. */
export function createMemoryStorage(
  initial: Record<string, string> = {},
): MemoryStateStorage {
  const data = new Map(Object.entries(initial));
  let nextSetError: Error | null = null;

  return {
    async getItem(name: string): Promise<string | null> {
      return data.get(name) ?? null;
    },
    async setItem(name: string, value: string): Promise<void> {
      if (nextSetError) {
        const error = nextSetError;
        nextSetError = null;
        throw error;
      }
      data.set(name, value);
    },
    async removeItem(name: string): Promise<void> {
      data.delete(name);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(data.entries());
    },
    failNextSet(error: Error = new Error('storage write failed')): void {
      nextSetError = error;
    },
  };
}
