import { apiClient, isApiClientError } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import {
  applyArtifactMockOverlay,
  mockDownloadArtifact,
  mockPublishEvent,
  mockRenderArtifacts,
  mockUnpublishEvent,
} from './artifactMock';

export type AdminEventDetail = components['schemas']['EventDetailResponse'];
export type AdminEventSummary = components['schemas']['AdminEventSummary'];
export type ArtifactName = components['schemas']['ArtifactName'];
export type CreateEventBody = components['schemas']['CreateEventRequest'];
export type EventStatus = components['schemas']['EventStatus'];
export type UpdateCourseBody = components['schemas']['UpdateCourseRequest'];
export type UpdateEventBody = components['schemas']['UpdateEventRequest'];

const TOKEN_KEY = 'orienteering.admin.token.v1';
const TOKEN_EXPIRES_KEY = 'orienteering.admin.token_expires_at.v1';

function storage(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage;
}

export function readAdminToken(): string | null {
  return storage()?.getItem(TOKEN_KEY) ?? null;
}

export function hasValidAdminToken(): boolean {
  if (!readAdminToken()) return false;
  const expiresAt = Number(storage()?.getItem(TOKEN_EXPIRES_KEY) ?? '');
  return !Number.isFinite(expiresAt) || expiresAt <= 0 || expiresAt > Date.now();
}

export function saveAdminToken(token: string, expiresAt?: number | null): void {
  const store = storage();
  if (!store) return;
  store.setItem(TOKEN_KEY, token);
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt)) {
    store.setItem(TOKEN_EXPIRES_KEY, String(expiresAt));
  } else {
    store.removeItem(TOKEN_EXPIRES_KEY);
  }
}

export function clearAdminToken(): void {
  const store = storage();
  if (!store) return;
  store.removeItem(TOKEN_KEY);
  store.removeItem(TOKEN_EXPIRES_KEY);
}

apiClient.setTokenProvider(readAdminToken);

export function isUnauthorized(error: unknown): boolean {
  return isApiClientError(error) && error.status === 401;
}

/**
 * Text for the unified `ErrorResponse` envelope.  Only the generic
 * conflict/unavailable hints are added; every other failure shows the server
 * `code` and `message` as-is.
 */
export function describeApiError(error: unknown): string {
  if (!isApiClientError(error)) {
    return error instanceof Error && error.message ? error.message : '请求失败，请稍后重试。';
  }
  const message = error.message?.trim() || '请求失败';
  const code = error.code ? `（${error.code}）` : '';
  if (error.status === 409) return `${message}${code} 当前状态或版本已变化，请刷新后重试。`;
  if (error.status === 503) return `${message}${code} 服务暂时不可用，请稍后重试。`;
  return `${message}${code}`;
}

export async function loginAdmin(password: string): Promise<void> {
  const response = await apiClient.request('post', '/api/v1/admin/login', {
    body: { password },
    token: null,
  });
  saveAdminToken(response.token, response.expires_at);
}

export async function listAdminEvents(status?: EventStatus | null): Promise<AdminEventSummary[]> {
  const response = await apiClient.request('get', '/api/v1/admin/events', {
    query: status ? { status } : undefined,
  });
  return response.items;
}

export function createAdminEvent(body: CreateEventBody): Promise<AdminEventDetail> {
  return apiClient.request('post', '/api/v1/admin/events', { body });
}

/**
 * The artifact stand-in is opt-in only, and never exists in a production build.
 * Normal development, preview and tests use the real persisted backend state.
 */
export function isArtifactMockEnabled(): boolean {
  return import.meta.env.DEV === true && import.meta.env.VITE_ENABLE_ARTIFACT_MOCK === '1';
}

export async function getAdminEvent(eventId: number): Promise<AdminEventDetail> {
  const detail = await apiClient.request('get', '/api/v1/admin/events/{id}', {
    pathParams: { id: eventId },
  });
  return isArtifactMockEnabled() ? applyArtifactMockOverlay(detail) : detail;
}

export function updateAdminEvent(eventId: number, body: UpdateEventBody): Promise<AdminEventDetail> {
  return apiClient.request('patch', '/api/v1/admin/events/{id}', {
    pathParams: { id: eventId },
    body,
  });
}

export function deleteAdminEvent(eventId: number): Promise<components['schemas']['DeleteEventResponse']> {
  return apiClient.request('delete', '/api/v1/admin/events/{id}', { pathParams: { id: eventId } });
}

export function updateEventCourse(
  eventId: number,
  body: UpdateCourseBody,
): Promise<components['schemas']['UpdateCourseResponse']> {
  return apiClient.request('put', '/api/v1/admin/events/{id}/course', {
    pathParams: { id: eventId },
    body,
  });
}

export async function renderEventArtifacts(
  event: AdminEventDetail,
): Promise<components['schemas']['RenderArtifactsResponse']> {
  if (isArtifactMockEnabled()) return mockRenderArtifacts(event);
  return apiClient.request('post', '/api/v1/admin/events/{id}/render', {
    pathParams: { id: event.id },
  });
}

export async function publishEvent(
  event: AdminEventDetail,
): Promise<components['schemas']['PublishEventResponse']> {
  if (isArtifactMockEnabled()) return mockPublishEvent(event);
  return apiClient.request('post', '/api/v1/admin/events/{id}/publish', {
    pathParams: { id: event.id },
  });
}

export async function unpublishEvent(
  event: AdminEventDetail,
): Promise<components['schemas']['UnpublishEventResponse']> {
  if (isArtifactMockEnabled()) return mockUnpublishEvent(event);
  return apiClient.request('post', '/api/v1/admin/events/{id}/unpublish', {
    pathParams: { id: event.id },
  });
}

export async function downloadEventArtifact(
  eventId: number,
  name: ArtifactName,
  downloadUrl?: string,
): Promise<{ blob: Blob; filename: string }> {
  if (isArtifactMockEnabled()) return mockDownloadArtifact(eventId, name);
  const path =
    downloadUrl?.trim() || '/api/v1/admin/events/{id}/artifacts/{name}';
  const blob = await apiClient.fetchBinary(path, {
    pathParams: { id: eventId, name },
  });
  return { blob, filename: name };
}
