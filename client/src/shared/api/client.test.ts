import { describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  OrienteeringApiClient,
  isConflictError,
  isEventEndedError,
  isTakeoverCodeExpiredError,
} from './client';

describe('OrienteeringApiClient', () => {
  it('interpolates path params, attaches query params and Bearer token, and returns typed JSON', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          event_id: 7,
          name: 'Campus Sprint',
          status: 'PUBLISHED',
          control_count: 10,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const client = new OrienteeringApiClient({
      baseUrl: 'http://192.168.1.23:8000///',
      getToken: () => 'tok_abc',
      fetchImpl: fetchMock,
    });

    const res = await client.request('get', '/api/v1/events/by-code/{join_code}', {
      pathParams: { join_code: 'A73K4C' },
    });

    expect(res.event_id).toBe(7);
    expect(res.control_count).toBe(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe('http://192.168.1.23:8000/api/v1/events/by-code/A73K4C');
    const headers = calledInit?.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer tok_abc');
  });

  it('parses structured ErrorResponse for 410 EVENT_ENDED and 409 conflicts', async () => {
    const endedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'EVENT_ENDED',
          message: 'Event has ended',
          details: { event_id: 1 },
        }),
        { status: 410, headers: { 'content-type': 'application/json' } },
      ),
    );
    const clientEnded = new OrienteeringApiClient({ fetchImpl: endedFetch });

    try {
      await clientEnded.request('post', '/api/v1/runs/{id}/confirm', {
        pathParams: { id: 12 },
      });
      expect.unreachable('Expected ApiClientError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiClientError);
      expect(isEventEndedError(err)).toBe(true);
      expect(isTakeoverCodeExpiredError(err)).toBe(false);
      expect(isConflictError(err)).toBe(false);
      expect((err as ApiClientError).code).toBe('EVENT_ENDED');
      expect((err as ApiClientError).details).toEqual({ event_id: 1 });
    }

    const expiredTakeoverFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'TAKEOVER_CODE_EXPIRED',
          message: 'Takeover code has expired',
          details: { expired_at: 1_700_000_000_000 },
        }),
        { status: 410, headers: { 'content-type': 'application/json' } },
      ),
    );
    const clientTakeoverExpired = new OrienteeringApiClient({ fetchImpl: expiredTakeoverFetch });

    try {
      await clientTakeoverExpired.request('post', '/api/v1/takeover/redeem', {
        body: { code: '012345', device_id: 'dev-2' },
      });
      expect.unreachable('Expected ApiClientError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiClientError);
      expect((err as ApiClientError).status).toBe(410);
      expect((err as ApiClientError).code).toBe('TAKEOVER_CODE_EXPIRED');
      expect(isEventEndedError(err)).toBe(false);
      expect(isTakeoverCodeExpiredError(err)).toBe(true);
      expect(isConflictError(err)).toBe(false);
    }

    const raw410Fetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('Gone', { status: 410, headers: { 'content-type': 'text/plain' } }),
    );
    const clientRaw410 = new OrienteeringApiClient({ fetchImpl: raw410Fetch });

    try {
      await clientRaw410.request('post', '/api/v1/runs/{id}/confirm', {
        pathParams: { id: 12 },
      });
      expect.unreachable('Expected ApiClientError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiClientError);
      expect((err as ApiClientError).code).toBe('HTTP_410');
      expect(isEventEndedError(err)).toBe(false);
      expect(isTakeoverCodeExpiredError(err)).toBe(false);
    }

    const validationFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: { errors: [{ loc: ['body', 'expected_attempt_ids'], msg: 'Field required' }] },
        }),
        { status: 422, headers: { 'content-type': 'application/json' } },
      ),
    );
    const clientValidation = new OrienteeringApiClient({ fetchImpl: validationFetch });

    await expect(
      clientValidation.request('post', '/api/v1/runs/{id}/finish-intent', {
        pathParams: { id: 12 },
        body: {
          type: 'ABANDONED',
          started_at_device: 1_700_000_000_000,
          started_boot_id: 'boot-1',
          started_elapsed_ms: 100,
          finished_at_device: 1_700_000_010_000,
          finished_boot_id: 'boot-1',
          finished_elapsed_ms: 10_100,
          expected_attempt_ids: [],
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiClientError &&
        err.status === 422 &&
        err.code === 'VALIDATION_ERROR' &&
        !isEventEndedError(err) &&
        !isTakeoverCodeExpiredError(err) &&
        !isConflictError(err) &&
        Array.isArray(err.details.errors)
      );
    });

    const conflictFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'VERIFICATION_IN_PROGRESS',
          message: 'Wait for OCR verification to finish',
          details: { pending_reruns: 2 },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
    );
    const clientConflict = new OrienteeringApiClient({ fetchImpl: conflictFetch });

    await expect(
      clientConflict.request('post', '/api/v1/events/{id}/end', {
        pathParams: { id: 1 },
        body: {
          expected_state_version: 3,
          mode: 'NORMAL',
          reject_pending_clock_reviews: false,
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiClientError &&
        isConflictError(err) &&
        err.code === 'VERIFICATION_IN_PROGRESS' &&
        err.details.pending_reruns === 2
      );
    });
  });

  it('supports multipart uploads without clobbering Content-Type boundary header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          run_id: 5,
          attempt_id: 99,
          client_attempt_id: 'att-1',
          seq: 1,
          attempt_seq: 1,
          content_sha256: 'deadbeef',
          upload_state: 'UPLOADING',
          missing: [],
          deduplicated: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const client = new OrienteeringApiClient({
      baseUrl: 'http://127.0.0.1:8000',
      fetchImpl: fetchMock,
    });
    const form = new FormData();
    form.set('seq', '1');
    const out = await client.requestMultipart(
      'put',
      '/api/v1/runs/{id}/attempts/{client_attempt_id}',
      form,
      {
        pathParams: { id: 5, client_attempt_id: 'att-1' },
        token: 'run_tok',
      },
    );

    expect(out.attempt_id).toBe(99);
    const [, init] = fetchMock.mock.calls[0];
    const headers = init?.headers as Headers;
    expect(headers.get('Authorization')).toBe('Bearer run_tok');
    expect(headers.get('Content-Type')).toBeNull();
  });

  it('posts JSON to a not-yet-generated path via requestUnchecked and parses ErrorResponse', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          collection_id: 3,
          event_id: 7,
          batch_id: 'batch-12345678',
          name: '采集集合 1',
          point_count: 2,
          content_sha256: 'abc',
          created_at: 1,
          deduplicated: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const client = new OrienteeringApiClient({
      baseUrl: 'http://192.168.1.20:8000',
      fetchImpl: fetchMock,
    });

    const out = await client.requestUnchecked<{ collection_id: number; deduplicated: boolean }>(
      'post',
      '/api/v1/events/{id}/survey-collections',
      {
        pathParams: { id: 7 },
        token: 'event_admin_token',
        body: { batch_id: 'batch-12345678', name: null, points: [] },
      },
    );

    expect(out.collection_id).toBe(3);
    expect(out.deduplicated).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://192.168.1.20:8000/api/v1/events/7/survey-collections');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      batch_id: 'batch-12345678',
      name: null,
      points: [],
    });
    expect((init?.headers as Headers).get('Authorization')).toBe('Bearer event_admin_token');

    const conflictFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ code: 'SURVEY_BATCH_CONFLICT', message: 'Batch already used' }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      ),
    );
    const conflictClient = new OrienteeringApiClient({ fetchImpl: conflictFetch });
    await expect(
      conflictClient.requestUnchecked('post', '/api/v1/events/{id}/survey-collections', {
        pathParams: { id: 7 },
        body: {},
      }),
    ).rejects.toMatchObject({ status: 409, code: 'SURVEY_BATCH_CONFLICT' });
  });
});
