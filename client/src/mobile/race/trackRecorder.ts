import { Preferences } from '@capacitor/preferences';
import {
  LAST_STOP_RECORD_FILE,
  archiveStoppedTrackDirectory,
  deleteTrackFileStrict,
  listAllTrackFiles,
  listTrackSegmentFiles,
  listUnpublishedTrackFiles,
  publishUnpublishedTrackFile,
  readLastStopRecordText,
  readTrackFileText,
} from '../native/files';
import type { RaceStore } from './raceStore';
import { defaultIdFactory } from './raceData';
import { collectTrackSegmentsDetailed } from './trackSegments';
import type { EntryMode } from './types';
import { captureSession, isSessionCurrent, getSessionGeneration } from './session';

export interface TrackRecorderDeps {
  startProbe?: () => Promise<unknown>;
  stopProbe?: (reason: string) => Promise<unknown>;
  listFiles?: () => Promise<string[]>;
  listUnpublishedFiles?: () => Promise<string[]>;
  readText?: (file: string) => Promise<string>;
  readLastStop?: () => Promise<string | null>;
  deleteFile?: (file: string) => Promise<void>;
  publishFile?: (file: string) => Promise<string>;
  listAllFiles?: () => Promise<string[]>;
  archiveTracks?: (archiveId: string) => Promise<void>;
  getOwner?: () => Promise<string | null>;
  setOwner?: (owner: string) => Promise<void>;
}

async function defaultStartProbe(): Promise<unknown> {
  const { startTrackProbe } = await import('../native/location');
  return startTrackProbe();
}

async function defaultStopProbe(reason: string): Promise<unknown> {
  const { stopTrackProbe } = await import('../native/location');
  return stopTrackProbe(reason);
}

let recordingOperation: Promise<void> = Promise.resolve();
let exitInProgress = false;

function serializeRecording<T>(operation: () => Promise<T>): Promise<T> {
  const task = recordingOperation.then(operation);
  recordingOperation = task.then(() => undefined, () => undefined);
  return task;
}

export function setTrackExitInProgress(value: boolean): void {
  exitInProgress = value;
}

export function stopTrackRecording(reason: string): Promise<unknown> {
  return serializeRecording(() => defaultStopProbe(reason));
}

export function stopMemberTrackRecording(reason: string): Promise<unknown> {
  return stopTrackRecording(reason);
}

export function stopTrainingTrackRecording(reason: string = 'USER_STOP'): Promise<unknown> {
  return stopTrackRecording(reason);
}

/**
 * Starts the native TrackRecorderService only for MEMBER runs (G04). Lightweight
 * runs and takeover flows without a member session never touch the native probe.
 */
export async function ensureMemberTrackRecording(
  entryMode: EntryMode | null | undefined,
  store?: RaceStore,
  deps: TrackRecorderDeps = {},
): Promise<boolean> {
  if (entryMode !== 'MEMBER') {
    return false;
  }
  const generation = getSessionGeneration();
  return serializeRecording(async () => {
    if (exitInProgress || generation !== getSessionGeneration()) return false;
    try {
      await (deps.startProbe ?? defaultStartProbe)();
    } catch {
      return false;
    }
    if (exitInProgress || generation !== getSessionGeneration()) return false;
    if (store && store.getState().entryMode === 'MEMBER') {
      store.getState().markTrackRecordingStarted();
    }
    return true;
  });
}

/**
 * Before admitting a fresh MEMBER run, preserve any pre-R6 orphan directory.
 * Call only at the new-run boundary, never while restoring the same run.
 * A failed stop or move leaves the old files in place and blocks admission.
 */
export const TRACK_DIRECTORY_OWNER_KEY = 'orienteering.track-directory-owner.v1';

