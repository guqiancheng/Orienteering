import type { ClockSnapshot } from '../native/clock';
import type { TrainingTrackSealResult } from '../race/trackRecorder';
import { buildTrainingFinishRequest } from './canonical';
import {
  createTrainingRecordError,
  type TrackUploadResponse,
  type TrainingGpsSnapshot,
  type TrainingIdentity,
  type TrainingPhase,
  type TrainingPrepareResponse,
  type TrainingPunchAttempt,
  type TrainingRunResponse,
  type TrainingState,
  type TrainingUploadStatus,
} from './types';

function normalizeBaseUrl(raw: string | undefined): string {
  let normalized = (raw ?? '').trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeGps(gps: TrainingGpsSnapshot | null): Omit<
  TrainingPunchAttempt,
  'seq' | 'attemptSeq' | 'capturedAtDevice' | 'capturedBootId' | 'capturedElapsedMs'
> {
  const validCoords = Boolean(
    gps &&
      gps.lngWgs84 !== null &&
      gps.latWgs84 !== null &&
      Number.isFinite(gps.lngWgs84) &&
      Number.isFinite(gps.latWgs84) &&
      gps.lngWgs84 >= -180 &&
      gps.lngWgs84 <= 180 &&
      gps.latWgs84 >= -90 &&
      gps.latWgs84 <= 90,
  );
  const accuracy =
    gps && gps.accuracyM !== null && Number.isFinite(gps.accuracyM) && gps.accuracyM >= 0
      ? gps.accuracyM
      : null;
  const fixAge =
    gps && gps.gpsFixAgeMs !== null && Number.isFinite(gps.gpsFixAgeMs) && gps.gpsFixAgeMs >= 0
      ? gps.gpsFixAgeMs
      : null;
  return {
    lngWgs84: validCoords ? gps!.lngWgs84 : null,
    latWgs84: validCoords ? gps!.latWgs84 : null,
    accuracyM: accuracy,
    gpsFixAgeMs: fixAge,
    gpsProvider: gps && gps.gpsProvider ? gps.gpsProvider : null,
    isMockLocation: gps?.isMockLocation === true,
  };
}

export interface CreateTrainingStateOptions {
  prepared: TrainingPrepareResponse;
  identity: TrainingIdentity;
  clientTrainingId: string;
  deviceId: string;
  nowMs?: number;
}

export function createTrainingStateFromPrepare(
  options: CreateTrainingStateOptions,
): TrainingState {
  const { prepared, identity } = options;
  const controlCount = Math.max(0, prepared.control_count ?? 0);
  const nowMs = options.nowMs ?? Date.now();
  return {
    version: 1,
    serverInstanceId: identity.serverInstanceId,
    serverBaseUrl: normalizeBaseUrl(identity.serverBaseUrl),
    athleteId: identity.athleteId,
    eventId: prepared.event_id,
    eventName: prepared.event_name ?? '',
    trainingRunId: prepared.training_run_id,
    trainingUploadToken: prepared.training_upload_token,
    clientTrainingId: options.clientTrainingId,
    ruleVersion: prepared.rule_version,
    controlCount,
    totalDistanceM: prepared.total_distance_m ?? null,
    groupNameSnapshot: prepared.group_name_snapshot ?? null,
    preparedAt: prepared.prepared_at,
    expiresAt: prepared.expires_at,
    deviceId: options.deviceId,
    phase: 'run',
    startSnapshot: null,
    finishSnapshot: null,
    localStopped: false,
    finishRequest: null,
    finishResponse: null,
    detail: null,
    expectedSegmentKeys: null,
    pendingTrackFiles: [],
    pendingTrackCleanupFiles: [],
    uploadedTrackKeys: [],
    trackSealPending: false,
    trackSealError: null,
    trackUploadComplete: false,
    trackUploadStatus: 'idle',
    trackUploadError: null,
    trackNextRetryAt: null,
    attempts: [],
    currentSeq: controlCount > 0 ? 1 : 0,
    unlockedThrough: controlCount > 0 ? 1 : 0,
    nextAttemptSeq: 1,
    updatedAtWallMs: nowMs,
  };
}

export function startTrainingRun(
  state: TrainingState,
  snapshot: ClockSnapshot,
  nowMs: number = Date.now(),
): TrainingState {
  if (state.startSnapshot) return state;
  return {
    ...state,
    startSnapshot: snapshot,
    phase: 'run',
    updatedAtWallMs: nowMs,
  };
}

export interface RecordTrainingPunchOptions {
  seq?: number;
  snapshot: ClockSnapshot;
  gps: TrainingGpsSnapshot | null;
  nowMs?: number;
}

export function recordTrainingPunch(
  state: TrainingState,
  options: RecordTrainingPunchOptions,
): TrainingState {
  if (!state.startSnapshot) {
    throw createTrainingRecordError('NOT_STARTED', '训练尚未开始计时。');
  }
  if (state.localStopped) {
    throw createTrainingRecordError('ALREADY_STOPPED', '训练已停表，不能继续打卡。');
  }
  if (state.controlCount <= 0) {
    throw createTrainingRecordError('NO_CONTROLS', '本课程没有需要打卡的点位。');
  }
  const seq = options.seq ?? state.currentSeq;
  if (!Number.isInteger(seq) || seq < 1 || seq > state.controlCount) {
    throw createTrainingRecordError('SEQ_INVALID', '打卡点序号无效。');
  }
  if (seq > state.unlockedThrough) {
    throw createTrainingRecordError('SEQ_LOCKED', '请按顺序完成前面的点位后再打卡。');
  }
  const gps = normalizeGps(options.gps);
  const attempt: TrainingPunchAttempt = {
    seq,
    attemptSeq: state.nextAttemptSeq,
    capturedAtDevice: options.snapshot.wallClockMs,
    capturedBootId: options.snapshot.bootId,
    capturedElapsedMs: options.snapshot.elapsedMs,
    ...gps,
  };
  let unlockedThrough = state.unlockedThrough;
  let currentSeq = seq;
  if (seq === state.unlockedThrough && seq < state.controlCount) {
    unlockedThrough = seq + 1;
    currentSeq = seq + 1;
  }
  return {
    ...state,
    attempts: [...state.attempts, attempt],
    nextAttemptSeq: state.nextAttemptSeq + 1,
    unlockedThrough,
    currentSeq,
    updatedAtWallMs: options.nowMs ?? Date.now(),
  };
}

export function setTrainingCurrentSeq(state: TrainingState, seq: number): TrainingState {
  if (!Number.isInteger(seq) || seq < 1 || seq > state.controlCount) {
    throw createTrainingRecordError('SEQ_INVALID', '打卡点序号无效。');
  }
  if (seq > state.unlockedThrough) {
    throw createTrainingRecordError('SEQ_LOCKED', '该点位尚未解锁。');
  }
  if (seq === state.currentSeq) return state;
  return { ...state, currentSeq: seq, updatedAtWallMs: Date.now() };
}

export function finishTrainingLocally(
  state: TrainingState,
  snapshot: ClockSnapshot,
  nowMs: number = Date.now(),
): TrainingState {
  if (!state.startSnapshot) {
    throw createTrainingRecordError('NOT_STARTED', '训练尚未开始计时。');
  }
  if (state.localStopped && state.finishSnapshot) return state;
  return {
    ...state,
    finishSnapshot: snapshot,
    localStopped: true,
    phase: 'upload',
    updatedAtWallMs: nowMs,
  };
}

export function applyTrainingSeal(
  state: TrainingState,
  seal: TrainingTrackSealResult,
  nowMs: number = Date.now(),
): TrainingState {
  return finalizeTrainingProgress(
    {
      ...state,
      expectedSegmentKeys: [...seal.keys],
      pendingTrackFiles: [...seal.files],
      trackSealPending: seal.sealPending,
      trackSealError: seal.sealError,
      updatedAtWallMs: nowMs,
    },
    nowMs,
  );
}

export function ensureTrainingFinishRequest(
  state: TrainingState,
  nowMs: number = Date.now(),
): TrainingState {
  if (state.finishRequest) return state;
  if (!state.startSnapshot || !state.finishSnapshot) return state;
  const finishRequest = buildTrainingFinishRequest({
    started: state.startSnapshot,
    finished: state.finishSnapshot,
    attempts: state.attempts,
    expectedSegmentKeys: state.expectedSegmentKeys,
    sealPending: state.trackSealPending,
  });
  return { ...state, finishRequest, updatedAtWallMs: nowMs };
}

function finalizeTrainingProgress(
  state: TrainingState,
  nowMs: number = Date.now(),
): TrainingState {
  if (
    state.finishResponse &&
    !state.trackSealPending &&
    state.pendingTrackFiles.length === 0 &&
    state.pendingTrackCleanupFiles.length === 0
  ) {
    if (
      state.phase === 'result' &&
      state.trackUploadComplete &&
      state.trackUploadStatus === 'complete' &&
      state.trackUploadError === null &&
      state.trackNextRetryAt === null
    ) {
      return state;
    }
    return {
      ...state,
      phase: 'result',
      trackUploadComplete: true,
      trackUploadStatus: 'complete',
      trackUploadError: null,
      trackNextRetryAt: null,
      updatedAtWallMs: nowMs,
    };
  }
  if (state.phase === 'result') {
    return { ...state, phase: 'upload', updatedAtWallMs: nowMs };
  }
  return state;
}

export function applyTrainingFinishResponse(
  state: TrainingState,
  response: TrainingFinishResponseLike,
  nowMs: number = Date.now(),
): TrainingState {
  const detail = response as unknown as TrainingRunResponse;
  const serverExpected = response.expected_track_segments;
  let expectedSegmentKeys = state.expectedSegmentKeys;
  if (Array.isArray(serverExpected)) {
    if (serverExpected.length > 0) {
      expectedSegmentKeys = [...serverExpected];
    } else if (expectedSegmentKeys === null) {
      expectedSegmentKeys = [];
    }
  }
  const next: TrainingState = {
    ...state,
    finishResponse: response as TrainingState['finishResponse'],
    detail,
    expectedSegmentKeys,
    trackUploadStatus:
      state.trackUploadStatus === 'auth_failed' || state.trackUploadStatus === 'conflict'
        ? state.trackUploadStatus
        : 'idle',
    trackUploadError: null,
    trackNextRetryAt: null,
    updatedAtWallMs: nowMs,
  };
  return finalizeTrainingProgress(next, nowMs);
}

type TrainingFinishResponseLike = NonNullable<TrainingState['finishResponse']>;

export function applyTrainingTrackUploadResponse(
  state: TrainingState,
  file: string,
  segmentKey: string,
  response: TrackUploadResponse,
  nowMs: number = Date.now(),
): TrainingState {
  const uploadedTrackKeys = state.uploadedTrackKeys.includes(segmentKey)
    ? state.uploadedTrackKeys
    : [...state.uploadedTrackKeys, segmentKey];
  const pendingTrackFiles = state.pendingTrackFiles.filter((item) => item !== file);
  const pendingTrackCleanupFiles = state.pendingTrackCleanupFiles.includes(file)
    ? state.pendingTrackCleanupFiles
    : [...state.pendingTrackCleanupFiles, file];
  let expectedSegmentKeys = state.expectedSegmentKeys;
  const serverExpected = response.expected_track_segments;
  if (Array.isArray(serverExpected)) {
    if (serverExpected.length > 0) {
      expectedSegmentKeys = [...serverExpected];
    } else if (expectedSegmentKeys === null) {
      expectedSegmentKeys = [];
    }
  }
  const detail = state.detail
    ? { ...state.detail, track_status: response.track_status }
    : state.detail;
  const next: TrainingState = {
    ...state,
    detail,
    uploadedTrackKeys,
    pendingTrackFiles,
    pendingTrackCleanupFiles,
    expectedSegmentKeys,
    trackUploadStatus: state.trackUploadStatus === 'waiting' ? 'idle' : state.trackUploadStatus,
    trackUploadError: null,
    trackNextRetryAt: null,
    updatedAtWallMs: nowMs,
  };
  return finalizeTrainingProgress(next, nowMs);
}

export function removeTrainingPendingEmptyFile(
  state: TrainingState,
  file: string,
  nowMs: number = Date.now(),
): TrainingState {
  const pendingTrackFiles = state.pendingTrackFiles.filter((item) => item !== file);
  const pendingTrackCleanupFiles = state.pendingTrackCleanupFiles.includes(file)
    ? state.pendingTrackCleanupFiles
    : [...state.pendingTrackCleanupFiles, file];
  return {
    ...state,
    pendingTrackFiles,
    pendingTrackCleanupFiles,
    updatedAtWallMs: nowMs,
  };
}

export function completeTrainingTrackCleanup(
  state: TrainingState,
  file: string,
  nowMs: number = Date.now(),
): TrainingState {
  const pendingTrackCleanupFiles = state.pendingTrackCleanupFiles.filter((item) => item !== file);
  return finalizeTrainingProgress(
    { ...state, pendingTrackCleanupFiles, updatedAtWallMs: nowMs },
    nowMs,
  );
}

export function markTrainingUploadWaiting(
  state: TrainingState,
  message: string,
  nextRetryAt: number,
  nowMs: number = Date.now(),
): TrainingState {
  if (
    state.trackUploadStatus === 'auth_failed' ||
    state.trackUploadStatus === 'conflict' ||
    state.trackUploadStatus === 'window_closed'
  ) {
    return state;
  }
  return {
    ...state,
    trackUploadStatus: 'waiting',
    trackUploadError: message,
    trackNextRetryAt: nextRetryAt,
    updatedAtWallMs: nowMs,
  };
}

export function markTrainingUploadTerminal(
  state: TrainingState,
  status: Extract<TrainingUploadStatus, 'window_closed' | 'auth_failed' | 'conflict'>,
  message: string,
  nowMs: number = Date.now(),
): TrainingState {
  return {
    ...state,
    trackUploadStatus: status,
    trackUploadError: message,
    trackNextRetryAt: null,
    updatedAtWallMs: nowMs,
  };
}

export function applyTrainingDetail(
  state: TrainingState,
  detail: TrainingRunResponse,
  nowMs: number = Date.now(),
): TrainingState {
  return { ...state, detail, updatedAtWallMs: nowMs };
}

export function setTrainingPhase(
  state: TrainingState,
  phase: TrainingPhase,
  nowMs: number = Date.now(),
): TrainingState {
  return { ...state, phase, updatedAtWallMs: nowMs };
}
