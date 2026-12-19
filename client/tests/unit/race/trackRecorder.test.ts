import { describe, expect, it, vi } from 'vitest';
import { createRaceStore, type RaceStoreHandle } from '../../../src/mobile/race/raceStore';
import {
  ensureMemberTrackRecording,
  stopAndSealMemberTrackRecording,
} from '../../../src/mobile/race/trackRecorder';
import type { EntryMode } from '../../../src/mobile/race/types';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

function clock(elapsedMs: number): ClockSnapshot {
  return { bootId: 'boot-a', elapsedMs, wallClockMs: T0 + elapsedMs };
}

const NDJSON_LINE = JSON.stringify({
  bootId: 'boot-a',
  elapsedRealtimeNanos: 5_000_000_000,
  lng: 116.3,
  lat: 39.9,
  accuracy: 4,
  timestamp: T0,
});

async function createStore(entryMode: EntryMode, withRun = true): Promise<RaceStoreHandle> {
  const data = new Map<string, string>();
  let counter = 0;
  const handle = createRaceStore({
    storage: {
      async getItem(name: string) {
        return data.get(name) ?? null;
      },
      async setItem(name: string, value: string) {
        data.set(name, value);
      },
      async removeItem(name: string) {
        data.delete(name);
      },
    },
    storageKey: 'orienteering.race.v1',
    now: () => T0,
    idFactory: () => `attempt-${(counter += 1)}`,
  });
  await handle.ready;
  if (withRun) {
    handle.store.getState().ensureDeviceId();
    handle.store.getState().applyJoinResult({
      entryMode,
      event: { eventId: 1, name: '正式赛', controlCount: 1 },
      run: { runId: 9, runToken: 'token-9', playerName: '张三', bib: 'M001', n: 1 },
      joinRequestId: 'join-9',
    });
    handle.store.getState().startRun(clock(0));
  }
  return handle;
}

