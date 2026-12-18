import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';

const TRACK_STORAGE_DIR = 'tracks';
export const RETAINED_TRACK_DIR_PREFIX = 'tracks-retained-';
export const RETAINED_TRACK_META_FILE = '.retained-meta.json';
export const DEFAULT_RETAINED_TRACK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_RETAINED_TRACK_MAX_COUNT = 5;

/**
 * How reliably the quarantine time of a retained directory is known:
 * - confirmed: metadata exists, is readable and holds a positive archivedAt.
 * - legacy-missing: no metadata file; GC may backfill a conservative baseline once.
 * - unverified: metadata exists but is unreadable or invalid; never auto-evicted.
 */
export type RetainedTrackTimestampState = 'confirmed' | 'legacy-missing' | 'unverified';

/**
 * Where a confirmed `archivedAt` came from:
 * - archive: written immediately before the quarantine rename; authoritative for both
 *   age-based and count-based eviction.
 * - first-seen: conservative backfill baseline for legacy directories without metadata;
 *   it only proves the directory existed at discovery time, so it supports age-based
 *   expiry but never counts toward the "keep newest N" quota.
 */
export type RetainedTrackTimestampSource = 'archive' | 'first-seen';

export interface RetainedTrackDirectory {
  /** Directory name under Directory.Data, e.g. `tracks-retained-<id>`. */
  name: string;
  /** Latest modification time (epoch ms) observed on the dir or its files, or 0 if unavailable. */
  mtime: number;
  /** Persisted quarantine time or first-seen baseline (epoch ms) from `.retained-meta.json`. */
  archivedAt?: number;
  /** Origin of `archivedAt`; confirmed entries without it are treated as `archive`. */
  timestampSource?: RetainedTrackTimestampSource;
  /** Total size in bytes of files inside the directory (recursive). */
  sizeBytes: number;
  /** Reliability of the time used for retention decisions. */
  timestampState: RetainedTrackTimestampState;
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

function isFileNotFoundError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /not exist|does not exist|enoent|no such file/i.test(text);
}

function toFiniteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function isRetainedTrackDirName(name: string): boolean {
  if (!name.startsWith(RETAINED_TRACK_DIR_PREFIX)) return false;
  const suffix = name.slice(RETAINED_TRACK_DIR_PREFIX.length);
  return suffix.length > 0 && /^[A-Za-z0-9_-]+$/.test(suffix);
}

function isConfirmedTimestamp(dir: RetainedTrackDirectory): boolean {
  return dir.timestampState === 'confirmed' && toFiniteNonNegative(dir.archivedAt) > 0;
}

function isArchiveTimestamp(dir: RetainedTrackDirectory): boolean {
  return isConfirmedTimestamp(dir) && dir.timestampSource !== 'first-seen';
}

function getConfirmedTimestamp(dir: RetainedTrackDirectory): number {
  return isConfirmedTimestamp(dir) ? toFiniteNonNegative(dir.archivedAt) : 0;
}

// Name ordering is display-only; destructive count eviction never splits timestamp ties.
function compareRetainedTrackDirsNewestFirst(
  a: RetainedTrackDirectory,
  b: RetainedTrackDirectory,
): number {
  const diff = getConfirmedTimestamp(b) - getConfirmedTimestamp(a);
  if (diff !== 0) return diff;
  return b.name.localeCompare(a.name);
}

// Archiving has its own short critical section so an exit-triggered move never
// waits behind a long-running background scan or recursive deletion.
let archiveOpChain: Promise<unknown> = Promise.resolve();

