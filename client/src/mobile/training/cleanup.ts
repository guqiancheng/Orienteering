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
  clearTrainingPrepareDraft,
  clearTrainingState,
  loadTrainingState,
} from './storage';

export interface TrainingCleanupDeps {
  preferences?: PreferencesLike;
  stopTrack?: (reason: string) => Promise<unknown>;
  listAllFiles?: () => Promise<string[]>;
  listUnpublishedFiles?: () => Promise<string[]>;
  deleteFile?: (file: string) => Promise<void>;
  archiveTracks?: (archiveId: string) => Promise<void>;
  idFactory?: () => string;
  clearState?: () => Promise<void>;
  clearDraft?: () => Promise<void>;
}

export interface TrainingCleanupResult {
  deletedFiles: string[];
  archived: boolean;
}

/**
 * Removes every local trace of a finished, exited or expired training run:
 * stop the native probe, delete/quarantine its track directory, drop owner
 * marker, state and prepare draft. Any failure throws so the page can retry.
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
  const clearState = deps.clearState ?? (() => clearTrainingState(preferences));
  const clearDraft = deps.clearDraft ?? (() => clearTrainingPrepareDraft(preferences));

  setTrackExitInProgress(true);
  bumpSessionGeneration();
  try {
    const state = await loadTrainingState(preferences).catch(() => null);
    let storedOwner: string | null = null;
    try {
      storedOwner = (await preferences.get({ key: TRACK_DIRECTORY_OWNER_KEY })).value ?? null;
    } catch {
      storedOwner = null;
    }
    const verifiedOwner =
      state && storedOwner === trainingTrackDirectoryOwner(state) ? storedOwner : null;
    if (verifiedOwner) {
      await stopTrack('USER_EXIT');
      const allFiles = await listAllFiles();
      const unpublished = await listUnpublishedFiles();
      const activeResidue = [
        ...new Set([
          ...unpublished,
          ...allFiles.filter((file) => file.endsWith(TRACK_ACTIVE_SUFFIX)),
        ]),
      ];
      if (activeResidue.length > 0) {
        await archiveTracks(idFactory());
        await preferences.remove({ key: TRACK_DIRECTORY_OWNER_KEY });
        await clearState();
        await clearDraft();
        return { deletedFiles: [], archived: true };
      }
      const deletedFiles: string[] = [];
      for (const file of allFiles) {
        await deleteFile(file);
        deletedFiles.push(file);
      }
      await preferences.remove({ key: TRACK_DIRECTORY_OWNER_KEY });
      await clearState();
      await clearDraft();
      return { deletedFiles, archived: false };
    }
    // Prepare-only or already cleaned slots must never touch unrelated tracks.
    await clearState();
    await clearDraft();
    return { deletedFiles: [], archived: false };
  } finally {
    setTrackExitInProgress(false);
  }
}
