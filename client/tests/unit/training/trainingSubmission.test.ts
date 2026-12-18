import { describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async () => ({ value: null }),
    set: async () => undefined,
    remove: async () => undefined,
  },
}));

import { ApiClientError, OrienteeringApiClient } from '../../../src/shared/api/client';
import type { ClockSnapshot } from '../../../src/mobile/native/clock';
import { packTrackSegment } from '../../../src/mobile/race/trackSegments';
import {
  applyTrainingSeal,
  createTrainingExitGate,
  createTrainingStateFromPrepare,
  createTrainingSubmissionApi,
  ensureTrainingFinishRequest,
  finishTrainingLocally,
  recordTrainingPunch,
  startTrainingRun,
  syncTrainingSubmissionOnce,
  TrainingTargetMismatchError,
  type TrackUploadRequest,
  type TrainingFinishRequest,
  type TrainingFinishResponse,
  type TrainingState,
  type TrainingSubmissionApi,
  type TrainingSubmissionDeps,
} from '../../../src/mobile/training';

const T0 = 1_700_000_000_000;

const START: ClockSnapshot = { bootId: 'boot-a', elapsedMs: 1_000, wallClockMs: T0 + 1_000 };
const PUNCH: ClockSnapshot = { bootId: 'boot-a', elapsedMs: 12_000, wallClockMs: T0 + 12_000 };
const FINISH: ClockSnapshot = { bootId: 'boot-a', elapsedMs: 61_000, wallClockMs: T0 + 61_000 };

const NDJSON = `${JSON.stringify({
  bootId: 'boot-a',
  elapsedRealtimeNanos: 5_000_000_000,
  lng: 116.3,
  lat: 39.9,
  accuracy: 5,
  timestamp: T0,
})}\n`;

function baseState(): TrainingState {
  let state = createTrainingStateFromPrepare({
    prepared: {
      training_run_id: 101,
      event_id: 7,
      event_name: '秋季校园赛',
      athlete_id: 12,
      status: 'IN_PROGRESS',
      rule_version: 'RETAKE_V2',
      control_count: 2,
      total_distance_m: 1200,
      group_name_snapshot: 'A组',
      prepared_at: T0,
      expires_at: T0 + 72 * 3600 * 1000,
      training_upload_token: 'upload-token-101',
      replayed: false,
    },
    identity: {
      serverInstanceId: 'srv-a',
      serverBaseUrl: 'http://10.0.0.2:18339',
      athleteId: 12,
    },
    clientTrainingId: 'client-1',
    deviceId: 'dev-1',
    nowMs: T0,
  });
  state = startTrainingRun(state, START, T0 + 1000);
  state = recordTrainingPunch(state, {
    seq: 1,
    snapshot: PUNCH,
    gps: {
      lngWgs84: 116.3,
      latWgs84: 39.9,
      accuracyM: 6,
      gpsFixAgeMs: 400,
      gpsProvider: 'gps',
      isMockLocation: false,
    },
    nowMs: T0 + 12_000,
  });
  return finishTrainingLocally(state, FINISH, T0 + 61_000);
}

const FINISH_RESPONSE: TrainingFinishResponse = {
  training_run_id: 101,
  event_id: 7,
  event_name: '秋季校园赛',
  control_count: 2,
  athlete_id: 12,
  client_training_id: 'client-1',
  status: 'SUBMITTED',
  rule_version: 'RETAKE_V2',
  payload_sha256: null,
  duration_ms: 60_000,
  clock_anomaly: false,
  outcome: 'INVALID',
  track_status: 'NONE',
  expected_track_segments: null,
  prepared_at: T0,
  expires_at: T0 + 72 * 3600 * 1000,
  finished_received_at: T0 + 61_500,
  punch_detail: [],
  deduplicated: false,
};

async function readyState(): Promise<{ state: TrainingState; segmentKey: string }> {
  const packed = await packTrackSegment({
    file: 'tracks/a.ndjson',
    text: NDJSON,
    deviceId: 'dev-1',
    lastStop: null,
  });
  if (!packed) throw new Error('test fixture failed to pack');
  let state = baseState();
  state = applyTrainingSeal(
    state,
    {
      files: ['tracks/a.ndjson'],
      keys: [packed.segmentKey],
      sealPending: false,
      sealError: null,
      unpublishedFiles: [],
    },
    T0 + 61_100,
  );
  state = ensureTrainingFinishRequest(state, T0 + 61_200);
  return { state, segmentKey: packed.segmentKey };
}

