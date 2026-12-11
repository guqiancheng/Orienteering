import type { ClockSnapshot } from '../native/clock';
import {
  installCameraRecovery,
  type RecoveredPhoto,
  type RestoredPhotoInput,
} from '../native/cameraRecovery';
import { persistCheckpointPhoto } from '../native/camera';
import type { AttemptGps, PendingCapture, RaceAttempt } from './types';
import type { RaceStore } from './raceStore';

export interface CaptureDeps {
  store: RaceStore;
  /** Atomic boot-id + monotonic + wall-clock reading (see native/clock.ts). */
  readClock: () => Promise<ClockSnapshot>;
  /** Camera capture; the file must already be copied into Directory.Data. */
  capturePhoto: (attemptId: string) => Promise<{ photoFile: string; mimeType: string }>;
  /** Best recent GPS fix; null when unavailable (OCR-only scoring). */
  readGps: () => Promise<AttemptGps | null>;
  /** Resolves after the race store write is durable. */
  flush: () => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Full capture flow from docs/TECH_PLAN.md §4.5:
 * 1. persist `pendingCapture` before the camera is launched;
 * 2. capture + persist the photo;
 * 3. read the clock and GPS at confirmation time;
 * 4. commit the attempt, which only then unlocks the next point.
 *
 * Any failure (cancel, permission denied, full disk) discards the pending
 * capture and leaves the runner on the current point.
 */
export async function captureAttempt(
  seq: number,
  deps: CaptureDeps,
): Promise<RaceAttempt> {
  const requestSnapshot = await deps.readClock();
  const pending = deps.store.getState().reserveCapture(seq, requestSnapshot);

  try {
    await deps.flush();
    const photo = await deps.capturePhoto(pending.attemptId);
    const snapshot = await deps.readClock();
    const gps = await deps.readGps().catch(() => null);
    const attempt = deps.store.getState().completeCapture({
      attemptId: pending.attemptId,
      photoFile: photo.photoFile,
      mimeType: photo.mimeType,
      gps,
      snapshot,
    });
    await deps.flush();
    return attempt;
  } catch (error) {
    deps.store.getState().discardPendingCapture(pending.attemptId, errorText(error));
    await deps.flush().catch(() => undefined);
    throw error;
  }
}

/**
 * Completes an attempt whose photo arrived through the cold-start camera restore
 * path. The pending record must still match the one persisted before capture.
 */
export async function completeRecoveredCapture(input: {
  store: RaceStore;
  pending: PendingCapture;
  photo: RecoveredPhoto;
  readClock: () => Promise<ClockSnapshot>;
  readGps: () => Promise<AttemptGps | null>;
  flush: () => Promise<void>;
}): Promise<RaceAttempt> {
  const { store, pending, photo, readClock, readGps, flush } = input;
  const current = store.getState().pendingCapture;
  if (!current || current.attemptId !== pending.attemptId) {
    throw new Error('NO_MATCHING_PENDING_CAPTURE');
  }
  const snapshot = await readClock();
  const gps = await readGps().catch(() => null);
  const attempt = store.getState().completeCapture({
    attemptId: pending.attemptId,
    photoFile: photo.photoFile,
    mimeType: photo.mimeType,
    gps,
    snapshot,
  });
  await flush();
  return attempt;
}

/**
 * Production wiring for `App.addListener('appRestoredResult', ...)`. Register it
 * during app bootstrap, before the router renders, because Capacitor may replay
 * a saved camera result as soon as the listener exists.
 */
export async function installRaceCameraRecovery(
  deps: Omit<CaptureDeps, 'capturePhoto'>,
): Promise<() => Promise<void>> {
  const { store } = deps;

  return installCameraRecovery<PendingCapture>({
    getPendingCapture: () => {
      const state = store.getState();
      const pending = state.pendingCapture;
      if (!pending) {
        return null;
      }
      return state.run && state.run.runId === pending.runId ? pending : null;
    },
    persistPhoto: async (photo: RestoredPhotoInput, attemptId: string) => {
      const persisted = await persistCheckpointPhoto(photo, attemptId);
      return { photoFile: persisted.photoFile, mimeType: persisted.mimeType };
    },
    onRecovered: async ({ pending, photo }) => {
      await completeRecoveredCapture({
        store,
        pending,
        photo,
        readClock: deps.readClock,
        readGps: deps.readGps,
        flush: deps.flush,
      });
    },
    onDiscarded: async (pending, reason) => {
      store.getState().discardPendingCapture(pending.attemptId, reason);
      await deps.flush();
    },
  });
}
