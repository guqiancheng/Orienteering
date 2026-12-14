import { isApiClientError } from '../../shared/api/client';
import type { SurveyUploadApi } from '../../shared/api/survey';
import {
  beginSurveyUpload,
  buildSurveyUploadPayload,
  completeSurveyUpload,
  failSurveyUpload,
  type SurveyCollectionRecord,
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

export interface SurveyUploadRepository {
  load(): Promise<SurveyCollectionRecord[]>;
  save(collections: SurveyCollectionRecord[]): Promise<void>;
}

export interface UploadSurveyCollectionOptions {
  eventId: number;
  token: string;
  batchId: string;
  repository: SurveyUploadRepository;
  api: SurveyUploadApi;
  now?: () => number;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function classifyFailure(error: unknown): { outcome: SurveyUploadOutcome; message: string } {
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

/**
 * Uploads exactly one collection on explicit operator action. The same stored
 * `batch_id` is reused on every retry, so a lost response cannot create a
 * duplicate server-side collection.
 */
export async function uploadSurveyCollection(
  options: UploadSurveyCollectionOptions,
): Promise<SurveyUploadResult> {
  const now = options.now ?? (() => Date.now());
  const collections = await options.repository.load();
  const target = collections.find(
    (collection) =>
      collection.batchId === options.batchId && collection.eventId === options.eventId,
  );
  if (!target) {
    return {
      outcome: 'missing',
      collections,
      collection: null,
      message: '未找到该采集集合，可能已被删除或属于其他赛事。',
    };
  }
  if (target.state === 'uploaded') {
    return {
      outcome: 'already_uploaded',
      collections,
      collection: target,
      message: '该采集集合已上传，服务器回执已锁定本集合，无需重复上传。',
    };
  }
  if (target.state === 'uploading') {
    return {
      outcome: 'busy',
      collections,
      collection: target,
      message: '该采集集合正在上传，请勿重复点击。',
    };
  }

  const plan = buildSurveyUploadPayload(target);
  if (!plan.ok) {
    return {
      outcome: plan.error.includes('至少一个点位') ? 'empty' : 'rejected',
      collections,
      collection: target,
      message: plan.error,
    };
  }

  // Persist "uploading" before the request so a crash is recovered on restart.
  const started = beginSurveyUpload(collections, target.batchId, now());
  try {
    await options.repository.save(started.collections);
  } catch (error) {
    const reverted = failSurveyUpload(
      started.collections,
      target.batchId,
      '本机存储写入失败，未开始上传。请检查存储空间后重试。',
      now(),
    );
    return {
      outcome: 'rejected',
      collections: reverted.collections,
      collection: reverted.collections.find((item) => item.batchId === target.batchId) ?? null,
      message: '本机存储写入失败，未开始上传。请检查存储空间后重试。',
      error,
    };
  }

  try {
    const response = await options.api.upload(options.eventId, options.token, plan.payload);
    const receipt: SurveyUploadReceipt = {
      collectionId: response.collection_id,
      contentSha256: response.content_sha256,
      pointCount: response.point_count,
      serverCreatedAt: response.created_at,
      uploadedAt: now(),
      deduplicated: response.deduplicated === true,
    };
    const done = completeSurveyUpload(started.collections, target.batchId, receipt, now());
    try {
      await options.repository.save(done.collections);
    } catch (saveError) {
      // The server already accepted the batch; keep the in-memory lock and let
      // the restart path retry the same batch id (server answers deduplicated).
      return {
        outcome: 'uploaded',
        collections: done.collections,
        collection: done.collections.find((item) => item.batchId === target.batchId) ?? null,
        message: `服务器已接收 ${receipt.pointCount} 个点位，但本机回执保存失败（${errorText(saveError)}）。重启后如显示未上传，请直接重试，同一批次不会重复建点。`,
        error: saveError,
      };
    }
    return {
      outcome: 'uploaded',
      collections: done.collections,
      collection: done.collections.find((item) => item.batchId === target.batchId) ?? null,
      message: receipt.deduplicated
        ? `服务器确认该批次此前已接收，共 ${receipt.pointCount} 个点位，已锁定为只读。`
        : `已上传 ${receipt.pointCount} 个点位，服务器回执已锁定本集合为只读。`,
    };
  } catch (error) {
    const failure = classifyFailure(error);
    const failed = failSurveyUpload(
      started.collections,
      target.batchId,
      failure.message,
      now(),
    );
    try {
      await options.repository.save(failed.collections);
    } catch {
      // In-memory state still carries the revert; the persisted "uploading"
      // marker is recovered on next start.
    }
    return {
      outcome: failure.outcome,
      collections: failed.collections,
      collection: failed.collections.find((item) => item.batchId === target.batchId) ?? null,
      message: failure.message,
      error,
    };
  }
}
