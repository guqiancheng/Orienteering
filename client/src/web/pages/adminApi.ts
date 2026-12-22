import { ApiClientError, apiClient, isApiClientError } from '../../shared/api';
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
export type AdminEventListResponse = components['schemas']['AdminEventListResponse'];
export type EventStatusCounts = components['schemas']['EventStatusCounts'];
export type EventFormatTag = components['schemas']['EventFormatTag'];
export type ArtifactName = components['schemas']['ArtifactName'];
export type CreateEventBody = components['schemas']['CreateEventRequest'];
export type DistanceStyle = components['schemas']['DistanceStyle'];
export type EventStatus = components['schemas']['EventStatus'];
export type ImageMapMeta = components['schemas']['ImageMapMeta'];
export type ImageMarkerInput = components['schemas']['ImageMarkerInput'];
export type ImageCoursePointInput = components['schemas']['ImageCoursePointInput'];
export type ImageCourseResponse = components['schemas']['ImageCourseResponse'];
export type MapLibraryAsset = components['schemas']['MapLibraryAssetResponse'];
export type MapMode = components['schemas']['MapMode'];
export type RenderMode = components['schemas']['RenderMode'];
export type SurveyCollectionDetail = components['schemas']['SurveyCollectionDetailResponse'];
export type SurveyCollectionSummary = components['schemas']['SurveyCollectionSummary'];
export type SurveyPoint = components['schemas']['SurveyPointResponse'];
export type UpdateCourseBody = components['schemas']['UpdateCourseRequest'];
export type UpdateEventBody = components['schemas']['UpdateEventRequest'];
export type EventHistory = components['schemas']['EventHistoryResponse'];
export type HistoryRunItem = components['schemas']['HistoryRunItem'];
export type PurgeMediaResult = components['schemas']['PurgeMediaResponse'];
export type TrainingSettingResult = components['schemas']['TrainingSettingResponse'];
export type AdminAthlete = components['schemas']['AthleteAdminResponse'];
export type CreateAthleteBody = components['schemas']['CreateAthleteRequest'];
export type UpdateAthleteBody = components['schemas']['UpdateAthleteRequest'];
export type AthleteImportResult = components['schemas']['AthleteImportResponse'];
export type AthleteImportRow = components['schemas']['AthleteImportRow'];
export type AthleteImportRowStatus = components['schemas']['AthleteImportRowStatus'];
export type AthleteHistory = components['schemas']['AthleteHistoryResponse'];
export type AthleteRunSummary = components['schemas']['AthleteRunSummary'];
export type AthleteRecordDetail = components['schemas']['AdminAthleteRecordDetailResponse'];
export type AthleteRecordEvent = components['schemas']['AdminAthleteRecordEvent'];
export type AthleteRecordCheckpoint = components['schemas']['AdminAthleteRecordCheckpoint'];
export type AthleteRecordControl = components['schemas']['AdminAthleteRecordControl'];
export type AthleteRecordComparison = components['schemas']['AdminAthleteRecordComparison'];
export type AthleteRecordReview = components['schemas']['AdminAthleteRecordReview'];
export type DeleteAthleteTracksResult = components['schemas']['DeleteAthleteTracksResponse'];
export type AnalysisScope = components['schemas']['AnalysisScope'];
export type EventAnalysis = components['schemas']['EventAnalysisResponse'];
export type HeatmapGridData = components['schemas']['HeatmapGrid'];
export type ImageRegistration = components['schemas']['ImageRegistrationResult'];
export type LegDetourStat = components['schemas']['LegDetourStat'];
export type StopHotspot = components['schemas']['StopHotspot'];
export type TrackPreview = components['schemas']['TrackPreview'];
export type TrackOwnerType = components['schemas']['TrackOwnerType'];
export type TrackSegmentDetail = components['schemas']['TrackSegmentDetail'];
export type TrackSegments = components['schemas']['TrackSegmentsResponse'];
export type TrackPoint = components['schemas']['TrackPoint'];

const TOKEN_KEY = 'orienteering.admin.token.v1';
const TOKEN_EXPIRES_KEY = 'orienteering.admin.token_expires_at.v1';

function storage(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage;
}

function readAdminToken(): string | null {
  return storage()?.getItem(TOKEN_KEY) ?? null;
}

