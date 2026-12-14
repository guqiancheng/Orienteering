import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../shared/api/client';
import type { SurveyUploadApi } from '../../shared/api/survey';
import {
  appendSurveyPoint,
  createSurveyCollection,
  type SurveyCollectionRecord,
} from '../../shared/storage/surveyStore';
import { uploadSurveyCollection, type SurveyUploadRepository } from './uploadSurvey';

class FakeRepository implements SurveyUploadRepository {
  saves = 0;
  constructor(public collections: SurveyCollectionRecord[]) {}

  async load(): Promise<SurveyCollectionRecord[]> {
    return this.collections.map((collection) => ({
      ...collection,
      points: collection.points.map((point) => ({ ...point })),
    }));
  }

  async save(collections: SurveyCollectionRecord[]): Promise<void> {
    this.collections = collections;
    this.saves += 1;
  }
}

function seedCollection(): SurveyCollectionRecord {
  const created = createSurveyCollection([], 9, { now: 1_000 }).collection;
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

function okApi(): SurveyUploadApi {
  return {
    upload: vi.fn(async (_eventId, _token, body) => ({
      collection_id: 42,
      event_id: 9,
      batch_id: body.batch_id,
      name: body.name,
      point_count: body.points.length,
      content_sha256: 'sha-abc',
      created_at: 123,
      deduplicated: false,
    })),
  };
}

describe('uploadSurveyCollection', () => {
  it('uploads once, persists the uploading marker first and locks the collection', async () => {
    const collection = seedCollection();
    const repository = new FakeRepository([collection]);
    const api = okApi();

    const result = await uploadSurveyCollection({
      eventId: 9,
      token: 'tok',
      batchId: collection.batchId,
      repository,
      api,
      now: () => 5_000,
    });

    expect(result.outcome).toBe('uploaded');
    expect(api.upload).toHaveBeenCalledTimes(1);
    const body = vi.mocked(api.upload).mock.calls[0][2];
    expect(body.batch_id).toBe(collection.batchId);
    expect(body.points).toHaveLength(1);
    expect(body.points[0].note).toBe('起点');
    // One save for "uploading", one for the server receipt.
    expect(repository.saves).toBe(2);
    const stored = repository.collections[0];
    expect(stored.state).toBe('uploaded');
    expect(stored.receipt?.collectionId).toBe(42);
    expect(stored.points).toHaveLength(1);
  });

  it('keeps every point locally when the network is unreachable and retries the same batch id', async () => {
    const collection = seedCollection();
    const repository = new FakeRepository([collection]);
    const failing: SurveyUploadApi = {
      upload: vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    };

    const first = await uploadSurveyCollection({
      eventId: 9,
      token: 'tok',
      batchId: collection.batchId,
      repository,
      api: failing,
      now: () => 5_000,
    });

    expect(first.outcome).toBe('offline');
    const afterFailure = repository.collections[0];
    expect(afterFailure.state).toBe('local');
    expect(afterFailure.points).toHaveLength(1);
    expect(afterFailure.lastError).toContain('无法连接服务器');

    const retryApi = okApi();
    const second = await uploadSurveyCollection({
      eventId: 9,
      token: 'tok',
      batchId: collection.batchId,
      repository,
      api: retryApi,
      now: () => 6_000,
    });
    expect(second.outcome).toBe('uploaded');
    expect(vi.mocked(retryApi.upload).mock.calls[0][2].batch_id).toBe(collection.batchId);
  });

  it('keeps data and reports auth expiry on 401', async () => {
    const collection = seedCollection();
    const repository = new FakeRepository([collection]);
    const api: SurveyUploadApi = {
      upload: vi.fn(async () => {
        throw new ApiClientError(401, 'TOKEN_EXPIRED', 'Admin token has expired');
      }),
    };

    const result = await uploadSurveyCollection({
      eventId: 9,
      token: 'expired',
      batchId: collection.batchId,
      repository,
      api,
    });

    expect(result.outcome).toBe('auth_expired');
    expect(repository.collections[0].state).toBe('local');
    expect(repository.collections[0].points).toHaveLength(1);
    expect(result.message).toContain('仍保存在本机');
  });

  it('reports a batch conflict without overwriting or deleting data', async () => {
    const collection = seedCollection();
    const repository = new FakeRepository([collection]);
    const api: SurveyUploadApi = {
      upload: vi.fn(async () => {
        throw new ApiClientError(409, 'SURVEY_BATCH_CONFLICT', 'batch already used');
      }),
    };

    const result = await uploadSurveyCollection({
      eventId: 9,
      token: 'tok',
      batchId: collection.batchId,
      repository,
      api,
    });

    expect(result.outcome).toBe('conflict');
    expect(repository.collections[0].state).toBe('local');
    expect(repository.collections[0].points).toHaveLength(1);
    expect(result.message).toContain('复制为新集合');
  });

  it('never uploads an empty, locked or busy collection', async () => {
    const empty = createSurveyCollection([], 9).collection;
    const emptyRepository = new FakeRepository([empty]);
    const api = okApi();
    const emptyResult = await uploadSurveyCollection({
      eventId: 9,
      token: 'tok',
      batchId: empty.batchId,
      repository: emptyRepository,
      api,
    });
    expect(emptyResult.outcome).toBe('empty');
    expect(api.upload).not.toHaveBeenCalled();

    const uploaded = { ...seedCollection(), state: 'uploaded' as const };
    const lockedResult = await uploadSurveyCollection({
      eventId: 9,
      token: 'tok',
      batchId: uploaded.batchId,
      repository: new FakeRepository([uploaded]),
      api,
    });
    expect(lockedResult.outcome).toBe('already_uploaded');

    const busy = { ...seedCollection(), state: 'uploading' as const };
    const busyResult = await uploadSurveyCollection({
      eventId: 9,
      token: 'tok',
      batchId: busy.batchId,
      repository: new FakeRepository([busy]),
      api,
    });
    expect(busyResult.outcome).toBe('busy');
    expect(api.upload).not.toHaveBeenCalled();
  });
});
