import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsMocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => true),
  readdir: vi.fn(),
  rmdir: vi.fn(),
  stat: vi.fn(),
  rename: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
  deleteFile: vi.fn(),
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
    deleteFile: fsMocks.deleteFile,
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

function confirmedDir(
  name: string,
  archivedAt: number,
  overrides: Partial<RetainedTrackDirectory> = {},
): RetainedTrackDirectory {
  return {
    name,
    mtime: archivedAt,
    archivedAt,
    timestampSource: 'archive',
    sizeBytes: 10,
    timestampState: 'confirmed',
    ...overrides,
  };
}

function unknownDir(
  name: string,
  timestampState: RetainedTrackDirectory['timestampState'],
  mtime: number,
): RetainedTrackDirectory {
  return { name, mtime, sizeBytes: 10, timestampState };
}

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

  it('keeps up to 5 newest confirmed dirs within 7 days and evicts expired or excess ones', () => {
    expect(DEFAULT_RETAINED_TRACK_MAX_AGE_MS).toBe(7 * DAY_MS);
    expect(DEFAULT_RETAINED_TRACK_MAX_COUNT).toBe(5);

    const dirs: RetainedTrackDirectory[] = [
      confirmedDir('tracks-retained-1', NOW - 1 * DAY_MS),
      confirmedDir('tracks-retained-2', NOW - 2 * DAY_MS),
      confirmedDir('tracks-retained-3', NOW - 3 * DAY_MS),
      confirmedDir('tracks-retained-4', NOW - 4 * DAY_MS),
      confirmedDir('tracks-retained-5', NOW - 6 * DAY_MS),
      confirmedDir('tracks-retained-6', NOW - 6.5 * DAY_MS),
      confirmedDir('tracks-retained-old', NOW - 8 * DAY_MS),
    ];

    const toEvict = selectRetainedTrackDirsToGc(dirs, { nowMs: NOW });
    expect(toEvict.map((d) => d.name)).toEqual([
      'tracks-retained-6',
      'tracks-retained-old',
    ]);
  });

  it('evicts expired confirmed dirs and never evicts legacy-missing or unverified ones', () => {
    const dirs: RetainedTrackDirectory[] = [
      confirmedDir('tracks-retained-fresh', NOW - 2 * DAY_MS),
      unknownDir('tracks-retained-legacy', 'legacy-missing', NOW - 30 * DAY_MS),
      unknownDir('tracks-retained-unverified', 'unverified', NOW - 30 * DAY_MS),
      confirmedDir('tracks-retained-expired', NOW - 7 * DAY_MS - 1),
    ];

    const toEvict = selectRetainedTrackDirsToGc(dirs, { nowMs: NOW });
    expect(toEvict.map((d) => d.name)).toEqual(['tracks-retained-expired']);
  });

  it('applies the count quota only to confirmed dirs and never evicts unknown ones', () => {
    const dirs: RetainedTrackDirectory[] = [
      confirmedDir('tracks-retained-1', NOW - 1 * DAY_MS),
      confirmedDir('tracks-retained-2', NOW - 2 * DAY_MS),
      confirmedDir('tracks-retained-3', NOW - 3 * DAY_MS),
      confirmedDir('tracks-retained-4', NOW - 4 * DAY_MS),
      confirmedDir('tracks-retained-5', NOW - 5 * DAY_MS),
      confirmedDir('tracks-retained-6', NOW - 6 * DAY_MS),
      unknownDir('tracks-retained-legacy', 'legacy-missing', NOW - 30 * DAY_MS),
      unknownDir('tracks-retained-unverified', 'unverified', NOW - 30 * DAY_MS),
    ];

    const toEvict = selectRetainedTrackDirsToGc(dirs, { nowMs: NOW });
    expect(toEvict.map((d) => d.name)).toEqual(['tracks-retained-6']);
  });

  it('lists only retained directories, computes recursive sizes, and sorts confirmed newest-first', async () => {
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
            { name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 32 },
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
    fsMocks.readFile.mockResolvedValueOnce({
      data: JSON.stringify({ archivedAt: NOW - 1000 }),
    });

    const listed = await listRetainedTrackDirectories();
    expect(listed).toEqual([
      {
        name: 'tracks-retained-new',
        mtime: NOW - 200,
        archivedAt: NOW - 1000,
        timestampSource: 'archive',
        sizeBytes: 1152,
        timestampState: 'confirmed',
      },
      {
        name: 'tracks-retained-old',
        mtime: NOW - 8 * DAY_MS,
        sizeBytes: 512,
        timestampState: 'legacy-missing',
      },
    ]);
  });

  it('continues deleting remaining candidates when one GC deletion fails and never throws', async () => {
    const archivedAtByName: Record<string, number> = {
      'tracks-retained-old1': NOW - 10 * DAY_MS,
      'tracks-retained-old2': NOW - 11 * DAY_MS,
    };
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [
            { name: 'tracks-retained-old1', type: 'directory', mtime: NOW - 10 * DAY_MS, size: 0 },
            { name: 'tracks-retained-old2', type: 'directory', mtime: NOW - 11 * DAY_MS, size: 0 },
          ],
        };
      }
      return { files: [{ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 }] };
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const dirName = path.split('/')[0];
      return { data: JSON.stringify({ archivedAt: archivedAtByName[dirName] }) };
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

  it('writes archivedAt before rename and protects freshly quarantined old-mtime tracks from GC', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const events: string[] = [];
    const metaStore = new Map<string, string>();
    const dirs = new Set<string>(['tracks']);
    fsMocks.stat.mockImplementation(async ({ path }: { path: string }) => {
      if (!dirs.has(path)) throw new Error('ENOENT: no such file or directory');
      return { type: 'directory' };
    });
    fsMocks.writeFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
      events.push(`write:${path}`);
      metaStore.set(path, data);
    });
    fsMocks.rename.mockImplementation(async ({ from, to }: { from: string; to: string }) => {
      events.push(`rename:${from}->${to}`);
      dirs.delete(from);
      dirs.add(to);
      const liveMetaKey = `${from}/${RETAINED_TRACK_META_FILE}`;
      const meta = metaStore.get(liveMetaKey);
      if (meta !== undefined) {
        metaStore.delete(liveMetaKey);
        metaStore.set(`${to}/${RETAINED_TRACK_META_FILE}`, meta);
      }
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const data = metaStore.get(path);
      if (data === undefined) throw new Error('ENOENT: no such file or directory');
      return { data };
    });
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      dirs.delete(path);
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
      expect(events[0]).toBe(`write:tracks/${RETAINED_TRACK_META_FILE}`);
      expect(events[1]).toBe('rename:tracks->tracks-retained-just-quarantined');
      expect(metaStore.get(`tracks-retained-just-quarantined/${RETAINED_TRACK_META_FILE}`)).toBe(
        JSON.stringify({ archivedAt: NOW, source: 'archive' }),
      );

      const listed = await listRetainedTrackDirectories();
      expect(listed).toEqual([
        {
          name: 'tracks-retained-just-quarantined',
          mtime: NOW - 30 * DAY_MS,
          archivedAt: NOW,
          timestampSource: 'archive',
          sizeBytes: 256,
          timestampState: 'confirmed',
        },
      ]);

      const gcResult = await gcRetainedTrackDirectories({ nowMs: NOW });
      expect(gcResult.deleted).toEqual([]);
      expect(gcResult.remaining.map((d) => d.name)).toEqual(['tracks-retained-just-quarantined']);

      const expiredResult = await gcRetainedTrackDirectories({ nowMs: NOW + 8 * DAY_MS });
      expect(expiredResult.deleted).toEqual(['tracks-retained-just-quarantined']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('still renames when metadata write fails and keeps the dir protected across restarts', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const dirs = new Set<string>(['tracks']);
    fsMocks.stat.mockImplementation(async ({ path }: { path: string }) => {
      if (!dirs.has(path)) throw new Error('ENOENT: no such file or directory');
      return { type: 'directory' };
    });
    fsMocks.writeFile.mockRejectedValue(new Error('ENOSPC: no space left on device'));
    fsMocks.rename.mockImplementation(async ({ from, to }: { from: string; to: string }) => {
      dirs.delete(from);
      dirs.add(to);
    });
    fsMocks.readFile.mockRejectedValue(new Error('ENOENT: no such file or directory'));
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      dirs.delete(path);
    });
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [...dirs].map((name) => ({ name, type: 'directory', mtime: NOW - 30 * DAY_MS, size: 0 })),
        };
      }
      return { files: [{ name: 'old.ndjson', type: 'file', mtime: NOW - 30 * DAY_MS, size: 256 }] };
    });

    try {
      await archiveStoppedTrackDirectory('write-failed');
      expect([...dirs]).toEqual(['tracks-retained-write-failed']);

      const firstGc = await gcRetainedTrackDirectories({ nowMs: NOW + 10 * DAY_MS });
      expect(firstGc.deleted).toEqual([]);
      expect(firstGc.remaining.map((d) => d.name)).toEqual(['tracks-retained-write-failed']);
      expect(firstGc.remaining[0].timestampState).toBe('unverified');

      // Simulated process restart: still no metadata, GC must remain conservative.
      const secondGc = await gcRetainedTrackDirectories({ nowMs: NOW + 20 * DAY_MS });
      expect(secondGc.deleted).toEqual([]);
      expect(secondGc.remaining.map((d) => d.name)).toEqual(['tracks-retained-write-failed']);

      const cleared = await clearAllRetainedTrackDirectories();
      expect(cleared.deleted).toEqual(['tracks-retained-write-failed']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('treats unreadable or corrupt metadata as unverified and never falls back to old mtime', async () => {
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [
            { name: 'tracks-retained-bad-meta', type: 'directory', mtime: NOW - 10 * DAY_MS, size: 0 },
            { name: 'tracks-retained-unreadable', type: 'directory', mtime: NOW - 10 * DAY_MS, size: 0 },
            { name: 'tracks-retained-non-numeric', type: 'directory', mtime: NOW - 10 * DAY_MS, size: 0 },
            { name: 'tracks-retained-unknown', type: 'directory', mtime: 0, size: 0 },
          ],
        };
      }
      if (path === 'tracks-retained-unknown') return { files: [] };
      return { files: [{ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 }] };
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      if (path.startsWith('tracks-retained-bad-meta')) return { data: '{not-json' };
      if (path.startsWith('tracks-retained-unreadable')) throw new Error('EACCES: permission denied');
      return { data: JSON.stringify({ archivedAt: 'not-a-number' }) };
    });

    const listed = await listRetainedTrackDirectories();
    expect(listed.every((d) => d.timestampState === 'unverified' || d.timestampState === 'legacy-missing')).toBe(true);
    expect(listed.filter((d) => d.timestampState === 'unverified')).toHaveLength(3);

    expect(selectRetainedTrackDirsToGc(listed, { nowMs: NOW })).toEqual([]);
    const gcResult = await gcRetainedTrackDirectories({ nowMs: NOW });
    // GC may backfill only the legacy-missing entry; unverified entries stay untouched.
    expect(gcResult.deleted).toEqual([]);
    expect(gcResult.remaining.map((d) => d.name).sort()).toEqual([
      'tracks-retained-bad-meta',
      'tracks-retained-non-numeric',
      'tracks-retained-unknown',
      'tracks-retained-unreadable',
    ]);
  });

  it('backfills a fresh timestamp for legacy dirs on first GC discovery and evicts after 7 more days', async () => {
    const metaStore = new Map<string, string>();
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [
            { name: 'tracks-retained-legacy', type: 'directory', mtime: NOW - 30 * DAY_MS, size: 0 },
          ],
        };
      }
      const files = [{ name: 'old.ndjson', type: 'file', mtime: NOW - 30 * DAY_MS, size: 100 }];
      if (metaStore.has(`${path}/${RETAINED_TRACK_META_FILE}`)) {
        files.push({ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 });
      }
      return { files };
    });
    fsMocks.writeFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
      metaStore.set(path, data);
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const data = metaStore.get(path);
      if (data === undefined) throw new Error('ENOENT: no such file or directory');
      return { data };
    });

    const first = await gcRetainedTrackDirectories({ nowMs: NOW });
    expect(first.deleted).toEqual([]);
    expect(first.remaining).toEqual([
      {
        name: 'tracks-retained-legacy',
        mtime: NOW - 30 * DAY_MS,
        archivedAt: NOW,
        timestampSource: 'first-seen',
        sizeBytes: 100,
        timestampState: 'confirmed',
      },
    ]);
    expect(metaStore.get(`tracks-retained-legacy/${RETAINED_TRACK_META_FILE}`)).toBe(
      JSON.stringify({ archivedAt: NOW, source: 'first-seen' }),
    );

    const withinRetention = await gcRetainedTrackDirectories({ nowMs: NOW + 6 * DAY_MS });
    expect(withinRetention.deleted).toEqual([]);

    const expired = await gcRetainedTrackDirectories({ nowMs: NOW + 7 * DAY_MS + 1 });
    expect(expired.deleted).toEqual(['tracks-retained-legacy']);
  });

  it('backfills legacy timestamp with the GC clock when metadata writes recover', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const dirs = new Set<string>(['tracks']);
    const metaStore = new Map<string, string>();
    let writesFailing = true;
    fsMocks.stat.mockImplementation(async ({ path }: { path: string }) => {
      if (!dirs.has(path)) throw new Error('ENOENT: no such file or directory');
      return { type: 'directory' };
    });
    fsMocks.writeFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
      if (writesFailing) throw new Error('ENOSPC: no space left on device');
      metaStore.set(path, data);
    });
    fsMocks.rename.mockImplementation(async ({ from, to }: { from: string; to: string }) => {
      dirs.delete(from);
      dirs.add(to);
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const data = metaStore.get(path);
      if (data === undefined) throw new Error('ENOENT: no such file or directory');
      return { data };
    });
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      dirs.delete(path);
    });
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [...dirs].map((name) => ({
            name,
            type: 'directory',
            mtime: NOW - 30 * DAY_MS,
            size: 0,
          })),
        };
      }
      const files = [{ name: 'old.ndjson', type: 'file', mtime: NOW - 30 * DAY_MS, size: 100 }];
      if (metaStore.has(`${path}/${RETAINED_TRACK_META_FILE}`)) {
        files.push({ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 });
      }
      return { files };
    });

    try {
      await archiveStoppedTrackDirectory('recover');
      writesFailing = false;

      const gcNow = NOW + 8 * DAY_MS;
      const first = await gcRetainedTrackDirectories({ nowMs: gcNow });
      expect(first.deleted).toEqual([]);
      expect(metaStore.get(`tracks-retained-recover/${RETAINED_TRACK_META_FILE}`)).toBe(
        JSON.stringify({ archivedAt: gcNow, source: 'first-seen' }),
      );
      expect(first.remaining[0]).toMatchObject({
        archivedAt: gcNow,
        timestampSource: 'first-seen',
        timestampState: 'confirmed',
      });

      const later = await gcRetainedTrackDirectories({ nowMs: gcNow + 7 * DAY_MS + 1 });
      expect(later.deleted).toEqual(['tracks-retained-recover']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('backfills multiple legacy dirs together without same-pass or count eviction', async () => {
    const initialNames = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) => `tracks-retained-${s}`);
    const current = new Set(initialNames);
    const metaStore = new Map<string, string>();
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [...current].map((name) => ({
            name,
            type: 'directory',
            mtime: NOW - 30 * DAY_MS,
            size: 0,
          })),
        };
      }
      const files = [{ name: 'old.ndjson', type: 'file', mtime: NOW - 30 * DAY_MS, size: 100 }];
      if (metaStore.has(`${path}/${RETAINED_TRACK_META_FILE}`)) {
        files.push({ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 });
      }
      return { files };
    });
    fsMocks.writeFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
      metaStore.set(path, data);
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const data = metaStore.get(path);
      if (data === undefined) throw new Error('ENOENT: no such file or directory');
      return { data };
    });
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      current.delete(path);
    });

    const first = await gcRetainedTrackDirectories({ nowMs: NOW });
    expect(first.deleted).toEqual([]);
    expect(first.remaining).toHaveLength(6);
    expect(
      first.remaining.every((d) => d.timestampSource === 'first-seen' && d.archivedAt === NOW),
    ).toBe(true);
    for (const name of initialNames) {
      expect(metaStore.get(`${name}/${RETAINED_TRACK_META_FILE}`)).toBe(
        JSON.stringify({ archivedAt: NOW, source: 'first-seen' }),
      );
    }

    // Simulated restart: persisted baselines are not re-stamped and no quota eviction occurs.
    const restarted = await gcRetainedTrackDirectories({ nowMs: NOW + 3 * DAY_MS });
    expect(restarted.deleted).toEqual([]);
    expect(restarted.remaining).toHaveLength(6);
    expect(restarted.remaining.every((d) => d.archivedAt === NOW)).toBe(true);

    const expired = await gcRetainedTrackDirectories({ nowMs: NOW + 7 * DAY_MS + 1 });
    expect(expired.deleted.sort()).toEqual([...initialNames].sort());
    expect(current.size).toBe(0);
  });

  it('applies the count quota only to archive timestamps and keeps first-seen backfills protected', async () => {
    const dirs = new Map<string, { archivedAt?: number; source?: string }>();
    for (let i = 1; i <= 5; i += 1) {
      dirs.set(`tracks-retained-arch-${i}`, { archivedAt: NOW - i * DAY_MS, source: 'archive' });
    }
    dirs.set('tracks-retained-legacy-1', {});
    dirs.set('tracks-retained-legacy-2', {});
    const metaStore = new Map<string, string>();
    for (const [name, meta] of dirs) {
      if (meta.archivedAt !== undefined) {
        metaStore.set(`${name}/${RETAINED_TRACK_META_FILE}`, JSON.stringify(meta));
      }
    }
    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        return {
          files: [...dirs.keys()].map((name) => ({
            name,
            type: 'directory',
            mtime: NOW - 30 * DAY_MS,
            size: 0,
          })),
        };
      }
      const files = [{ name: 'x.ndjson', type: 'file', mtime: NOW - 30 * DAY_MS, size: 100 }];
      if (metaStore.has(`${path}/${RETAINED_TRACK_META_FILE}`)) {
        files.push({ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 });
      }
      return { files };
    });
    fsMocks.writeFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
      metaStore.set(path, data);
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const data = metaStore.get(path);
      if (data === undefined) throw new Error('ENOENT: no such file or directory');
      return { data };
    });
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      dirs.delete(path);
      metaStore.delete(`${path}/${RETAINED_TRACK_META_FILE}`);
    });

    const first = await gcRetainedTrackDirectories({ nowMs: NOW });
    expect(first.deleted).toEqual([]);
    expect(dirs.size).toBe(7);

    // A sixth archive dir pushes only the strictly oldest archive entry out.
    dirs.set('tracks-retained-arch-6', { archivedAt: NOW + 1000, source: 'archive' });
    metaStore.set(
      `tracks-retained-arch-6/${RETAINED_TRACK_META_FILE}`,
      JSON.stringify({ archivedAt: NOW + 1000, source: 'archive' }),
    );
    const second = await gcRetainedTrackDirectories({ nowMs: NOW + 2000 });
    expect(second.deleted).toEqual(['tracks-retained-arch-5']);
    expect(dirs.has('tracks-retained-legacy-1')).toBe(true);
    expect(dirs.has('tracks-retained-legacy-2')).toBe(true);
  });

  it('never applies the count quota to first-seen backfill baselines', () => {
    const firstSeen = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) =>
      confirmedDir(`tracks-retained-first-${s}`, NOW - DAY_MS, { timestampSource: 'first-seen' }),
    );
    const archived = ['1', '2', '3', '4', '5', '6'].map((s) =>
      confirmedDir(`tracks-retained-arch-${s}`, NOW - Number(s) * DAY_MS),
    );
    expect(selectRetainedTrackDirsToGc(firstSeen, { nowMs: NOW })).toEqual([]);
    expect(
      selectRetainedTrackDirsToGc([...firstSeen, ...archived], { nowMs: NOW }).map((d) => d.name),
    ).toEqual(['tracks-retained-arch-6']);
    expect(
      selectRetainedTrackDirsToGc(
        firstSeen.map((d) => ({ ...d, archivedAt: NOW - 8 * DAY_MS })),
        { nowMs: NOW },
      )
        .map((d) => d.name)
        .sort(),
    ).toEqual(firstSeen.map((d) => d.name).sort());
  });

  it('does not split same-timestamp ties at the count quota boundary', () => {
    const identical = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) =>
      confirmedDir(`tracks-retained-${s}`, NOW - DAY_MS),
    );
    expect(selectRetainedTrackDirsToGc(identical, { nowMs: NOW })).toEqual([]);

    const boundary = [
      confirmedDir('tracks-retained-new', NOW - 1 * DAY_MS),
      confirmedDir('tracks-retained-older-1', NOW - 2 * DAY_MS),
      confirmedDir('tracks-retained-tie-a', NOW - 3 * DAY_MS),
      confirmedDir('tracks-retained-tie-b', NOW - 3 * DAY_MS),
      confirmedDir('tracks-retained-tie-c', NOW - 3 * DAY_MS),
      confirmedDir('tracks-retained-tie-d', NOW - 3 * DAY_MS),
      confirmedDir('tracks-retained-strictly-older', NOW - 4 * DAY_MS),
    ];
    expect(selectRetainedTrackDirsToGc(boundary, { nowMs: NOW }).map((d) => d.name)).toEqual([
      'tracks-retained-strictly-older',
    ]);
  });

  it('does not block an exit archive behind a slow background GC scan', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const events: string[] = [];
    const dirs = new Set<string>(['tracks']);
    const metaStore = new Map<string, string>();
    let releaseGcGate!: () => void;
    const gcGate = new Promise<void>((resolve) => {
      releaseGcGate = resolve;
    });
    let gateUsed = false;

    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        events.push('gc-scan-start');
        if (!gateUsed) {
          gateUsed = true;
          await gcGate;
        }
        events.push('gc-scan-end');
        return {
          files: [...dirs]
            .filter((name) => name !== 'tracks')
            .map((name) => ({ name, type: 'directory', mtime: NOW - 30 * DAY_MS, size: 0 })),
        };
      }
      const files = [{ name: 'a.ndjson', type: 'file', mtime: NOW - 30 * DAY_MS, size: 100 }];
      if (metaStore.has(`${path}/${RETAINED_TRACK_META_FILE}`)) {
        files.push({ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 });
      }
      return { files };
    });
    fsMocks.stat.mockImplementation(async ({ path }: { path: string }) => {
      if (!dirs.has(path)) throw new Error('ENOENT: no such file or directory');
      return { type: 'directory' };
    });
    fsMocks.writeFile.mockImplementation(async ({ path, data }: { path: string; data: string }) => {
      if (path.startsWith('tracks/')) events.push('archive-meta-write');
      metaStore.set(path, data);
    });
    fsMocks.rename.mockImplementation(async ({ from, to }: { from: string; to: string }) => {
      events.push('archive-rename');
      dirs.delete(from);
      dirs.add(to);
      const meta = metaStore.get(`${from}/${RETAINED_TRACK_META_FILE}`);
      if (meta !== undefined) {
        metaStore.delete(`${from}/${RETAINED_TRACK_META_FILE}`);
        metaStore.set(`${to}/${RETAINED_TRACK_META_FILE}`, meta);
      }
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => {
      const data = metaStore.get(path);
      if (data === undefined) throw new Error('ENOENT: no such file or directory');
      return { data };
    });
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      dirs.delete(path);
    });

    try {
      const gcPromise = gcRetainedTrackDirectories({ nowMs: NOW });
      await vi.waitFor(() => expect(events).toContain('gc-scan-start'));

      await archiveStoppedTrackDirectory('exit-during-gc');
      expect(events.indexOf('archive-rename')).toBeGreaterThan(-1);
      expect(events.indexOf('gc-scan-end')).toBe(-1);
      expect(dirs.has('tracks-retained-exit-during-gc')).toBe(true);

      releaseGcGate();
      const gcResult = await gcPromise;
      expect(gcResult.deleted).toEqual([]);
      expect(gcResult.remaining.map((d) => d.name)).toContain('tracks-retained-exit-during-gc');
      expect(events.indexOf('archive-rename')).toBeLessThan(events.indexOf('gc-scan-end'));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('lets manual clear preempt an in-flight background GC', async () => {
    const events: string[] = [];
    const dirs = new Set<string>(['tracks-retained-old1', 'tracks-retained-old2']);
    const metaStore = new Map<string, string>();
    for (const name of dirs) {
      metaStore.set(`${name}/${RETAINED_TRACK_META_FILE}`, JSON.stringify({ archivedAt: NOW - 10 * DAY_MS }));
    }
    let releaseGcGate!: () => void;
    const gcGate = new Promise<void>((resolve) => {
      releaseGcGate = resolve;
    });
    let gateUsed = false;

    fsMocks.readdir.mockImplementation(async ({ path }: { path: string }) => {
      if (path === '') {
        events.push('root-readdir-start');
        if (!gateUsed) {
          gateUsed = true;
          await gcGate;
        }
        events.push('root-readdir-end');
        return {
          files: [...dirs].map((name) => ({
            name,
            type: 'directory',
            mtime: NOW - 10 * DAY_MS,
            size: 0,
          })),
        };
      }
      return { files: [{ name: RETAINED_TRACK_META_FILE, type: 'file', mtime: NOW, size: 20 }] };
    });
    fsMocks.readFile.mockImplementation(async ({ path }: { path: string }) => ({
      data: metaStore.get(path)!,
    }));
    fsMocks.rmdir.mockImplementation(async ({ path }: { path: string }) => {
      events.push(`rmdir:${path}`);
      dirs.delete(path);
    });

    const gcPromise = gcRetainedTrackDirectories({ nowMs: NOW });
    await vi.waitFor(() => expect(events).toContain('root-readdir-start'));

    const clearPromise = clearAllRetainedTrackDirectories();
    releaseGcGate();

    const gcResult = await gcPromise;
    expect(gcResult.deleted).toEqual([]);

    const clearResult = await clearPromise;
    expect(clearResult.deleted.sort()).toEqual(['tracks-retained-old1', 'tracks-retained-old2']);
    expect(dirs.size).toBe(0);
  });
});
