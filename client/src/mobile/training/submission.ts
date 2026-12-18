import { apiClient, type OrienteeringApiClient } from '../../shared/api/client';
import {
  deleteTrackFileStrict,
  readLastStopRecordText,
  readTrackFileText,
} from '../native/files';
import { stopAndSealTrainingTrackRecording } from '../race/trackRecorder';
import {
  buildTrackUploadRequest,
  packTrackSegment,
  parseLastStopRecord,
  type LastStopRecord,
} from '../race/trackSegments';
import {
  describeTrainingError,
  finishTrainingRun,
  isRetryableTrainingError,
  isTrainingAuthError,
  isTrainingConflictError,
  isTrainingWindowClosedError,
  uploadTrainingTrack,
} from './api';
import {
  isTrainingTargetMismatchError,
  normalizeTrainingBaseUrl,
  TrainingTargetMismatchError,
} from './target';
import {
  applyTrainingFinishResponse,
  applyTrainingSeal,
  applyTrainingTrackUploadResponse,
  completeTrainingTrackCleanup,
  ensureTrainingFinishRequest,
  markTrainingUploadTerminal,
  markTrainingUploadWaiting,
  removeTrainingPendingEmptyFile,
} from './state';
import { saveTrainingState } from './storage';
import type {
  TrackUploadRequest,
  TrackUploadResponse,
  TrainingFinishRequest,
  TrainingFinishResponse,
  TrainingState,
} from './types';

export interface TrainingSubmissionApi {
  finish(
    trainingRunId: number,
    uploadToken: string,
    body: TrainingFinishRequest,
  ): Promise<TrainingFinishResponse>;
  uploadTrack(
    trainingRunId: number,
    uploadToken: string,
    body: TrackUploadRequest,
  ): Promise<TrackUploadResponse>;
}

/**
 * Binds submission requests to the server that owns the training slot. Every
 * call re-checks the effective request target (including the empty same-origin
 * default) so a changed server address can never receive the stored training
 * upload token or payload.
 */
export function createTrainingSubmissionApi(
  expectedBaseUrl: string,
  client: OrienteeringApiClient = apiClient,
): TrainingSubmissionApi {
  const expectedTarget = normalizeTrainingBaseUrl(expectedBaseUrl);
  const assertTarget = () => {
    if (normalizeTrainingBaseUrl(client.getBaseUrl()) !== expectedTarget) {
      throw new TrainingTargetMismatchError();
    }
  };
  return {
    finish: async (trainingRunId, uploadToken, body) => {
      assertTarget();
      return finishTrainingRun(trainingRunId, uploadToken, body, client);
    },
    uploadTrack: async (trainingRunId, uploadToken, body) => {
      assertTarget();
      return uploadTrainingTrack(trainingRunId, uploadToken, body, client);
    },
  };
}

export interface TrainingSubmissionDeps {
  api: TrainingSubmissionApi;
  save?: (state: TrainingState) => Promise<void>;
  reseal?: (state: TrainingState) => Promise<Awaited<ReturnType<typeof stopAndSealTrainingTrackRecording>>>;
  readText?: (file: string) => Promise<string>;
  readLastStop?: () => Promise<LastStopRecord | null>;
  deleteFile?: (file: string) => Promise<void>;
  now?: () => number;
}

export type TrainingSubmissionOutcome =
  | 'complete'
  | 'retry'
  | 'window_closed'
  | 'auth_failed'
  | 'conflict';

export interface TrainingSubmissionResult {
  state: TrainingState;
  outcome: TrainingSubmissionOutcome;
  error?: unknown;
  message?: string;
}

function isComplete(state: TrainingState): boolean {
  return (
    state.phase === 'result' &&
    state.finishResponse !== null &&
    state.trackUploadComplete &&
    !state.trackSealPending &&
    state.pendingTrackFiles.length === 0 &&
    state.pendingTrackCleanupFiles.length === 0
  );
}

