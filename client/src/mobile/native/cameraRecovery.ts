import { App, type AppRestoredResult } from '@capacitor/app';

/**
 * The subset of a `pendingCapture` record the recovery flow needs. The race
 * store persists these values before the camera is launched (see
 * docs/TECH_PLAN.md §4.5).
 */
export interface PendingCaptureLike {
  runId: number;
  seq: number;
  attemptId: string;
  attemptSeq: number;
  photoFile?: string | null;
}

export interface RestoredPhotoInput {
  path?: string;
  webPath?: string;
  format?: string;
}

export interface RecoveredPhoto {
  photoFile: string;
  mimeType: string;
}

export type CameraRecoveryFailureReason = 'cancelled' | 'restore_failed' | 'persist_failed';

export interface CameraRecoveryDeps<P extends PendingCaptureLike = PendingCaptureLike> {
  /** Read at event time: the store may have been rehydrated after the listener was installed. */
  getPendingCapture: () => P | null | Promise<P | null>;
  /** Copies the restored camera file into Directory.Data under the attempt id. */
  persistPhoto: (photo: RestoredPhotoInput, attemptId: string) => Promise<RecoveredPhoto>;
  /** Called after the photo is safely on disk, so the UI can open the confirmation page. */
  onRecovered: (input: { pending: P; photo: RecoveredPhoto }) => void | Promise<void>;
  /** Called when the restored capture cannot be used; the app stays on the current point. */
  onDiscarded?: (pending: P, reason: CameraRecoveryFailureReason) => void | Promise<void>;
  /** Called when an unexpected error (e.g. store hydration failure) aborts recovery handling. */
  onError?: (error: unknown) => void;
}

export interface CameraRestoreEvent {
  pluginId?: string;
  methodName?: string;
  success?: boolean;
  data?: Record<string, unknown> | null;
  error?: { message?: string } | null;
}

export function isCameraRestoreEvent(
  event: Pick<CameraRestoreEvent, 'pluginId' | 'methodName'> | null | undefined,
): boolean {
  return Boolean(event && event.pluginId === 'Camera' && event.methodName === 'getPhoto');
}

export function extractRestoredPhoto(event: CameraRestoreEvent): RestoredPhotoInput | null {
  const data = event.data;
  if (!data) {
    return null;
  }
  const path = typeof data.path === 'string' && data.path ? data.path : undefined;
  const webPath = typeof data.webPath === 'string' && data.webPath ? data.webPath : undefined;
  if (!path && !webPath) {
    return null;
  }
  return {
    path,
    webPath,
    format: typeof data.format === 'string' && data.format ? data.format : undefined,
  };
}

/**
 * Handles one `appRestoredResult` event. Returns:
 * - `ignored` when the event is not a restored camera photo or no capture is pending;
 * - `recovered` when the photo was persisted and `onRecovered` ran;
 * - `discarded` when the capture was cancelled or could not be persisted.
 */
export async function handleAppRestoredResult<P extends PendingCaptureLike>(
  event: CameraRestoreEvent,
  deps: CameraRecoveryDeps<P>,
): Promise<'ignored' | 'recovered' | 'discarded'> {
  if (!isCameraRestoreEvent(event)) {
    return 'ignored';
  }
  const pending = await deps.getPendingCapture();
  if (!pending) {
    return 'ignored';
  }
  // A staged photo means no camera is in flight; this restore is a duplicate or stale.
  if (pending.photoFile) {
    return 'ignored';
  }

  if (event.success === false) {
    await deps.onDiscarded?.(pending, 'cancelled');
    return 'discarded';
  }

  const photo = extractRestoredPhoto(event);
  if (!photo) {
    await deps.onDiscarded?.(pending, 'restore_failed');
    return 'discarded';
  }

  let persisted: RecoveredPhoto;
  try {
    persisted = await deps.persistPhoto(photo, pending.attemptId);
  } catch {
    await deps.onDiscarded?.(pending, 'persist_failed');
    return 'discarded';
  }

  try {
    await deps.onRecovered({ pending, photo: persisted });
  } catch {
    await deps.onDiscarded?.(pending, 'persist_failed');
    return 'discarded';
  }
  return 'recovered';
}

export type CameraRecoveryHandle = (() => Promise<void>) & {
  /** Resolves once all queued recovery and serialized tasks have settled. */
  whenSettled(): Promise<void>;
  /** Serializes `task` behind any in-flight `appRestoredResult` handling. */
  runSerialized<T>(task: () => Promise<T>): Promise<T>;
};

/**
 * Registers the cold-start camera recovery listener. Capacitor may deliver the
 * restored result as soon as the listener is registered, so this must be called
 * during app bootstrap, before the router renders.
 */
export async function installCameraRecovery<P extends PendingCaptureLike>(
  deps: CameraRecoveryDeps<P>,
): Promise<CameraRecoveryHandle> {
  let chain: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task);
    chain = next.catch(() => undefined);
    return next;
  };

  const listener = await App.addListener('appRestoredResult', (event: AppRestoredResult) => {
    enqueue(() =>
      handleAppRestoredResult(
        {
          pluginId: event.pluginId,
          methodName: event.methodName,
          success: event.success,
          data: event.data as Record<string, unknown> | null | undefined,
          error: event.error as { message?: string } | null | undefined,
        },
        deps,
      ),
    ).catch((error) => {
      deps.onError?.(error);
    });
  });

  // Round-trip barrier: native replays retained restores only after processing
  // addListener, so this guarantees delivery before callers reconcile dangling state.
  await App.getState().catch(() => undefined);

  const uninstall = async (): Promise<void> => {
    await listener.remove();
    await chain;
  };

  uninstall.whenSettled = (): Promise<void> => chain.then(() => undefined);
  uninstall.runSerialized = <T>(task: () => Promise<T>): Promise<T> => enqueue(task);

  return uninstall;
}