function makeDeps(
  api: TrainingSubmissionApi,
  files: Record<string, string>,
  overrides: Partial<TrainingSubmissionDeps> = {},
) {
  let latest: TrainingState | null = null;
  const save = vi.fn(async (next: TrainingState) => {
    latest = next;
  });
  const readText = vi.fn(async (file: string) => {
    if (!(file in files)) throw new Error(`missing ${file}`);
    return files[file];
  });
  const deleteFile = vi.fn(async (file: string) => {
    delete files[file];
  });
  const deps: TrainingSubmissionDeps = {
    api,
    save,
    readText,
    readLastStop: async () => null,
    deleteFile,
    now: () => T0 + 70_000,
    ...overrides,
  };
  return {
    deps,
    save,
    readText,
    deleteFile,
    getLatest: () => latest,
  };
}

describe('two-step idempotent training submission', () => {
  it('retries finish with the exact same payload hash, then uploads track once', async () => {
    const { state, segmentKey } = await readyState();
    const finishBodies: TrainingFinishRequest[] = [];
    const finish = vi
      .fn()
      .mockImplementationOnce(async (_id, _token, body: TrainingFinishRequest) => {
        finishBodies.push(body);
        throw new TypeError('network down');
      })
      .mockImplementation(async (_id, _token, body: TrainingFinishRequest) => {
        finishBodies.push(body);
        return {
          ...FINISH_RESPONSE,
          payload_sha256: body.payload_sha256,
          expected_track_segments: [segmentKey],
          track_status: 'PARTIAL',
        };
      });
    const uploadTrack = vi.fn(async (_id, _token, body) => {
      expect(body.segment_key).toBe(segmentKey);
      expect(body.expected_segment_keys).toEqual([segmentKey]);
      return {
        owner_type: 'TRAINING' as const,
        owner_id: 101,
        event_id: 7,
        segment_id: 1,
        segment_key: segmentKey,
        segment_seq: 1,
        content_sha256: 'sha',
        point_count: 1,
        cleaned_point_count: 1,
        total_distance_m: 0,
        track_status: 'UPLOADED' as const,
        expected_track_segments: [segmentKey],
        missing_segment_keys: [],
        uploaded_at: T0 + 70_000,
        deduplicated: false,
      };
    });
    const files = { 'tracks/a.ndjson': NDJSON };
    const harness = makeDeps({ finish, uploadTrack }, files);

    const first = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(first.outcome).toBe('retry');
    expect(first.state.finishResponse).toBeNull();
    expect(first.state.trackUploadStatus).toBe('waiting');
    expect(first.state.finishRequest?.payload_sha256).toBe(
      state.finishRequest?.payload_sha256,
    );

    const second = await syncTrainingSubmissionOnce(first.state, harness.deps);
    expect(second.outcome).toBe('complete');
    expect(finish).toHaveBeenCalledTimes(2);
    expect(finishBodies[0]).toEqual(finishBodies[1]);
    expect(finishBodies[0].payload_sha256).toBe(finishBodies[1].payload_sha256);
    expect(uploadTrack).toHaveBeenCalledTimes(1);
    expect(second.state.phase).toBe('result');
    expect(second.state.trackUploadComplete).toBe(true);
    expect(second.state.uploadedTrackKeys).toEqual([segmentKey]);
    expect(second.state.pendingTrackFiles).toEqual([]);
    expect(second.state.pendingTrackCleanupFiles).toEqual([]);
    expect(files).toEqual({});
    expect(harness.deleteFile).toHaveBeenCalledWith('tracks/a.ndjson');

    const third = await syncTrainingSubmissionOnce(second.state, harness.deps);
    expect(third.outcome).toBe('complete');
    expect(finish).toHaveBeenCalledTimes(2);
    expect(uploadTrack).toHaveBeenCalledTimes(1);
  });

  it('resumes from stored finishResponse without resubmitting finish and retries the same track segment', async () => {
    const { state, segmentKey } = await readyState();
    const finish = vi.fn(async (_id, _token, body: TrainingFinishRequest) => ({
      ...FINISH_RESPONSE,
      payload_sha256: body.payload_sha256,
      expected_track_segments: [segmentKey],
      track_status: 'PARTIAL' as const,
    }));
    const trackBodies: unknown[] = [];
    const uploadTrack = vi
      .fn()
      .mockImplementationOnce(async (_id, _token, body) => {
        trackBodies.push(body);
        throw new ApiClientError(503, 'HTTP_503', 'busy');
      })
      .mockImplementation(async (_id, _token, body) => {
        trackBodies.push(body);
        return {
          owner_type: 'TRAINING' as const,
          owner_id: 101,
          event_id: 7,
          segment_id: 1,
          segment_key: segmentKey,
          segment_seq: 1,
          content_sha256: 'sha',
          point_count: 1,
          cleaned_point_count: 1,
          total_distance_m: 0,
          track_status: 'UPLOADED' as const,
          expected_track_segments: [segmentKey],
          missing_segment_keys: [],
          uploaded_at: T0 + 70_000,
          deduplicated: false,
        };
      });
    const files = { 'tracks/a.ndjson': NDJSON };
    const harness = makeDeps({ finish, uploadTrack }, files);

    const first = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(first.outcome).toBe('retry');
    expect(first.state.finishResponse).not.toBeNull();
    expect(first.state.pendingTrackFiles).toEqual(['tracks/a.ndjson']);
    expect(files['tracks/a.ndjson']).toBe(NDJSON);

    const second = await syncTrainingSubmissionOnce(first.state, harness.deps);
    expect(second.outcome).toBe('complete');
    expect(finish).toHaveBeenCalledTimes(1);
    expect(uploadTrack).toHaveBeenCalledTimes(2);
    expect(trackBodies[0]).toEqual(trackBodies[1]);
    expect(second.state.uploadedTrackKeys).toEqual([segmentKey]);
  });

  it('does not re-upload a segment key already recorded as uploaded', async () => {
    const { state, segmentKey } = await readyState();
    const finish = vi.fn(async (_id, _token, body: TrainingFinishRequest) => ({
      ...FINISH_RESPONSE,
      payload_sha256: body.payload_sha256,
      expected_track_segments: [segmentKey],
    }));
    const uploadTrack = vi.fn();
    const withUploaded: TrainingState = { ...state, uploadedTrackKeys: [segmentKey] };
    const files = { 'tracks/a.ndjson': NDJSON };
    const harness = makeDeps({ finish, uploadTrack }, files);

    const result = await syncTrainingSubmissionOnce(withUploaded, harness.deps);
    expect(result.outcome).toBe('complete');
    expect(uploadTrack).not.toHaveBeenCalled();
    expect(files).toEqual({});
  });

  it('keeps a cleanup ledger when local deletion fails and retries deletion without re-upload', async () => {
    const { state, segmentKey } = await readyState();
    const finish = vi.fn(async (_id, _token, body: TrainingFinishRequest) => ({
      ...FINISH_RESPONSE,
      payload_sha256: body.payload_sha256,
      expected_track_segments: [segmentKey],
    }));
    const uploaded = {
      owner_type: 'TRAINING' as const,
      owner_id: 101,
      event_id: 7,
      segment_id: 1,
      segment_key: segmentKey,
      segment_seq: 1,
      content_sha256: 'sha',
      point_count: 1,
      cleaned_point_count: 1,
      total_distance_m: 0,
      track_status: 'UPLOADED' as const,
      expected_track_segments: [segmentKey],
      missing_segment_keys: [],
      uploaded_at: T0 + 70_000,
      deduplicated: false,
    };
    const uploadTrack = vi.fn(async () => uploaded);
    const files: Record<string, string> = { 'tracks/a.ndjson': NDJSON };
    let failDelete = true;
    const harness = makeDeps({ finish, uploadTrack }, files, {
      deleteFile: async (file: string) => {
        if (failDelete) throw new Error('disk busy');
        delete files[file];
      },
    });

    const first = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(first.outcome).toBe('retry');
    expect(first.state.pendingTrackFiles).toEqual([]);
    expect(first.state.pendingTrackCleanupFiles).toEqual(['tracks/a.ndjson']);
    expect(uploadTrack).toHaveBeenCalledTimes(1);

    failDelete = false;
    const second = await syncTrainingSubmissionOnce(first.state, harness.deps);
    expect(second.outcome).toBe('complete');
    expect(uploadTrack).toHaveBeenCalledTimes(1);
    expect(second.state.pendingTrackCleanupFiles).toEqual([]);
    expect(files).toEqual({});
  });

  it('drops a delayed finish result persisted after exit cleanup froze the slot', async () => {
    const { state, segmentKey } = await readyState();
    const gate = createTrainingExitGate();
    let persisted: TrainingState | null = state;
    const save = vi.fn(async (next: TrainingState) => {
      persisted = next;
    });
    let resolveFinish: (response: TrainingFinishResponse) => void = () => undefined;
    const finish = vi.fn(
      (_id: number, _token: string, _body: TrainingFinishRequest) =>
        new Promise<TrainingFinishResponse>((resolve) => {
          resolveFinish = resolve;
        }),
    );
    const uploadTrack = vi.fn();
    const sync = syncTrainingSubmissionOnce(state, {
      api: { finish, uploadTrack },
      save: (next) => gate.write(async () => save(next)),
      readLastStop: async () => null,
      deleteFile: vi.fn(async () => undefined),
      now: () => T0 + 70_000,
    });
    await Promise.resolve();
    expect(finish).toHaveBeenCalledTimes(1);

    await gate.freeze();
    persisted = null;
    resolveFinish({
      ...FINISH_RESPONSE,
      payload_sha256: state.finishRequest?.payload_sha256 ?? null,
      expected_track_segments: [segmentKey],
      track_status: 'NONE',
    });

    await expect(sync).rejects.toThrow('TRAINING_EXITED');
    expect(save).not.toHaveBeenCalled();
    expect(persisted).toBeNull();
    expect(uploadTrack).not.toHaveBeenCalled();
  });

  it('retries a pending seal before finish and uploads with the resealed manifest', async () => {
    const packed = await packTrackSegment({
      file: 'tracks/a.ndjson',
      text: NDJSON,
      deviceId: 'dev-1',
      lastStop: null,
    });
    if (!packed) throw new Error('pack failed');
    let state = baseState();
    state = applyTrainingSeal(
      state,
      {
        files: [],
        keys: [],
        sealPending: true,
        sealError: 'TRACK_SEAL_FAILED',
        unpublishedFiles: [],
      },
      T0 + 61_100,
    );
    const finish = vi.fn(async (_id, _token, body: TrainingFinishRequest) => {
      expect(body.expected_segment_keys).toEqual([packed.segmentKey]);
      return {
        ...FINISH_RESPONSE,
        payload_sha256: body.payload_sha256,
        expected_track_segments: [packed.segmentKey],
      };
    });
    const uploadTrack = vi.fn(async (_id, _token, body) => {
      expect(body.segment_key).toBe(packed.segmentKey);
      return {
        owner_type: 'TRAINING' as const,
        owner_id: 101,
        event_id: 7,
        segment_id: 1,
        segment_key: packed.segmentKey,
        segment_seq: 1,
        content_sha256: 'sha',
        point_count: 1,
        cleaned_point_count: 1,
        total_distance_m: 0,
        track_status: 'UPLOADED' as const,
        expected_track_segments: [packed.segmentKey],
        missing_segment_keys: [],
        uploaded_at: T0 + 70_000,
        deduplicated: false,
      };
    });
    const files = { 'tracks/a.ndjson': NDJSON };
    const harness = makeDeps({ finish, uploadTrack }, files, {
      reseal: async () => ({
        files: ['tracks/a.ndjson'],
        keys: [packed.segmentKey],
        sealPending: false,
        sealError: null,
        unpublishedFiles: [],
      }),
    });

    const result = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(result.outcome).toBe('complete');
    expect(finish).toHaveBeenCalledTimes(1);
    expect(uploadTrack).toHaveBeenCalledTimes(1);
  });
});