/**
 * One idempotent pass of the two-step training submission:
 * 1. `POST finish` with a stable persisted canonical `payload_sha256`;
 * 2. `PUT track` for each sealed segment with stable `segment_key`.
 * Retries reuse the exact request bodies and uploaded-key ledger.
 */
export async function syncTrainingSubmissionOnce(
  initialState: TrainingState,
  deps: TrainingSubmissionDeps,
): Promise<TrainingSubmissionResult> {
  const now = deps.now ?? Date.now;
  const save = deps.save ?? ((state: TrainingState) => saveTrainingState(state));
  const readText = deps.readText ?? readTrackFileText;
  const readLastStop =
    deps.readLastStop ??
    (async () => parseLastStopRecord(await readLastStopRecordText()));
  const deleteFile = deps.deleteFile ?? deleteTrackFileStrict;
  const reseal =
    deps.reseal ??
    ((state: TrainingState) => stopAndSealTrainingTrackRecording(state.deviceId));

  let current = initialState;
  const persist = async (next: TrainingState) => {
    current = next;
    await save(next);
  };
  const markRetry = async (
    next: TrainingState,
    error: unknown,
    message: string,
  ): Promise<TrainingSubmissionResult> => {
    const at = now();
    const persisted = markTrainingUploadWaiting(next, message, at + 1000, at);
    await persist(persisted);
    return { state: persisted, outcome: 'retry', error, message };
  };
  const classifyFailure = async (
    error: unknown,
  ): Promise<TrainingSubmissionResult> => {
    if (isTrainingTargetMismatchError(error)) {
      return markRetry(
        current,
        error,
        '训练所属服务器与当前服务器地址不一致，请切回原训练服务器后重试。',
      );
    }
    if (isTrainingWindowClosedError(error)) {
      const message = describeTrainingError(error);
      const next = markTrainingUploadTerminal(current, 'window_closed', message, now());
      await persist(next);
      return { state: next, outcome: 'window_closed', error, message };
    }
    if (isTrainingAuthError(error)) {
      const message = describeTrainingError(error);
      const next = markTrainingUploadTerminal(current, 'auth_failed', message, now());
      await persist(next);
      return { state: next, outcome: 'auth_failed', error, message };
    }
    if (isTrainingConflictError(error) || !isRetryableTrainingError(error)) {
      const message = describeTrainingError(error);
      const next = markTrainingUploadTerminal(current, 'conflict', message, now());
      await persist(next);
      return { state: next, outcome: 'conflict', error, message };
    }
    const message = describeTrainingError(error, '网络异常，正在重试提交训练记录。');
    return markRetry(current, error, message);
  };

  if (isComplete(current)) {
    return { state: current, outcome: 'complete' };
  }

  // Finish deleting files confirmed uploaded in an earlier pass first.
  const cleanupFiles = current.pendingTrackCleanupFiles;
  for (const file of cleanupFiles) {
    try {
      await deleteFile(file);
    } catch (error) {
      return markRetry(current, error, '本机轨迹文件清理失败，将自动重试。');
    }
    await persist(completeTrainingTrackCleanup(current, file, now()));
  }
  if (current.pendingTrackCleanupFiles.length > 0) {
    return { state: current, outcome: 'retry', message: '正在清理本机轨迹文件。' };
  }

  if (!current.startSnapshot || !current.finishSnapshot) {
    return {
      state: current,
      outcome: 'retry',
      message: '训练尚未停表，无法提交。',
    };
  }

  // Retry sealing before finish so step 1 can freeze the full expected manifest.
  if (current.trackSealPending) {
    try {
      const seal = await reseal(current);
      await persist(applyTrainingSeal(current, seal, now()));
    } catch (error) {
      return markRetry(current, error, '轨迹封装失败，将自动重试。');
    }
  }

  // Step 1: finish (idempotent via payload_sha256).
  if (!current.finishResponse) {
    if (!current.finishRequest) {
      await persist(ensureTrainingFinishRequest(current, now()));
    }
    if (!current.finishRequest) {
      return {
        state: current,
        outcome: 'retry',
        message: '训练提交数据尚未准备好。',
      };
    }
    try {
      const response = await deps.api.finish(
        current.trainingRunId,
        current.trainingUploadToken,
        current.finishRequest,
      );
      await persist(applyTrainingFinishResponse(current, response, now()));
    } catch (error) {
      return classifyFailure(error);
    }
  }

  // A failed seal cannot produce a trustworthy manifest; wait for reseal first.
  if (current.trackSealPending) {
    try {
      const seal = await reseal(current);
      await persist(applyTrainingSeal(current, seal, now()));
    } catch (error) {
      return markRetry(current, error, '轨迹封装失败，将自动重试。');
    }
    if (current.trackSealPending) {
      return markRetry(
        current,
        new Error(current.trackSealError ?? 'TRACK_SEAL_PENDING'),
        '轨迹封装尚未完成，将自动重试。',
      );
    }
  }

  // Step 2: upload every sealed segment (idempotent via segment_key + content hash).
  if (current.pendingTrackFiles.length > 0) {
    let lastStop: LastStopRecord | null = null;
    try {
      lastStop = await readLastStop();
    } catch (error) {
      return markRetry(current, error, '读取轨迹停止记录失败，将自动重试。');
    }
    const pendingFiles = current.pendingTrackFiles;
    for (const file of pendingFiles) {
      let text: string;
      try {
        text = await readText(file);
      } catch (error) {
        return markRetry(current, error, '读取本机轨迹分段失败，将自动重试。');
      }
      let segment: Awaited<ReturnType<typeof packTrackSegment>>;
      try {
        segment = await packTrackSegment({
          file,
          text,
          deviceId: current.deviceId,
          lastStop,
        });
      } catch (error) {
        return markRetry(current, error, '轨迹分段封装失败，将自动重试。');
      }
      if (!segment) {
        await persist(removeTrainingPendingEmptyFile(current, file, now()));
        try {
          await deleteFile(file);
        } catch (error) {
          return markRetry(current, error, '本机轨迹文件清理失败，将自动重试。');
        }
        await persist(completeTrainingTrackCleanup(current, file, now()));
        continue;
      }
      if (current.uploadedTrackKeys.includes(segment.segmentKey)) {
        await persist(removeTrainingPendingEmptyFile(current, file, now()));
        try {
          await deleteFile(file);
        } catch (error) {
          return markRetry(current, error, '本机轨迹文件清理失败，将自动重试。');
        }
        await persist(completeTrainingTrackCleanup(current, file, now()));
        continue;
      }
      const expectedKeys = current.trackSealPending
        ? undefined
        : current.expectedSegmentKeys;
      const body = buildTrackUploadRequest(segment, expectedKeys);
      try {
        const response = await deps.api.uploadTrack(
          current.trainingRunId,
          current.trainingUploadToken,
          body,
        );
        await persist(
          applyTrainingTrackUploadResponse(current, file, segment.segmentKey, response, now()),
        );
      } catch (error) {
        return classifyFailure(error);
      }
      try {
        await deleteFile(file);
      } catch (error) {
        return markRetry(current, error, '本机轨迹文件清理失败，将自动重试。');
      }
      await persist(completeTrainingTrackCleanup(current, file, now()));
    }
  }

  if (isComplete(current)) {
    return { state: current, outcome: 'complete' };
  }
  if (current.trackSealPending) {
    return markRetry(
      current,
      new Error(current.trackSealError ?? 'TRACK_SEAL_PENDING'),
      '轨迹封装尚未完成，将自动重试。',
    );
  }
  if (current.finishResponse) {
    return markRetry(
      current,
      new Error('TRAINING_UPLOAD_INCOMPLETE'),
      '轨迹分段尚未全部上传，将自动重试。',
    );
  }
  return { state: current, outcome: 'retry', message: '正在提交训练记录。' };
}
