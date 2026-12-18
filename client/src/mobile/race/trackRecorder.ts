import {
  LAST_STOP_RECORD_FILE,
  listTrackSegmentFiles,
  listUnpublishedTrackFiles,
  readLastStopRecordText,
  readTrackFileText,
} from '../native/files';
import type { RaceStore } from './raceStore';
import { collectTrackSegmentsDetailed } from './trackSegments';
import type { EntryMode } from './types';

export interface TrackRecorderDeps {
  startProbe?: () => Promise<unknown>;
  stopProbe?: (reason: string) => Promise<unknown>;
  listFiles?: () => Promise<string[]>;
  listUnpublishedFiles?: () => Promise<string[]>;
  readText?: (file: string) => Promise<string>;
  readLastStop?: () => Promise<string | null>;
}

async function defaultStartProbe(): Promise<unknown> {
  const { startTrackProbe } = await import('../native/location');
  return startTrackProbe();
}

async function defaultStopProbe(reason: string): Promise<unknown> {
  const { stopTrackProbe } = await import('../native/location');
  return stopTrackProbe(reason);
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
  try {
    await (deps.startProbe ?? defaultStartProbe)();
  } catch {
    return false;
  }
  if (store && store.getState().entryMode === 'MEMBER') {
    store.getState().markTrackRecordingStarted();
  }
  return true;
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
      unpublishedFiles = await (deps.listUnpublishedFiles ?? listUnpublishedTrackFiles)();
    } catch (error) {
      unpublishedError = error;
    }
  }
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
    store
      .getState()
      .markTrackSealPending(listed, null, `TRACK_SEAL_FAILED: ${errorText(error)}`);
    return { files: listed, keys: [] };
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
}
