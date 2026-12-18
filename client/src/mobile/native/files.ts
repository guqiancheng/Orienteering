import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';

const PHOTO_STORAGE_DIR = 'photos';
const TRACK_STORAGE_DIR = 'tracks';
export const TRACK_PUBLISHED_SUFFIX = '.ndjson';
export const TRACK_ACTIVE_SUFFIX = '.ndjson.active';
export const LAST_STOP_RECORD_FILE = `${TRACK_STORAGE_DIR}/last-stop.json`;

export interface PersistedPhoto {
  photoFile: string;
  uri: string;
  webPath: string;
}

export function buildPhotoStoragePath(attemptId: string, ext: string = 'jpg'): string {
  const safeId = attemptId.trim().replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) {
    throw new Error('attemptId must contain at least one alphanumeric character');
  }
  const safeExt = ext.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
  return `${PHOTO_STORAGE_DIR}/${safeId}.${safeExt}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, mimeType: string = 'image/jpeg'): Blob {
  const cleaned = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function ensurePhotosDir(): Promise<void> {
  try {
    await Filesystem.mkdir({
      path: PHOTO_STORAGE_DIR,
      directory: Directory.Data,
      recursive: true,
    });
  } catch {
    // Directory may already exist on Android; ignore EEXIST errors.
  }
}

/**
 * Copies a freshly captured camera file from temporary cache into Directory.Data
 * so Android cache eviction cannot lose un-uploaded checkpoint photos.
 */
export async function persistPhotoToDataDir(
  source: { path?: string; webPath?: string; format?: string },
  attemptId: string,
): Promise<PersistedPhoto> {
  const targetPath = buildPhotoStoragePath(attemptId, source.format || 'jpg');
  await ensurePhotosDir();

  if (source.path) {
    try {
      const copied = await Filesystem.copy({
        from: source.path,
        to: targetPath,
        toDirectory: Directory.Data,
      });
      return {
        photoFile: targetPath,
        uri: copied.uri,
        webPath: Capacitor.convertFileSrc(copied.uri),
      };
    } catch (copyErr) {
      if (!source.webPath) {
        throw copyErr;
      }
      // Fallback to webPath fetch + writeFile if absolute/content URI copy fails on a device.
    }
  }

  if (source.webPath) {
    const resp = await fetch(source.webPath);
    if (!resp.ok) {
      throw new Error(`Failed to read captured photo from webPath (HTTP ${resp.status})`);
    }
    const base64 = arrayBufferToBase64(await resp.arrayBuffer());
    const written = await Filesystem.writeFile({
      path: targetPath,
      directory: Directory.Data,
      data: base64,
      recursive: true,
    });
    return {
      photoFile: targetPath,
      uri: written.uri,
      webPath: Capacitor.convertFileSrc(written.uri),
    };
  }

  throw new Error('Captured photo has neither path nor webPath');
}

async function readPhotoAsBase64(photoFile: string): Promise<string> {
  const res = await Filesystem.readFile({
    path: photoFile,
    directory: Directory.Data,
  });
  if (typeof res.data !== 'string') {
    return arrayBufferToBase64(await res.data.arrayBuffer());
  }
  return res.data;
}

export async function readPhotoAsBlob(
  photoFile: string,
  mimeType: string = 'image/jpeg',
): Promise<Blob> {
  const base64 = await readPhotoAsBase64(photoFile);
  return base64ToBlob(base64, mimeType);
}

export async function getPhotoWebPath(photoFile: string): Promise<string> {
  const { uri } = await Filesystem.getUri({
    path: photoFile,
    directory: Directory.Data,
  });
  return Capacitor.convertFileSrc(uri);
}

export async function deletePersistedPhoto(photoFile: string): Promise<void> {
  try {
    await Filesystem.deleteFile({
      path: photoFile,
      directory: Directory.Data,
    });
  } catch {
    // Ignore if already deleted.
  }
}

/**
 * Lists every checkpoint photo currently stored under `photos/` in
 * Directory.Data, including staged/camera-recovered files that the race store
 * no longer references. Missing directory means nothing to clean.
 */
export async function listPersistedPhotos(): Promise<string[]> {
  try {
    const result = await Filesystem.readdir({
      path: PHOTO_STORAGE_DIR,
      directory: Directory.Data,
    });
    return (result.files ?? [])
      .map((entry) => entry.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0)
      .map((name) => (name.includes('/') ? name : `${PHOTO_STORAGE_DIR}/${name}`));
  } catch {
    return [];
  }
}

function isFileNotFoundError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /not exist|does not exist|enoent|no such file/i.test(text);
}

/**
 * Deletes one checkpoint photo and reports failures to the caller. A file that
 * is already gone counts as deleted (idempotent retry); any other storage error
 * throws so exit cleanup can stop and ask the player to retry.
 */
export async function deletePersistedPhotoStrict(photoFile: string): Promise<void> {
  try {
    await Filesystem.deleteFile({
      path: photoFile,
      directory: Directory.Data,
    });
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error;
    }
  }
}

async function listTrackDirectoryNames(): Promise<string[]> {
  try {
    const result = await Filesystem.readdir({
      path: TRACK_STORAGE_DIR,
      directory: Directory.Data,
    });
    return (result.files ?? [])
      .map((entry) => entry.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0)
      .map((name) => (name.includes('/') ? name : `${TRACK_STORAGE_DIR}/${name}`));
  } catch (error) {
    if (isFileNotFoundError(error)) {
      return [];
    }
    throw error;
  }
}

/** Lists published native track segment files (`tracks/*.ndjson`) ready for upload. */
export async function listTrackSegmentFiles(): Promise<string[]> {
  return (await listTrackDirectoryNames()).filter((name) => name.endsWith(TRACK_PUBLISHED_SUFFIX));
}

