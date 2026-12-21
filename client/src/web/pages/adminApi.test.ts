import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import {
  EVENT_NOT_DRAFT_MESSAGE,
  clearImageDraftIntent,
  createAdminAthlete,
  deleteAdminAthleteTracks,
  describeApiError,
  downloadEventArtifact,
  getAdminAthleteHistory,
  getAdminEvent,
  getEventAnalysis,
  getTrackSegments,
  importAdminAthletes,
  isArtifactMockEnabled,
  isDraftEventStatus,
  isEventNotDraftError,
  isUnauthorized,
  listAdminAthletes,
  normalizeRenderMode,
  publishEvent,
  readImageDraftIntent,
  renderEventArtifacts,
  renderEventPosterWithHeatmap,
  saveImageDraftIntent,
  unpublishEvent,
  updateAdminAthlete,
} from './adminApi';

type AdminEventDetail = components['schemas']['EventDetailResponse'];

const event: AdminEventDetail = {
  id: 7,
  name: '真实接口测试赛',
  status: 'DRAFT',
  gps_radius_m: 25,
  map_mode: 'ONLINE',
  course_revision: 3,
  artifact_revision: 3,
  artifacts: {
    'map_player.png': {
      name: 'map_player.png',
      download_url: '/api/v1/admin/events/7/artifacts/map_player.png',
      status: 'READY',
      revision: 3,
    },
  },
  state_version: 0,
  max_runners: 50,
  registered_count: 0,
  registration_cancelled_count: 0,
  occupied_count: 0,
  created_at: 1_700_000_000_000,
  checkpoints: [],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function fetchMock(): ReturnType<typeof vi.fn> {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  return mock;
}

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_ARTIFACT_MOCK', '0');
  apiClient.setTokenProvider(() => 'unit-test-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  apiClient.setTokenProvider(undefined);
});

describe('describeApiError', () => {
  it('explains EVENT_NOT_DRAFT directly without the generic conflict retry hint', () => {
    const error = new ApiClientError(409, 'EVENT_NOT_DRAFT', 'Only DRAFT events can be modified');
    expect(isEventNotDraftError(error)).toBe(true);
    const text = describeApiError(error);
    expect(text).toBe(EVENT_NOT_DRAFT_MESSAGE);
    expect(text).toContain('当前赛事已发布或已结束，只有草稿赛事可修改赛场底图');
    expect(text).toContain('撤回发布');
    expect(text).not.toContain('刷新');
    expect(text).not.toContain('EVENT_NOT_DRAFT');
  });

  it('does not treat other conflicts as EVENT_NOT_DRAFT', () => {
    const error = new ApiClientError(409, 'ARTIFACTS_OUTDATED', '产物与路线版本不一致。');
    expect(isEventNotDraftError(error)).toBe(false);
    expect(isEventNotDraftError(new Error('EVENT_NOT_DRAFT'))).toBe(false);
  });

  it('shows the server code and message with a generic conflict hint for other conflicts', () => {
    const text = describeApiError(new ApiClientError(409, 'ARTIFACTS_OUTDATED', '产物与路线版本不一致。'));
    expect(text).toContain('产物与路线版本不一致。');
    expect(text).toContain('ARTIFACTS_OUTDATED');
    expect(text).toContain('刷新');
  });

  it('adds a generic hint for a temporarily unavailable service', () => {
    const text = describeApiError(new ApiClientError(503, 'BASEMAP_UNAVAILABLE', '底图服务不可用'));
    expect(text).toContain('BASEMAP_UNAVAILABLE');
    expect(text).toContain('稍后重试');
  });

  it('keeps every other status on the plain code and message', () => {
    expect(describeApiError(new ApiClientError(422, 'INVALID_CONTROL_CODE', '符号非法'))).toBe(
      '符号非法（INVALID_CONTROL_CODE）',
    );
  });

  it('falls back for non-API failures', () => {
    expect(describeApiError(new Error('网络中断'))).toBe('网络中断');
    expect(describeApiError('boom')).toBe('请求失败，请稍后重试。');
  });

  it('explains duplicate athlete codes, missing athlete and invalid CSV headers', () => {
    expect(
      describeApiError(new ApiClientError(409, 'ATHLETE_EXISTS', 'exists', { member_code: 'A001' })),
    ).toBe('队员编号「A001」已存在，请更换编号或直接编辑已有队员。');
    expect(describeApiError(new ApiClientError(404, 'ATHLETE_NOT_FOUND', 'not found'))).toContain(
      '刷新队员列表',
    );
    const invalidCsv = describeApiError(
      new ApiClientError(422, 'INVALID_CSV', 'CSV header must include member_code,name,group_name,pin', {
        missing_columns: ['pin', 'group_name'],
      }),
    );
    expect(invalidCsv).toContain('缺少列：pin、group_name');
    expect(invalidCsv).toContain('member_code,name,group_name,pin');
  });
});

