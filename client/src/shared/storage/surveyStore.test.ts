import { describe, expect, it } from 'vitest';
import {
  INTERRUPTED_UPLOAD_NOTICE,
  SURVEY_MAX_POINTS,
  SURVEY_STORE_KEY,
  SURVEY_STORE_VERSION,
  appendSurveyPoint,
  beginSurveyUpload,
  bindLegacySurveyCollections,
  buildSurveyUploadPayload,
  completeSurveyUpload,
  copySurveyCollection,
  createMemorySurveyKeyValueStore,
  createSurveyBatchId,
  createSurveyCollection,
  createSurveyCollectionsRepository,
  createSurveyPointId,
  deleteSurveyPoint,
  failSurveyUpload,
  getSharedSurveyCollectionsRepository,
  isSurveyCollectionOnServer,
  normalizeSurveyServerKey,
  parseSurveyStore,
  recaptureSurveyPoint,
  recoverInterruptedUpload,
  renameSurveyCollection,
  selectSurveyCollections,
  serializeSurveyStore,
  updateSurveyPointNote,
  type SurveyCollectionRecord,
  type SurveyKeyValueStore,
} from './surveyStore';

function seedCollection(eventId = 7): SurveyCollectionRecord {
  return createSurveyCollection([], eventId, { now: 1_000 }).collection;
}

function withPoint(eventId = 7): SurveyCollectionRecord {
  const created = seedCollection(eventId);
  const result = appendSurveyPoint(
    [created],
    created.batchId,
    {
      lngWgs84: 121.123456,
      latWgs84: 31.234567,
      accuracyM: 4.5,
      capturedAtDevice: 1_700_000_000_000,
      note: ' 桥下  ',
    },
    2_000,
  );
  return result.collections[0];
}