describe('training submission terminal outcomes', () => {
  it('classifies 410 TRAINING_WINDOW_CLOSED on finish as window_closed', async () => {
    const { state } = await readyState();
    const finish = vi.fn(async () => {
      throw new ApiClientError(410, 'TRAINING_WINDOW_CLOSED', 'window closed');
    });
    const uploadTrack = vi.fn();
    const harness = makeDeps({ finish, uploadTrack }, { 'tracks/a.ndjson': NDJSON });

    const result = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(result.outcome).toBe('window_closed');
    expect(result.state.trackUploadStatus).toBe('window_closed');
    expect(result.state.finishResponse).toBeNull();
    expect(uploadTrack).not.toHaveBeenCalled();
  });

  it('classifies 410 TRAINING_WINDOW_CLOSED on track upload as window_closed', async () => {
    const { state, segmentKey } = await readyState();
    const finish = vi.fn(async (_id, _token, body: TrainingFinishRequest) => ({
      ...FINISH_RESPONSE,
      payload_sha256: body.payload_sha256,
      expected_track_segments: [segmentKey],
    }));
    const uploadTrack = vi.fn(async () => {
      throw new ApiClientError(410, 'TRAINING_WINDOW_CLOSED', 'window closed');
    });
    const harness = makeDeps({ finish, uploadTrack }, { 'tracks/a.ndjson': NDJSON });

    const result = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(result.outcome).toBe('window_closed');
    expect(result.state.finishResponse).not.toBeNull();
    expect(result.state.trackUploadStatus).toBe('window_closed');
  });

  it('classifies TRAINING_CONFLICT and TRACK_CONFLICT as terminal conflict', async () => {
    const { state, segmentKey } = await readyState();
    const finish = vi.fn(async () => {
      throw new ApiClientError(409, 'TRAINING_CONFLICT', 'different payload');
    });
    const harness = makeDeps({ finish, uploadTrack: vi.fn() }, { 'tracks/a.ndjson': NDJSON });
    const finishResult = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(finishResult.outcome).toBe('conflict');
    expect(finishResult.state.trackUploadStatus).toBe('conflict');

    const retryFinish = vi.fn(async (_id, _token, body: TrainingFinishRequest) => ({
      ...FINISH_RESPONSE,
      payload_sha256: body.payload_sha256,
      expected_track_segments: [segmentKey],
    }));
    const conflictUpload = vi.fn(async () => {
      throw new ApiClientError(409, 'TRACK_CONFLICT', 'segment differs');
    });
    const harness2 = makeDeps(
      { finish: retryFinish, uploadTrack: conflictUpload },
      { 'tracks/a.ndjson': NDJSON },
    );
    const trackResult = await syncTrainingSubmissionOnce(state, harness2.deps);
    expect(trackResult.outcome).toBe('conflict');
    expect(trackResult.state.trackUploadStatus).toBe('conflict');
    expect(trackResult.state.pendingTrackFiles).toEqual(['tracks/a.ndjson']);
  });
});