export function hasValidAdminToken(): boolean {
  if (!readAdminToken()) return false;
  const expiresAt = Number(storage()?.getItem(TOKEN_EXPIRES_KEY) ?? '');
  return !Number.isFinite(expiresAt) || expiresAt <= 0 || expiresAt > Date.now();
}

function saveAdminToken(token: string, expiresAt?: number | null): void {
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

const IMAGE_DRAFT_KEY = 'orienteering.web.image_draft.v1';
const IMAGE_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface ImageDraftIntent {
  render_mode: RenderMode;
  created_at: number;
}

/**
 * The create contract carries no map mode, so an IMAGE choice made before the
 * base picture is uploaded lives here until the upload switches the event.
 */
function readImageDraftMap(): Record<string, ImageDraftIntent> {
  const raw = storage()?.getItem(IMAGE_DRAFT_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, ImageDraftIntent> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^\d+$/.test(key)) continue;
      if (!value || typeof value !== 'object') continue;
      const item = value as Partial<ImageDraftIntent>;
      if (item.render_mode !== 'BASE_MAP' && item.render_mode !== 'FINISHED_MAP') continue;
      if (typeof item.created_at !== 'number' || !Number.isFinite(item.created_at)) continue;
      result[key] = { render_mode: item.render_mode, created_at: item.created_at };
    }
    return result;
  } catch {
    return {};
  }
}

export function readImageDraftIntent(eventId: number): ImageDraftIntent | null {
  if (!Number.isInteger(eventId) || eventId <= 0) return null;
  const intent = readImageDraftMap()[String(eventId)];
  if (!intent) return null;
  if (Date.now() - intent.created_at > IMAGE_DRAFT_TTL_MS) {
    clearImageDraftIntent(eventId);
    return null;
  }
  return intent;
}

export function saveImageDraftIntent(eventId: number, renderMode: RenderMode): void {
  const store = storage();
  if (!store || !Number.isInteger(eventId) || eventId <= 0) return;
  const map = readImageDraftMap();
  const now = Date.now();
  for (const key of Object.keys(map)) {
    if (now - map[key].created_at > IMAGE_DRAFT_TTL_MS) delete map[key];
  }
  map[String(eventId)] = { render_mode: renderMode, created_at: now };
  store.setItem(IMAGE_DRAFT_KEY, JSON.stringify(map));
}

export function clearImageDraftIntent(eventId: number): void {
  const store = storage();
  if (!store) return;
  const map = readImageDraftMap();
  if (!(String(eventId) in map)) return;
  delete map[String(eventId)];
  store.setItem(IMAGE_DRAFT_KEY, JSON.stringify(map));
}

apiClient.setTokenProvider(readAdminToken);

export function isUnauthorized(error: unknown): boolean {
  return isApiClientError(error) && error.status === 401;
}

export const EVENT_NOT_DRAFT_MESSAGE =
  '当前赛事已发布或已结束，只有草稿赛事可修改赛场底图。如需修改，请先在赛事详情撤回发布（仅限尚无选手报名时），或新建草稿赛事。';

/** True when the backend rejected a draft-only write for a published or ended event. */
export function isEventNotDraftError(error: unknown): boolean {
  return isApiClientError(error) && error.code === 'EVENT_NOT_DRAFT';
}

/** Normalizes the studio query value; anything other than FINISHED_MAP uses BASE_MAP. */
export function normalizeRenderMode(value: string | null | undefined): RenderMode {
  return value === 'FINISHED_MAP' ? 'FINISHED_MAP' : 'BASE_MAP';
}

/** Only draft events may use the Web map studio or modify draft-only image assets. */
export function isDraftEventStatus(status: EventStatus | null | undefined): boolean {
  return status === 'DRAFT';
}

/**
 * Text for the unified `ErrorResponse` envelope.  EVENT_NOT_DRAFT gets a
 * direct Chinese explanation without the generic conflict "retry" hint; other
 * 409/503 failures keep the generic hints, and everything else shows the
 * server `code` and `message` as-is.
 */
