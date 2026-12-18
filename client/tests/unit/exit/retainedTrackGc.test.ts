import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsMocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => true),
  readdir: vi.fn(),
  rmdir: vi.fn(),
  stat: vi.fn(),
  rename: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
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
    stat: fsMocks.stat,
    rename: fsMocks.rename,
    writeFile: fsMocks.writeFile,
    readFile: fsMocks.readFile,
  },
}));

import {
  DEFAULT_RETAINED_TRACK_MAX_AGE_MS,
  DEFAULT_RETAINED_TRACK_MAX_COUNT,
  RETAINED_TRACK_META_FILE,
  archiveStoppedTrackDirectory,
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

  it('persists archivedAt on archive and protects freshly quarantined old-mtime tracks from immediate GC', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const metaStore = new Map<string, string>();
    const dirs = new Set<string>(['tracks']);
    fsMocks.stat.mockImplementation(async ({ path }: { path: string }) => {
      if (!dirs.has(path)) throw new Error('ENOENT: no such file or directory');
      return { type: 'directory' };
    });
    fsMocks.rename.mockImplementation(async ({ from, to }: { from: string; to: string }) => {
      dirs.delete(from);
      dirs.add(to);
    });
    fsMocks.writeFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
      metaStore.set(path, data);
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const data = metaStore.get(path);
      if (data === undefined) throw new Error('ENOENT: no such file or directory');
      return { data };
    });
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [...dirs]
            .filter((name) => name !== 'tracks')
            .map((name) => ({ name, type: 'directory', mtime: NOW - 30 * DAY_MS, size: 0 })),
        };
      }
      const files = [{ name: 'old.ndjson', type: 'file', mtime: NOW - 30 * DAY_MS, size: 256 }];
      if (metaStore.has(`${path}/${RETAINED_TRACK_META_FILE}`)) {
        files.push({ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 32 });
      }
      return { files };
    });

    try {
      await archiveStoppedTrackDirectory('just-quarantined');
      expect(metaStore.get(`tracks-retained-just-quarantined/${RETAINED_TRACK_META_FILE}`)).toBe(
        JSON.stringify({ archivedAt: NOW }),
      );

      const listed = await listRetainedTrackDirectories();
      expect(listed).toEqual([
        {
          name: 'tracks-retained-just-quarantined',
          mtime: NOW - 30 * DAY_MS,
          archivedAt: NOW,
          sizeBytes: 256,
        },
      ]);

      const gcResult = await gcRetainedTrackDirectories({ nowMs: NOW });
      expect(gcResult.deleted).toEqual([]);
      expect(gcResult.remaining.map((d) => d.name)).toEqual(['tracks-retained-just-quarantined']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('orders excess eviction by archivedAt instead of stale content mtime and falls back to mtime without meta', async () => {
    const dirs: RetainedTrackDirectory[] = [
      { name: 'tracks-retained-fresh-old-content', mtime: NOW - 30 * DAY_MS, archivedAt: NOW - 1000, sizeBytes: 10 },
      { name: 'tracks-retained-2', mtime: NOW - 1 * DAY_MS, archivedAt: NOW - 2 * DAY_MS, sizeBytes: 10 },
      { name: 'tracks-retained-3', mtime: NOW - 1 * DAY_MS, archivedAt: NOW - 3 * DAY_MS, sizeBytes: 10 },
      { name: 'tracks-retained-4', mtime: NOW - 1 * DAY_MS, archivedAt: NOW - 4 * DAY_MS, sizeBytes: 10 },
      { name: 'tracks-retained-5', mtime: NOW - 1 * DAY_MS, archivedAt: NOW - 5 * DAY_MS, sizeBytes: 10 },
      { name: 'tracks-retained-earliest-legacy', mtime: NOW - 6 * DAY_MS, sizeBytes: 10 },
    ];

    const toEvict = selectRetainedTrackDirsToGc(dirs, { nowMs: NOW });
    expect(toEvict.map((d) => d.name)).toEqual(['tracks-retained-earliest-legacy']);

    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [
            { name: 'tracks-retained-bad-meta', type: 'directory', mtime: NOW - 10 * DAY_MS, size: 0 },
            { name: 'tracks-retained-unknown', type: 'directory', mtime: 0, size: 0 },
          ],
        };
      }
      if (path === 'tracks-retained-bad-meta') {
        return { files: [{ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 }] };
      }
      return { files: [] };
    });
    fsMocks.readFile.mockResolvedValueOnce({ data: '{not-json' });

    const listed = await listRetainedTrackDirectories();
    expect(listed).toEqual([
      { name: 'tracks-retained-bad-meta', mtime: NOW - 10 * DAY_MS, sizeBytes: 0 },
      { name: 'tracks-retained-unknown', mtime: 0, sizeBytes: 0 },
    ]);
    expect(selectRetainedTrackDirsToGc(listed, { nowMs: NOW }).map((d) => d.name)).toEqual([
      'tracks-retained-bad-meta',
    ]);
  });

  it('serializes concurrent GC, manual clear, and archive operations', async () => {
    const events: string[] = [];
    let releaseFirstReaddir!: () => void;
    const firstReaddirGate = new Promise<void>((resolve) => {
      releaseFirstReaddir = resolve;
    });
    let readdirCalls = 0;

    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        readdirCalls += 1;
        events.push(`readdir-start-${readdirCalls}`);
        if (readdirCalls === 1) {
          await firstReaddirGate;
        }
        events.push(`readdir-end-${readdirCalls}`);
      }
      return { files: [] };
    });
    fsMocks.stat.mockImplementation(async () => {
      events.push('archive-stat');
      throw new Error('ENOENT: no such file or directory');
    });

    const gcPromise = gcRetainedTrackDirectories({ nowMs: NOW });
    const clearPromise = clearAllRetainedTrackDirectories();
    const archivePromise = archiveStoppedTrackDirectory('concurrent-id');

    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['readdir-start-1']);

    releaseFirstReaddir();
    await Promise.all([gcPromise, clearPromise, archivePromise]);
    expect(events).toEqual([
      'readdir-start-1',
      'readdir-end-1',
      'readdir-start-2',
      'readdir-end-2',
      'archive-stat',
    ]);
  });
});