describe('survey collection store', () => {
  it('creates contract-valid batch and point ids', () => {
    const batch = createSurveyBatchId();
    const point = createSurveyPointId();
    expect(batch).toMatch(/^[a-z0-9][a-z0-9._-]{7,127}$/);
    expect(point).toMatch(/^[a-z0-9][a-z0-9._-]{7,127}$/);
    expect(point.startsWith('pt-')).toBe(true);
  });

  it('creates collections with sequential default names and contiguous seq', () => {
    const first = createSurveyCollection([], 7, { now: 1_000 });
    const second = createSurveyCollection(first.collections, 7, { now: 2_000 });
    expect(first.collection.name).toBe('采集集合 1');
    expect(second.collection.name).toBe('采集集合 2');
    expect(second.collection.state).toBe('local');
    expect(second.collection.points).toEqual([]);

    const appended = appendSurveyPoint(
      second.collections,
      second.collection.batchId,
      { lngWgs84: 1, latWgs84: 2, accuracyM: 3, capturedAtDevice: 4 },
      3_000,
    );
    expect(appended.ok).toBe(true);
    expect(appended.collections[1].points[0].seq).toBe(1);
  });

  it('keeps client_point_id and seq when re-capturing a point', () => {
    const collection = withPoint();
    const point = collection.points[0];
    const result = recaptureSurveyPoint(
      [collection],
      collection.batchId,
      point.clientPointId,
      { lngWgs84: 122, latWgs84: 32, accuracyM: 3, capturedAtDevice: 9_000 },
      4_000,
    );
    expect(result.ok).toBe(true);
    const updated = result.collections[0].points[0];
    expect(updated.clientPointId).toBe(point.clientPointId);
    expect(updated.seq).toBe(point.seq);
    expect(updated.lngWgs84).toBe(122);
    expect(updated.note).toBe('桥下');
  });

  it('renumbers seq after deleting a point and rejects locked edits', () => {
    let collection = withPoint();
    collection = appendSurveyPoint(
      [collection],
      collection.batchId,
      { lngWgs84: 3, latWgs84: 4, accuracyM: null, capturedAtDevice: null },
      3_000,
    ).collections[0];
    expect(collection.points).toHaveLength(2);

    const deleted = deleteSurveyPoint(
      [collection],
      collection.batchId,
      collection.points[0].clientPointId,
      4_000,
    );
    expect(deleted.ok).toBe(true);
    expect(deleted.collections[0].points).toHaveLength(1);
    expect(deleted.collections[0].points[0].seq).toBe(1);

    const uploaded = completeSurveyUpload(
      [collection],
      collection.batchId,
      {
        collectionId: 1,
        contentSha256: 'abc',
        pointCount: 2,
        serverCreatedAt: 1,
        uploadedAt: 5_000,
        deduplicated: false,
      },
      5_000,
    ).collections[0];
    const lockedRename = renameSurveyCollection([uploaded], uploaded.batchId, '新名字');
    expect(lockedRename.ok).toBe(false);
    expect(lockedRename.reason).toBe('locked');
    const lockedNote = updateSurveyPointNote(
      [uploaded],
      uploaded.batchId,
      uploaded.points[0].clientPointId,
      'x',
    );
    expect(lockedNote.ok).toBe(false);
  });

  it('trims and caps notes, and enforces the point limit', () => {
    const collection = withPoint();
    const trimmed = updateSurveyPointNote(
      [collection],
      collection.batchId,
      collection.points[0].clientPointId,
      '   ',
    );
    expect(trimmed.collections[0].points[0].note).toBeNull();

    let many = collection;
    for (let index = collection.points.length; index < SURVEY_MAX_POINTS; index += 1) {
      many = appendSurveyPoint(
        [many],
        many.batchId,
        { lngWgs84: 1, latWgs84: 1, accuracyM: null, capturedAtDevice: null },
        index,
      ).collections[0];
    }
    expect(many.points).toHaveLength(SURVEY_MAX_POINTS);
    const overflow = appendSurveyPoint(
      [many],
      many.batchId,
      { lngWgs84: 1, latWgs84: 1, accuracyM: null, capturedAtDevice: null },
      9_000,
    );
    expect(overflow.ok).toBe(false);
    expect(overflow.reason).toBe('limit');
  });

  it('copies an uploaded collection into a new local batch with fresh point ids', () => {
    const source = withPoint();
    const uploaded = completeSurveyUpload(
      [source],
      source.batchId,
      {
        collectionId: 5,
        contentSha256: 'sha',
        pointCount: 1,
        serverCreatedAt: 1,
        uploadedAt: 2,
        deduplicated: false,
      },
      2,
    ).collections[0];
    const copied = copySurveyCollection([uploaded], uploaded.batchId, { now: 3_000 });
    expect(copied.collection).not.toBeNull();
    const copy = copied.collection!;
    expect(copy.batchId).not.toBe(uploaded.batchId);
    expect(copy.state).toBe('local');
    expect(copy.receipt).toBeNull();
    expect(copy.name).toBe('采集集合 1 副本');
    expect(copy.points[0].clientPointId).not.toBe(uploaded.points[0].clientPointId);
    expect(copy.points[0].lngWgs84).toBe(uploaded.points[0].lngWgs84);
  });

  it('recovers an interrupted upload without dropping points', () => {
    const collection = withPoint();
    const uploading: SurveyCollectionRecord = { ...collection, state: 'uploading' };
    const recovered = recoverInterruptedUpload(uploading);
    expect(recovered.state).toBe('local');
    expect(recovered.lastError).toBe(INTERRUPTED_UPLOAD_NOTICE);
    expect(recovered.points).toEqual(collection.points);
  });

  it('round-trips through Preferences-compatible storage and survives corrupt JSON', async () => {
    const store = createMemorySurveyKeyValueStore();
    const repository = createSurveyCollectionsRepository(store);
    const collection = withPoint();
    await repository.save([collection]);

    const raw = store.dump()[SURVEY_STORE_KEY];
    expect(parseSurveyStore(raw)).toHaveLength(1);
    expect(parseSurveyStore(raw)[0].points).toHaveLength(1);

    const reloaded = await repository.load();
    expect(reloaded[0].batchId).toBe(collection.batchId);
    expect(reloaded[0].points[0].latWgs84).toBe(collection.points[0].latWgs84);

    expect(parseSurveyStore('{not-json')).toEqual([]);
    expect(parseSurveyStore(JSON.stringify({ version: 1, collections: [{ bad: true }] }))).toEqual([]);
    expect(parseSurveyStore(serializeSurveyStore([]))).toEqual([]);
  });

  it('keeps an interrupted marker on load so the page owns the recovery write', async () => {
    const store = createMemorySurveyKeyValueStore();
    const repository = createSurveyCollectionsRepository(store);
    const uploading: SurveyCollectionRecord = { ...withPoint(), state: 'uploading' };
    await repository.save([uploading]);

    const loaded = await repository.load();
    expect(loaded[0].state).toBe('uploading');
    const recovered = recoverInterruptedUpload(loaded[0]);
    expect(recovered.state).toBe('local');
    expect(recovered.lastError).toBe(INTERRUPTED_UPLOAD_NOTICE);
  });

  it('builds a sanitized upload payload that reuses the stored batch id', () => {
    let collection = withPoint();
    collection = appendSurveyPoint(
      [collection],
      collection.batchId,
      {
        lngWgs84: 1,
        latWgs84: 2,
        accuracyM: 5_000,
        capturedAtDevice: -1,
        note: 'x'.repeat(600),
      },
      3_000,
    ).collections[0];

    const plan = buildSurveyUploadPayload(collection);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.payload.batch_id).toBe(collection.batchId);
    expect(plan.payload.name).toBe(collection.name);
    expect(plan.payload.points).toHaveLength(2);
    expect(plan.payload.points.map((point) => point.seq)).toEqual([1, 2]);
    expect(plan.payload.points[0].note).toBe('桥下');
    expect(plan.payload.points[1].accuracy_m).toBeNull();
    expect(plan.payload.points[1].captured_at_device).toBeNull();
    expect(plan.payload.points[1].note).toHaveLength(500);

    const empty = createSurveyCollection([], 7).collection;
    const emptyPlan = buildSurveyUploadPayload(empty);
    expect(emptyPlan.ok).toBe(false);

    const failed = failSurveyUpload([collection], collection.batchId, '离线', 4_000);
    expect(failed.collections[0].state).toBe('local');
    expect(failed.collections[0].lastError).toBe('离线');
  });

  it('isolates collections of the same numeric event id by server namespace', () => {
    const serverA = 'http://192.168.1.10:8000';
    const serverB = 'http://10.0.0.5:9000';
    const a = createSurveyCollection([], 7, { serverKey: serverA }).collection;
    const b = createSurveyCollection([], 7, { serverKey: serverB }).collection;
    const both = [a, b];

    expect(
      selectSurveyCollections(both, 7, serverA).map((collection) => collection.batchId),
    ).toEqual([a.batchId]);
    expect(
      selectSurveyCollections(both, 7, serverB).map((collection) => collection.batchId),
    ).toEqual([b.batchId]);
    // 切回原服务器仍能看到原集合，另一台服务器的数据也不会被删除。
    expect(both).toHaveLength(2);
    expect(isSurveyCollectionOnServer(a, serverA)).toBe(true);
    expect(isSurveyCollectionOnServer(a, serverB)).toBe(false);
    expect(selectSurveyCollections(both, 8, serverA)).toEqual([]);
  });

  it('adopts v1 records without a server key exactly once', () => {
    const legacy: SurveyCollectionRecord = { ...withPoint(), serverKey: null };
    const bound = bindLegacySurveyCollections([legacy], 'http://192.168.1.10:8000');
    expect(bound.bound).toBe(1);
    expect(bound.collections[0].serverKey).toBe('http://192.168.1.10:8000');
    expect(bindLegacySurveyCollections(bound.collections, 'http://10.0.0.5:9000').bound).toBe(0);
  });

  it('normalizes server keys and keeps them across v2 storage round-trips', () => {
    expect(normalizeSurveyServerKey(' HTTP://192.168.1.10:8000/// ')).toBe(
      'http://192.168.1.10:8000',
    );
    expect(normalizeSurveyServerKey(null)).toBe('');

    const key = 'http://192.168.1.10:8000';
    const created = createSurveyCollection([], 7, { serverKey: key, now: 1_000 }).collection;
    const raw = serializeSurveyStore([created]);
    expect(JSON.parse(raw).version).toBe(SURVEY_STORE_VERSION);
    expect(parseSurveyStore(raw)[0].serverKey).toBe(key);

    const copied = copySurveyCollection(
      completeSurveyUpload([created], created.batchId, {
        collectionId: 1,
        contentSha256: 'sha',
        pointCount: 0,
        serverCreatedAt: 1,
        uploadedAt: 2,
        deduplicated: false,
      }).collections,
      created.batchId,
    ).collection!;
    expect(copied.serverKey).toBe(key);

    // v1 payloads have no serverKey yet: readable, unbound, adopted on first load.
    const v1Record: Record<string, unknown> = { ...created };
    delete v1Record.serverKey;
    const legacyRaw = JSON.stringify({ version: 1, collections: [v1Record] });
    expect(parseSurveyStore(legacyRaw)[0].serverKey).toBeNull();
  });

  it('serializes concurrent repository updates and notifies subscribers only after persistence', async () => {
    const inner = createMemorySurveyKeyValueStore();
    let failNextSet = false;
    const delayedStore: SurveyKeyValueStore = {
      async get(key) {
        await Promise.resolve();
        return inner.get(key);
      },
      async set(key, value) {
        await Promise.resolve();
        if (failNextSet) {
          failNextSet = false;
          throw new Error('disk full');
        }
        await inner.set(key, value);
      },
    };
    const repository = createSurveyCollectionsRepository(delayedStore);
    const notifications: number[] = [];
    const unsubscribe = repository.subscribe((items) => {
      notifications.push(items.length);
    });

    const p1 = repository.update((current) => {
      const created = createSurveyCollection(current, 7, { serverKey: 'http://a' });
      return { collections: created.collections, result: created.collection.batchId };
    });
    const p2 = repository.update((current) => {
      const created = createSurveyCollection(current, 7, { serverKey: 'http://b' });
      return { collections: created.collections, result: created.collection.batchId };
    });
    await Promise.all([p1, p2]);

    expect(await repository.load()).toHaveLength(2);
    expect(notifications).toEqual([1, 2]);

    failNextSet = true;
    await expect(
      repository.update((current) => {
        const created = createSurveyCollection(current, 7, { serverKey: 'http://c' });
        return { collections: created.collections, result: created.collection };
      }),
    ).rejects.toThrow('disk full');
    expect(await repository.load()).toHaveLength(2);
    expect(notifications).toEqual([1, 2]);

    unsubscribe();
    expect(getSharedSurveyCollectionsRepository()).toBe(getSharedSurveyCollectionsRepository());
  });

  it('matches upload state transitions strictly by serverKey, eventId, and batchId when given a target', () => {
    const base = createSurveyCollection([], 7, { serverKey: 'http://server-a', now: 1_000 }).collection;
    const sameBatchOtherServer: SurveyCollectionRecord = {
      ...base,
      serverKey: 'http://server-b',
    };
    const sameBatchOtherEvent: SurveyCollectionRecord = {
      ...base,
      eventId: 8,
    };
    const list = [base, sameBatchOtherServer, sameBatchOtherEvent];
    const target = { batchId: base.batchId, eventId: 7, serverKey: 'http://server-a' };

    const begun = beginSurveyUpload(list, target, 2_000);
    expect(begun.collections[0].state).toBe('uploading');
    expect(begun.collections[1].state).toBe('local');
    expect(begun.collections[2].state).toBe('local');

    const completed = completeSurveyUpload(
      begun.collections,
      target,
      {
        collectionId: 11,
        contentSha256: 'sha',
        pointCount: 0,
        serverCreatedAt: 1,
        uploadedAt: 3_000,
        deduplicated: false,
      },
      3_000,
    );
    expect(completed.collections[0].state).toBe('uploaded');
    expect(completed.collections[1].state).toBe('local');
    expect(completed.collections[2].state).toBe('local');

    const failed = failSurveyUpload(begun.collections, target, 'timeout', 4_000);
    expect(failed.collections[0].state).toBe('local');
    expect(failed.collections[0].lastError).toBe('timeout');
    expect(failed.collections[1].lastError).toBeNull();
    expect(failed.collections[2].lastError).toBeNull();
  });
});