export function describeApiError(error: unknown): string {
  if (!isApiClientError(error)) {
    return error instanceof Error && error.message ? error.message : '请求失败，请稍后重试。';
  }
  if (isEventNotDraftError(error)) return EVENT_NOT_DRAFT_MESSAGE;
  if (error.code === 'IMAGE_COORDINATES_UNBOUND') {
    const missing = missingDetailLabels(error.details);
    const suffix = missing ? `：${missing}` : '';
    return `还有路线点位未绑定真实 GPS 坐标${suffix}，请先在图片底图编辑器完成坐标绑定后再出图或发布。`;
  }
  if (error.code === 'IMAGE_MARKERS_INCOMPLETE') {
    const missing = missingDetailLabels(error.details);
    const suffix = missing ? `：${missing}` : '';
    return `还有路线点位未标圆心${suffix}，请先在图片底图编辑器补齐圆心后再出图或发布。`;
  }
  if (error.code === 'IMAGE_NOT_UPLOADED') {
    return '该赛事尚未导入底图，请先在赛事详情导入 A 纯净底图或 B 成品图。';
  }
  if (error.code === 'SURVEY_POINT_ALREADY_BOUND') {
    return '该手机采集点已绑定到其他路线点位，请先解绑或选择其他采集点。';
  }
  if (error.code === 'SURVEY_POINT_NOT_FOUND') {
    return '所选手机采集点不属于当前赛事或已被移除，请刷新采集点池后重试。';
  }
  if (error.code === 'ATHLETE_EXISTS') {
    const memberCode = typeof error.details?.member_code === 'string' ? error.details.member_code : '';
    return `队员编号${memberCode ? `「${memberCode}」` : ''}已存在，请更换编号或直接编辑已有队员。`;
  }
  if (error.code === 'INVALID_CSV') {
    const missing = detailList(error.details, 'missing_columns');
    const suffix = missing ? `（缺少列：${missing}）` : '';
    const message = error.message?.trim() || 'CSV 文件格式不正确';
    return `${message}${suffix}。请使用包含 member_code,name,group_name,pin 表头的 UTF-8 或 GB18030 CSV 文件。`;
  }
  if (error.code === 'ATHLETE_NOT_FOUND') {
    return '队员不存在或已被移除，请刷新队员列表后重试。';
  }
  const message = error.message?.trim() || '请求失败';
  const code = error.code ? `（${error.code}）` : '';
  if (error.status === 409) return `${message}${code} 当前状态或版本已变化，请刷新后重试。`;
  if (error.status === 503) return `${message}${code} 服务暂时不可用，请稍后重试。`;
  return `${message}${code}`;
}

function detailList(details: Record<string, unknown>, key: string): string {
  const value = details?.[key];
  if (!Array.isArray(value)) return '';
  return value.filter((item): item is string => typeof item === 'string').join('、');
}

function missingDetailLabels(details: Record<string, unknown>): string {
  return detailList(details, 'missing');
}

export async function loginAdmin(password: string): Promise<void> {
  const response = await apiClient.request('post', '/api/v1/admin/login', {
    body: { password },
    token: null,
  });
  saveAdminToken(response.token, response.expires_at);
}

export interface AdminEventListQuery {
  status?: EventStatus | null;
  /** true 时仅返回软删除草稿（后端忽略 status）。 */
  deletedOnly?: boolean;
}

/** 列表 + 状态计数（active_total / published / draft / ended / deleted）。 */
export async function listAdminEventsResponse(
  filter: AdminEventListQuery = {},
): Promise<AdminEventListResponse> {
  const query: { status?: EventStatus | null; deleted_only?: boolean } = {};
  if (filter.deletedOnly) query.deleted_only = true;
  else if (filter.status) query.status = filter.status;
  return apiClient.request('get', '/api/v1/admin/events', { query });
}

export async function listAdminEvents(status?: EventStatus | null): Promise<AdminEventSummary[]> {
  const response = await listAdminEventsResponse({ status: status ?? null });
  return response.items;
}

/** 恢复软删除草稿（仅 deleted_at 非空且为 DRAFT 的赛事可恢复）。 */
export function restoreAdminEvent(eventId: number): Promise<AdminEventDetail> {
  return apiClient.request('post', '/api/v1/admin/events/{id}/restore', {
    pathParams: { id: eventId },
  });
}

