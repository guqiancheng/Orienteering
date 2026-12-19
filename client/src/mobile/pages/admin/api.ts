import { apiClient, isApiClientError, type OrienteeringApiClient } from '../../../shared/api';
import type { components } from '../../../shared/api/schema';
import { createFixedDestinationClient, resolveRequestBase, surveyServerKey } from '../../../shared/api/survey';
import type { parseEventRef } from './paths';
import type { AdminSession } from './session';
import { getMockAdminApi } from './mock';

type EventAdminSessionResponse = components['schemas']['EventAdminSessionResponse'];
type EventByCodeResponse = components['schemas']['EventByCodeResponse'];
type EventMonitorResponse = components['schemas']['EventMonitorResponse'];
type ClockReviewsListResponse = components['schemas']['ClockReviewsListResponse'];
type ClockReviewDecisionRequest = components['schemas']['ClockReviewDecisionRequest'];
type ClockReviewDecisionResponse = components['schemas']['ClockReviewDecisionResponse'];
type AppealsListResponse = components['schemas']['AppealsListResponse'];
type ResolveAppealRequest = components['schemas']['ResolveAppealRequest'];
type ResolveAppealResponse = components['schemas']['ResolveAppealResponse'];
type RunReviewResponse = components['schemas']['RunReviewResponse'];
type TrackReferenceResponse = components['schemas']['TrackReferenceResponse'];
type RunOcrRerunResponse = components['schemas']['RunOcrRerunResponse'];
type IssueTakeoverCodeResponse = components['schemas']['IssueTakeoverCodeResponse'];
type EndEventPreviewResponse = components['schemas']['EndEventPreviewResponse'];
type EndEventRequest = components['schemas']['EndEventRequest'];
type EndEventResponse = components['schemas']['EndEventResponse'];
type LeaderboardResponse = components['schemas']['LeaderboardResponse'];

/**
 * M4-1 后端未合入时的演示开关。默认关闭，构建产物不得依赖演示数据。
 * 即使开启，也仅用于界面与契约接线验证，不代表端到端联调完成。
 */
export function isMockAdminApiEnabled(): boolean {
  return import.meta.env.VITE_ADMIN_API_MOCK === 'true';
}

function lookupEventByCode(joinCode: string, client: OrienteeringApiClient): Promise<EventByCodeResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().lookupEvent(joinCode));
  }
  return client.request('get', '/api/v1/events/by-code/{join_code}', {
    pathParams: { join_code: joinCode },
  });
}

function createEventAdminSession(
  eventId: number,
  pin: string,
  client: OrienteeringApiClient,
): Promise<EventAdminSessionResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().createSession(eventId, pin));
  }
  return client.request('post', '/api/v1/events/{id}/admin-session', {
    pathParams: { id: eventId },
    body: { pin },
    token: null,
  });
}

export function fetchEventMonitor(
  eventId: number,
  token: string,
  client = apiClient,
): Promise<EventMonitorResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().getMonitor(eventId));
  }
  return client.request('get', '/api/v1/events/{id}/monitor', {
    pathParams: { id: eventId },
    token,
  });
}

export async function loginEventAdmin(
  ref: NonNullable<ReturnType<typeof parseEventRef>>,
  pin: string,
): Promise<AdminSession> {
  const baseUrl = resolveRequestBase(apiClient.getBaseUrl());
  if (!baseUrl) throw new Error('请先在设置中填写有效的服务器地址。');
  const client = createFixedDestinationClient(baseUrl);
  const checkConfiguration = () => {
    if (resolveRequestBase(apiClient.getBaseUrl()) !== baseUrl) {
      throw new Error('登录期间服务器地址已变更，请重新登录。');
    }
  };

  let eventId = ref.eventId;
  let eventName: string | null = null;
  let status: AdminSession['eventStatus'] = null;
  if (ref.kind === 'code') {
    try {
      const event = await lookupEventByCode(ref.value, client);
      eventId = event.event_id;
      eventName = event.name;
      status = event.status;
    } catch (error) {
      // A six-digit number may be an event ID. Only fall back after a 404.
      const fallbackId = Number(ref.value);
      if (!isApiClientError(error) || error.status !== 404 || !/^\d{6}$/.test(ref.value) || fallbackId <= 0) {
        throw error;
      }
      eventId = fallbackId;
    }
  }
  if (eventId === undefined) throw new Error('赛事 ID 无效。');

  checkConfiguration();
  const response = await createEventAdminSession(eventId, pin, client);
  checkConfiguration();
  if (!status) {
    try {
      const monitor = await fetchEventMonitor(response.event_id, response.admin_token, client);
      status = monitor.status;
    } catch {
      // Status lookup is best-effort: keep the session and fall back to the monitor.
    }
  }
  checkConfiguration();
  return {
    eventId: response.event_id,
    eventName,
    adminToken: response.admin_token,
    expiresAt: response.expires_at ?? null,
    savedAt: Date.now(),
    eventStatus: status,
    serverKey: surveyServerKey(baseUrl),
    issuerBaseUrl: isMockAdminApiEnabled() ? null : baseUrl,
  };
}

