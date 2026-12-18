import {
  listTrackSegmentFiles,
  readLastStopRecordText,
  readTrackFileText,
} from '../native/files';
import type { RaceStore } from './raceStore';
import { collectTrackSegments } from './trackSegments';
import type { EntryMode } from './types';

export interface TrackRecorderDeps {
  startProbe?: () => Promise<unknown>;
  stopProbe?: (reason: string) => Promise<unknown>;
  listFiles?: () => Promise<string[]>;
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

/**
 * Stops the native probe (flushing the last segment and stop record), reads
 * `tracks/*.ndjson`, seals the expected segment keys and stores them in state
 * before `markFinished` freezes the finish manifest.
 */
export async function stopAndSealMemberTrackRecording(
  store: RaceStore,
  deps: TrackRecorderDeps = {},
): Promise<SealTrackSegmentsResult> {
  if (store.getState().entryMode !== 'MEMBER') {
    return { files: [], keys: [] };
  }
  try {
    await (deps.stopProbe ?? defaultStopProbe)('USER_STOP');
  } catch {
    // Finish must never block on the native stop; still seal whatever reached disk.
  }
  let files: string[] = [];
  try {
    files = await (deps.listFiles ?? listTrackSegmentFiles)();
  } catch {
    files = [];
  }
  let segments: Awaited<ReturnType<typeof collectTrackSegments>> = [];
  try {
    segments = await collectTrackSegments({
      deviceId: store.getState().deviceId,
      files,
      readText: deps.readText ?? readTrackFileText,
      readLastStop: deps.readLastStop ?? readLastStopRecordText,
    });
  } catch {
    segments = [];
  }
  const sealedFiles = segments.map((segment) => segment.file);
  const keys = segments.map((segment) => segment.segmentKey);
  store.getState().sealTrackSegments(sealedFiles, keys);
  return { files: sealedFiles, keys };
}