/** Lists unpublished in-progress or interrupted native segment files (`tracks/*.ndjson.active`). */
export async function listUnpublishedTrackFiles(): Promise<string[]> {
  return (await listTrackDirectoryNames()).filter((name) => name.endsWith(TRACK_ACTIVE_SUFFIX));
}

/** Lists every file under `tracks/` for exit cleanup (segments + last-stop.json). */
export async function listAllTrackFiles(): Promise<string[]> {
  if (!Capacitor.isNativePlatform()) return [];
  return listTrackDirectoryNames();
}

/** Reads a text file (track NDJSON or stop record) from Directory.Data as UTF-8. */
export async function readTrackFileText(relativePath: string): Promise<string> {
  const result = await Filesystem.readFile({
    path: relativePath,
    directory: Directory.Data,
    encoding: Encoding.UTF8,
  });
  if (typeof result.data !== 'string') {
    throw new Error(`Track file ${relativePath} was not returned as UTF-8 text`);
  }
  return result.data;
}

/** Reads `tracks/last-stop.json`; only a missing stop record is optional. */
export async function readLastStopRecordText(): Promise<string | null> {
  try {
    return await readTrackFileText(LAST_STOP_RECORD_FILE);
  } catch (error) {
    if (isFileNotFoundError(error)) {
      return null;
    }
    throw error;
  }
}

export function deleteTrackFileStrict(trackFile: string): Promise<void> {
  return deletePersistedPhotoStrict(trackFile);
}

export const RETAINED_TRACK_DIR_PREFIX = 'tracks-retained-';
export const RETAINED_TRACK_META_FILE = '.retained-meta.json';
export const DEFAULT_RETAINED_TRACK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_RETAINED_TRACK_MAX_COUNT = 5;

let retainedTrackOpChain: Promise<unknown> = Promise.resolve();