function runArchiveOp<T>(op: () => Promise<T>): Promise<T> {
  const next = archiveOpChain.then(op, op);
  archiveOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// Automatic GC and manual clear stay mutually exclusive so they never delete
// duplicate targets or report inconsistent remaining sets.
let gcOpChain: Promise<unknown> = Promise.resolve();
let gcCancelRequested = false;

function runGcOp<T>(op: () => Promise<T>): Promise<T> {
  const next = gcOpChain.then(op, op);
  gcOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Move the entire stopped recording directory outside the active namespace.
 * The caller persists the archive id before exit and retries the same rename.
 * Never overwrite a destination or silently discard a directory on failure.
 * Quarantine time is written before the rename so the moved directory carries
 * its authoritative timestamp; if that write fails the rename still proceeds
 * and GC later treats the directory conservatively.
 */
export async function archiveStoppedTrackDirectory(archiveId: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  if (!/^[a-zA-Z0-9_-]+$/.test(archiveId)) {
    throw new Error('INVALID_TRACK_ARCHIVE_ID');
  }
  const to = `${RETAINED_TRACK_DIR_PREFIX}${archiveId}`;
  return runArchiveOp(async () => {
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
    const liveMetaPath = `${TRACK_STORAGE_DIR}/${RETAINED_TRACK_META_FILE}`;
    let metaWritten = false;
    try {
      await Filesystem.writeFile({
        path: liveMetaPath,
        data: JSON.stringify({ archivedAt: Date.now(), source: 'archive' }),
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      });
      metaWritten = true;
    } catch {
      // Quarantine time cannot be persisted; the candidate stays protected during GC.
    }
    try {
      await Filesystem.rename({
        from: TRACK_STORAGE_DIR,
        to,
        directory: Directory.Data,
        toDirectory: Directory.Data,
      });
    } catch (error) {
      if (metaWritten) {
        try {
          await Filesystem.deleteFile({ path: liveMetaPath, directory: Directory.Data });
        } catch {
          // Best-effort cleanup so a failed rename does not leave metadata in tracks/.
        }
      }
      throw error;
    }
  });
}

interface RetainedTrackMeta {
  archivedAt: number;
  source: RetainedTrackTimestampSource;
}

async function readRetainedTrackMeta(dirName: string): Promise<RetainedTrackMeta | null> {
  try {
    const result = await Filesystem.readFile({
      path: `${dirName}/${RETAINED_TRACK_META_FILE}`,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
    });
    if (typeof result.data !== 'string') return null;
    const parsed = JSON.parse(result.data) as { archivedAt?: unknown; source?: unknown };
    const archivedAt = toFiniteNonNegative(parsed?.archivedAt);
    if (archivedAt <= 0) return null;
    return {
      archivedAt,
      source: parsed.source === 'first-seen' ? 'first-seen' : 'archive',
    };
  } catch {
    return null;
  }
}

async function measureDirectoryStats(
  dirPath: string,
  initialMtime: number,
  isRoot = false,
  shouldCancel?: () => boolean,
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
      if (shouldCancel?.()) break;
      if (isRoot && entry.name === RETAINED_TRACK_META_FILE) {
        hasMeta = true;
        continue;
      }
      const entryMtime = toFiniteNonNegative(entry.mtime);
      if (entryMtime > mtime) mtime = entryMtime;
      const childPath = entry.name.includes('/') ? entry.name : `${dirPath}/${entry.name}`;
      if (entry.type === 'directory') {
        const sub = await measureDirectoryStats(childPath, entryMtime, false, shouldCancel);
        if (sub.mtime > mtime) mtime = sub.mtime;
        sizeBytes += sub.sizeBytes;
      } else {
        sizeBytes += toFiniteNonNegative(entry.size);
      }
    }
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      // Keep partial metadata if a child cannot be read; deletion handles errors explicitly.
    }
  }
  return { mtime, sizeBytes, hasMeta };
}

async function listRetainedTrackDirectoriesInternal(
  shouldCancel?: () => boolean,
): Promise<{ dirs: RetainedTrackDirectory[]; cancelled: boolean }> {
  if (!Capacitor.isNativePlatform()) return { dirs: [], cancelled: false };
  let entries: Array<{ name: string; type?: string; mtime?: number }> = [];
  try {
    const result = await Filesystem.readdir({
      path: '',
      directory: Directory.Data,
    });
    entries = result.files ?? [];
  } catch (error) {
    if (isFileNotFoundError(error)) return { dirs: [], cancelled: false };
    throw error;
  }

  const dirs: RetainedTrackDirectory[] = [];
  for (const entry of entries) {
    if (shouldCancel?.()) return { dirs, cancelled: true };
    if (typeof entry.name !== 'string' || !isRetainedTrackDirName(entry.name)) continue;
    if (entry.type !== undefined && entry.type !== 'directory') continue;
    const stats = await measureDirectoryStats(
      entry.name,
      toFiniteNonNegative(entry.mtime),
      true,
      shouldCancel,
    );
    if (shouldCancel?.()) return { dirs, cancelled: true };
    const meta = stats.hasMeta ? await readRetainedTrackMeta(entry.name) : null;
    const item: RetainedTrackDirectory = {
      name: entry.name,
      mtime: stats.mtime,
      sizeBytes: stats.sizeBytes,
      timestampState: !stats.hasMeta ? 'legacy-missing' : meta ? 'confirmed' : 'unverified',
    };
    if (meta) {
      item.archivedAt = meta.archivedAt;
      item.timestampSource = meta.source;
    }
    dirs.push(item);
  }
  return { dirs: dirs.sort(compareRetainedTrackDirsNewestFirst), cancelled: false };
}

/**
 * Lists all quarantined `tracks-retained-*` directories under Directory.Data,
 * sorted newest-first (confirmed timestamps first, unknown ones last). Returns
 * `[]` on web or when the root directory is missing. Read-only.
 */
