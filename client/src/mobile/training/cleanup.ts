import { Preferences } from '@capacitor/preferences';
import {
  TRACK_ACTIVE_SUFFIX,
  archiveStoppedTrackDirectory,
  deleteTrackFileStrict,
  listAllTrackFiles,
  listUnpublishedTrackFiles,
} from '../native/files';
import { defaultIdFactory } from '../race/raceData';
import { bumpSessionGeneration } from '../race/session';
import {
  TRACK_DIRECTORY_OWNER_KEY,
  setTrackExitInProgress,
  stopTrainingTrackRecording,
  trainingTrackDirectoryOwner,
} from '../race/trackRecorder';
import type { PreferencesLike } from '../race/types';
import {
  PENDING_CLEANUP_KEY,
  readPendingCleanup,
  resumePendingCleanup,
  type PendingCleanup,
} from '../race/exitRun';
import { getRaceStore, type RaceStoreHandle } from '../race/raceStore';
import { loadTrainingState } from './storage';

export interface TrainingCleanupDeps {
  preferences?: PreferencesLike;
  stopTrack?: (reason: string) => Promise<unknown>;
  listAllFiles?: () => Promise<string[]>;
  listUnpublishedFiles?: () => Promise<string[]>;
  deleteFile?: (file: string) => Promise<void>;
  archiveTracks?: (archiveId: string) => Promise<void>;
  idFactory?: () => string;
  handle?: RaceStoreHandle;
}

export interface TrainingCleanupResult {
  deletedFiles: string[];
  archived: boolean;
}

async function planTrainingCleanup(
  preferences: PreferencesLike,
  files: {
    listAllFiles: () => Promise<string[]>;
    listUnpublishedFiles: () => Promise<string[]>;
    idFactory: () => string;
  },
): Promise<PendingCleanup> {
  const state = await loadTrainingState(preferences).catch(() => null);
  let storedOwner: string | null = null;
  try {
    storedOwner = (await preferences.get({ key: TRACK_DIRECTORY_OWNER_KEY })).value ?? null;
  } catch {
    storedOwner = null;
  }
  const verifiedOwner = Boolean(
    state && storedOwner === trainingTrackDirectoryOwner(state),
  );

  const plan: PendingCleanup = {
    scope: 'TRAINING_LEAVE',
    runId: null,
    photoFiles: [],
    trackFiles: [],
    trackArchiveId: null,
    trackOwnerVerified: false,
    needStopService: false,
    pendingNotify: null,
    preservedCredentials: null,
  };
  if (!verifiedOwner) return plan;

  plan.needStopService = true;
  let allFiles: string[] = [];
  let unpublished: string[] = [];
  let listFailed = false;
  try {
    allFiles = await files.listAllFiles();
  } catch {
    listFailed = true;
  }
  if (!listFailed) {
    try {
      unpublished = await files.listUnpublishedFiles();
    } catch {
      listFailed = true;
    }
  }
  const activeResidue = [
    ...new Set([
      ...unpublished,
      ...allFiles.filter((file) => file.endsWith(TRACK_ACTIVE_SUFFIX)),
    ]),
  ];
  plan.trackFiles = allFiles;
  if (listFailed || activeResidue.length > 0) {
    plan.trackArchiveId = files.idFactory();
  } else {
    plan.trackOwnerVerified = true;
  }
  return plan;
}

let cleanupInFlight: Promise<TrainingCleanupResult> | null = null;

/**
 * Removes every local trace of a finished, exited or expired training run.
 * `pending_cleanup` is the single source of truth: a new `TRAINING_LEAVE`
 * journal is persisted once before any stop/delete/clear step, while an
 * existing journal (e.g. from a failed earlier attempt) is resumed as-is so a
 * retry never overwrites the original track list/owner evidence.
 */
export function cleanupTrainingLocal(
  deps: TrainingCleanupDeps = {},
): Promise<TrainingCleanupResult> {
  if (cleanupInFlight) return cleanupInFlight;
  const task = runCleanupTrainingLocal(deps).finally(() => {
    if (cleanupInFlight === task) cleanupInFlight = null;
  });
  cleanupInFlight = task;
  return task;
}

async function runCleanupTrainingLocal(
  deps: TrainingCleanupDeps,
): Promise<TrainingCleanupResult> {
  const preferences = deps.preferences ?? Preferences;
  const stopTrack = deps.stopTrack ?? stopTrainingTrackRecording;
  const listAllFiles = deps.listAllFiles ?? listAllTrackFiles;
  const listUnpublishedFiles = deps.listUnpublishedFiles ?? listUnpublishedTrackFiles;
  const deleteFile = deps.deleteFile ?? deleteTrackFileStrict;
  const archiveTracks = deps.archiveTracks ?? archiveStoppedTrackDirectory;
  const idFactory = deps.idFactory ?? defaultIdFactory;

  setTrackExitInProgress(true);
  bumpSessionGeneration();

  let record = await readPendingCleanup(preferences);
  if (!record) {
    record = await planTrainingCleanup(preferences, {
      listAllFiles,
      listUnpublishedFiles,
      idFactory,
    });
    await preferences.set({
      key: PENDING_CLEANUP_KEY,
      value: JSON.stringify(record),
    });
  }

  await resumePendingCleanup({
    handle: deps.handle ?? getRaceStore(),
    preferences,
    stopService: async () => {
      await stopTrack('USER_EXIT');
    },
    listTracks: listAllFiles,
    deleteTrack: deleteFile,
    archiveTracks,
    isOnline: () => false,
    gcRetainedTracks: async () => ({ total: 0, deleted: [], failed: [], remaining: [] }),
  });

  const archived = record.trackArchiveId != null;
  return {
    deletedFiles: archived ? [] : [...record.trackFiles],
    archived,
  };
}