function runRetainedTrackOp<T>(op: () => Promise<T>): Promise<T> {
  const next = retainedTrackOpChain.then(op, op);
  retainedTrackOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Move the entire stopped recording directory outside the active namespace.
 * The caller persists the archive id before exit and retries the same rename.
 * Never overwrite a destination or silently discard a directory on failure.
 */
export async function archiveStoppedTrackDirectory(archiveId: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  if (!/^[a-zA-Z0-9_-]+$/.test(archiveId)) {
    throw new Error('INVALID_TRACK_ARCHIVE_ID');
  }
  const to = `${RETAINED_TRACK_DIR_PREFIX}${archiveId}`;
  return runRetainedTrackOp(async () => {
    const exists = async (path: string): Promise<boolean> => {
      try {
        await Filesystem.stat({ path, directory: Directory.Data });
        return true;
      } catch (error) {
        if (isFileNotFoundError(error)) return false;
        throw error;
      }
    };
    if (!(await exists(TRACK_STORAGE_DIR))) return;
    if (await exists(to)) throw new Error('TRACK_ARCHIVE_ALREADY_EXISTS');
    await Filesystem.rename({
      from: TRACK_STORAGE_DIR,
      to,
      directory: Directory.Data,
      toDirectory: Directory.Data,
    });
    // Record quarantine time separately because Android renameTo may keep old mtimes.
    // Best-effort so metadata write failure never blocks or rolls back archiving.
    try {
      await Filesystem.writeFile({
        path: `${to}/${RETAINED_TRACK_META_FILE}`,
        data: JSON.stringify({ archivedAt: Date.now() }),
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      });
    } catch {
      // Fall back to filesystem mtime if metadata cannot be persisted.
    }
  });
}

export interface RetainedTrackDirectory {
  /** Directory name under Directory.Data, e.g. `tracks-retained-<id>`. */
  name: string;
  /** Latest modification time (epoch ms) observed on the dir or its files, or 0 if unavailable. */
  mtime: number;
  /** Persisted quarantine time (epoch ms) from `.retained-meta.json`, when present. */
  archivedAt?: number;
  /** Total size in bytes of files inside the directory (recursive). */
  sizeBytes: number;
}

export interface RetainedTrackGcOptions {
  nowMs?: number;
  maxAgeMs?: number;
  maxCount?: number;
}

export interface RetainedTrackGcResult {
  total: number;
  deleted: string[];
  failed: Array<{ name: string; error: unknown }>;
  remaining: RetainedTrackDirectory[];
}

export function isRetainedTrackDirName(name: string): boolean {
  if (!name.startsWith(RETAINED_TRACK_DIR_PREFIX)) return false;
  const suffix = name.slice(RETAINED_TRACK_DIR_PREFIX.length);
  return suffix.length > 0 && /^[A-Za-z0-9_-]+$/.test(suffix);
}

function toFiniteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function getRetainedTrackTimestamp(dir: RetainedTrackDirectory): number {
  const archivedAt = toFiniteNonNegative(dir.archivedAt);
  return archivedAt > 0 ? archivedAt : toFiniteNonNegative(dir.mtime);
}

function compareRetainedTrackDirsNewestFirst(
  a: RetainedTrackDirectory,
  b: RetainedTrackDirectory,
): number {
  const diff = getRetainedTrackTimestamp(b) - getRetainedTrackTimestamp(a);
  if (diff !== 0) return diff;
  return b.name.localeCompare(a.name);
}

async function readRetainedTrackArchivedAt(dirName: string): Promise<number> {
  try {
    const result = await Filesystem.readFile({
      path: `${dirName}/${RETAINED_TRACK_META_FILE}`,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
    });
    if (typeof result.data !== 'string') return 0;
    const parsed = JSON.parse(result.data) as { archivedAt?: unknown };
    return toFiniteNonNegative(parsed?.archivedAt);
  } catch {
    return 0;
  }
}

async function measureDirectoryStats(
  dirPath: string,
  initialMtime: number,
  isRoot = false,
): Promise<{ mtime: number; sizeBytes: number; hasMeta: boolean }> {
  let mtime = initialMtime;
  let sizeBytes = 0;
  let hasMeta = false;
  try {
    const result = await Filesystem.readdir({
      path: dirPath,
      directory: Directory.Data,
    });
    for (const entry of result.files ?? []) {
      if (isRoot && entry.name === RETAINED_TRACK_META_FILE) {
        hasMeta = true;
        continue;
      }
      const entryMtime = toFiniteNonNegative(entry.mtime);
      if (entryMtime > mtime) mtime = entryMtime;
      const childPath = entry.name.includes('/') ? entry.name : `${dirPath}/${entry.name}`;
      if (entry.type === 'directory') {
        const sub = await measureDirectoryStats(childPath, entryMtime, false);
        if (sub.mtime > mtime) mtime = sub.mtime;
        sizeBytes += sub.sizeBytes;
      } else {
        sizeBytes += toFiniteNonNegative(entry.size);
      }
    }
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      // Keep partial metadata if a child cannot be read; deletion still handles errors explicitly.
    }
  }
  return { mtime, sizeBytes, hasMeta };
}

/**
 * Lists all quarantined `tracks-retained-*` directories under Directory.Data,
 * sorted newest-first. Returns `[]` on web or when the root directory is missing.
 */
export async function listRetainedTrackDirectories(): Promise<RetainedTrackDirectory[]> {
  if (!Capacitor.isNativePlatform()) return [];
  let entries: Array<{ name: string; type?: string; mtime?: number }> = [];
  try {
    const result = await Filesystem.readdir({
      path: '',
      directory: Directory.Data,
    });
    entries = result.files ?? [];
  } catch (error) {
    if (isFileNotFoundError(error)) return [];
    throw error;
  }

  const dirs: RetainedTrackDirectory[] = [];
  for (const entry of entries) {
    if (typeof entry.name !== 'string' || !isRetainedTrackDirName(entry.name)) continue;
    if (entry.type !== undefined && entry.type !== 'directory') continue;
    const stats = await measureDirectoryStats(entry.name, toFiniteNonNegative(entry.mtime), true);
    const archivedAt = stats.hasMeta ? await readRetainedTrackArchivedAt(entry.name) : 0;
    const item: RetainedTrackDirectory = {
      name: entry.name,
      mtime: stats.mtime,
      sizeBytes: stats.sizeBytes,
    };
    if (archivedAt > 0) {
      item.archivedAt = archivedAt;
    }
    dirs.push(item);
  }
  return dirs.sort(compareRetainedTrackDirsNewestFirst);
}

