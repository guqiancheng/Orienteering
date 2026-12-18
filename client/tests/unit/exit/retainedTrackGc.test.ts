import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsMocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => true),
  readdir: vi.fn(),
  rmdir: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: fsMocks.isNativePlatform,
    convertFileSrc: (uri: string) => uri,
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    readdir: fsMocks.readdir,
    rmdir: fsMocks.rmdir,
  },
}));

import {
  DEFAULT_RETAINED_TRACK_MAX_AGE_MS,
  DEFAULT_RETAINED_TRACK_MAX_COUNT,
  clearAllRetainedTrackDirectories,
  deleteRetainedTrackDirectory,
  gcRetainedTrackDirectories,
  isRetainedTrackDirName,
  listRetainedTrackDirectories,
  selectRetainedTrackDirsToGc,
  type RetainedTrackDirectory,
} from '../../../src/mobile/native/files';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

describe('retained track directory GC helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsMocks.isNativePlatform.mockReturnValue(true);
    fsMocks.rmdir.mockResolvedValue(undefined);
  });

  it('validates only safe tracks-retained-<id> directory names', () => {
    expect(isRetainedTrackDirName('tracks-retained-abc_123-XYZ')).toBe(true);
    expect(isRetainedTrackDirName('tracks-retained-')).toBe(false);
    expect(isRetainedTrackDirName('tracks')).toBe(false);
    expect(isRetainedTrackDirName('photos')).toBe(false);
    expect(isRetainedTrackDirName('tracks-retained-../tracks')).toBe(false);
    expect(isRetainedTrackDirName('tracks-retained-a/b')).toBe(false);
  });

  it('keeps up to 5 newest dirs within 7 days and evicts expired or excess ones', () => {
    expect(DEFAULT_RETAINED_TRACK_MAX_AGE_MS).toBe(7 * DAY_MS);
    expect(DEFAULT_RETAINED_TRACK_MAX_COUNT).toBe(5);

    const dirs: RetainedTrackDirectory[] = [
      { name: 'tracks-retained-1', mtime: NOW - 1 * DAY_MS, sizeBytes: 10 },
      { name: 'tracks-retained-2', mtime: NOW - 2 * DAY_MS, sizeBytes: 20 },
      { name: 'tracks-retained-3', mtime: NOW - 3 * DAY_MS, sizeBytes: 30 },
      { name: 'tracks-retained-4', mtime: NOW - 4 * DAY_MS, sizeBytes: 40 },
      { name: 'tracks-retained-5', mtime: NOW - 6 * DAY_MS, sizeBytes: 50 },
      { name: 'tracks-retained-6', mtime: NOW - 6.5 * DAY_MS, sizeBytes: 60 },
      { name: 'tracks-retained-old', mtime: NOW - 8 * DAY_MS, sizeBytes: 70 },
    ];

    const toEvict = selectRetainedTrackDirsToGc(dirs, { nowMs: NOW });
    expect(toEvict.map((d) => d.name)).toEqual([
      'tracks-retained-6',
      'tracks-retained-old',
    ]);
  });

  it('evicts expired dir even when total count is within limit, and spares unknown mtime', () => {
    const dirs: RetainedTrackDirectory[] = [
      { name: 'tracks-retained-fresh', mtime: NOW - 2 * DAY_MS, sizeBytes: 100 },
      { name: 'tracks-retained-unknown', mtime: 0, sizeBytes: 100 },
      { name: 'tracks-retained-expired', mtime: NOW - 7 * DAY_MS - 1, sizeBytes: 100 },
    ];

    const toEvict = selectRetainedTrackDirsToGc(dirs, { nowMs: NOW });
    expect(toEvict.map((d) => d.name)).toEqual(['tracks-retained-expired']);
  });

  it('lists only retained directories, computes recursive sizes, and sorts newest-first', async () => {
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [
            { name: 'tracks', type: 'directory', mtime: NOW, size: 0 },
            { name: 'tracks-retained-file', type: 'file', mtime: NOW, size: 50 },
            { name: 'tracks-retained-old', type: 'directory', mtime: NOW - 9 * DAY_MS, size: 0 },
            { name: 'tracks-retained-new', type: 'directory', mtime: NOW - 1 * DAY_MS, size: 0 },
          ],
        };
      }
      if (path === 'tracks-retained-old') {
        return {
          files: [
            { name: 'a.ndjson.active', type: 'file', mtime: NOW - 8 * DAY_MS, size: 512 },
          ],
        };
      }
      if (path === 'tracks-retained-new') {
        return {
          files: [
            { name: 'nested', type: 'directory', mtime: NOW - 1000, size: 0 },
            { name: 'last-stop.json', type: 'file', mtime: NOW - 500, size: 128 },
          ],
        };
      }
      if (path === 'tracks-retained-new/nested') {
        return {
          files: [
            { name: 'seg.ndjson', type: 'file', mtime: NOW - 200, size: 1024 },
          ],
        };
      }
      return { files: [] };
    });

    const listed = await listRetainedTrackDirectories();
    expect(listed).toEqual([
      { name: 'tracks-retained-new', mtime: NOW - 200, sizeBytes: 1152 },
      { name: 'tracks-retained-old', mtime: NOW - 8 * DAY_MS, sizeBytes: 512 },
    ]);
  });

  it('continues deleting remaining candidates when one GC deletion fails and never throws', async () => {
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [
            { name: 'tracks-retained-old1', type: 'directory', mtime: NOW - 10 * DAY_MS, size: 0 },
            { name: 'tracks-retained-old2', type: 'directory', mtime: NOW - 11 * DAY_MS, size: 0 },
          ],
        };
      }
      return { files: [] };
    });
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === 'tracks-retained-old1') {
        throw new Error('EACCES permission denied');
      }
    });

    const result = await gcRetainedTrackDirectories({ nowMs: NOW });
    expect(result.deleted).toEqual(['tracks-retained-old2']);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].name).toBe('tracks-retained-old1');
    expect(result.remaining.map((d) => d.name)).toEqual(['tracks-retained-old1']);
  });

  it('returns remaining dirs on partial manual clear so the UI can retry', async () => {
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [
            { name: 'tracks-retained-a', type: 'directory', mtime: NOW, size: 0 },
            { name: 'tracks-retained-b', type: 'directory', mtime: NOW - 1000, size: 0 },
          ],
        };
      }
      return { files: [{ name: 'x.ndjson', type: 'file', mtime: NOW, size: 100 }] };
    });
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === 'tracks-retained-a') throw new Error('busy');
    });

    const result = await clearAllRetainedTrackDirectories();
    expect(result.deleted).toEqual(['tracks-retained-b']);
    expect(result.failed.map((f) => f.name)).toEqual(['tracks-retained-a']);
    expect(result.remaining.map((d) => d.name)).toEqual(['tracks-retained-a']);
  });

  it('treats missing directory as deleted and rejects invalid names', async () => {
    await expect(deleteRetainedTrackDirectory('tracks')).rejects.toThrow('INVALID_RETAINED_TRACK_DIR');
    fsMocks.rmdir.mockRejectedValueOnce(new Error('ENOENT: no such file or directory'));
    await expect(deleteRetainedTrackDirectory('tracks-retained-gone')).resolves.toBeUndefined();
  });

  it('is a no-op on web platform', async () => {
    fsMocks.isNativePlatform.mockReturnValue(false);
    expect(await listRetainedTrackDirectories()).toEqual([]);
    expect(await gcRetainedTrackDirectories({ nowMs: NOW })).toEqual({
      total: 0,
      deleted: [],
      failed: [],
      remaining: [],
    });
    expect(fsMocks.readdir).not.toHaveBeenCalled();
  });
});
