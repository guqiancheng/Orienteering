import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient, ApiClientError } from '../../shared/api/client';
import type { AdminSession } from '../pages/admin/session';
import type { SurveyUploadApi } from '../../shared/api/survey';
import {
  INTERRUPTED_UPLOAD_NOTICE,
  SURVEY_STORE_KEY,
  appendSurveyPoint,
  createMemorySurveyKeyValueStore,
  createSurveyCollection,
  createSurveyCollectionsRepository,
  serializeSurveyStore,
  type SurveyCollectionRecord,
  type SurveyKeyValueStore,
} from '../../shared/storage/surveyStore';
import { capturePointIntoLatest, prepareSurveyCollections } from './surveyWriteFlow';
import {
  createActiveSurveyUploads,
  uploadSurveyCollection,
  type SurveyUploadRepository,
} from './uploadSurvey';

const SERVER_A = 'http://192.168.1.10:8000';
const SERVER_B = 'http://10.0.0.5:9000';

function createTrackedRepository(initial: SurveyCollectionRecord[]) {
  const memory = createMemorySurveyKeyValueStore(
    initial.length > 0 ? { [SURVEY_STORE_KEY]: serializeSurveyStore(initial) } : {},
  );
  let saves = 0;
  const store: SurveyKeyValueStore = {
    get: (key) => memory.get(key),
    set: async (key, value) => {
      saves += 1;
      await memory.set(key, value);
    },
  };
  const repository = createSurveyCollectionsRepository(store);
  return {
    repository,
    get saves() {
      return saves;
    },
    load: () => repository.load(),
  };
}

function seedCollection(serverKey: string | null = SERVER_A, eventId = 9): SurveyCollectionRecord {
  const created = createSurveyCollection([], eventId, { serverKey, now: 1_000 }).collection;
  return appendSurveyPoint(
    [created],
    created.batchId,
    {
      lngWgs84: 121.5,
      latWgs84: 31.2,
      accuracyM: 3.2,
      capturedAtDevice: 1_700_000_000_000,
      note: '起点',
    },
    2_000,
  ).collections[0];
}

function adminSession(eventId = 9): AdminSession {
  return {
    eventId,
    eventName: null,
    eventStatus: 'DRAFT',
    adminToken: 'synthetic-survey-token',
    serverKey: SERVER_A,
    issuerBaseUrl: SERVER_A,
    expiresAt: null,
    savedAt: 0,
  };
}

const originalBase = apiClient.getBaseUrl();
beforeEach(() => apiClient.setBaseUrl(SERVER_A));
afterEach(() => {
  apiClient.setBaseUrl(originalBase);
  vi.unstubAllGlobals();
});