/**
 * Deletes a single quarantined `tracks-retained-<id>` directory recursively.
 * Idempotent when already removed; throws on invalid name or storage errors so
 * callers can surface retry.
 */
export async function deleteRetainedTrackDirectory(name: string): Promise<void> {
  if (!isRetainedTrackDirName(name)) {
    throw new Error('INVALID_RETAINED_TRACK_DIR');
  }
  try {
    await Filesystem.rmdir({
      path: name,
      directory: Directory.Data,
      recursive: true,
    });
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error;
    }
  }
}

/**
 * Selects quarantined `tracks-retained-*` directories eligible for automatic GC:
 * - exceeds `maxCount` (default keep newest 5), OR
 * - has a known timestamp older than `maxAgeMs` (default 7 days).
 * Directories with unknown mtime (<= 0) are never evicted solely by age.
 */
export function selectRetainedTrackDirsToGc(
  dirs: readonly RetainedTrackDirectory[],
  options: RetainedTrackGcOptions = {},
): RetainedTrackDirectory[] {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_RETAINED_TRACK_MAX_AGE_MS;
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? DEFAULT_RETAINED_TRACK_MAX_COUNT));
  const sorted = [...dirs].sort(compareRetainedTrackDirsNewestFirst);
  return sorted.filter((dir, index) => {
    if (index >= maxCount) return true;
    const timestamp = getRetainedTrackTimestamp(dir);
    return timestamp > 0 && nowMs - timestamp > maxAgeMs;
  });
}

async function deleteRetainedTrackDirsBatch(
  targets: readonly RetainedTrackDirectory[],
  allDirs: readonly RetainedTrackDirectory[],
): Promise<RetainedTrackGcResult> {
  const deleted: string[] = [];
  const failed: Array<{ name: string; error: unknown }> = [];
  const deletedSet = new Set<string>();
  for (const dir of targets) {
    try {
      await deleteRetainedTrackDirectory(dir.name);
      deleted.push(dir.name);
      deletedSet.add(dir.name);
    } catch (error) {
      failed.push({ name: dir.name, error });
    }
  }
  return {
    total: allDirs.length,
    deleted,
    failed,
    remaining: allDirs.filter((dir) => !deletedSet.has(dir.name)),
  };
}

/**
 * Automatically evicts expired (> 7 days) or excess (> 5 newest)
 * `tracks-retained-*` directories. Never throws so startup / new races are
 * never blocked by residue cleanup errors.
 */
export async function gcRetainedTrackDirectories(
  options: RetainedTrackGcOptions = {},
): Promise<RetainedTrackGcResult> {
  if (!Capacitor.isNativePlatform()) {
    return { total: 0, deleted: [], failed: [], remaining: [] };
  }
  return runRetainedTrackOp(async () => {
    try {
      const dirs = await listRetainedTrackDirectories();
      if (dirs.length === 0) {
        return { total: 0, deleted: [], failed: [], remaining: [] };
      }
      const targets = selectRetainedTrackDirsToGc(dirs, options);
      if (targets.length === 0) {
        return { total: dirs.length, deleted: [], failed: [], remaining: dirs };
      }
      return await deleteRetainedTrackDirsBatch(targets, dirs);
    } catch (error) {
      return {
        total: 0,
        deleted: [],
        failed: [{ name: RETAINED_TRACK_DIR_PREFIX, error }],
        remaining: [],
      };
    }
  });
}

/**
 * Manually removes all quarantined `tracks-retained-*` directories. Failures
 * are returned in `failed` so the UI can keep the entry visible for retry.
 */
export async function clearAllRetainedTrackDirectories(): Promise<RetainedTrackGcResult> {
  if (!Capacitor.isNativePlatform()) {
    return { total: 0, deleted: [], failed: [], remaining: [] };
  }
  return runRetainedTrackOp(async () => {
    const dirs = await listRetainedTrackDirectories();
    if (dirs.length === 0) {
      return { total: 0, deleted: [], failed: [], remaining: [] };
    }
    return deleteRetainedTrackDirsBatch(dirs, dirs);
  });
}
