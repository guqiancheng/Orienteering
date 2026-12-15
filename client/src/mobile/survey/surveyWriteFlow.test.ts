import { describe, expect, it } from 'vitest';
import {
  INTERRUPTED_UPLOAD_NOTICE,
  SURVEY_STORE_KEY,
  appendSurveyPoint,
  createMemorySurveyKeyValueStore,
  createSurveyCollection,
  createSurveyCollectionsRepository,
  serializeSurveyStore,
  updateSurveyPointNote,
  type SurveyCollectionRecord,
  type SurveyFixInput,
  type SurveyKeyValueStore,
} from '../../shared/storage/surveyStore';
import {
  capturePointIntoLatest,
  createSurveyWriteLock,
  prepareSurveyCollections,
  recapturePointIntoLatest,
  setReferenceIntoLatest,
} from './surveyWriteFlow';

const SERVER = 'http://192.168.1.10:8000';
const SERVER_B = 'http://10.0.0.5:9000';

function fix(lngWgs84 = 121.6, latWgs84 = 31.3): SurveyFixInput {
  return { lngWgs84, latWgs84, accuracyM: 4, capturedAtDevice: 1_700_000_000_000 };
}

function seedCollection(serverKey: string | null = SERVER, eventId = 7): SurveyCollectionRecord {
  return createSurveyCollection([], eventId, { serverKey, now: 1_000 }).collection;
}

function withPoint(): SurveyCollectionRecord {
  const created = seedCollection();
  return appendSurveyPoint([created], created.batchId, fix(121.5, 31.2), 2_000).collections[0];
}

