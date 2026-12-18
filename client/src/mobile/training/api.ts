import {
  apiClient,
  isApiClientError,
  type OrienteeringApiClient,
} from '../../shared/api/client';
import type {
  TrackUploadRequest,
  TrackUploadResponse,
  TrainingCourseListResponse,
  TrainingFinishRequest,
  TrainingFinishResponse,
  TrainingPrepareRequest,
  TrainingPrepareResponse,
  TrainingRunResponse,
} from './types';

export function listTrainingCourses(
  client: OrienteeringApiClient = apiClient,
  athleteToken?: string | null,
): Promise<TrainingCourseListResponse> {
  return client.request('get', '/api/v1/athlete/training-courses', { token: athleteToken });
}

export function prepareTrainingRun(
  body: TrainingPrepareRequest,
  client: OrienteeringApiClient = apiClient,
  athleteToken?: string | null,
): Promise<TrainingPrepareResponse> {
  return client.request('post', '/api/v1/athlete/training-runs/prepare', {
    body,
    token: athleteToken,
  });
}

export function finishTrainingRun(
  trainingRunId: number,
  uploadToken: string,
  body: TrainingFinishRequest,
  client: OrienteeringApiClient = apiClient,
): Promise<TrainingFinishResponse> {
  return client.request('post', '/api/v1/athlete/training-runs/{id}/finish', {
    pathParams: { id: trainingRunId },
    body,
    token: uploadToken,
  });
}

export function uploadTrainingTrack(
  trainingRunId: number,
  uploadToken: string,
  body: TrackUploadRequest,
  client: OrienteeringApiClient = apiClient,
): Promise<TrackUploadResponse> {
  return client.request('put', '/api/v1/athlete/training-runs/{id}/track', {
    pathParams: { id: trainingRunId },
    body,
    token: uploadToken,
  });
}

export function getTrainingRun(
  trainingRunId: number,
  athleteToken: string,
  client: OrienteeringApiClient = apiClient,
): Promise<TrainingRunResponse> {
  return client.request('get', '/api/v1/athlete/training-runs/{id}', {
    pathParams: { id: trainingRunId },
    token: athleteToken,
  });
}

export function fetchTrainingPoster(
  trainingRunId: number,
  athleteToken: string,
  client: OrienteeringApiClient = apiClient,
): Promise<Blob> {
  return client.fetchBinary('/api/v1/athlete/training-runs/{id}/poster.png', {
    pathParams: { id: trainingRunId },
    token: athleteToken,
  });
}

export function isTrainingWindowClosedError(error: unknown): boolean {
  return (
    isApiClientError(error) &&
    error.status === 410 &&
    error.code === 'TRAINING_WINDOW_CLOSED'
  );
}

export function isTrainingAuthError(error: unknown): boolean {
  return isApiClientError(error) && (error.status === 401 || error.status === 403);
}

export function isTrainingConflictError(error: unknown): boolean {
  return isApiClientError(error) && error.status === 409;
}

export function isRetryableTrainingError(error: unknown): boolean {
  if (!isApiClientError(error)) return true;
  return error.status >= 500 || error.status === 408 || error.status === 429;
}

export function describeTrainingError(error: unknown, fallback = '请求失败，请稍后重试。'): string {
  if (isApiClientError(error)) {
    switch (error.code) {
      case 'TRAINING_WINDOW_CLOSED':
        return '训练上传窗口已关闭（超过 72 小时），本机训练记录已清理。';
      case 'TRAINING_CONFLICT':
        return '训练提交内容与本机记录冲突，请停止重试并返回主页。';
      case 'TRACK_CONFLICT':
        return '轨迹分段与已上传内容冲突，无法继续上传。';
      case 'TRAINING_DISABLED':
        return '该赛事未开放赛后复用训练。';
      case 'ATHLETE_INACTIVE':
        return '队员账号已停用，无法开始新的训练。';
      case 'TRACK_TOO_LARGE':
        return '轨迹分段数据过大，服务器拒绝接收。';
      case 'VALIDATION_ERROR':
        return '提交内容未通过校验，请返回主页后重新开始。';
      default:
        if (error.status === 401 || error.status === 403) {
          return '登录或训练凭证已失效，请重新登录队员账号。';
        }
        if (error.status === 404) {
          return '训练课程或训练记录不存在。';
        }
        return error.message || fallback;
    }
  }
  return fallback;
}
