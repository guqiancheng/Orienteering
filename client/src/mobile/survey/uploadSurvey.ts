import { apiClient, isApiClientError } from '../../shared/api/client';
import { surveyUploadApi, type SurveyUploadApi } from '../../shared/api/survey';
import { getSurveySessionDestination, type AdminSession } from '../pages/admin/session';
import {
  beginSurveyUpload,
  buildSurveyUploadPayload,
  completeSurveyUpload,
  failSurveyUpload,
  isSameSurveyCollectionTarget,
  surveyCollectionTargetKey,
  type SurveyCollectionRecord,
  type SurveyCollectionTarget,
  type SurveyCollectionsRepository,
  type SurveyUploadPayload,
  type SurveyUploadReceipt,
} from '../../shared/storage/surveyStore';

export type SurveyUploadOutcome =
  | 'uploaded'
  | 'already_uploaded'
  | 'busy'
  | 'missing'
  | 'empty'
  | 'offline'
  | 'auth_expired'
  | 'destination_blocked'
  | 'conflict'
  | 'rejected';

export interface SurveyUploadResult {
  outcome: SurveyUploadOutcome;
  /** Latest local collection state, so the page can re-render without reloading. */
  collections: SurveyCollectionRecord[];
  collection: SurveyCollectionRecord | null;
  message: string;
  error?: unknown;
}

export type SurveyUploadRepository = Pick<SurveyCollectionsRepository, 'update'>;

export interface ActiveSurveyUploads {
  has(target: SurveyCollectionTarget): boolean;
  tryAdd(target: SurveyCollectionTarget): boolean;
  delete(target: SurveyCollectionTarget): void;
}