/** 事务克隆赛事为新的草稿副本。 */
export function cloneAdminEvent(eventId: number): Promise<AdminEventDetail> {
  return apiClient.request('post', '/api/v1/admin/events/{id}/clone', {
    pathParams: { id: eventId },
  });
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

export async function getAdminEvent(eventId: number, signal?: AbortSignal): Promise<AdminEventDetail> {
  const detail = await apiClient.request('get', '/api/v1/admin/events/{id}', {
    pathParams: { id: eventId },
    signal,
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

/** Uploads or replaces the IMAGE-mode picture; identical bytes stay idempotent. */
export function uploadEventBaseImage(
  eventId: number,
  file: File,
  renderMode?: RenderMode | null,
): Promise<ImageMapMeta> {
  const form = new FormData();
  form.append('file', file, file.name || 'picture.jpg');
  if (renderMode) form.append('render_mode', renderMode);
  return apiClient.requestMultipart('post', '/api/v1/admin/events/{id}/base-image', form, {
    pathParams: { id: eventId },
  });
}

/** The base picture needs the admin bearer token, so it is fetched as a blob. */
export function fetchEventBaseImage(eventId: number): Promise<Blob> {
  return apiClient.fetchBinary('/api/v1/events/{id}/base-image', { pathParams: { id: eventId } });
}

/** Imports an online map library picture as the draft event's base image. */
export function importEventBaseImageFromLibrary(
  eventId: number,
  assetId: number,
): Promise<ImageMapMeta> {
  return apiClient.request('post', '/api/v1/admin/events/{id}/base-image/import', {
    pathParams: { id: eventId },
    body: { asset_id: assetId },
  });
}

export async function listMapLibraryAssets(
  renderMode?: RenderMode | null,
): Promise<MapLibraryAsset[]> {
  const response = await apiClient.request('get', '/api/v1/admin/map-library', {
    query: renderMode ? { render_mode: renderMode } : undefined,
  });
  return response.items ?? [];
}

export function saveMapLibraryAsset(
  file: File,
  name: string,
  renderMode: RenderMode,
): Promise<MapLibraryAsset> {
  const form = new FormData();
  form.append('file', file, file.name || 'map-library.png');
  form.append('name', name);
  form.append('render_mode', renderMode);
  return apiClient.requestMultipart('post', '/api/v1/admin/map-library', form);
}

/** Library pictures are admin-protected, so previews are fetched as blobs. */
export function fetchMapLibraryAssetImage(assetId: number): Promise<Blob> {
  return apiClient.fetchBinary('/api/v1/admin/map-library/{asset_id}/image', {
    pathParams: { asset_id: assetId },
  });
}

/** Replaces the IMAGE draft route with canvas centres and optional GPS bindings. */
export function saveEventImageCoursePoints(
  eventId: number,
  points: ImageCoursePointInput[],
): Promise<ImageCourseResponse> {
  return apiClient.request('put', '/api/v1/admin/events/{id}/course/image-points', {
    pathParams: { id: eventId },
    body: { points },
  });
}

/** Binds, rebinds or unbinds one IMAGE route point to a mobile survey point. */
export function updateEventCheckpointBinding(
  eventId: number,
  checkpointId: number,
  surveyPointId: number | null,
): Promise<ImageCourseResponse> {
  return apiClient.request('put', '/api/v1/admin/events/{id}/checkpoints/{checkpoint_id}/binding', {
    pathParams: { id: eventId, checkpoint_id: checkpointId },
    body: { survey_point_id: surveyPointId },
  });
}

export function getSurveyCollection(
  eventId: number,
  collectionId: number,
): Promise<SurveyCollectionDetail> {
  return apiClient.request('get', '/api/v1/events/{id}/survey-collections/{collection_id}', {
    pathParams: { id: eventId, collection_id: collectionId },
  });
}

export async function listSurveyCollections(
  eventId: number,
): Promise<SurveyCollectionSummary[]> {
  const response = await apiClient.request('get', '/api/v1/events/{id}/survey-collections', {
    pathParams: { id: eventId },
  });
  return response.items ?? [];
}

export function updateEventImageMarkers(
  eventId: number,
  markers: ImageMarkerInput[],
): Promise<components['schemas']['UpdateImageMarkersResponse']> {
  return apiClient.request('put', '/api/v1/admin/events/{id}/course/image-markers', {
    pathParams: { id: eventId },
    body: { markers },
  });
}

export function updateEventDistanceStyle(
  eventId: number,
  style: DistanceStyle,
): Promise<DistanceStyle> {
  return apiClient.request('put', '/api/v1/admin/events/{id}/distance-style', {
    pathParams: { id: eventId },
    body: style,
  });
}

/** Confirms an uploaded survey collection as the draft course (WGS84 → GCJ-02). */
export function loadSurveyCollection(
  eventId: number,
  collectionId: number,
): Promise<components['schemas']['UpdateCourseResponse']> {
  return apiClient.request('post', '/api/v1/admin/events/{id}/course/load-survey', {
    pathParams: { id: eventId },
    body: { collection_id: collectionId },
  });
}

export async function renderEventArtifacts(
  event: AdminEventDetail,
): Promise<
  | components['schemas']['RenderArtifactsResponse']
  | components['schemas']['ImageRenderArtifactsResponse']
> {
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

/** v2.3 历史增强、CSV 导出、战报长图、原片清理与赛后复用开关调用。 */

async function parseBinaryErrorResponse(response: Response): Promise<ApiClientError> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText || `Request failed with status ${response.status}`;
  let details: Record<string, unknown> = {};
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      const body = (await response.json()) as Partial<components['schemas']['ErrorResponse']>;
      if (typeof body.code === 'string' && body.code) code = body.code;
      if (typeof body.message === 'string' && body.message) message = body.message;
      if (body.details && typeof body.details === 'object' && !Array.isArray(body.details)) {
        details = body.details as Record<string, unknown>;
      }
    } catch {
      // 错误体不是合法 JSON 时保留 HTTP 状态回退信息。
    }
  }
  return new ApiClientError(response.status, code, message, details);
}

export function getEventHistory(eventId: number, signal?: AbortSignal): Promise<EventHistory> {
  return apiClient.request('get', '/api/v1/admin/events/{id}/history', {
    pathParams: { id: eventId },
    signal,
  });
}

export async function exportEventHistoryCsv(
  eventId: number,
): Promise<{ blob: Blob; filename: string }> {
  const blob = await apiClient.fetchBinary('/api/v1/admin/events/{id}/history/export.csv', {
    pathParams: { id: eventId },
  });
  return { blob, filename: `event-${eventId}-history.csv` };
}

export async function fetchEventRoutePreviewMap(
  eventId: number,
  courseRevision: number,
): Promise<Blob | null> {
  const token = readAdminToken();
  if (!token) return null;
  const baseUrl = apiClient.buildUrl('/api/v1/admin/events/{id}', { id: eventId });
  const url = `${baseUrl}/route-preview-map?rev=${courseRevision}`;
  const response = await globalThis.fetch(url, {
    headers: {
      Accept: 'image/png',
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) return null;
  return response.blob();
}

export interface AnalysisBasemapImage {
  blob: Blob;
  centerLng: number;
  centerLat: number;
  wmZoom: number;
  width: number;
  height: number;
}

export async function fetchEventBasemapForAnalysis(
  eventId: number,
  courseRevision?: number,
): Promise<AnalysisBasemapImage | null> {
  const token = readAdminToken();
  if (!token) return null;
  const baseUrl = apiClient.buildUrl('/api/v1/admin/events/{id}', { id: eventId });
  const revQuery = courseRevision != null ? `&rev=${courseRevision}` : '';
  const url = `${baseUrl}/route-preview-map?basemap_only=1${revQuery}`;
  const response = await globalThis.fetch(url, {
    headers: {
      Accept: 'image/png',
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) return null;
  const centerLng = Number(response.headers.get('X-Map-Center-Lng'));
  const centerLat = Number(response.headers.get('X-Map-Center-Lat'));
  const wmZoom = Number(response.headers.get('X-Map-Wm-Zoom'));
  const width = Number(response.headers.get('X-Map-Width'));
  const height = Number(response.headers.get('X-Map-Height'));
  if (![centerLng, centerLat, wmZoom, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    return null;
  }
  return { blob: await response.blob(), centerLng, centerLat, wmZoom, width, height };
}

export async function renderEventPoster(
  eventId: number,
  body: components['schemas']['EventPosterRequest'] = {},
): Promise<{ blob: Blob; filename: string }> {
  const url = apiClient.buildUrl('/api/v1/admin/events/{id}/poster', { id: eventId });
  const headers: Record<string, string> = {
    Accept: 'image/png',
    'Content-Type': 'application/json',
  };
  const token = readAdminToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await globalThis.fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await parseBinaryErrorResponse(response);
  return { blob: await response.blob(), filename: `event-${eventId}-poster.png` };
}

/** 战报长图可选附带轨迹热力缩略图（EventPosterRequest.include_track_heatmap）。 */
export function renderEventPosterWithHeatmap(
  eventId: number,
  includeTrackHeatmap: boolean,
): Promise<{ blob: Blob; filename: string }> {
  const body: components['schemas']['EventPosterRequest'] = includeTrackHeatmap
    ? { include_track_heatmap: true }
    : {};
  return renderEventPoster(eventId, body);
}

/** P6 教练分析聚合：按正式赛/训练/对比范围返回热力网格、配准、绕行与停顿热点。 */
export function getEventAnalysis(
  eventId: number,
  scope: AnalysisScope = 'RACE',
  signal?: AbortSignal,
): Promise<EventAnalysis> {
  return apiClient.request('get', '/api/v1/admin/events/{id}/analysis', {
    pathParams: { id: eventId },
    query: { scope },
    signal,
  });
}

/** P6 懒加载某一正式赛或训练归属的完整有序分段轨迹。 */
export function getTrackSegments(
  ownerType: TrackOwnerType,
  ownerId: number,
  signal?: AbortSignal,
): Promise<TrackSegments> {
  return apiClient.request('get', '/api/v1/admin/tracks/{owner_type}/{owner_id}/segments', {
    pathParams: { owner_type: ownerType, owner_id: ownerId },
    signal,
  });
}

export function purgeEventMedia(eventId: number): Promise<PurgeMediaResult> {
  return apiClient.requestUnchecked<PurgeMediaResult>(
    'post',
    '/api/v1/admin/events/{id}/purge-media',
    { pathParams: { id: eventId } },
  );
}

export function updateEventTrainingSetting(
  eventId: number,
  allowPostEventTraining: boolean,
): Promise<TrainingSettingResult> {
  const body: components['schemas']['UpdateTrainingSettingRequest'] = {
    allow_post_event_training: allowPostEventTraining,
  };
  return apiClient.requestUnchecked<TrainingSettingResult>(
    'patch',
    '/api/v1/admin/events/{id}/training-setting',
    { pathParams: { id: eventId }, body },
  );
}

/** v2.1 P2 队员管理、CSV 逐行导入、个人历史与个人轨迹删除调用。 */

export async function listAdminAthletes(signal?: AbortSignal): Promise<AdminAthlete[]> {
  const response = await apiClient.request('get', '/api/v1/admin/athletes', { signal });
  return response.items ?? [];
}

export function createAdminAthlete(body: CreateAthleteBody): Promise<AdminAthlete> {
  return apiClient.request('post', '/api/v1/admin/athletes', { body });
}

export function updateAdminAthlete(
  athleteId: number,
  body: UpdateAthleteBody,
): Promise<AdminAthlete> {
  return apiClient.request('patch', '/api/v1/admin/athletes/{id}', {
    pathParams: { id: athleteId },
    body,
  });
}

export async function importAdminAthletes(file: File): Promise<AthleteImportResult> {
  const form = new FormData();
  form.append('file', file, file.name || 'athletes.csv');
  return apiClient.requestMultipart('post', '/api/v1/admin/athletes/import', form);
}

export function deleteAdminAthleteTracks(
  athleteId: number,
  adminPassword: string,
): Promise<DeleteAthleteTracksResult> {
  return apiClient.request('delete', '/api/v1/admin/athletes/{id}/tracks', {
    pathParams: { id: athleteId },
    headers: { 'X-Admin-Password': adminPassword },
  });
}

export function getAdminAthleteHistory(
  athleteId: number,
  signal?: AbortSignal,
): Promise<AthleteHistory> {
  return apiClient.request('get', '/api/v1/admin/athletes/{id}/history', {
    pathParams: { id: athleteId },
    signal,
  });
}

export function getAdminAthleteRecordDetail(
  athleteId: number,
  kind: TrackOwnerType,
  recordId: number,
  signal?: AbortSignal,
): Promise<AthleteRecordDetail> {
  return apiClient.request(
    'get',
    '/api/v1/admin/athletes/{athlete_id}/records/{kind}/{record_id}',
    {
      pathParams: { athlete_id: athleteId, kind, record_id: recordId },
      signal,
    },
  );
}

export function fetchAdminAthleteRecordPoster(
  athleteId: number,
  recordId: number,
  signal?: AbortSignal,
): Promise<Blob> {
  return apiClient.fetchBinary(
    '/api/v1/admin/athletes/{athlete_id}/records/RACE/{record_id}/poster.png',
    {
      pathParams: { athlete_id: athleteId, record_id: recordId },
      signal,
    },
  );
}
