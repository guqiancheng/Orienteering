import { describe, expect, it, vi } from 'vitest';

import {
  ensureTrainingTrackRecording,
  stopAndSealTrainingTrackRecording,
  trainingTrackDirectoryOwner,
  trackDirectoryOwner,
} from '../../../src/mobile/race/trackRecorder';

const T0 = 1_700_000_000_000;

const NDJSON_LINE = JSON.stringify({
  bootId: 'boot-a',
  elapsedRealtimeNanos: 5_000_000_000,
  lng: 116.3,
  lat: 39.9,
  accuracy: 4,
  timestamp: T0,
});

describe('training TrackRecorderService compatibility', () => {
  it('uses a training-specific owner namespace isolated from formal runs', () => {
    const trainingOwner = trainingTrackDirectoryOwner({
      trainingRunId: 42,
      serverInstanceId: 'srv-a',
    });
    const formalOwner = trackDirectoryOwner({
      runId: 42,
      serverInstanceId: 'srv-a',
    });
    expect(trainingOwner).not.toBe(formalOwner);
    expect(trainingOwner).toContain('TRAINING');
  });

  it('starts the probe and reports permission denial without throwing', async () => {
    const startProbe = vi.fn(async () => ({ started: true }));
    expect(await ensureTrainingTrackRecording({ startProbe })).toBe(true);
    expect(startProbe).toHaveBeenCalledTimes(1);

    const denied = vi.fn(async () => ({ started: false, reason: 'FINE_LOCATION_REQUIRED' }));
    expect(await ensureTrainingTrackRecording({ startProbe: denied })).toBe(false);
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it('stops and seals published training segments with stable keys', async () => {
    const stopProbe = vi.fn(async () => ({ stopped: true }));
    const result = await stopAndSealTrainingTrackRecording('dev-1', {
      stopProbe,
      listFiles: async () => ['tracks/a.ndjson'],
      listUnpublishedFiles: async () => [],
      readText: async () => `${NDJSON_LINE}\n`,
      readLastStop: async () => null,
    });
    expect(stopProbe).toHaveBeenCalledWith('USER_STOP');
    expect(result.sealPending).toBe(false);
    expect(result.sealError).toBeNull();
    expect(result.files).toEqual(['tracks/a.ndjson']);
    expect(result.keys).toHaveLength(1);
    expect(result.keys[0]).toContain('dev-1:boot-a:');
  });

  it('keeps seal recoverable when stop or segment reading fails', async () => {
    const stopFailure = await stopAndSealTrainingTrackRecording('dev-1', {
      stopProbe: async () => {
        throw new Error('native stop failed');
      },
      listFiles: async () => ['tracks/a.ndjson'],
      listUnpublishedFiles: async () => [],
      readText: async () => `${NDJSON_LINE}\n`,
      readLastStop: async () => null,
    });
    expect(stopFailure.sealPending).toBe(true);
    expect(stopFailure.sealError).toContain('TRACK_SEAL_FAILED');
    expect(stopFailure.keys).toEqual([]);

    const readFailure = await stopAndSealTrainingTrackRecording('dev-1', {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => ['tracks/a.ndjson'],
      listUnpublishedFiles: async () => [],
      readText: async () => {
        throw new Error('io error');
      },
      readLastStop: async () => null,
    });
    expect(readFailure.sealPending).toBe(true);
    expect(readFailure.sealError).toContain('TRACK_SEAL_INCOMPLETE');
  });

  it('flags unpublished active residue for quarantine instead of reporting sealed', async () => {
    const result = await stopAndSealTrainingTrackRecording('dev-1', {
      stopProbe: async () => ({ stopped: true }),
      listFiles: async () => ['tracks/a.ndjson'],
      listUnpublishedFiles: async () => ['tracks/b.ndjson.active'],
      readText: async () => `${NDJSON_LINE}\n`,
      readLastStop: async () => null,
    });
    expect(result.sealPending).toBe(true);
    expect(result.unpublishedFiles).toEqual(['tracks/b.ndjson.active']);
    expect(result.sealError).toContain('TRACK_UNPUBLISHED_PENDING');
  });
});