describe('athlete admin endpoints', () => {
  const athlete = {
    id: 5,
    member_code: 'A001',
    name: '张三',
    group_name: 'A组',
    is_active: true,
    created_at: 100,
    updated_at: 200,
    token_version: 1,
  };

  it('lists athletes with the admin bearer token', async () => {
    const fetchImpl = fetchMock().mockResolvedValue(jsonResponse({ items: [athlete] }));

    await expect(listAdminAthletes()).resolves.toEqual([athlete]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('/api/v1/admin/athletes');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer unit-test-token');
  });

  it('creates, updates, deletes tracks and reads history with the real contract', async () => {
    const fetchImpl = fetchMock()
      .mockResolvedValueOnce(jsonResponse(athlete, 201))
      .mockResolvedValueOnce(jsonResponse({ ...athlete, token_version: 2 }))
      .mockResolvedValueOnce(
        jsonResponse({ athlete_id: 5, deleted: true, deleted_segments: 3 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          athlete_id: 5,
          member_code: 'A001',
          name: '张三',
          is_active: true,
          items: [],
        }),
      );

    await expect(
      createAdminAthlete({ member_code: 'A001', name: '张三', group_name: 'A组', pin: '1234' }),
    ).resolves.toEqual(athlete);
    await expect(updateAdminAthlete(5, { pin: '5678' })).resolves.toMatchObject({
      token_version: 2,
    });
    await expect(deleteAdminAthleteTracks(5, 'test-admin-password')).resolves.toMatchObject({ deleted_segments: 3 });
    await expect(getAdminAthleteHistory(5)).resolves.toMatchObject({
      athlete_id: 5,
      member_code: 'A001',
    });

    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/v1/admin/athletes', 'POST'],
      ['/api/v1/admin/athletes/5', 'PATCH'],
      ['/api/v1/admin/athletes/5/tracks', 'DELETE'],
      ['/api/v1/admin/athletes/5/history', 'GET'],
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      member_code: 'A001',
      name: '张三',
      group_name: 'A组',
      pin: '1234',
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({ pin: '5678' });
  });

  it('uploads the CSV as multipart form data', async () => {
    const csv = 'member_code,name,group_name,pin\nA001,张三,A组,1234\n';
    const result = {
      total_rows: 1,
      created_count: 1,
      updated_count: 0,
      skipped_count: 0,
      error_count: 0,
      rows: [
        {
          row: 1,
          member_code: 'A001',
          name: '张三',
          group_name: 'A组',
          status: 'CREATED',
          message: null,
        },
      ],
    };
    const fetchImpl = fetchMock().mockResolvedValue(jsonResponse(result));
    const file = new File([csv], 'athletes.csv', { type: 'text/csv' });

    await expect(importAdminAthletes(file)).resolves.toMatchObject({ created_count: 1 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('/api/v1/admin/athletes/import');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeInstanceOf(FormData);
    const form = init?.body as FormData;
    const uploaded = form.get('file') as File;
    expect(uploaded).toBeInstanceOf(File);
    expect(uploaded.name).toBe('athletes.csv');
    expect(await uploaded.text()).toBe(csv);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer unit-test-token');
  });
});

describe('map studio helpers', () => {
  it('normalizes the render_mode query with BASE_MAP as the fallback', () => {
    expect(normalizeRenderMode('FINISHED_MAP')).toBe('FINISHED_MAP');
    expect(normalizeRenderMode('BASE_MAP')).toBe('BASE_MAP');
    expect(normalizeRenderMode('SATELLITE')).toBe('BASE_MAP');
    expect(normalizeRenderMode(null)).toBe('BASE_MAP');
    expect(normalizeRenderMode(undefined)).toBe('BASE_MAP');
  });

  it('only allows draft events into draft-only studio flows', () => {
    expect(isDraftEventStatus('DRAFT')).toBe(true);
    expect(isDraftEventStatus('PUBLISHED')).toBe(false);
    expect(isDraftEventStatus('ENDED')).toBe(false);
    expect(isDraftEventStatus(undefined)).toBe(false);
  });
});

describe('real artifact endpoints', () => {
  it('keeps the explicit mock disabled by default and enabled only by its switch', () => {
    vi.stubEnv('VITE_ENABLE_ARTIFACT_MOCK', '0');
    expect(isArtifactMockEnabled()).toBe(false);
    vi.stubEnv('VITE_ENABLE_ARTIFACT_MOCK', '1');
    expect(isArtifactMockEnabled()).toBe(true);
  });

  it('loads persisted event detail without applying local artifact state', async () => {
    const detail = { ...event, status: 'PUBLISHED', join_code: 'A73K4X', published_at: 1234 };
    const fetchImpl = fetchMock().mockResolvedValue(jsonResponse(detail));

    await expect(getAdminEvent(event.id)).resolves.toMatchObject({
      status: 'PUBLISHED',
      join_code: 'A73K4X',
      artifact_revision: 3,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('/api/v1/admin/events/7');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer unit-test-token');
  });

  it('posts render, publish and unpublish to the real backend', async () => {
    const fetchImpl = fetchMock()
      .mockResolvedValueOnce(
        jsonResponse({ event_id: 7, course_revision: 3, artifact_revision: 3, artifacts: {} }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          event_id: 7,
          status: 'PUBLISHED',
          join_code: 'A73K4X',
          join_url: '/join?code=A73K4X',
          join_qr_url: '/api/v1/admin/events/7/artifacts/join_qr.png',
          published_at: 1234,
          artifact_revision: 3,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ event_id: 7, status: 'DRAFT' }));

    await expect(renderEventArtifacts(event)).resolves.toMatchObject({ artifact_revision: 3 });
    await expect(publishEvent(event)).resolves.toMatchObject({ join_code: 'A73K4X' });
    await expect(unpublishEvent(event)).resolves.toEqual({ event_id: 7, status: 'DRAFT' });

    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/v1/admin/events/7/render', 'POST'],
      ['/api/v1/admin/events/7/publish', 'POST'],
      ['/api/v1/admin/events/7/unpublish', 'POST'],
    ]);
  });

  it('downloads authenticated binary content using the backend descriptor URL', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const fetchImpl = fetchMock().mockResolvedValue(
      new Response(bytes, { headers: { 'Content-Type': 'image/png' } }),
    );

    const result = await downloadEventArtifact(
      event.id,
      'map_player.png',
      '/api/v1/admin/events/7/artifacts/map_player.png',
    );
    expect(result.filename).toBe('map_player.png');
    expect(await result.blob.arrayBuffer()).toEqual(bytes.buffer);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('/api/v1/admin/events/7/artifacts/map_player.png');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer unit-test-token');
  });

  it('rejects with the real server error instead of returning a mock success', async () => {
    fetchMock().mockResolvedValue(
      jsonResponse(
        {
          code: 'BASEMAP_UNAVAILABLE',
          message: '高德底图暂时不可用',
          details: { reason: 'QUOTA' },
        },
        503,
      ),
    );

    await expect(renderEventArtifacts(event)).rejects.toMatchObject({
      status: 503,
      code: 'BASEMAP_UNAVAILABLE',
      message: '高德底图暂时不可用',
    });
    await expect(publishEvent(event)).rejects.toMatchObject({ status: 503 });
  });
});

describe('coach analysis endpoints', () => {
  it('loads event analysis with the scope query and admin bearer token', async () => {
    const fixture = {
      event_id: 9,
      scope: 'TRAINING' as const,
      generated_at: 1_700_000_000_000,
      cache_key: 'analysis:v1:9:TRAINING:10:2',
      track_count: 1,
      segment_count: 2,
      point_count: 120,
    };
    const fetchImpl = fetchMock().mockResolvedValue(jsonResponse(fixture));

    await expect(getEventAnalysis(9, 'TRAINING')).resolves.toEqual(fixture);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('/api/v1/admin/events/9/analysis?scope=TRAINING');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer unit-test-token');
  });

  it('lazily loads ordered segments for one owner', async () => {
    const fixture = {
      owner_type: 'RACE' as const,
      owner_id: 11,
      event_id: 9,
      track_status: 'UPLOADED' as const,
      segments: [],
    };
    const fetchImpl = fetchMock().mockResolvedValue(jsonResponse(fixture));

    await expect(getTrackSegments('RACE', 11)).resolves.toEqual(fixture);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('/api/v1/admin/tracks/RACE/11/segments');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer unit-test-token');
  });

  it('passes include_track_heatmap to the poster request only when requested', async () => {
    const fetchImpl = fetchMock()
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        }),
      );

    await renderEventPosterWithHeatmap(9, true);
    await renderEventPosterWithHeatmap(9, false);

    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/v1/admin/events/9/poster', 'POST'],
      ['/api/v1/admin/events/9/poster', 'POST'],
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      include_track_heatmap: true,
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({});
  });
});