function okApi(eventId = 9): SurveyUploadApi {
  return {
    upload: vi.fn(async (_eventId, _token, body) => ({
      collection_id: 42,
      event_id: eventId,
      batch_id: body.batch_id,
      name: body.name,
      point_count: body.points.length,
      content_sha256: 'sha-abc',
      created_at: 123,
      deduplicated: false,
    })),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('uploadSurveyCollection', () => {
  it('uploads once, persists the uploading marker first and locks the collection', async () => {
    const collection = seedCollection();
    const env = createTrackedRepository([collection]);
    const api = okApi();

    const result = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: collection.batchId },
      session: adminSession(9),
      repository: env.repository,
      api,
      activeUploads: createActiveSurveyUploads(),
      now: () => 5_000,
    });

    expect(result.outcome).toBe('uploaded');
    expect(api.upload).toHaveBeenCalledTimes(1);
    const body = vi.mocked(api.upload).mock.calls[0][2];
    expect(body.batch_id).toBe(collection.batchId);
    expect(body.points).toHaveLength(1);
    expect(body.points[0].note).toBe('起点');
    // One save for "uploading", one for the server receipt.
    expect(env.saves).toBe(2);
    const stored = (await env.load())[0];
    expect(stored.state).toBe('uploaded');
    expect(stored.receipt?.collectionId).toBe(42);
    expect(stored.points).toHaveLength(1);
  });

  it('keeps every point locally when the network is unreachable and retries the same batch id', async () => {
    const collection = seedCollection();
    const env = createTrackedRepository([collection]);
    const activeUploads = createActiveSurveyUploads();
    const failing: SurveyUploadApi = {
      upload: vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    };

    const first = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: collection.batchId },
      session: adminSession(9),
      repository: env.repository,
      api: failing,
      activeUploads,
      now: () => 5_000,
    });

    expect(first.outcome).toBe('offline');
    const afterFailure = (await env.load())[0];
    expect(afterFailure.state).toBe('local');
    expect(afterFailure.points).toHaveLength(1);
    expect(afterFailure.lastError).toContain('无法连接服务器');

    const retryApi = okApi();
    const second = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: collection.batchId },
      session: adminSession(9),
      repository: env.repository,
      api: retryApi,
      activeUploads,
      now: () => 6_000,
    });
    expect(second.outcome).toBe('uploaded');
    expect(vi.mocked(retryApi.upload).mock.calls[0][2].batch_id).toBe(collection.batchId);
  });

  it('keeps data and reports auth expiry on 401', async () => {
    const collection = seedCollection();
    const env = createTrackedRepository([collection]);
    const api: SurveyUploadApi = {
      upload: vi.fn(async () => {
        throw new ApiClientError(401, 'TOKEN_EXPIRED', 'Admin token has expired');
      }),
    };

    const result = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: collection.batchId },
      session: adminSession(9),
      repository: env.repository,
      api,
      activeUploads: createActiveSurveyUploads(),
    });

    expect(result.outcome).toBe('auth_expired');
    const stored = (await env.load())[0];
    expect(stored.state).toBe('local');
    expect(stored.points).toHaveLength(1);
    expect(result.message).toContain('仍保存在本机');
  });

  it('reports a batch conflict without overwriting or deleting data', async () => {
    const collection = seedCollection();
    const env = createTrackedRepository([collection]);
    const api: SurveyUploadApi = {
      upload: vi.fn(async () => {
        throw new ApiClientError(409, 'SURVEY_BATCH_CONFLICT', 'batch already used');
      }),
    };

    const result = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: collection.batchId },
      session: adminSession(9),
      repository: env.repository,
      api,
      activeUploads: createActiveSurveyUploads(),
    });

    expect(result.outcome).toBe('conflict');
    const stored = (await env.load())[0];
    expect(stored.state).toBe('local');
    expect(stored.points).toHaveLength(1);
    expect(result.message).toContain('复制为新集合');
  });

  it('never uploads an empty, locked or busy collection', async () => {
    const empty = createSurveyCollection([], 9, { serverKey: SERVER_A }).collection;
    const emptyEnv = createTrackedRepository([empty]);
    const api = okApi();
    const activeUploads = createActiveSurveyUploads();

    const emptyResult = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: empty.batchId },
      session: adminSession(9),
      repository: emptyEnv.repository,
      api,
      activeUploads,
    });
    expect(emptyResult.outcome).toBe('empty');
    expect(api.upload).not.toHaveBeenCalled();

    const uploaded = { ...seedCollection(), state: 'uploaded' as const };
    const lockedResult = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: uploaded.batchId },
      session: adminSession(9),
      repository: createTrackedRepository([uploaded]).repository,
      api,
      activeUploads,
    });
    expect(lockedResult.outcome).toBe('already_uploaded');

    const busy = { ...seedCollection(), state: 'uploading' as const };
    const busyResult = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: busy.batchId },
      session: adminSession(9),
      repository: createTrackedRepository([busy]).repository,
      api,
      activeUploads,
    });
    expect(busyResult.outcome).toBe('busy');
    expect(api.upload).not.toHaveBeenCalled();
  });

  it('updates only the collection matching the original serverKey, eventId, and batchId', async () => {
    const target = seedCollection(SERVER_A, 9);
    const otherServerSameBatch: SurveyCollectionRecord = {
      ...target,
      serverKey: SERVER_B,
    };
    const otherEventSameBatch: SurveyCollectionRecord = {
      ...target,
      eventId: 10,
    };
    const env = createTrackedRepository([target, otherServerSameBatch, otherEventSameBatch]);

    const result = await uploadSurveyCollection({
      target: { eventId: 9, serverKey: SERVER_A, batchId: target.batchId },
      session: adminSession(9),
      repository: env.repository,
      api: okApi(9),
      activeUploads: createActiveSurveyUploads(),
      now: () => 5_000,
    });

    expect(result.outcome).toBe('uploaded');
    const stored = await env.load();
    expect(stored[0].state).toBe('uploaded');
    expect(stored[1].state).toBe('local');
    expect(stored[2].state).toBe('local');
  });

  it.each(['switched server', 'unverified session', 'unassigned collection', 'different event'])(
    'keeps points local and never calls fetch with %s',
    async (condition) => {
      const collection = seedCollection(condition === 'unassigned collection' ? null : SERVER_A);
      const env = createTrackedRepository([collection]);
      const session = adminSession(condition === 'different event' ? 10 : 9);
      if (condition === 'switched server') apiClient.setBaseUrl(SERVER_B);
      if (condition === 'unverified session') delete session.issuerBaseUrl;
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);

      const result = await uploadSurveyCollection({ target: collection, session, repository: env.repository });

      expect(result.outcome).toBe('destination_blocked');
      expect(fetch).not.toHaveBeenCalled();
      expect(env.saves).toBe(0);
      expect((await env.load())[0]).toEqual(collection);
    },
  );

  it('rechecks settings after persisting the marker and retries at the original destination', async () => {
    const collection = seedCollection();
    const env = createTrackedRepository([collection]);
    const settingsChanged = deferred<void>();
    const markerSaved = deferred<void>();
    const repository: SurveyUploadRepository = {
      async update(mutate) {
        const result = await env.repository.update(mutate);
        markerSaved.resolve();
        await settingsChanged.promise;
        return result;
      },
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      collection_id: 42, point_count: 1, batch_id: collection.batchId, deduplicated: true,
    })));
    vi.stubGlobal('fetch', fetch);

    const upload = uploadSurveyCollection({ target: collection, session: adminSession(), repository });
    await markerSaved.promise;
    apiClient.setBaseUrl(SERVER_B);
    settingsChanged.resolve();

    expect((await upload).outcome).toBe('destination_blocked');
    expect(fetch).not.toHaveBeenCalled();
    expect((await env.load())[0]).toMatchObject({ state: 'local', points: collection.points });

    apiClient.setBaseUrl(SERVER_A);
    const retry = await uploadSurveyCollection({
      target: collection, session: adminSession(), repository: env.repository,
    });
    expect(retry.outcome).toBe('uploaded');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `${SERVER_A}/api/v1/events/9/survey-collections`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.any(Headers),
        body: expect.stringContaining(collection.batchId),
      }),
    );
    const [, request] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer synthetic-survey-token');
    expect(JSON.parse(String(request?.body)).points).toHaveLength(1);
  });

  it.each([
    { targetServer: SERVER_B, label: 'another server', shouldSucceed: true },
    { targetServer: SERVER_B, label: 'another server', shouldSucceed: false },
    { targetServer: SERVER_A, label: 'same draft', shouldSucceed: true },
    { targetServer: SERVER_A, label: 'same draft', shouldSucceed: false },
  ])(
    'preserves another collection after logout/re-login ($label, success=$shouldSucceed)',
    async ({ targetServer, shouldSucceed }) => {
      const collectionA = seedCollection(SERVER_A, 7);
      const env = createTrackedRepository([collectionA]);
      const activeUploads = createActiveSurveyUploads();
      const network = deferred<Awaited<ReturnType<SurveyUploadApi['upload']>>>();
      const api: SurveyUploadApi = { upload: vi.fn(() => network.promise) };

      // Page 1 starts uploading A while the LAN response stalls.
      const uploadPromise = uploadSurveyCollection({
        target: { eventId: 7, serverKey: SERVER_A, batchId: collectionA.batchId },
        session: adminSession(7),
        repository: env.repository,
        api,
        activeUploads,
        now: () => 5_000,
      });
      await vi.waitFor(() => expect(api.upload).toHaveBeenCalledTimes(1));

      // User logs out and re-logs in (same draft or another server), mounting Page 2.
      const page2Prep = await prepareSurveyCollections({
        repository: env.repository,
        eventId: 7,
        serverKey: targetServer,
        isUploadActive: (collection) => activeUploads.has(collection),
        now: 6_000,
      });
      // Active upload must NOT be treated as a crashed/interrupted upload.
      expect(page2Prep.hadInterrupted).toBe(false);

      let collectionB: SurveyCollectionRecord;
      if (targetServer === SERVER_A) {
        expect(page2Prep.eventCollections[0].state).toBe('uploading');
        collectionB = await env.repository.update((latest) => {
          const created = createSurveyCollection(latest, 7, { serverKey: SERVER_A, now: 6_100 });
          return { collections: created.collections, result: created.collection };
        });
      } else {
        collectionB = page2Prep.eventCollections[0];
      }
      expect(collectionB.batchId).not.toBe(collectionA.batchId);

      // Page 2 captures and saves a point into B while A is still awaiting network.
      const captureOutcome = await capturePointIntoLatest(env.repository, collectionB.batchId, {
        lngWgs84: 122.4,
        latWgs84: 31.8,
        accuracyM: 3.0,
        capturedAtDevice: 6_500,
      });
      expect(captureOutcome.status).toBe('ok');

      if (shouldSucceed) {
        network.resolve({
          collection_id: 99,
          event_id: 7,
          batch_id: collectionA.batchId,
          name: collectionA.name,
          point_count: 1,
          content_sha256: 'sha-99',
          created_at: 7_000,
          deduplicated: false,
        });
      } else {
        network.reject(new ApiClientError(401, 'TOKEN_EXPIRED', 'Admin token has expired'));
      }

      const uploadResult = await uploadPromise;
      expect(uploadResult.outcome).toBe(shouldSucceed ? 'uploaded' : 'auth_expired');

      const stored = await env.load();
      const storedA = stored.find((c) => c.batchId === collectionA.batchId);
      const storedB = stored.find((c) => c.batchId === collectionB.batchId);
      if (shouldSucceed) {
        expect(storedA?.state).toBe('uploaded');
        expect(storedA?.receipt?.collectionId).toBe(99);
      } else {
        expect(storedA?.state).toBe('local');
        expect(storedA?.points).toHaveLength(1);
        expect(storedA?.lastError).toContain('管理员会话已过期或无效');
      }
      expect(storedB?.state).toBe('local');
      expect(storedB?.points).toHaveLength(1);
      expect(storedB?.points[0].lngWgs84).toBe(122.4);

      // Verify a subsequent simulated process restart recovers stale uploading markers.
      const staleRestart: SurveyUploadRepository = createTrackedRepository([
        { ...collectionA, state: 'uploading' },
      ]).repository;
      const restarted = await prepareSurveyCollections({
        repository: staleRestart,
        eventId: 7,
        serverKey: SERVER_A,
        isUploadActive: (collection) => createActiveSurveyUploads().has(collection),
      });
      expect(restarted.hadInterrupted).toBe(true);
      expect(restarted.eventCollections[0].state).toBe('local');
      expect(restarted.eventCollections[0].lastError).toBe(INTERRUPTED_UPLOAD_NOTICE);
    },
  );
});