export function prepareNewTrackRecordingOwner(
  owner: string,
  deps: TrackRecorderDeps = {},
): Promise<void> {
  const generation = getSessionGeneration();
  return serializeRecording(async () => {
    const stale = () => exitInProgress || generation !== getSessionGeneration();
    if (stale()) throw new Error('TRACK_EXIT_PENDING');
    const getOwner = deps.getOwner ?? (async () =>
      (await Preferences.get({ key: TRACK_DIRECTORY_OWNER_KEY })).value);
    const setOwner = deps.setOwner ?? (async (value: string) =>
      Preferences.set({ key: TRACK_DIRECTORY_OWNER_KEY, value }));
    const previousOwner = await getOwner();
    if (stale()) throw new Error('TRACK_EXIT_PENDING');
    if (previousOwner === owner) return;
    const files = await (deps.listAllFiles ?? listAllTrackFiles)();
    if (stale()) throw new Error('TRACK_EXIT_PENDING');
    if (files.length > 0) {
      await (deps.stopProbe ?? defaultStopProbe)('USER_STOP');
      await (deps.archiveTracks ?? archiveStoppedTrackDirectory)(defaultIdFactory());
    }
    if (stale()) throw new Error('TRACK_EXIT_PENDING');
    await setOwner(owner);
    if (stale()) throw new Error('TRACK_EXIT_PENDING');
  });
}

export function prepareNewMemberTrackRecording(
  owner: string,
  deps: TrackRecorderDeps = {},
): Promise<void> {
  return prepareNewTrackRecordingOwner(owner, deps);
}

export function prepareNewTrainingTrackRecording(
  owner: string,
  deps: TrackRecorderDeps = {},
): Promise<void> {
  return prepareNewTrackRecordingOwner(owner, deps);
}

export function trackDirectoryOwner(session: {
  runId: number;
  serverInstanceId?: string;
  serverBaseUrl?: string;
}): string {
  return JSON.stringify([session.serverInstanceId ?? session.serverBaseUrl ?? '', session.runId]);
}

/** Training runs use a separate owner namespace so run/training IDs never collide. */
export function trainingTrackDirectoryOwner(session: {
  trainingRunId: number;
  serverInstanceId?: string;
  serverBaseUrl?: string;
}): string {
  return JSON.stringify([
    'TRAINING',
    session.serverInstanceId ?? session.serverBaseUrl ?? '',
    session.trainingRunId,
  ]);
}

/**
 * Starts the native probe for an active training run (fine location + notification
 * permissions are enforced inside `startTrackProbe`). Training never borrows the
 * formal-race store; a false return tells the page recording is unavailable.
 */
export async function ensureTrainingTrackRecording(deps: TrackRecorderDeps = {}): Promise<boolean> {
  const generation = getSessionGeneration();
  return serializeRecording(async () => {
    if (exitInProgress || generation !== getSessionGeneration()) return false;
    try {
      const result = await (deps.startProbe ?? defaultStartProbe)();
      if (result && typeof result === 'object' && 'started' in result) {
        if ((result as { started?: unknown }).started === false) return false;
      }
    } catch {
      return false;
    }
    if (exitInProgress || generation !== getSessionGeneration()) return false;
    return true;
  });
}

export interface TrainingTrackSealResult {
  files: string[];
  keys: string[];
  sealPending: boolean;
  sealError: string | null;
  unpublishedFiles: string[];
}

/**
 * Stops the native training recording and seals every published segment into
 * stable upload keys. Failures stay recoverable (`sealPending`) and never throw
 * so the runner can still finish and retry sealing from the upload page.
 */