export function fetchClockReviews(
  eventId: number,
  token: string,
): Promise<ClockReviewsListResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().listClockReviews(eventId));
  }
  return apiClient.request('get', '/api/v1/events/{id}/clock-reviews', {
    pathParams: { id: eventId },
    token,
  });
}

export function submitClockReview(
  runId: number,
  token: string,
  body: ClockReviewDecisionRequest,
): Promise<ClockReviewDecisionResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().submitClockReview(runId, body));
  }
  return apiClient.request('post', '/api/v1/runs/{id}/clock-review', {
    pathParams: { id: runId },
    body,
    token,
  });
}

export function fetchEventAppeals(
  eventId: number,
  token: string,
): Promise<AppealsListResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().listAppeals(eventId));
  }
  return apiClient.request('get', '/api/v1/events/{id}/appeals', {
    pathParams: { id: eventId },
    token,
  });
}

export function fetchRunReview(
  eventId: number,
  runId: number,
  token: string,
): Promise<RunReviewResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().getRunReview(runId, eventId));
  }
  return apiClient.request('get', '/api/v1/runs/{id}/review', {
    pathParams: { id: runId },
    token,
  });
}

/** 仲裁页只读轨迹辅助参考；仅展示，不参与 GPS/OCR 判分或人工裁决。 */
export function fetchRunTrackReference(
  runId: number,
  token: string,
): Promise<TrackReferenceResponse> {
  return apiClient.request('get', '/api/v1/admin/runs/{id}/track-reference', {
    pathParams: { id: runId },
    token,
  });
}

export function resolveRunAppeal(
  eventId: number,
  runId: number,
  token: string,
  body: ResolveAppealRequest,
): Promise<ResolveAppealResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().resolveAppeal(runId, eventId, body));
  }
  return apiClient.request('post', '/api/v1/runs/{id}/appeal/resolve', {
    pathParams: { id: runId },
    body,
    token,
  });
}

export function rerunAttemptOcr(
  eventId: number,
  runId: number,
  attemptId: number,
  token: string,
): Promise<RunOcrRerunResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().rerunOcr(eventId, runId, attemptId));
  }
  return apiClient.request('post', '/api/v1/runs/{id}/attempts/{attempt_id}/run-ocr', {
    pathParams: { id: runId, attempt_id: attemptId },
    token,
  });
}

export function issueTakeoverCode(
  eventId: number,
  runId: number,
  token: string,
  requestId: string,
): Promise<IssueTakeoverCodeResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().issueTakeoverCode(eventId, runId, requestId));
  }
  return apiClient.request('post', '/api/v1/events/{id}/runs/{run_id}/takeover-code', {
    pathParams: { id: eventId, run_id: runId },
    body: { request_id: requestId },
    token,
  });
}

export function fetchEndEventPreview(
  eventId: number,
  token: string,
): Promise<EndEventPreviewResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().getEndPreview(eventId));
  }
  return apiClient.request('get', '/api/v1/events/{id}/end-preview', {
    pathParams: { id: eventId },
    token,
  });
}

export function endEvent(
  eventId: number,
  token: string,
  body: EndEventRequest,
): Promise<EndEventResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().endEvent(eventId, body));
  }
  return apiClient.request('post', '/api/v1/events/{id}/end', {
    pathParams: { id: eventId },
    body,
    token,
  });
}

export function fetchLeaderboard(
  eventId: number,
  token: string,
): Promise<LeaderboardResponse> {
  if (isMockAdminApiEnabled()) {
    return Promise.resolve(getMockAdminApi().getLeaderboard(eventId));
  }
  return apiClient.request('get', '/api/v1/events/{id}/leaderboard', {
    pathParams: { id: eventId },
    token,
  });
}

/** 管理员端统一错误文案；保留服务端 code 便于现场核对。 */
export function describeAdminError(error: unknown): string {
  if (!isApiClientError(error)) {
    return error instanceof Error && error.message
      ? error.message
      : '网络异常，请检查连接后重试。';
  }
  if (error.status === 501) {
    return '该接口尚未实现（后端 M4-1 未合入），当前仅完成界面与冻结契约接线。';
  }
  if (error.status === 401) {
    if (error.code === 'INVALID_PIN') return '管理员 PIN 不正确。连续输错 5 次将锁定 5 分钟。';
    return '管理员会话无效或已过期，请重新用 PIN 登录。';
  }
  if (error.status === 403) return '当前管理员会话无权操作该赛事，请重新登录。';
  if (error.status === 404) return '未找到对应赛事或参赛记录，请刷新后重试。';
  if (error.status === 410 || error.code === 'EVENT_ENDED') {
    return '赛事已结束，选手端写操作已停止。';
  }
  if (error.status === 409 && error.code === 'VERIFICATION_IN_PROGRESS') {
    return '存在核验中或待完成的补跑 OCR，关赛被拒绝，请等待后台完成后刷新。';
  }
  if (error.status === 409) {
    return `${error.message || '当前状态或版本已变化'}（${error.code}）请刷新后重试。`;
  }
  if (error.status === 422) return '提交内容不符合接口要求，请检查后重试。';
  if (error.status === 429) return '尝试过于频繁，请稍后再试。';
  return `${error.message || '请求失败'}${error.code ? `（${error.code}）` : ''}`;
}