export function createActiveSurveyUploads(): ActiveSurveyUploads {
  const keys = new Set<string>();
  return {
    has(target) {
      return keys.has(surveyCollectionTargetKey(target));
    },
    tryAdd(target) {
      const key = surveyCollectionTargetKey(target);
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
    delete(target) {
      keys.delete(surveyCollectionTargetKey(target));
    },
  };
}

/**
 * Tracks uploads currently in flight in this process so a newly mounted page
 * after logout/re-login does not treat an active request as a crash leftover.
 */
export const sharedActiveSurveyUploads = createActiveSurveyUploads();

export interface UploadSurveyCollectionOptions {
  target: SurveyCollectionTarget;
  session: AdminSession;
  repository: SurveyUploadRepository;
  api?: SurveyUploadApi;
  activeUploads?: ActiveSurveyUploads;
  now?: () => number;
}

export const SURVEY_DESTINATION_BLOCKED =
  '无法确认集合、登录会话与当前服务器属于同一地址。点位仍保存在本机，请切回原服务器或重新登录。';

export function getSurveyUploadDestination(
  session: AdminSession,
  target: SurveyCollectionTarget,
): string | null {
  if (target.eventId !== session.eventId || !target.serverKey || target.serverKey !== session.serverKey) {
    return null;
  }
  return getSurveySessionDestination(session, apiClient.getBaseUrl());
}

class SurveyDestinationBlocked extends Error {}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function findTarget(
  collections: readonly SurveyCollectionRecord[],
  target: SurveyCollectionTarget,
): SurveyCollectionRecord | null {
  return collections.find((item) => isSameSurveyCollectionTarget(item, target)) ?? null;
}

function classifyFailure(error: unknown): { outcome: SurveyUploadOutcome; message: string } {
  if (error instanceof SurveyDestinationBlocked) {
    return { outcome: 'destination_blocked', message: SURVEY_DESTINATION_BLOCKED };
  }
  if (!isApiClientError(error)) {
    return {
      outcome: 'offline',
      message: '无法连接服务器，采集集合已完整保存在本机。恢复网络后可重试上传。',
    };
  }
  if (error.status === 401 || error.status === 403) {
    return {
      outcome: 'auth_expired',
      message: '管理员会话已过期或无效。采集集合仍保存在本机，请重新登录后再上传。',
    };
  }
  if (error.status === 409 && error.code === 'SURVEY_BATCH_CONFLICT') {
    return {
      outcome: 'conflict',
      message:
        '同一批次号在服务器已存在不同内容的采集集合。本机内容未丢失，请复制为新集合后重新上传。',
    };
  }
  if (error.status === 422) {
    return {
      outcome: 'rejected',
      message: '服务器拒绝了采集内容，请检查点位坐标和备注后重试。',
    };
  }
  if (error.status === 429 || error.status >= 500) {
    return {
      outcome: 'offline',
      message: '服务器暂时不可用，采集集合已完整保存在本机。请稍后重试上传。',
    };
  }
  return {
    outcome: 'rejected',
    message: `上传失败：${error.message || error.code}。采集集合已保存在本机。`,
  };
}

async function tryPersistTargetUpdate(
  repository: SurveyUploadRepository,
  mutate: (latest: SurveyCollectionRecord[]) => { ok: boolean; collections: SurveyCollectionRecord[] },
): Promise<{ collections: SurveyCollectionRecord[]; saveError?: unknown }> {
  let candidate: SurveyCollectionRecord[] = [];
  try {
    const saved = await repository.update((latest) => {
      const next = mutate(latest);
      candidate = next.collections;
      if (!next.ok) {
        return { collections: latest, persist: false, result: latest };
      }
      return { collections: next.collections, persist: true, result: next.collections };
    });
    return { collections: saved };
  } catch (saveError) {
    return { collections: candidate, saveError };
  }
}

type BeginStep =
  | {
      started: true;
      exactTarget: SurveyCollectionTarget;
      payload: SurveyUploadPayload;
      destination: string;
    }
  | {
      started: false;
      response: SurveyUploadResult;
    };

/**
 * Uploads exactly one collection on explicit operator action. The same stored
 * `batch_id` is reused on every retry, so a lost response cannot create a
 * duplicate server-side collection. Completion and failure are merged onto the
 * latest persisted state, updating only the original `(serverKey, eventId, batchId)`.
 */
export async function uploadSurveyCollection(
  options: UploadSurveyCollectionOptions,
): Promise<SurveyUploadResult> {
  const now = options.now ?? (() => Date.now());
  const activeUploads = options.activeUploads ?? sharedActiveSurveyUploads;
  const { session, target: exactTarget, api = surveyUploadApi } = options;

  let acquiredTarget: SurveyCollectionTarget | null = null;
  let candidateStartCollections: SurveyCollectionRecord[] = [];
  let beginStep: BeginStep;

  try {
    beginStep = await options.repository.update<BeginStep>((collections) => {
      const target = findTarget(collections, exactTarget);
      if (!target) {
        return {
          collections,
          persist: false,
          result: {
            started: false,
            response: {
              outcome: 'missing',
              collections,
              collection: null,
              message: '未找到该采集集合，可能已被删除或属于其他赛事。',
            },
          },
        };
      }
      if (target.state === 'uploaded') {
        return {
          collections,
          persist: false,
          result: {
            started: false,
            response: {
              outcome: 'already_uploaded',
              collections,
              collection: target,
              message: '该采集集合已上传，服务器回执已锁定本集合，无需重复上传。',
            },
          },
        };
      }
      if (target.state === 'uploading' || activeUploads.has(exactTarget)) {
        return {
          collections,
          persist: false,
          result: {
            started: false,
            response: {
              outcome: 'busy',
              collections,
              collection: target,
              message: '该采集集合正在上传，请勿重复点击。',
            },
          },
        };
      }
      const destination = getSurveyUploadDestination(session, target);
      if (!destination) {
        return {
          collections,
          persist: false,
          result: {
            started: false,
            response: {
              outcome: 'destination_blocked',
              collections,
              collection: target,
              message: SURVEY_DESTINATION_BLOCKED,
            },
          },
        };
      }
      const plan = buildSurveyUploadPayload(target);
      if (!plan.ok) {
        return {
          collections,
          persist: false,
          result: {
            started: false,
            response: {
              outcome: plan.error.includes('至少一个点位') ? 'empty' : 'rejected',
              collections,
              collection: target,
              message: plan.error,
            },
          },
        };
      }
      const started = beginSurveyUpload(collections, exactTarget, now());
      if (!started.ok || !activeUploads.tryAdd(exactTarget)) {
        return {
          collections,
          persist: false,
          result: {
            started: false,
            response: {
              outcome: 'busy',
              collections,
              collection: target,
              message: '该采集集合正在上传，请勿重复点击。',
            },
          },
        };
      }
      acquiredTarget = exactTarget;
      candidateStartCollections = started.collections;
      return {
        collections: started.collections,
        persist: true,
        result: {
          started: true,
          exactTarget,
          payload: plan.payload,
          destination,
        },
      };
    });
  } catch (error) {
    if (acquiredTarget) {
      activeUploads.delete(acquiredTarget);
    }
    const startError = '本机存储写入失败，未开始上传。请检查存储空间后重试。';
    const reverted = acquiredTarget
      ? failSurveyUpload(candidateStartCollections, acquiredTarget, startError, now()).collections
      : candidateStartCollections;
    return {
      outcome: 'rejected',
      collections: reverted,
      collection: acquiredTarget ? findTarget(reverted, acquiredTarget) : null,
      message: startError,
      error,
    };
  }

  if (!beginStep.started) {
    return beginStep.response;
  }

  const { destination, payload } = beginStep;
  try {
    // The repository save can yield while settings change. Recheck before any network call.
    if (getSurveyUploadDestination(session, exactTarget) !== destination) {
      throw new SurveyDestinationBlocked();
    }
    const response = await api.upload(exactTarget.eventId, session.adminToken, payload, destination);
    const receipt: SurveyUploadReceipt = {
      collectionId: response.collection_id,
      contentSha256: response.content_sha256,
      pointCount: response.point_count,
      serverCreatedAt: response.created_at,
      uploadedAt: now(),
      deduplicated: response.deduplicated === true,
    };

    const { collections: savedCollections, saveError } = await tryPersistTargetUpdate(
      options.repository,
      (latest) => completeSurveyUpload(latest, exactTarget, receipt, now()),
    );
    if (saveError) {
      // The server already accepted the batch; keep the in-memory lock and let
      // the restart path retry the same batch id (server answers deduplicated).
      return {
        outcome: 'uploaded',
        collections: savedCollections,
        collection: findTarget(savedCollections, exactTarget),
        message: `服务器已接收 ${receipt.pointCount} 个点位，但本机回执保存失败（${errorText(saveError)}）。重启后如显示未上传，请直接重试，同一批次不会重复建点。`,
        error: saveError,
      };
    }
    return {
      outcome: 'uploaded',
      collections: savedCollections,
      collection: findTarget(savedCollections, exactTarget),
      message: receipt.deduplicated
        ? `服务器确认该批次此前已接收，共 ${receipt.pointCount} 个点位，已锁定为只读。`
        : `已上传 ${receipt.pointCount} 个点位，服务器回执已锁定本集合为只读。`,
    };
  } catch (error) {
    const failure = classifyFailure(error);
    const { collections: finalCollections } = await tryPersistTargetUpdate(
      options.repository,
      (latest) => failSurveyUpload(latest, exactTarget, failure.message, now()),
    );
    return {
      outcome: failure.outcome,
      collections: finalCollections,
      collection: findTarget(finalCollections, exactTarget),
      message: failure.message,
      error,
    };
  } finally {
    activeUploads.delete(exactTarget);
  }
}
