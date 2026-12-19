import { beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  directories: new Set<string>(),
  rename: vi.fn(async ({ from, to }: { from: string; to: string }) => {
    if (!fs.directories.delete(from)) throw new Error('File does not exist');
    fs.directories.add(to);
  }),
  stat: vi.fn(async ({ path }: { path: string }) => {
    if (!fs.directories.has(path)) throw new Error('File does not exist');
    return { type: 'directory' };
  }),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: { stat: fs.stat, rename: fs.rename },
}));

import {
  archiveStoppedTrackDirectory,
  publishUnpublishedTrackFile,
} from '../../../src/mobile/native/files';

describe('native track directory archive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fs.directories.clear();
  });

  it('atomically moves the active namespace and retries without overwriting retained data', async () => {
    fs.directories.add('tracks');
    await archiveStoppedTrackDirectory('run-a');
    expect([...fs.directories]).toEqual(['tracks-retained-run-a']);
    await archiveStoppedTrackDirectory('run-a');
    expect(fs.rename).toHaveBeenCalledTimes(1);

    fs.directories.add('tracks');
    await expect(archiveStoppedTrackDirectory('run-a')).rejects.toThrow('TRACK_ARCHIVE_ALREADY_EXISTS');
    expect(fs.directories.has('tracks')).toBe(true);
    await archiveStoppedTrackDirectory('run-b');
    expect([...fs.directories]).toEqual(['tracks-retained-run-a', 'tracks-retained-run-b']);
  });

  it('publishes an orphaned active segment and never overwrites an existing published file', async () => {
    fs.directories.add('tracks/track-a.ndjson.active');
    await expect(
      publishUnpublishedTrackFile('tracks/track-a.ndjson.active'),
    ).resolves.toBe('tracks/track-a.ndjson');
    expect([...fs.directories]).toEqual(['tracks/track-a.ndjson']);

    fs.directories.add('tracks/track-b.ndjson.active');
    fs.directories.add('tracks/track-b.ndjson');
    await expect(
      publishUnpublishedTrackFile('tracks/track-b.ndjson.active'),
    ).rejects.toThrow('TRACK_PUBLISH_TARGET_EXISTS');
    expect(fs.directories.has('tracks/track-b.ndjson.active')).toBe(true);
    expect(fs.directories.has('tracks/track-b.ndjson')).toBe(true);
    expect(fs.rename).toHaveBeenCalledTimes(1);
  });
});
