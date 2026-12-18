import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, apiClient } from '../../../src/shared/api';
import type { components } from '../../../src/shared/api/schema';
import {
  exportEventHistoryCsv,
  getEventHistory,
  purgeEventMedia,
  renderEventPoster,
  updateEventTrainingSetting,
} from '../../../src/web/pages/adminApi';

type EventHistoryResponse = components['schemas']['EventHistoryResponse'];
type PurgeMediaResponse = components['schemas']['PurgeMediaResponse'];
type TrainingSettingResponse = components['schemas']['TrainingSettingResponse'];

const HISTORY_FIXTURE: EventHistoryResponse = {
  event_id: 9,
  name: 'v2.3 历史增强测试赛',
  status: 'ENDED',
  total_distance_m: 1200,
  control_count: 2,
  published_at: 1_700_000_000_000,
  ended_at: 1_700_000_100_000,
  registered_count: 3,
  registration_cancelled_count: 1,
  occupied_count: 0,
  finished_count: 2,
  valid_count: 1,
  leaderboard: [
    {
      rank: 1,
      run_id: 11,
      player_name: '队员甲',
      bib: '001',
      effective_duration_ms: 60_000,
      clock_review_state: 'NONE',
      tied: false,
      started_at_device: 1_700_000_010_000,
      entry_mode: 'MEMBER',
      group_name_snapshot: 'A组',
    },
  ],
  photo_purged_at: null,
  allow_post_event_training: true,
  all_runs: [
    {
      run_id: 11,
      event_id: 9,
      bib: '001',
      player_name: '队员甲',
      athlete_id: 5,
      entry_mode: 'MEMBER',
      group_name_snapshot: 'A组',
      phase: 'CLOSED',
      outcome: 'VALID',
      finish_type: 'FINISHED',
      appeal_state: 'NONE',
      upload_state: 'READY',
      clock_review_state: 'NONE',
      clock_anomaly: false,
      duration_ms: 60_000,
      effective_duration_ms: 60_000,
      rank: 1,
      tied: false,
      started_at_device: 1_700_000_010_000,
      uploaded_count: 2,
      expected_count: 2,
    },
    {
      run_id: 12,
      event_id: 9,
      bib: '002',
      player_name: '取消乙',
      entry_mode: 'LIGHTWEIGHT',
      phase: 'CLOSED',
      outcome: null,
      appeal_state: 'NONE',
      upload_state: 'NONE',
      clock_review_state: 'NONE',
      clock_anomaly: false,
      tied: false,
      registration_cancelled_at: 1_700_000_020_000,
      uploaded_count: 0,
      expected_count: 0,
    },
  ],
  control_stats: [
    { seq: 1, expected_code: '31', total: 2, passed: 1, failed: 1, missing: 0, pass_rate: 0.5 },
  ],
  leg_stats: [
    {
      leg_index: 1,
      from_seq: 0,
      to_seq: 1,
      sample_count: 1,
      avg_duration_ms: 30_000,
      min_duration_ms: 30_000,
      max_duration_ms: 30_000,
      avg_pace_sec_per_km: 300,
      distance_m: 100,
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubBrowser(localToken = 'poster-token'): void {
  const data = new Map<string, string>([['orienteering.admin.token.v1', localToken]]);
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
}

function fetchMock(): ReturnType<typeof vi.fn> {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  return mock;
}

function authHeader(init?: RequestInit): string | null {
  return new Headers(init?.headers as HeadersInit | undefined).get('Authorization');
}

beforeEach(() => {
  stubBrowser();
  apiClient.setTokenProvider(() => 'unit-test-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  apiClient.setTokenProvider(undefined);
});

describe('history api callbacks', () => {
  it('loads the v2.3 history contract with all runs and statistics', async () => {
    const fetch = fetchMock();
    fetch.mockResolvedValueOnce(jsonResponse(HISTORY_FIXTURE));

    const history = await getEventHistory(9);

    expect(history).toEqual(HISTORY_FIXTURE);
    expect(history.all_runs?.[1].registration_cancelled_at).toBe(1_700_000_020_000);
    expect(history.control_stats?.[0].pass_rate).toBe(0.5);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe('/api/v1/admin/events/9/history');
    expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
    expect(authHeader(init)).toBe('Bearer unit-test-token');
  });

  it('downloads the CSV export as a binary blob with the admin token', async () => {
    const fetch = fetchMock();
    fetch.mockResolvedValueOnce(
      new Response('bib,player_name\n001,队员甲\n', {
        status: 200,
        headers: { 'Content-Type': 'text/csv; charset=utf-8' },
      }),
    );

    const result = await exportEventHistoryCsv(9);

    expect(result.filename).toBe('event-9-history.csv');
    expect(await result.blob.text()).toContain('队员甲');
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe('/api/v1/admin/events/9/history/export.csv');
    expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
    expect(authHeader(init)).toBe('Bearer unit-test-token');
  });

  it('renders the poster through POST and returns a PNG blob', async () => {
    const fetch = fetchMock();
    fetch.mockResolvedValueOnce(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    );

    const result = await renderEventPoster(9);

    expect(result.filename).toBe('event-9-poster.png');
    expect(result.blob.type).toBe('image/png');
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe('/api/v1/admin/events/9/poster');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{}');
    const headers = new Headers(init?.headers as HeadersInit);
    expect(headers.get('Accept')).toBe('image/png');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('Authorization')).toBe('Bearer poster-token');
  });

  it('surfaces the server error envelope when poster rendering fails', async () => {
    const fetch = fetchMock();
    fetch.mockResolvedValueOnce(
      jsonResponse({ code: 'EVENT_NOT_ENDED', message: '历史仅在赛事结束后可用', details: {} }, 409),
    );

    await expect(renderEventPoster(9)).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 409,
      code: 'EVENT_NOT_ENDED',
      message: '历史仅在赛事结束后可用',
    });
  });

  it('posts the ENDED-only media purge and returns its counts', async () => {
    const purgeFixture: PurgeMediaResponse = {
      event_id: 9,
      photo_purged_at: 1_700_000_200_000,
      purged_photo_count: 6,
      cleared_location_count: 4,
    };
    const fetch = fetchMock();
    fetch.mockResolvedValueOnce(jsonResponse(purgeFixture));

    const result = await purgeEventMedia(9);

    expect(result).toEqual(purgeFixture);
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe('/api/v1/admin/events/9/purge-media');
    expect(init?.method).toBe('POST');
    expect(authHeader(init)).toBe('Bearer unit-test-token');
  });

  it('patches the post-event training switch with a typed body', async () => {
    const settingFixture: TrainingSettingResponse = {
      event_id: 9,
      status: 'ENDED',
      allow_post_event_training: false,
    };
    const fetch = fetchMock();
    fetch.mockResolvedValueOnce(jsonResponse(settingFixture));

    const result = await updateEventTrainingSetting(9, false);

    expect(result).toEqual(settingFixture);
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe('/api/v1/admin/events/9/training-setting');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ allow_post_event_training: false });
    const headers = new Headers(init?.headers as HeadersInit);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('Authorization')).toBe('Bearer unit-test-token');
  });

  it('rejects with a typed API error for failed history requests', async () => {
    const fetch = fetchMock();
    fetch.mockResolvedValue(
      jsonResponse({ code: 'EVENT_NOT_FOUND', message: '赛事不存在', details: {} }, 404),
    );

    const rejection = await getEventHistory(404).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(ApiClientError);
    expect(rejection).toMatchObject({ status: 404, code: 'EVENT_NOT_FOUND' });
  });
});