export function stopAndSealTrainingTrackRecording(
  deviceId: string | null | undefined,
  deps: TrackRecorderDeps = {},
): Promise<TrainingTrackSealResult> {
  const generation = getSessionGeneration();
  return serializeRecording(async () => {
    const stale = () => exitInProgress || generation !== getSessionGeneration();
    if (stale()) {
      return {
        files: [],
        keys: [],
        sealPending: true,
        sealError: 'TRACK_EXIT_PENDING',
        unpublishedFiles: [],
      };
    }
    let stopError: unknown = null;
    try {
      await (deps.stopProbe ?? defaultStopProbe)('USER_STOP');
    } catch (error) {
      stopError = error;
    }
    let listed: string[] = [];
    let listError: unknown | null = null;
    try {
      listed = await (deps.listFiles ?? listTrackSegmentFiles)();
    } catch (error) {
      listError = error;
    }
    let unpublishedFiles: string[] = [];
    let unpublishedError: unknown | null = null;
    if (stopError === null) {
      try {
        const candidates = await (deps.listUnpublishedFiles ?? listUnpublishedTrackFiles)();
        for (const file of candidates) {
          if (stale()) {
            return {
              files: [],
              keys: [],
              sealPending: true,
              sealError: 'TRACK_EXIT_PENDING',
              unpublishedFiles: [],
            };
          }
          try {
            const text = await (deps.readText ?? readTrackFileText)(file);
            if (text.length === 0) {
              await (deps.deleteFile ?? deleteTrackFileStrict)(file);
              continue;
            }
          } catch {
            // Unreadable/unremovable residue stays reported for quarantine on exit.
          }
          unpublishedFiles.push(file);
        }
      } catch (error) {
        unpublishedError = error;
      }
    }
    if (stale()) {
      return {
        files: [],
        keys: [],
        sealPending: true,
        sealError: 'TRACK_EXIT_PENDING',
        unpublishedFiles,
      };
    }
    if (stopError !== null || listError !== null || unpublishedError !== null) {
      const knownFiles = listError === null ? listed : [];
      const prefix =
        stopError === null && listError === null && unpublishedError !== null
          ? 'TRACK_UNPUBLISHED_ENUM_FAILED'
          : 'TRACK_SEAL_FAILED';
      const reason = [stopError, listError, unpublishedError]
        .filter((item) => item !== null)
        .map(errorText)
        .join('; ');
      return {
        files: knownFiles,
        keys: [],
        sealPending: true,
        sealError: `${prefix}: ${reason}`,
        unpublishedFiles,
      };
    }

    let collected: Awaited<ReturnType<typeof collectTrackSegmentsDetailed>>;
    try {
      collected = await collectTrackSegmentsDetailed({
        deviceId,
        files: listed,
        readText: deps.readText ?? readTrackFileText,
        readLastStop: deps.readLastStop ?? readLastStopRecordText,
      });
    } catch (error) {
      if (stale()) {
        return {
          files: [],
          keys: [],
          sealPending: true,
          sealError: 'TRACK_EXIT_PENDING',
          unpublishedFiles,
        };
      }
      return {
        files: listed,
        keys: [],
        sealPending: true,
        sealError: `TRACK_SEAL_FAILED: ${errorText(error)}`,
        unpublishedFiles,
      };
    }
    const sealedFiles = collected.segments.map((segment) => segment.file);
    const keys = collected.segments.map((segment) => segment.segmentKey);
    if (collected.failedFiles.length > 0 || collected.lastStopError !== null) {
      const reasons = [
        ...collected.failedFiles.map((failure) => `${failure.file}: ${errorText(failure.error)}`),
        ...(collected.lastStopError !== null
          ? [`${LAST_STOP_RECORD_FILE}: ${errorText(collected.lastStopError)}`]
          : []),
        ...(unpublishedFiles.length > 0
          ? [`TRACK_UNPUBLISHED_PENDING: ${unpublishedFiles.join(', ')}`]
          : []),
      ];
      return {
        files: [...new Set([...listed, ...sealedFiles])],
        keys,
        sealPending: true,
        sealError: `TRACK_SEAL_INCOMPLETE: ${reasons.join('; ')}`,
        unpublishedFiles,
      };
    }
    if (unpublishedFiles.length > 0) {
      return {
        files: sealedFiles,
        keys,
        sealPending: true,
        sealError: `TRACK_UNPUBLISHED_PENDING: ${unpublishedFiles.join(', ')}`,
        unpublishedFiles,
      };
    }
    return {
      files: sealedFiles,
      keys,
      sealPending: false,
      sealError: null,
      unpublishedFiles: [],
    };
  });
}