describe('isUnauthorized', () => {
  it('matches only the 401 envelope', () => {
    expect(isUnauthorized(new ApiClientError(401, 'TOKEN_EXPIRED', 'expired'))).toBe(true);
    expect(isUnauthorized(new ApiClientError(409, 'CONFLICT', 'conflict'))).toBe(false);
    expect(isUnauthorized(new Error('401'))).toBe(false);
  });
});

describe('image draft intent', () => {
  const KEY = 'orienteering.web.image_draft.v1';

  function stubWindowStorage(): Map<string, string> {
    const data = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
          data.set(key, String(value));
        },
        removeItem: (key: string) => {
          data.delete(key);
        },
      },
    });
    return data;
  }

  it('keeps the create-page choice until it is cleared', () => {
    stubWindowStorage();
    saveImageDraftIntent(7, 'FINISHED_MAP');
    expect(readImageDraftIntent(7)).toMatchObject({ render_mode: 'FINISHED_MAP' });
    expect(readImageDraftIntent(8)).toBeNull();
    clearImageDraftIntent(7);
    expect(readImageDraftIntent(7)).toBeNull();
  });

  it('ignores corrupt storage and invalid entries', () => {
    const data = stubWindowStorage();
    data.set(KEY, 'not json');
    expect(readImageDraftIntent(7)).toBeNull();
    data.set(
      KEY,
      JSON.stringify({
        7: { render_mode: 'SATELLITE', created_at: Date.now() },
        8: { render_mode: 'BASE_MAP', created_at: 'yesterday' },
        abc: { render_mode: 'BASE_MAP', created_at: Date.now() },
        9: { render_mode: 'FINISHED_MAP', created_at: Date.now() },
      }),
    );
    expect(readImageDraftIntent(7)).toBeNull();
    expect(readImageDraftIntent(8)).toBeNull();
    expect(readImageDraftIntent(9)).toMatchObject({ render_mode: 'FINISHED_MAP' });
  });

  it('drops expired intents on read and prunes them on write', () => {
    const data = stubWindowStorage();
    const expired = Date.now() - 31 * 24 * 60 * 60 * 1000;
    data.set(
      KEY,
      JSON.stringify({
        7: { render_mode: 'BASE_MAP', created_at: expired },
        8: { render_mode: 'FINISHED_MAP', created_at: expired },
      }),
    );
    expect(readImageDraftIntent(7)).toBeNull();
    saveImageDraftIntent(9, 'BASE_MAP');
    const stored = JSON.parse(data.get(KEY) ?? '{}') as Record<string, unknown>;
    expect(Object.keys(stored)).toEqual(['9']);
  });
});