describe('TrackRecorderService member-only wiring (G04, G17, G18)', () => {
  it('never calls native start/stop helpers for lightweight runs', async () => {
    const handle = await createStore('LIGHTWEIGHT');
    const startProbe = vi.fn(async () => ({ started: true }));
    const stopProbe = vi.fn(async () => ({ stopped: true }));
    const listFiles = vi.fn(async () => ['tracks/track-a.ndjson']);
    const readText = vi.fn(async () => `${NDJSON_LINE}\n`);

    expect(await ensureMemberTrackRecording('LIGHTWEIGHT', handle.store, { startProbe })).toBe(
      false,
    );
    expect(startProbe).not.toHaveBeenCalled();

    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe,
      listFiles,
      readText,
    });
    expect(sealed).toEqual({ files: [], keys: [] });
    expect(stopProbe).not.toHaveBeenCalled();
    expect(listFiles).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(handle.store.getState().expectedSegmentKeys).toBeNull();
  });

  it('starts recording for MEMBER start and takeover without an existing local run', async () => {
    const handle = await createStore('MEMBER');
    expect(handle.store.getState().entryMode).toBe('MEMBER');
    expect(handle.store.getState().trackUploadComplete).toBe(false);

    const startProbe = vi.fn(async () => ({ started: true }));
    expect(await ensureMemberTrackRecording('MEMBER', handle.store, { startProbe })).toBe(true);
    expect(startProbe).toHaveBeenCalledTimes(1);
    expect(handle.store.getState().trackUploadComplete).toBe(false);

    // Takeover on a new device: native probe starts before a local run exists.
    const fresh = await createStore('LIGHTWEIGHT', false);
    const takeoverStart = vi.fn(async () => ({ started: true }));
    expect(await ensureMemberTrackRecording('MEMBER', undefined, { startProbe: takeoverStart })).toBe(
      true,
    );
    expect(takeoverStart).toHaveBeenCalledTimes(1);
    expect(fresh.store.getState().trackUploadComplete).toBe(true);
  });

  it('stops and seals segment keys at finish without blocking markFinished', async () => {
    const handle = await createStore('MEMBER');
    const secondLine = JSON.stringify({
      bootId: 'boot-a',
      elapsedRealtimeNanos: 6_000_000_000,
      lng: 116.3001,
      lat: 39.9,
      accuracy: 4,
      timestamp: T0 + 1000,
    });
    const stopProbe = vi.fn(async (_reason: string) => ({ stopped: true }));
    const listFiles = vi.fn(async () => [
      'tracks/track-b.ndjson',
      'tracks/track-a.ndjson',
      'tracks/empty.ndjson',
    ]);
    const files: Record<string, string> = {
      'tracks/track-a.ndjson': `${NDJSON_LINE}\n`,
      'tracks/track-b.ndjson': `${secondLine}\n`,
      'tracks/empty.ndjson': '',
    };

    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe,
      listFiles,
      listUnpublishedFiles: async () => [],
      readText: async (file) => files[file] ?? '',
      readLastStop: async () =>
        JSON.stringify({
          segmentFile: 'tracks/track-a.ndjson',
          bootId: 'boot-a',
          startedElapsedRealtimeNanos: 5_000_000_000,
        }),
    });

    expect(stopProbe).toHaveBeenCalledWith('USER_STOP');
    expect(sealed.files).toEqual(['tracks/track-a.ndjson', 'tracks/track-b.ndjson']);
    expect(sealed.keys).toHaveLength(2);
    expect(handle.store.getState().expectedSegmentKeys).toEqual(sealed.keys);
    expect(handle.store.getState().pendingTrackFiles).toEqual(sealed.files);
    expect(handle.store.getState().trackUploadComplete).toBe(false);

    handle.store.getState().markFinished('ABANDONED', clock(20_000));
    expect(handle.store.getState().localStopped).toBe(true);
    expect(handle.store.getState().expectedSegmentKeys).toEqual(sealed.keys);
    expect(handle.store.getState().pendingTrackFiles).toEqual(sealed.files);
    expect(handle.store.getState().trackUploadComplete).toBe(false);
  });

  it('treats a stop without any recorded segment as a complete empty track', async () => {
    const handle = await createStore('MEMBER');
    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => [],
      listUnpublishedFiles: async () => [],
      readText: async () => '',
      readLastStop: async () => null,
    });
    expect(sealed).toEqual({ files: [], keys: [] });
    expect(handle.store.getState().expectedSegmentKeys).toEqual([]);
    expect(handle.store.getState().pendingTrackFiles).toEqual([]);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().trackUploadStatus).toBe('complete');
  });
});