function uploadReceipt(collection: SurveyCollectionRecord): SurveyCollectionRecord {
  return {
    ...collection,
    state: 'uploaded',
    receipt: {
      collectionId: 42,
      contentSha256: 'sha-42',
      pointCount: collection.points.length,
      serverCreatedAt: 3_000,
      uploadedAt: 4_000,
      deduplicated: false,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(initial: SurveyCollectionRecord[], options: { failSet?: boolean } = {}) {
  const memory = createMemorySurveyKeyValueStore(
    initial.length > 0 ? { [SURVEY_STORE_KEY]: serializeSurveyStore(initial) } : {},
  );
  let setCalls = 0;
  const store: SurveyKeyValueStore = {
    get: (key) => memory.get(key),
    set: async (key, value) => {
      if (options.failSet) throw new Error('disk full');
      setCalls += 1;
      await memory.set(key, value);
    },
  };
  const repository = createSurveyCollectionsRepository(store);
  return {
    repository,
    saves: () => setCalls,
    replace: (next: SurveyCollectionRecord[]) => repository.save(next),
    load: () => repository.load(),
  };
}

describe('survey write flow', () => {
  it('stops a pending capture when the collection finished uploading meanwhile', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<SurveyFixInput>();
    const run = pending.promise.then((value) =>
      capturePointIntoLatest(env.repository, collection.batchId, value),
    );

    // The upload completes while the 15 s location fix is still pending.
    await env.replace([uploadReceipt(collection)]);
    const savesBeforeResolve = env.saves();
    pending.resolve(fix());

    const outcome = await run;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('locked');
    expect(env.saves()).toBe(savesBeforeResolve);
    const stored = (await env.load())[0];
    expect(stored.state).toBe('uploaded');
    expect(stored.points).toHaveLength(1);
    expect(stored.receipt?.collectionId).toBe(42);
  });

  it('applies the capture to the latest snapshot so a note saved meanwhile survives', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<SurveyFixInput>();
    const run = pending.promise.then((value) =>
      capturePointIntoLatest(env.repository, collection.batchId, value),
    );

    await env.repository.update((latest) => {
      const updated = updateSurveyPointNote(
        latest,
        collection.batchId,
        collection.points[0].clientPointId,
        '桥下',
        2_500,
      );
      return { collections: updated.collections, result: updated };
    });
    const savesBeforeResolve = env.saves();
    pending.resolve(fix());

    const outcome = await run;
    expect(outcome.status).toBe('ok');
    const stored = (await env.load())[0];
    expect(stored.points).toHaveLength(2);
    expect(stored.points[0].note).toBe('桥下');
    expect(stored.points[1].seq).toBe(2);
    expect(env.saves()).toBe(savesBeforeResolve + 1);
  });

  it('never resurrects a collection deleted while the fix was pending', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<SurveyFixInput>();
    const run = pending.promise.then((value) =>
      capturePointIntoLatest(env.repository, collection.batchId, value),
    );

    await env.replace([]);
    const savesBeforeResolve = env.saves();
    pending.resolve(fix());

    const outcome = await run;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('not_found');
    expect(env.saves()).toBe(savesBeforeResolve);
    expect(await env.load()).toHaveLength(0);
  });

  it('rejects a delayed re-capture once the collection is uploaded', async () => {
    const collection = withPoint();
    const env = setup([uploadReceipt(collection)]);

    const outcome = await recapturePointIntoLatest(
      env.repository,
      collection.batchId,
      collection.points[0].clientPointId,
      fix(),
    );

    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('locked');
    expect(env.saves()).toBe(0);
    expect((await env.load())[0].points[0].latWgs84).toBe(collection.points[0].latWgs84);
  });

  it('rejects a reference image picked before the collection was uploaded', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<{ file: string; mimeType: string; addedAt: number }>();
    const run = pending.promise.then((reference) =>
      setReferenceIntoLatest(env.repository, collection.batchId, reference),
    );

    await env.replace([uploadReceipt(collection)]);
    const savesBeforeResolve = env.saves();
    pending.resolve({ file: 'survey/ref.jpg', mimeType: 'image/jpeg', addedAt: 6_000 });

    const outcome = await run;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('locked');
    expect(env.saves()).toBe(savesBeforeResolve);
    const stored = (await env.load())[0];
    expect(stored.referenceImage).toBeNull();
    expect(stored.state).toBe('uploaded');
  });

  it('reports a local save failure without claiming the point was stored', async () => {
    const collection = withPoint();
    const env = setup([collection], { failSet: true });

    const outcome = await capturePointIntoLatest(env.repository, collection.batchId, fix());

    expect(outcome.status).toBe('persist_failed');
    expect(env.saves()).toBe(0);
    expect((await env.load())[0].points).toHaveLength(1);
  });

  it('keeps the capture and reference picker mutually exclusive', () => {
    const lock = createSurveyWriteLock();
    expect(lock.isBusy()).toBe(false);
    expect(lock.tryEnter()).toBe(true);
    expect(lock.isBusy()).toBe(true);
    expect(lock.tryEnter()).toBe(false);
    lock.leave();
    expect(lock.isBusy()).toBe(false);
    expect(lock.tryEnter()).toBe(true);
  });

  it('continues editing an unassigned collection without adopting it on server change', async () => {
    const legacy = { ...withPoint(), serverKey: null };
    const otherEvent = { ...seedCollection(SERVER_B, 8), serverKey: null };
    const env = setup([legacy, otherEvent]);

    for (const serverKey of [SERVER, SERVER_B]) {
      const prepared = await prepareSurveyCollections({ repository: env.repository, eventId: 7, serverKey });
      expect(prepared.eventCollections).toEqual([legacy]);
    }
    expect(env.saves()).toBe(0);
    expect((await capturePointIntoLatest(env.repository, legacy.batchId, fix())).status).toBe('ok');
    expect((await env.load())[0]).toMatchObject({ serverKey: null, points: expect.any(Array) });
  });

  it('distinguishes active uploads from process-restart interrupted records on load', async () => {
    const activeA: SurveyCollectionRecord = { ...withPoint(), state: 'uploading' };
    const crashedB: SurveyCollectionRecord = {
      ...seedCollection(SERVER_B, 7),
      state: 'uploading',
    };
    const env = setup([activeA, crashedB]);

    const prepared = await prepareSurveyCollections({
      repository: env.repository,
      eventId: 7,
      serverKey: SERVER,
      isUploadActive: (collection) => collection.batchId === activeA.batchId,
    });

    expect(prepared.hadInterrupted).toBe(false);
    const loaded = await env.load();
    expect(loaded.find((c) => c.batchId === activeA.batchId)?.state).toBe('uploading');
    const recoveredB = loaded.find((c) => c.batchId === crashedB.batchId);
    expect(recoveredB?.state).toBe('local');
    expect(recoveredB?.lastError).toBe(INTERRUPTED_UPLOAD_NOTICE);

    // After a process restart (no active upload), the remaining uploading record recovers.
    const restarted = await prepareSurveyCollections({
      repository: env.repository,
      eventId: 7,
      serverKey: SERVER,
      isUploadActive: () => false,
    });
    expect(restarted.hadInterrupted).toBe(true);
    const afterRestart = (await env.load()).find((c) => c.batchId === activeA.batchId);
    expect(afterRestart?.state).toBe('local');
    expect(afterRestart?.lastError).toBe(INTERRUPTED_UPLOAD_NOTICE);
  });
});
