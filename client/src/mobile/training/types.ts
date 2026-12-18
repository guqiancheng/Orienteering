import type { components } from '../../shared/api/schema';
import type { ClockSnapshot } from '../native/clock';

export type TrainingCourseItem = components['schemas']['TrainingCourseItem'];
export type TrainingCourseListResponse = components['schemas']['TrainingCourseListResponse'];
export type TrainingPrepareRequest = components['schemas']['PrepareTrainingRunRequest'];
export type TrainingPrepareResponse = components['schemas']['PrepareTrainingRunResponse'];
export type TrainingFinishRequest = components['schemas']['TrainingFinishRequest'];
export type TrainingFinishResponse = components['schemas']['TrainingFinishResponse'];
export type TrainingRunResponse = components['schemas']['TrainingRunResponse'];
export type TrainingPunchInput = components['schemas']['TrainingPunchInput'];
export type TrainingPunchResultItem = components['schemas']['TrainingPunchResultItem'];
export type TrainingOutcome = components['schemas']['TrainingOutcome'];
export type TrainingRuleVersion = components['schemas']['RuleVersion'];
export type TrackUploadRequest = components['schemas']['TrackUploadRequest'];
export type TrackUploadResponse = components['schemas']['TrackUploadResponse'];
export type TrackStatus = components['schemas']['TrackStatus'];

export type TrainingPhase = 'run' | 'upload' | 'result';

export type TrainingUploadStatus =
  | 'idle'
  | 'waiting'
  | 'complete'
  | 'window_closed'
  | 'auth_failed'
  | 'conflict';

export interface TrainingPunchAttempt {
  seq: number;
  attemptSeq: number;
  capturedAtDevice: number;
  capturedBootId: string;
  capturedElapsedMs: number;
  lngWgs84: number | null;
  latWgs84: number | null;
  accuracyM: number | null;
  gpsFixAgeMs: number | null;
  gpsProvider: string | null;
  isMockLocation: boolean;
}

export interface TrainingGpsSnapshot {
  lngWgs84: number | null;
  latWgs84: number | null;
  accuracyM: number | null;
  gpsFixAgeMs: number | null;
  gpsProvider: string | null;
  isMockLocation: boolean;
}

/** Local, single-slot training state bound to `(serverInstanceId, athleteId)`. */
export interface TrainingState {
  version: 1;
  serverInstanceId: string;
  serverBaseUrl: string;
  athleteId: number;
  eventId: number;
  eventName: string;
  trainingRunId: number;
  trainingUploadToken: string;
  clientTrainingId: string;
  ruleVersion: TrainingRuleVersion;
  controlCount: number;
  totalDistanceM: number | null;
  groupNameSnapshot: string | null;
  preparedAt: number;
  expiresAt: number;
  deviceId: string;
  phase: TrainingPhase;
  startSnapshot: ClockSnapshot | null;
  finishSnapshot: ClockSnapshot | null;
  localStopped: boolean;
  finishRequest: TrainingFinishRequest | null;
  finishResponse: TrainingFinishResponse | null;
  detail: TrainingRunResponse | null;
  expectedSegmentKeys: string[] | null;
  pendingTrackFiles: string[];
  pendingTrackCleanupFiles: string[];
  uploadedTrackKeys: string[];
  trackSealPending: boolean;
  trackSealError: string | null;
  trackUploadComplete: boolean;
  trackUploadStatus: TrainingUploadStatus;
  trackUploadError: string | null;
  trackNextRetryAt: number | null;
  attempts: TrainingPunchAttempt[];
  currentSeq: number;
  unlockedThrough: number;
  nextAttemptSeq: number;
  updatedAtWallMs: number;
}

export interface TrainingPrepareDraft {
  version: 1;
  serverInstanceId: string;
  serverBaseUrl: string;
  athleteId: number;
  eventId: number;
  clientTrainingId: string;
  createdAt: number;
}

export interface TrainingIdentity {
  serverInstanceId: string;
  serverBaseUrl: string;
  athleteId: number;
}

export interface TrainingRecordError extends Error {
  code: 'SEQ_LOCKED' | 'SEQ_INVALID' | 'NOT_STARTED' | 'ALREADY_STOPPED' | 'NO_CONTROLS';
}

export function createTrainingRecordError(
  code: TrainingRecordError['code'],
  message: string,
): TrainingRecordError {
  const error = new Error(message) as TrainingRecordError;
  error.name = 'TrainingRecordError';
  error.code = code;
  return error;
}

export function isTrainingRecordError(value: unknown): value is TrainingRecordError {
  if (!(value instanceof Error)) return false;
  const code = (value as unknown as { code?: unknown }).code;
  return (
    typeof code === 'string' &&
    ['SEQ_LOCKED', 'SEQ_INVALID', 'NOT_STARTED', 'ALREADY_STOPPED', 'NO_CONTROLS'].includes(code)
  );
}
