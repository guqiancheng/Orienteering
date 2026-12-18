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

/**
 * Removes every local trace of a finished, exited or expired training run.
 * The cleanup intent is persisted once as a `TRAINING_LEAVE` pending_cleanup
 * journal before any stop/delete/clear step, then executed through the shared
 * fail-closed recovery path so a crash mid-cleanup resumes on next cold start.
 */
export async function cleanupTrainingLocal(
  deps: TrainingCleanupDeps = {},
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

  let trackFiles: string[] = [];
  let trackArchiveId: string | null = null;
  let trackOwnerVerified = false;
  let needStopService = false;

  if (verifiedOwner) {
    needStopService = true;
    let allFiles: string[] = [];
    let unpublished: string[] = [];
    let listFailed = false;
    try {
      allFiles = await listAllFiles();
    } catch {
      listFailed = true;
    }
    if (!listFailed) {
      try {
        unpublished = await listUnpublishedFiles();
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
    trackFiles = allFiles;
    if (listFailed || activeResidue.length > 0) {
      trackArchiveId = idFactory();
      trackOwnerVerified = false;
    } else {
      trackOwnerVerified = true;
    }
  }

  const record: PendingCleanup = {
    scope: 'TRAINING_LEAVE',
    runId: null,
    photoFiles: [],
    trackFiles,
    trackArchiveId,
    trackOwnerVerified,
    needStopService,
    pendingNotify: null,
    preservedCredentials: null,
  };
  await preferences.set({
    key: PENDING_CLEANUP_KEY,
    value: JSON.stringify(record),
  });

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

  return {
    deletedFiles: trackArchiveId ? [] : [...trackFiles],
    archived: trackArchiveId !== null,
  };
}