export interface SealTrackSegmentsResult {
  files: string[];
  keys: string[];
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

/**
 * Stops the native probe (flushing the last segment and stop record), reads
 * `tracks/*.ndjson`, seals the expected segment keys and stores them in state
 * before `markFinished` freezes the finish manifest.
 *
 * Stop/list/read failures never throw to block the score stop; they stay in a
 * persisted recoverable `trackSealPending` state until a later retry completes.
 */
export async function stopAndSealMemberTrackRecording(
  store: RaceStore,
  deps: TrackRecorderDeps = {},
): Promise<SealTrackSegmentsResult> {
  if (store.getState().entryMode !== 'MEMBER') {
    return { files: [], keys: [] };
  }
  const ticket = captureSession(store);
  return serializeRecording(async () => {
    const stale = () => exitInProgress || !isSessionCurrent(store, ticket);
    if (stale()) return { files: [], keys: [] };
    let stopError: unknown = null;
    try {
      await (deps.stopProbe ?? defaultStopProbe)('USER_STOP');
    } catch (error) {
      stopError = error;
    }
    let listed: string[] = [];
    let listError: unknown | null = null;
    try {
      listed = await (deps.listFiles ?? listTrackSegmentFiles)();
    } catch (error) {
      listError = error;
    }
    let unpublishedFiles: string[] = [];
    let unpublishedError: unknown | null = null;
    if (stopError === null) {
      try {
        const candidates = await (deps.listUnpublishedFiles ?? listUnpublishedTrackFiles)();
        for (const file of candidates) {
          if (stale()) return { files: [], keys: [] };
          // Older writers could leave a zero-byte active file after normal
          // stop. Once stopped, only delete a file proven completely empty.
          try {
            const text = await (deps.readText ?? readTrackFileText)(file);
            if (stale()) return { files: [], keys: [] };
            if (text.length === 0) {
              await (deps.deleteFile ?? deleteTrackFileStrict)(file);
              continue;
            }
            // A non-empty residue belongs to a process that is no longer
            // writing; publish it as a regular closed segment so it seals and
            // uploads instead of leaving `.ndjson.active` pending forever.
            const published = await (deps.publishFile ?? publishUnpublishedTrackFile)(file);
            if (stale()) return { files: [], keys: [] };
            listed = [...new Set([...listed, published])];
          } catch {
            // An unreadable file or failed publish/deletion remains pending.
            unpublishedFiles.push(file);
          }
        }
      } catch (error) {
        unpublishedError = error;
      }
    }
    if (stale()) return { files: [], keys: [] };
    if (stopError !== null || listError !== null || unpublishedError !== null) {
      const knownFiles = listError === null ? listed : store.getState().pendingTrackFiles;
      const prefix =
        stopError === null && listError === null && unpublishedError !== null
          ? 'TRACK_UNPUBLISHED_ENUM_FAILED'
          : 'TRACK_SEAL_FAILED';
      const reason = [stopError, listError, unpublishedError]
        .filter((item) => item !== null)
        .map(errorText)
        .join('; ');
      store.getState().markTrackSealPending(knownFiles, null, `${prefix}: ${reason}`);
      return { files: knownFiles, keys: [] };
    }

    let collected: Awaited<ReturnType<typeof collectTrackSegmentsDetailed>>;
    try {
      collected = await collectTrackSegmentsDetailed({
        deviceId: store.getState().deviceId,
        files: listed,
        readText: deps.readText ?? readTrackFileText,
        readLastStop: deps.readLastStop ?? readLastStopRecordText,
      });
    } catch (error) {
      if (stale()) return { files: [], keys: [] };
      store
        .getState()
        .markTrackSealPending(listed, null, `TRACK_SEAL_FAILED: ${errorText(error)}`);
      return { files: listed, keys: [] };
    }
    if (stale()) return { files: [], keys: [] };
    const sealedFiles = collected.segments.map((segment) => segment.file);
    const keys = collected.segments.map((segment) => segment.segmentKey);
    if (collected.failedFiles.length > 0 || collected.lastStopError !== null) {
      const reasons = [
        ...collected.failedFiles.map((failure) => `${failure.file}: ${errorText(failure.error)}`),
        ...(collected.lastStopError !== null
          ? [`${LAST_STOP_RECORD_FILE}: ${errorText(collected.lastStopError)}`]
          : []),
        ...(unpublishedFiles.length > 0
          ? [`TRACK_UNPUBLISHED_PENDING: ${unpublishedFiles.join(', ')}`]
          : []),
      ];
      const pendingFiles = [...new Set([...listed, ...sealedFiles])];
      store
        .getState()
        .markTrackSealPending(pendingFiles, keys, `TRACK_SEAL_INCOMPLETE: ${reasons.join('; ')}`);
      return { files: pendingFiles, keys };
    }
    if (unpublishedFiles.length > 0) {
      // Keep unpublished `.ndjson.active` residues out of `pendingTrackFiles` so
      // the upload queue never auto-uploads or deletes them; stay pending so
      // completion and exit UI surface a warning without blocking score stop.
      store
        .getState()
        .markTrackSealPending(
          sealedFiles,
          keys,
          `TRACK_UNPUBLISHED_PENDING: ${unpublishedFiles.join(', ')}`,
        );
      return { files: sealedFiles, keys };
    }
    store.getState().sealTrackSegments(sealedFiles, keys);
    return { files: sealedFiles, keys };
  });
}