export async function listRetainedTrackDirectories(): Promise<RetainedTrackDirectory[]> {
  return (await listRetainedTrackDirectoriesInternal()).dirs;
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
 * - confirmed time older than `maxAgeMs` (default 7 days) — both archive-written times
 *   and conservative first-seen baselines qualify, so legacy directories always get a
 *   full retention window; OR
 * - beyond `maxCount` among archive-written quarantine times, never splitting a tie at
 *   the retention boundary (entries with the same timestamp as the cutoff stay).
 * Directories without a confirmed timestamp (legacy-missing / unverified) and
 * first-seen backfill baselines are never evicted by the count quota.
 */
export function selectRetainedTrackDirsToGc(
  dirs: readonly RetainedTrackDirectory[],
  options: RetainedTrackGcOptions = {},
): RetainedTrackDirectory[] {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_RETAINED_TRACK_MAX_AGE_MS;
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? DEFAULT_RETAINED_TRACK_MAX_COUNT));
  const confirmed = dirs.filter(isConfirmedTimestamp).sort(compareRetainedTrackDirsNewestFirst);
  const expired = new Set(confirmed.filter((dir) => nowMs - getConfirmedTimestamp(dir) > maxAgeMs));
  const archived = confirmed.filter(isArchiveTimestamp);
  const excess = new Set<RetainedTrackDirectory>();
  if (maxCount === 0) {
    for (const dir of archived) excess.add(dir);
  } else if (archived.length > maxCount) {
    const cutoff = getConfirmedTimestamp(archived[maxCount - 1]);
    for (const dir of archived.slice(maxCount)) {
      if (getConfirmedTimestamp(dir) < cutoff) excess.add(dir);
    }
  }
  return confirmed.filter((dir) => expired.has(dir) || excess.has(dir));
}

async function backfillLegacyRetainedMeta(
  dir: RetainedTrackDirectory,
  nowMs: number,
): Promise<RetainedTrackDirectory> {
  try {
    await Filesystem.writeFile({
      path: `${dir.name}/${RETAINED_TRACK_META_FILE}`,
      data: JSON.stringify({ archivedAt: nowMs, source: 'first-seen' }),
      directory: Directory.Data,
      encoding: Encoding.UTF8,
    });
    return {
      ...dir,
      archivedAt: nowMs,
      timestampSource: 'first-seen',
      timestampState: 'confirmed',
    };
  } catch {
    return { ...dir, timestampState: 'unverified' };
  }
}

async function deleteRetainedTrackDirsBatch(
  targets: readonly RetainedTrackDirectory[],
  allDirs: readonly RetainedTrackDirectory[],
  shouldCancel?: () => boolean,
): Promise<RetainedTrackGcResult> {
  const deleted: string[] = [];
  const failed: Array<{ name: string; error: unknown }> = [];
  const deletedSet = new Set<string>();
  for (const dir of targets) {
    if (shouldCancel?.()) break;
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
 * Automatically evicts expired or excess `tracks-retained-*` directories whose
 * time is confirmed. Legacy directories without metadata get a conservative
 * first-seen baseline on first discovery: it only supports age-based expiry and
 * never count-based eviction. Unreadable metadata stays protected. Never
 * throws so startup / new races are never blocked by residue cleanup errors.
 */
export async function gcRetainedTrackDirectories(
  options: RetainedTrackGcOptions = {},
): Promise<RetainedTrackGcResult> {
  if (!Capacitor.isNativePlatform()) {
    return { total: 0, deleted: [], failed: [], remaining: [] };
  }
  return runGcOp(async () => {
    const nowMs = options.nowMs ?? Date.now();
    try {
      if (gcCancelRequested) {
        return { total: 0, deleted: [], failed: [], remaining: [] };
      }
      const scan = await listRetainedTrackDirectoriesInternal(() => gcCancelRequested);
      if (scan.cancelled) {
        return { total: scan.dirs.length, deleted: [], failed: [], remaining: scan.dirs };
      }
      const dirs: RetainedTrackDirectory[] = [];
      for (let i = 0; i < scan.dirs.length; i += 1) {
        if (gcCancelRequested) {
          dirs.push(...scan.dirs.slice(i));
          break;
        }
        const dir = scan.dirs[i];
        dirs.push(
          dir.timestampState === 'legacy-missing'
            ? await backfillLegacyRetainedMeta(dir, nowMs)
            : dir,
        );
      }
      if (gcCancelRequested) {
        return { total: dirs.length, deleted: [], failed: [], remaining: dirs };
      }
      const targets = selectRetainedTrackDirsToGc(dirs, { ...options, nowMs });
      if (targets.length === 0) {
        return { total: dirs.length, deleted: [], failed: [], remaining: dirs };
      }
      return await deleteRetainedTrackDirsBatch(targets, dirs, () => gcCancelRequested);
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
 * Manually removes all quarantined `tracks-retained-*` directories. Preempts an
 * in-flight background GC at the next safe boundary, then deletes everything.
 * Failures are returned in `failed` so the UI can keep the entry visible for retry.
 */
export async function clearAllRetainedTrackDirectories(): Promise<RetainedTrackGcResult> {
  if (!Capacitor.isNativePlatform()) {
    return { total: 0, deleted: [], failed: [], remaining: [] };
  }
  gcCancelRequested = true;
  return runGcOp(async () => {
    gcCancelRequested = false;
    const dirs = await listRetainedTrackDirectories();
    if (dirs.length === 0) {
      return { total: 0, deleted: [], failed: [], remaining: [] };
    }
    return deleteRetainedTrackDirsBatch(dirs, dirs);
  });
}