describe('TrackRecorder recoverable sealing failures', () => {
  it('keeps seal pending when stop fails and allows a retry without blocking finish', async () => {
    const handle = await createStore('MEMBER');
    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => {
        throw new Error('bridge busy');
      },
      listFiles: async () => ['tracks/track-a.ndjson'],
      readText: async () => `${NDJSON_LINE}\n`,
      readLastStop: async () => null,
    });
    expect(sealed.keys).toEqual([]);
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackSealError).toContain('bridge busy');
    expect(handle.store.getState().trackUploadComplete).toBe(false);
    expect(handle.store.getState().expectedSegmentKeys).toBeNull();
    expect(handle.store.getState().pendingTrackFiles).toEqual(['tracks/track-a.ndjson']);

    handle.store.getState().markFinished('ABANDONED', clock(20_000));
    expect(handle.store.getState().localStopped).toBe(true);

    const retried = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => ['tracks/track-a.ndjson'],
      listUnpublishedFiles: async () => [],
      readText: async () => `${NDJSON_LINE}\n`,
      readLastStop: async () => null,
    });
    expect(retried.keys).toHaveLength(1);
    expect(handle.store.getState().trackSealPending).toBe(false);
    expect(handle.store.getState().trackSealError).toBeNull();
    expect(handle.store.getState().expectedSegmentKeys).toEqual(retried.keys);
    expect(handle.store.getState().pendingTrackFiles).toEqual(['tracks/track-a.ndjson']);
  });

  it('keeps seal pending when listing fails and preserves known pending files', async () => {
    const handle = await createStore('MEMBER');
    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => {
        throw new Error('storage unavailable');
      },
      readText: async () => `${NDJSON_LINE}\n`,
      readLastStop: async () => null,
    });
    expect(sealed.keys).toEqual([]);
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackSealError).toContain('storage unavailable');
    expect(handle.store.getState().trackUploadComplete).toBe(false);
    expect(handle.store.getState().expectedSegmentKeys).toBeNull();
  });

  it('seals readable segments but stays pending when one file is unreadable', async () => {
    const handle = await createStore('MEMBER');
    const second = JSON.stringify({
      bootId: 'boot-a',
      elapsedRealtimeNanos: 6_000_000_000,
      lng: 116.3001,
      lat: 39.9,
      accuracy: 4,
      timestamp: T0 + 1000,
    });
    let failFirst = true;
    const deps = {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => ['tracks/track-a.ndjson', 'tracks/track-b.ndjson'],
      listUnpublishedFiles: async () => [],
      readText: async (file: string) => {
        if (file === 'tracks/track-a.ndjson' && failFirst) {
          throw new Error('io error');
        }
        return file === 'tracks/track-a.ndjson' ? `${NDJSON_LINE}\n` : `${second}\n`;
      },
      readLastStop: async () => null,
    };
    const partial = await stopAndSealMemberTrackRecording(handle.store, deps);
    expect(partial.keys).toHaveLength(1);
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackSealError).toContain('tracks/track-a.ndjson');
    expect(handle.store.getState().expectedSegmentKeys).toEqual(partial.keys);
    expect(handle.store.getState().pendingTrackFiles).toEqual([
      'tracks/track-a.ndjson',
      'tracks/track-b.ndjson',
    ]);
    expect(handle.store.getState().trackUploadComplete).toBe(false);

    failFirst = false;
    const complete = await stopAndSealMemberTrackRecording(handle.store, deps);
    expect(complete.keys).toHaveLength(2);
    expect(handle.store.getState().trackSealPending).toBe(false);
    expect(handle.store.getState().trackUploadComplete).toBe(false);
    expect(handle.store.getState().pendingTrackFiles).toEqual([
      'tracks/track-a.ndjson',
      'tracks/track-b.ndjson',
    ]);
  });

  it('publishes a non-empty .ndjson.active residue after stop and seals it with current segments', async () => {
    const handle = await createStore('MEMBER');
    const secondLine = JSON.stringify({
      bootId: 'boot-a',
      elapsedRealtimeNanos: 6_000_000_000,
      lng: 116.3001,
      lat: 39.9,
      accuracy: 4,
      timestamp: T0 + 1000,
    });
    const files: Record<string, string> = {
      'tracks/track-a.ndjson': `${NDJSON_LINE}\n`,
      'tracks/crash-orphan.ndjson': `${secondLine}\n`,
      'tracks/crash-orphan.ndjson.active': `${secondLine}\n`,
    };
    const publishFile = vi.fn(async (file: string) =>
      file.replace(/\.ndjson\.active$/, '.ndjson'),
    );
    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => ['tracks/track-a.ndjson'],
      listUnpublishedFiles: async () => ['tracks/crash-orphan.ndjson.active'],
      readText: async (file) => files[file] ?? '',
      readLastStop: async () => null,
      publishFile,
    });
    expect(publishFile).toHaveBeenCalledWith('tracks/crash-orphan.ndjson.active');
    expect(sealed.files).toEqual(['tracks/crash-orphan.ndjson', 'tracks/track-a.ndjson']);
    expect(sealed.keys).toHaveLength(2);
    expect(handle.store.getState().pendingTrackFiles).toEqual([
      'tracks/crash-orphan.ndjson',
      'tracks/track-a.ndjson',
    ]);
    expect(handle.store.getState().expectedSegmentKeys).toEqual(sealed.keys);
    expect(handle.store.getState().trackSealPending).toBe(false);
    expect(handle.store.getState().trackSealError).toBeNull();
    expect(handle.store.getState().trackUploadComplete).toBe(false);
  });

  it('keeps seal pending and excludes .ndjson.active residue when publishing fails', async () => {
    const handle = await createStore('MEMBER');
    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => ['tracks/track-a.ndjson'],
      listUnpublishedFiles: async () => ['tracks/crash-orphan.ndjson.active'],
      readText: async () => `${NDJSON_LINE}\n`,
      readLastStop: async () => null,
      publishFile: async () => {
        throw new Error('rename denied');
      },
    });
    expect(sealed.files).toEqual(['tracks/track-a.ndjson']);
    expect(handle.store.getState().pendingTrackFiles).toEqual(['tracks/track-a.ndjson']);
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackSealError).toContain('TRACK_UNPUBLISHED_PENDING');
    expect(handle.store.getState().trackSealError).toContain('tracks/crash-orphan.ndjson.active');
    expect(handle.store.getState().trackUploadComplete).toBe(false);
  });

  it('does not mark complete when unpublished residue enumeration fails', async () => {
    const handle = await createStore('MEMBER');
    await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => [],
      listUnpublishedFiles: async () => {
        throw new Error('readdir denied');
      },
      readText: async () => '',
      readLastStop: async () => null,
    });
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackSealError).toContain('TRACK_UNPUBLISHED_ENUM_FAILED');
    expect(handle.store.getState().trackUploadComplete).toBe(false);
  });

  it('completes normally when both published and unpublished track lists are empty', async () => {
    const handle = await createStore('MEMBER');
    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => [],
      listUnpublishedFiles: async () => [],
      readText: async () => '',
      readLastStop: async () => null,
    });
    expect(sealed).toEqual({ files: [], keys: [] });
    expect(handle.store.getState().trackSealPending).toBe(false);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
    expect(handle.store.getState().trackUploadStatus).toBe('complete');
  });

  it('never calls listUnpublishedFiles in LIGHTWEIGHT mode', async () => {
    const handle = await createStore('LIGHTWEIGHT');
    const listUnpublishedFiles = vi.fn(async () => ['tracks/orphan.ndjson.active']);
    const sealed = await stopAndSealMemberTrackRecording(handle.store, {
      listUnpublishedFiles,
    });
    expect(sealed).toEqual({ files: [], keys: [] });
    expect(listUnpublishedFiles).not.toHaveBeenCalled();
  });
  it('seals a legacy empty active file only after a successful stop', async () => {
    const handle = await createStore('MEMBER');
    const deleteFile = vi.fn(async () => undefined);
    const stopProbe = vi.fn(async () => ({ stopped: true }));
    await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe,
      listFiles: async () => [],
      listUnpublishedFiles: async () => ['tracks/legacy-empty.ndjson.active'],
      readText: async () => '',
      readLastStop: async () => null,
      deleteFile,
    });
    expect(deleteFile).toHaveBeenCalledWith('tracks/legacy-empty.ndjson.active');
    expect(deleteFile.mock.invocationCallOrder[0]).toBeGreaterThan(stopProbe.mock.invocationCallOrder[0]);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
  });

  it('retains an empty active file if cleanup fails', async () => {
    const handle = await createStore('MEMBER');
    await stopAndSealMemberTrackRecording(handle.store, {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => [],
      listUnpublishedFiles: async () => ['tracks/empty.ndjson.active'],
      readText: async () => '',
      readLastStop: async () => null,
      deleteFile: async () => { throw new Error('storage unavailable'); },
    });
    expect(handle.store.getState().trackSealPending).toBe(true);
    expect(handle.store.getState().trackUploadComplete).toBe(false);
  });

  it('serializes a stop behind an in-flight native start', async () => {
    const handle = await createStore('MEMBER');
    let completeStart!: () => void;
    const startProbe = vi.fn(() => new Promise<void>(resolve => { completeStart = resolve; }));
    const stopProbe = vi.fn(async () => ({ stopped: true }));
    const starting = ensureMemberTrackRecording('MEMBER', handle.store, { startProbe });
    await Promise.resolve();
    const sealing = stopAndSealMemberTrackRecording(handle.store, {
      stopProbe,
      listFiles: async () => [],
      listUnpublishedFiles: async () => [],
      readLastStop: async () => null,
    });
    expect(stopProbe).not.toHaveBeenCalled();
    completeStart();
    await starting;
    await sealing;
    expect(stopProbe).toHaveBeenCalledTimes(1);
    expect(handle.store.getState().trackUploadComplete).toBe(true);
  });

});
