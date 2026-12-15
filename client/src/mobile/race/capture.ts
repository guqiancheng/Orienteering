import type { ClockSnapshot } from '../native/clock';
import {
  installCameraRecovery,
  type CameraRecoveryHandle,
  type RecoveredPhoto,
  type RestoredPhotoInput,
} from '../native/cameraRecovery';
import { persistCheckpointPhoto } from '../native/camera';
import { deletePersistedPhoto } from '../native/files';
import type { AttemptGps, PendingCapture, RaceAttempt } from './types';
import { pickRaceData, RaceStoreError, type RaceStore } from './raceStore';
import { captureSession, getSessionGeneration, isSessionCurrent } from './session';

/** The run was exited or replaced while a capture step was awaiting; nothing may be written back. */
export function sessionStaleError(): RaceStoreError {
  return new RaceStoreError('SESSION_STALE');
}

export interface BeginCaptureDeps {
  store: RaceStore;
  /** Atomic boot-id + monotonic + wall-clock reading (see native/clock.ts). */
  readClock: () => Promise<ClockSnapshot>;
  /** Camera capture; the file must already be copied into Directory.Data. */
  capturePhoto: (attemptId: string) => Promise<{ photoFile: string; mimeType: string }>;
  /** Resolves after the race store write is durable; rejects on storage error. */
  flush: () => Promise<void>;
  /** Optional cleanup hook for an unconfirmed staged photo after persistence failure. */
  deletePhoto?: (photoFile: string) => Promise<void>;
}

export interface ConfirmCaptureDeps {
  store: RaceStore;
  /** Clock snapshot read when the runner taps Confirm. */
  readClock: () => Promise<ClockSnapshot>;
  /** Best recent GPS fix read at confirmation time; null when unavailable. */
  readGps: () => Promise<AttemptGps | null>;
  /** Resolves after the race store write is durable; rejects on storage error. */
  flush: () => Promise<void>;
}