describe('training submission target binding', () => {
  it('refuses to send whenever the effective target no longer owns the training slot', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('SENTINEL_SENT');
    });
    const client = new OrienteeringApiClient({
      baseUrl: 'http://10.0.0.9:18339',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const api = createTrainingSubmissionApi('http://10.0.0.2:18339', client);
    await expect(
      api.finish(101, 'upload-token-101', {} as TrainingFinishRequest),
    ).rejects.toBeInstanceOf(TrainingTargetMismatchError);
    await expect(
      api.uploadTrack(101, 'upload-token-101', {} as TrackUploadRequest),
    ).rejects.toBeInstanceOf(TrainingTargetMismatchError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('treats the empty same-origin default as a distinct target and sends only on exact match', async () => {
    const sentinel = vi.fn(async () => {
      throw new Error('SENTINEL_SENT');
    });
    const defaultClient = new OrienteeringApiClient({
      baseUrl: '',
      fetchImpl: sentinel as unknown as typeof fetch,
    });
    const boundToExplicit = createTrainingSubmissionApi('http://10.0.0.2:18339', defaultClient);
    await expect(
      boundToExplicit.finish(101, 'upload-token-101', {} as TrainingFinishRequest),
    ).rejects.toBeInstanceOf(TrainingTargetMismatchError);
    expect(sentinel).not.toHaveBeenCalled();

    const matchingClient = new OrienteeringApiClient({
      baseUrl: 'http://10.0.0.2:18339/',
      fetchImpl: sentinel as unknown as typeof fetch,
    });
    const matching = createTrainingSubmissionApi('http://10.0.0.2:18339', matchingClient);
    await expect(
      matching.finish(101, 'upload-token-101', {} as TrainingFinishRequest),
    ).rejects.toThrow('SENTINEL_SENT');
    expect(sentinel).toHaveBeenCalledTimes(1);
  });

  it('keeps a target-mismatch failure retryable instead of marking the slot terminal', async () => {
    const { state } = await readyState();
    const api: TrainingSubmissionApi = {
      finish: vi.fn(async () => {
        throw new TrainingTargetMismatchError();
      }),
      uploadTrack: vi.fn(async () => {
        throw new TrainingTargetMismatchError();
      }),
    };
    const harness = makeDeps(api, { 'tracks/a.ndjson': NDJSON });

    const result = await syncTrainingSubmissionOnce(state, harness.deps);
    expect(result.outcome).toBe('retry');
    expect(result.message).toContain('训练所属服务器');
    expect(harness.getLatest()?.trackUploadStatus).toBe('waiting');
    expect(api.uploadTrack).not.toHaveBeenCalled();
  });
});
