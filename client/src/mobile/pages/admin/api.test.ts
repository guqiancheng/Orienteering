import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../../shared/api';
import { fetchRunTrackReference, loginEventAdmin } from './api';
import { getSurveySessionDestination } from './session';

const SERVER_A = 'http://server-a.test:8000';
const SERVER_B = 'http://server-b.test:8000';
const originalBase = apiClient.getBaseUrl();

beforeEach(() => {
  apiClient.setBaseUrl(SERVER_A);
  vi.stubEnv('VITE_ADMIN_API_MOCK', 'false');
});

afterEach(() => {
  apiClient.setBaseUrl(originalBase);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const sessionResponse = { event_id: 9, admin_token: 'fixture-only' };
const numericRef = { kind: 'id', value: '9', eventId: 9 } as const;
const codeRef = { kind: 'code', value: 'AB1234' } as const;

describe('administrator login destination', () => {
  it('binds numeric login and status lookup to the same concrete issuer', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(sessionResponse))
      .mockResolvedValueOnce(Response.json({ status: 'DRAFT' }));
    vi.stubGlobal('fetch', fetch);

    const session = await loginEventAdmin(numericRef, '1234');

    const [issuance, monitor] = fetch.mock.calls;
    expect(issuance[0]).toBe(`${SERVER_A}/api/v1/events/9/admin-session`);
    expect(issuance[1]).toMatchObject({ redirect: 'error', body: JSON.stringify({ pin: '1234' }) });
    expect(monitor[0]).toBe(`${SERVER_A}/api/v1/events/9/monitor`);
    expect(monitor[1]?.redirect).toBe('error');
    expect(new Headers(monitor[1]?.headers).get('Authorization')).toBe('Bearer fixture-only');
    expect(getSurveySessionDestination(session, SERVER_A)).toBe(SERVER_A);
    expect(getSurveySessionDestination(session, SERVER_B)).toBeNull();
  });

  it('stops before posting the PIN if settings change during code lookup', async () => {
    const fetch = vi.fn(async () => {
      apiClient.setBaseUrl(SERVER_B);
      return Response.json({ event_id: 9, name: '测试', status: 'DRAFT' });
    });
    vi.stubGlobal('fetch', fetch);

    await expect(loginEventAdmin(codeRef, '1234')).rejects.toThrow('服务器地址已变更');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `${SERVER_A}/api/v1/events/by-code/AB1234`,
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    );
  });

  it('stops before sending the token if settings change during issuance', async () => {
    const fetch = vi.fn(async () => {
      apiClient.setBaseUrl(SERVER_B);
      return Response.json(sessionResponse);
    });
    vi.stubGlobal('fetch', fetch);

    await expect(loginEventAdmin(numericRef, '1234')).rejects.toThrow('服务器地址已变更');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `${SERVER_A}/api/v1/events/9/admin-session`,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
  });

  it('keeps case-sensitive base paths distinct from historical lowercase keys', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(sessionResponse))
      .mockResolvedValueOnce(Response.json({ status: 'DRAFT' }));
    vi.stubGlobal('fetch', fetch);
    apiClient.setBaseUrl(`${SERVER_A}/TeamA/`);

    const session = await loginEventAdmin(numericRef, '1234');

    expect(fetch.mock.calls[0][0]).toBe(`${SERVER_A}/TeamA/api/v1/events/9/admin-session`);
    expect(getSurveySessionDestination(session, `${SERVER_A}/TeamA`)).toBe(`${SERVER_A}/TeamA`);
    expect(getSurveySessionDestination(session, `${SERVER_A}/teama`)).toBeNull();
    expect(getSurveySessionDestination({ ...session, serverKey: `${SERVER_A}/teama` }, `${SERVER_A}/TeamA`))
      .toBeNull();
  });
});

describe('run track reference', () => {
  it('reads one run track reference from the shared endpoint with the admin token', async () => {
    const body = {
      run_id: 55,
      event_id: 9,
      entry_mode: 'LIGHTWEIGHT',
      track_status: 'NONE',
      segments: [],
      registration: null,
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(body));
    vi.stubGlobal('fetch', fetch);

    const result = await fetchRunTrackReference(55, 'fixture-admin-token');

    expect(result).toEqual(body);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`${SERVER_A}/api/v1/admin/runs/55/track-reference`);
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-admin-token');
  });

  it('surfaces the shared error contract when the run is unavailable', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json(
        { code: 'RUN_NOT_FOUND', message: '未找到对应的参赛记录。' },
        { status: 404 },
      ),
    );
    vi.stubGlobal('fetch', fetch);

    await expect(fetchRunTrackReference(999999, 'fixture-admin-token')).rejects.toMatchObject({
      status: 404,
      code: 'RUN_NOT_FOUND',
    });
  });
});