export interface CancelCaptureDeps {
  store: RaceStore;
  flush: () => Promise<void>;
  deletePhoto?: (photoFile: string) => Promise<void>;
  reason?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function cleanupUnconfirmedPhoto(
  photoFile: string | null | undefined,
  deletePhoto: (path: string) => Promise<void>,
): Promise<void> {
  if (!photoFile) {
    return;
  }
  await deletePhoto(photoFile).catch(() => undefined);
}

/**
 * Phase 1 of capture (docs/TECH_PLAN.md §4.5):
 * 1. persist `pendingCapture` before launching the camera;
 * 2. capture + persist the photo into Directory.Data;
 * 3. stage the photo onto `pendingCapture` and enter the confirmation view.
 *
 * Neither GPS nor point unlocking happens here; the runner must confirm the
 * photo on the confirmation page (or retake/cancel).
 */
export async function beginCapture(
  seq: number,
  deps: BeginCaptureDeps,
): Promise<PendingCapture> {
  const deletePhoto = deps.deletePhoto ?? deletePersistedPhoto;
  const session = captureSession(deps.store);
  const stale = () => !isSessionCurrent(deps.store, session);
  const requestSnapshot = await deps.readClock();
  if (stale()) {
    throw sessionStaleError();
  }
  const pending = deps.store.getState().reserveCapture(seq, requestSnapshot);

  try {
    await deps.flush();
  } catch (error) {
    if (!stale()) {
      deps.store.getState().discardPendingCapture(pending.attemptId, errorText(error));
      await deps.flush().catch(() => undefined);
    }
    throw error;
  }

  let stagedPhotoFile: string | null = null;
  try {
    const photo = await deps.capturePhoto(pending.attemptId);
    stagedPhotoFile = photo.photoFile;
    if (stale()) {
      throw sessionStaleError();
    }
    const staged = deps.store.getState().stagePendingPhoto({
      attemptId: pending.attemptId,
      photoFile: photo.photoFile,
      mimeType: photo.mimeType,
    });
    await deps.flush();
    return staged;
  } catch (error) {
    // After an exit the pending capture is already gone; only the orphan photo needs removing.
    if (!stale()) {
      deps.store.getState().discardPendingCapture(pending.attemptId, errorText(error));
      await deps.flush().catch(() => undefined);
    }
    await cleanupUnconfirmedPhoto(stagedPhotoFile, deletePhoto);
    throw error;
  }
}

/**
 * Phase 2 of capture (docs/TECH_PLAN.md §4.5):
 * Reads the clock and GPS when the runner taps Confirm, commits the attempt,
 * and unlocks the next control ONLY after `flush()` succeeds.
 */
export async function confirmPendingCapture(
  deps: ConfirmCaptureDeps,
): Promise<RaceAttempt> {
  const before = deps.store.getState();
  const pending = before.pendingCapture;
  if (!pending) {
    throw new RaceStoreError('NO_PENDING_CAPTURE');
  }
  if (!pending.photoFile) {
    throw new RaceStoreError('PHOTO_NOT_PERSISTED');
  }
  const session = captureSession(deps.store);
  const stale = () => !isSessionCurrent(deps.store, session);

  const snapshot = await deps.readClock();
  const gps = await deps.readGps().catch(() => null);
  if (stale()) {
    throw sessionStaleError();
  }
  const rollback = pickRaceData(before);

  const attempt = deps.store.getState().completeCapture({
    attemptId: pending.attemptId,
    photoFile: pending.photoFile,
    mimeType: pending.mimeType ?? 'image/jpeg',
    gps,
    snapshot,
  });

  try {
    await deps.flush();
    return attempt;
  } catch (error) {
    // Rolling back into a session that was meanwhile exited would resurrect the old run.
    if (!stale()) {
      deps.store.setState(rollback);
      await deps.flush().catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Discards the pending capture when the runner taps Retake or Cancel on the
 * confirmation page, staying on the current control.
 */
export async function cancelPendingCapture(deps: CancelCaptureDeps): Promise<void> {
  const pending = deps.store.getState().pendingCapture;
  if (!pending) {
    return;
  }
  const session = captureSession(deps.store);
  const photoFile = pending.photoFile;
  const rollback = pickRaceData(deps.store.getState());
  deps.store.getState().discardPendingCapture(pending.attemptId, deps.reason ?? 'cancelled');
  try {
    await deps.flush();
  } catch (error) {
    if (isSessionCurrent(deps.store, session)) {
      deps.store.setState(rollback);
      await deps.flush().catch(() => undefined);
    }
    throw error;
  }
  await cleanupUnconfirmedPhoto(photoFile, deps.deletePhoto ?? deletePersistedPhoto);
}

/**
 * Stages a photo recovered from `appRestoredResult` onto the matching
 * `pendingCapture` and leaves the runner on the confirmation page (`view: 'confirm'`).
 */
export async function stageRecoveredCapture(input: {
  store: RaceStore;
  pending: PendingCapture;
  photo: RecoveredPhoto;
  flush: () => Promise<void>;
  deletePhoto?: (photoFile: string) => Promise<void>;
}): Promise<PendingCapture> {
  const { store, pending, photo, flush, deletePhoto } = input;
  const current = store.getState().pendingCapture;
  if (!current || current.attemptId !== pending.attemptId) {
    throw new Error('NO_MATCHING_PENDING_CAPTURE');
  }
  const session = captureSession(store);
  const stale = () => !isSessionCurrent(store, session);

  const staged = store.getState().stagePendingPhoto({
    attemptId: pending.attemptId,
    photoFile: photo.photoFile,
    mimeType: photo.mimeType,
  });

  try {
    await flush();
    return staged;
  } catch (error) {
    if (!stale()) {
      store.getState().discardPendingCapture(pending.attemptId, 'persist_failed');
      await flush().catch(() => undefined);
    }
    await cleanupUnconfirmedPhoto(photo.photoFile, deletePhoto ?? deletePersistedPhoto);
    throw error;
  }
}

export interface ReconcilePendingCaptureResult {
  cleared: boolean;
  discardedAttemptId: string | null;
  seq: number | null;
}

export type RaceCameraRecoveryHandle = CameraRecoveryHandle & {
  /** Self-heals a dangling photo-less `pendingCapture` inside the recovery serial chain. */
  reconcileDangling(): Promise<ReconcilePendingCaptureResult>;
};

export type ReconcilePendingCaptureDeps = {
  store: RaceStore;
  flush: () => Promise<void>;
  ready?: Promise<void>;
} & (
  | {
      runSerialized: <T>(task: () => Promise<T>) => Promise<T>;
      initialRecoverySettled?: never;
    }
  | {
      initialRecoverySettled: Promise<void>;
      runSerialized?: never;
    }
);

/**
 * Production wiring for `App.addListener('appRestoredResult', ...)`. Register it
 * during app bootstrap, before the router renders, because Capacitor may replay
 * a saved camera result as soon as the listener exists.
 *
 * Cold-start recovery is pinned to the pending capture that survived process
 * death. The eligibility window closes on the first terminal restore event or
 * when startup reconciliation finishes, so stale success/cancel/duplicate
 * events can never bind to a later capture.
 */
export async function installRaceCameraRecovery(deps: {
  store: RaceStore;
  flush: () => Promise<void>;
  ready?: Promise<void>;
  deletePhoto?: (photoFile: string) => Promise<void>;
  onError?: (error: unknown) => void;
}): Promise<RaceCameraRecoveryHandle> {
  const { store } = deps;

  if (deps.ready) {
    await deps.ready;
  }
  const bootstrapState = store.getState();
  const bootstrapPending = bootstrapState.pendingCapture;
  const recoveryTarget: PendingCapture | null =
    bootstrapPending && bootstrapState.run && bootstrapState.run.runId === bootstrapPending.runId
      ? bootstrapPending
      : null;
  let recoveryOpen = recoveryTarget !== null;
  // Restored camera results belong to the session that was open when the listener was installed.
  const bootstrapGeneration = getSessionGeneration();
  const sessionStale = () => getSessionGeneration() !== bootstrapGeneration;

  const baseHandle = await installCameraRecovery<PendingCapture>({
    getPendingCapture: () => {
      if (!recoveryOpen || !recoveryTarget || sessionStale()) {
        return null;
      }
      const state = store.getState();
      const pending = state.pendingCapture;
      if (!pending || pending.attemptId !== recoveryTarget.attemptId) {
        return null;
      }
      return state.run && state.run.runId === pending.runId ? pending : null;
    },
    persistPhoto: async (photo: RestoredPhotoInput, attemptId: string) => {
      const persisted = await persistCheckpointPhoto(photo, attemptId);
      return { photoFile: persisted.photoFile, mimeType: persisted.mimeType };
    },
    onRecovered: async ({ pending, photo }) => {
      try {
        if (sessionStale()) {
          // The run was exited/replaced while the camera was restoring: drop the orphan photo.
          await cleanupUnconfirmedPhoto(photo.photoFile, deps.deletePhoto ?? deletePersistedPhoto);
          return;
        }
        await stageRecoveredCapture({
          store,
          pending,
          photo,
          flush: deps.flush,
          deletePhoto: deps.deletePhoto,
        });
      } finally {
        recoveryOpen = false;
      }
    },
    onDiscarded: async (pending, reason) => {
      try {
        if (!sessionStale()) {
          store.getState().discardPendingCapture(pending.attemptId, reason);
          await deps.flush().catch(() => undefined);
        }
      } finally {
        recoveryOpen = false;
      }
    },
    onError: deps.onError,
  });

  const handle = baseHandle as RaceCameraRecoveryHandle;
  handle.reconcileDangling = () =>
    baseHandle.runSerialized(async () => {
      try {
        return await reconcileDanglingPendingCapture({
          store,
          flush: deps.flush,
          ready: deps.ready,
          initialRecoverySettled: Promise.resolve(),
        });
      } finally {
        recoveryOpen = false;
      }
    });
  return handle;
}

/**
 * Self-heals a dangling `pendingCapture` that still has no photo (for example,
 * when the OS killed the app while the camera was open without replaying
 * `appRestoredResult`). Must be serialized behind camera recovery or await
 * `initialRecoverySettled` so an in-flight restore is never cleared.
 */
export async function reconcileDanglingPendingCapture(
  deps: ReconcilePendingCaptureDeps,
): Promise<ReconcilePendingCaptureResult> {
  const execute = async (): Promise<ReconcilePendingCaptureResult> => {
    if (deps.ready) {
      await deps.ready;
    }
    const pending = deps.store.getState().pendingCapture;
    if (!pending || pending.photoFile) {
      return { cleared: false, discardedAttemptId: null, seq: null };
    }
    deps.store
      .getState()
      .discardPendingCapture(pending.attemptId, 'missing_photo_on_restore');
    await deps.flush();
    return {
      cleared: true,
      discardedAttemptId: pending.attemptId,
      seq: pending.seq,
    };
  };

  if (deps.runSerialized) {
    return deps.runSerialized(execute);
  }
  await deps.initialRecoverySettled;
  return execute();
}
