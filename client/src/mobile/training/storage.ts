import { Preferences } from '@capacitor/preferences';
import { apiClient } from '../../shared/api';
import { MOBILE_ROUTES } from '../paths';
import { normalizeClockSnapshot } from '../native/clock';
import {
  loadAthleteSession,
  type AthleteSession,
} from '../session/athleteSession';
import type { PreferencesLike } from '../race/types';
import type {
  TrainingFinishRequest,
  TrainingFinishResponse,
  TrainingPhase,
  TrainingPrepareDraft,
  TrainingPunchAttempt,
  TrainingRunResponse,
  TrainingState,
  TrainingUploadStatus,
} from './types';

export const TRAINING_STATE_KEY = 'orienteering.training.state.v1';
export const TRAINING_PREPARE_DRAFT_KEY = 'orienteering.training.prepare_draft.v1';

const PHASES: readonly TrainingPhase[] = ['run', 'upload', 'result'];
const UPLOAD_STATUSES: readonly TrainingUploadStatus[] = [
  'idle',
  'waiting',
  'complete',
  'window_closed',
  'auth_failed',
  'conflict',
];

function normalizeBaseUrl(raw: string | undefined): string {
  let normalized = (raw ?? '').trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function nullableStringArray(value: unknown): string[] | null {
  return Array.isArray(value) ? stringArray(value) : null;
}

function parseAttempt(raw: unknown): TrainingPunchAttempt | null {
  if (!isRecord(raw)) return null;
  const seq = finiteNumber(raw.seq);
  const attemptSeq = finiteNumber(raw.attemptSeq);
  const capturedAtDevice = finiteNumber(raw.capturedAtDevice);
  const capturedElapsedMs = finiteNumber(raw.capturedElapsedMs);
  if (
    seq === null ||
    attemptSeq === null ||
    capturedAtDevice === null ||
    capturedElapsedMs === null ||
    typeof raw.capturedBootId !== 'string'
  ) {
    return null;
  }
  return {
    seq,
    attemptSeq,
    capturedAtDevice,
    capturedBootId: raw.capturedBootId,
    capturedElapsedMs,
    lngWgs84: finiteNumber(raw.lngWgs84),
    latWgs84: finiteNumber(raw.latWgs84),
    accuracyM: finiteNumber(raw.accuracyM),
    gpsFixAgeMs: finiteNumber(raw.gpsFixAgeMs),
    gpsProvider: typeof raw.gpsProvider === 'string' ? raw.gpsProvider : null,
    isMockLocation: raw.isMockLocation === true,
  };
}

export function normalizeTrainingState(raw: unknown): TrainingState | null {
  if (!isRecord(raw) || raw.version !== 1) return null;
  const requiredStrings = [
    'serverInstanceId',
    'serverBaseUrl',
    'eventName',
    'trainingUploadToken',
    'clientTrainingId',
    'deviceId',
  ] as const;
  for (const key of requiredStrings) {
    if (typeof raw[key] !== 'string') return null;
  }
  const athleteId = finiteNumber(raw.athleteId);
  const eventId = finiteNumber(raw.eventId);
  const trainingRunId = finiteNumber(raw.trainingRunId);
  const controlCount = finiteNumber(raw.controlCount);
  const preparedAt = finiteNumber(raw.preparedAt);
  const expiresAt = finiteNumber(raw.expiresAt);
  const updatedAtWallMs = finiteNumber(raw.updatedAtWallMs);
  if (
    athleteId === null ||
    eventId === null ||
    trainingRunId === null ||
    controlCount === null ||
    preparedAt === null ||
    expiresAt === null ||
    updatedAtWallMs === null
  ) {
    return null;
  }
  if (raw.ruleVersion !== 'LEGACY' && raw.ruleVersion !== 'RETAKE_V2') return null;
  if (!PHASES.includes(raw.phase as TrainingPhase)) return null;
  const trackUploadStatus = UPLOAD_STATUSES.includes(raw.trackUploadStatus as TrainingUploadStatus)
    ? (raw.trackUploadStatus as TrainingUploadStatus)
    : 'idle';
  const attempts = Array.isArray(raw.attempts)
    ? raw.attempts.map(parseAttempt).filter((item): item is TrainingPunchAttempt => item !== null)
    : [];
  const nextAttemptSeqRaw = finiteNumber(raw.nextAttemptSeq);
  const currentSeqRaw = finiteNumber(raw.currentSeq);
  const unlockedThroughRaw = finiteNumber(raw.unlockedThrough);

  return {
    version: 1,
    serverInstanceId: raw.serverInstanceId as string,
    serverBaseUrl: raw.serverBaseUrl as string,
    athleteId,
    eventId,
    eventName: raw.eventName as string,
    trainingRunId,
    trainingUploadToken: raw.trainingUploadToken as string,
    clientTrainingId: raw.clientTrainingId as string,
    ruleVersion: raw.ruleVersion,
    controlCount,
    totalDistanceM: finiteNumber(raw.totalDistanceM),
    groupNameSnapshot: typeof raw.groupNameSnapshot === 'string' ? raw.groupNameSnapshot : null,
    preparedAt,
    expiresAt,
    deviceId: raw.deviceId as string,
    phase: raw.phase as TrainingPhase,
    startSnapshot: normalizeClockSnapshot(raw.startSnapshot),
    finishSnapshot: normalizeClockSnapshot(raw.finishSnapshot),
    localStopped: raw.localStopped === true,
    finishRequest: isRecord(raw.finishRequest)
      ? (raw.finishRequest as unknown as TrainingFinishRequest)
      : null,
    finishResponse: isRecord(raw.finishResponse)
      ? (raw.finishResponse as unknown as TrainingFinishResponse)
      : null,
    detail: isRecord(raw.detail) ? (raw.detail as unknown as TrainingRunResponse) : null,
    expectedSegmentKeys: nullableStringArray(raw.expectedSegmentKeys),
    pendingTrackFiles: stringArray(raw.pendingTrackFiles),
    pendingTrackCleanupFiles: stringArray(raw.pendingTrackCleanupFiles),
    uploadedTrackKeys: stringArray(raw.uploadedTrackKeys),
    trackSealPending: raw.trackSealPending === true,
    trackSealError: typeof raw.trackSealError === 'string' ? raw.trackSealError : null,
    trackUploadComplete: raw.trackUploadComplete === true,
    trackUploadStatus,
    trackUploadError: typeof raw.trackUploadError === 'string' ? raw.trackUploadError : null,
    trackNextRetryAt: finiteNumber(raw.trackNextRetryAt),
    attempts,
    currentSeq: currentSeqRaw ?? 1,
    unlockedThrough: unlockedThroughRaw ?? 1,
    nextAttemptSeq: nextAttemptSeqRaw ?? attempts.length + 1,
    updatedAtWallMs,
  };
}

async function readPreference(
  preferences: PreferencesLike,
  key: string,
): Promise<string | null> {
  try {
    const { value } = await preferences.get({ key });
    return value ?? null;
  } catch {
    return null;
  }
}

export async function loadTrainingState(
  preferences: PreferencesLike = Preferences,
): Promise<TrainingState | null> {
  const raw = await readPreference(preferences, TRAINING_STATE_KEY);
  if (!raw) return null;
  try {
    return normalizeTrainingState(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function saveTrainingState(
  state: TrainingState,
  preferences: PreferencesLike = Preferences,
): Promise<void> {
  await preferences.set({ key: TRAINING_STATE_KEY, value: JSON.stringify(state) });
}

export async function clearTrainingState(
  preferences: PreferencesLike = Preferences,
): Promise<void> {
  await preferences.remove({ key: TRAINING_STATE_KEY });
}

export function trainingStateMatchesSession(
  state: TrainingState | null | undefined,
  session: AthleteSession | null | undefined,
): boolean {
  return Boolean(
    state &&
      session &&
      state.serverInstanceId === session.serverInstanceId &&
      state.athleteId === session.athlete.id &&
      normalizeBaseUrl(state.serverBaseUrl) === normalizeBaseUrl(session.serverBaseUrl),
  );
}

/**
 * Recovers the single active training slot for the matching server/athlete
 * identity. It intentionally does not depend on the athlete login token
 * lifetime or `is_active`: a prepared training keeps its own upload token and
 * remains submittable inside the fixed 72h window even after the athlete
 * credential expires or the account is deactivated. A persisted state from
 * another account or server is never resumed.
 */
export async function loadActiveTrainingState(
  session: AthleteSession | null | undefined,
  _nowMs: number = Date.now(),
  preferences: PreferencesLike = Preferences,
): Promise<TrainingState | null> {
  if (!session) return null;
  const state = await loadTrainingState(preferences);
  return trainingStateMatchesSession(state, session) ? state : null;
}

export function trainingResumeRoute(state: TrainingState): string {
  if (state.phase === 'result') return MOBILE_ROUTES.TRAINING_RESULT;
  if (state.phase === 'upload' || state.localStopped) return MOBILE_ROUTES.TRAINING_UPLOAD;
  return MOBILE_ROUTES.TRAINING_RUN;
}

export async function loadActiveTrainingResumeTarget(
  session: AthleteSession | null | undefined,
  _nowMs: number = Date.now(),
  preferences: PreferencesLike = Preferences,
): Promise<string | null> {
  const state = await loadActiveTrainingState(session, _nowMs, preferences);
  return state ? trainingResumeRoute(state) : null;
}

export interface TrainingResumeOptions {
  preferences?: PreferencesLike;
  /** Defaults to the active API base URL; override only for isolated tests. */
  currentBaseUrl?: string;
}

/**
 * Resolves the stored athlete identity for training recovery without requiring
 * an unexpired login token. Server switching still isolates old training slots:
 * when a concrete current server address is configured it must match the
 * stored session's server address.
 */
async function loadTrainingIdentitySession(
  options: TrainingResumeOptions,
): Promise<AthleteSession | null> {
  const preferences = options.preferences ?? Preferences;
  const session = await loadAthleteSession(preferences);
  if (!session) return null;
  const currentBaseUrl = normalizeBaseUrl(options.currentBaseUrl ?? apiClient.getBaseUrl());
  if (
    currentBaseUrl &&
    normalizeBaseUrl(session.serverBaseUrl) !== currentBaseUrl
  ) {
    return null;
  }
  return session;
}

/**
 * Cold-start/page recovery entry for an in-flight training slot: binds only the
 * stored `(serverInstanceId, athleteId, serverBaseUrl)` identity, ignoring
 * athlete token expiry and account deactivation.
 */
export async function loadResumableTrainingState(
  options: TrainingResumeOptions = {},
): Promise<TrainingState | null> {
  const preferences = options.preferences ?? Preferences;
  const session = await loadTrainingIdentitySession(options);
  if (!session) return null;
  return loadActiveTrainingState(session, Date.now(), preferences);
}

export async function loadResumableTrainingResumeTarget(
  options: TrainingResumeOptions = {},
): Promise<string | null> {
  const state = await loadResumableTrainingState(options);
  return state ? trainingResumeRoute(state) : null;
}

export function normalizeTrainingPrepareDraft(raw: unknown): TrainingPrepareDraft | null {
  if (!isRecord(raw) || raw.version !== 1) return null;
  if (
    typeof raw.serverInstanceId !== 'string' ||
    typeof raw.serverBaseUrl !== 'string' ||
    typeof raw.clientTrainingId !== 'string' ||
    !raw.clientTrainingId
  ) {
    return null;
  }
  const athleteId = finiteNumber(raw.athleteId);
  const eventId = finiteNumber(raw.eventId);
  const createdAt = finiteNumber(raw.createdAt);
  if (athleteId === null || eventId === null || createdAt === null) return null;
  return {
    version: 1,
    serverInstanceId: raw.serverInstanceId,
    serverBaseUrl: raw.serverBaseUrl,
    athleteId,
    eventId,
    clientTrainingId: raw.clientTrainingId,
    createdAt,
  };
}

export async function loadTrainingPrepareDraft(
  preferences: PreferencesLike = Preferences,
): Promise<TrainingPrepareDraft | null> {
  const raw = await readPreference(preferences, TRAINING_PREPARE_DRAFT_KEY);
  if (!raw) return null;
  try {
    return normalizeTrainingPrepareDraft(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function saveTrainingPrepareDraft(
  draft: TrainingPrepareDraft,
  preferences: PreferencesLike = Preferences,
): Promise<void> {
  await preferences.set({ key: TRAINING_PREPARE_DRAFT_KEY, value: JSON.stringify(draft) });
}

export async function clearTrainingPrepareDraft(
  preferences: PreferencesLike = Preferences,
): Promise<void> {
  await preferences.remove({ key: TRAINING_PREPARE_DRAFT_KEY });
}
