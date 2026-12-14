import { describe, expect, it } from 'vitest';
import {
  appendSurveyPoint,
  createSurveyCollection,
  updateSurveyPointNote,
  type SurveyCollectionRecord,
  type SurveyFixInput,
} from '../../shared/storage/surveyStore';
import {
  capturePointIntoLatest,
  createSurveyWriteLock,
  recapturePointIntoLatest,
  setReferenceIntoLatest,
} from './surveyWriteFlow';

const SERVER = 'http://192.168.1.10:8000';

function fix(lngWgs84 = 121.6, latWgs84 = 31.3): SurveyFixInput {
  return { lngWgs84, latWgs84, accuracyM: 4, capturedAtDevice: 1_700_000_000_000 };
}

function seedCollection(): SurveyCollectionRecord {
  return createSurveyCollection([], 7, { serverKey: SERVER, now: 1_000 }).collection;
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

function setup(initial: SurveyCollectionRecord[]) {
  let state = initial;
  const saves: SurveyCollectionRecord[][] = [];
  return {
    deps: {
      getCollections: () => state,
      persist: async (next: SurveyCollectionRecord[]) => {
        saves.push(next);
        state = next;
        return true;
      },
    },
    saves,
    replace(next: SurveyCollectionRecord[]) {
      state = next;
    },
    state: () => state,
  };
}

describe('survey write flow', () => {
  it('stops a pending capture when the collection finished uploading meanwhile', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<SurveyFixInput>();
    const run = pending.promise.then((value) =>
      capturePointIntoLatest(env.deps, collection.batchId, value),
    );

    // The upload completes while the 15 s location fix is still pending.
    env.replace([uploadReceipt(collection)]);
    pending.resolve(fix());

    const outcome = await run;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('locked');
    expect(env.saves).toHaveLength(0);
    const stored = env.state()[0];
    expect(stored.state).toBe('uploaded');
    expect(stored.points).toHaveLength(1);
    expect(stored.receipt?.collectionId).toBe(42);
  });

  it('applies the capture to the latest snapshot so a note saved meanwhile survives', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<SurveyFixInput>();
    const run = pending.promise.then((value) =>
      capturePointIntoLatest(env.deps, collection.batchId, value),
    );

    env.replace(
      updateSurveyPointNote(
        env.state(),
        collection.batchId,
        collection.points[0].clientPointId,
        '桥下',
        2_500,
      ).collections,
    );
    pending.resolve(fix());

    const outcome = await run;
    expect(outcome.status).toBe('ok');
    const stored = env.state()[0];
    expect(stored.points).toHaveLength(2);
    expect(stored.points[0].note).toBe('桥下');
    expect(stored.points[1].seq).toBe(2);
    expect(env.saves).toHaveLength(1);
  });

  it('never resurrects a collection deleted while the fix was pending', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<SurveyFixInput>();
    const run = pending.promise.then((value) =>
      capturePointIntoLatest(env.deps, collection.batchId, value),
    );

    env.replace([]);
    pending.resolve(fix());

    const outcome = await run;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('not_found');
    expect(env.saves).toHaveLength(0);
    expect(env.state()).toHaveLength(0);
  });

  it('rejects a delayed re-capture once the collection is uploaded', async () => {
    const collection = withPoint();
    const env = setup([uploadReceipt(collection)]);

    const outcome = await recapturePointIntoLatest(
      env.deps,
      collection.batchId,
      collection.points[0].clientPointId,
      fix(),
    );

    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('locked');
    expect(env.saves).toHaveLength(0);
    expect(env.state()[0].points[0].latWgs84).toBe(collection.points[0].latWgs84);
  });

  it('rejects a reference image picked before the collection was uploaded', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const pending = deferred<{ file: string; mimeType: string; addedAt: number }>();
    const run = pending.promise.then((reference) =>
      setReferenceIntoLatest(env.deps, collection.batchId, reference),
    );

    env.replace([uploadReceipt(collection)]);
    pending.resolve({ file: 'survey/ref.jpg', mimeType: 'image/jpeg', addedAt: 6_000 });

    const outcome = await run;
    expect(outcome.status).toBe('rejected');
    if (outcome.status === 'rejected') expect(outcome.reason).toBe('locked');
    expect(env.saves).toHaveLength(0);
    expect(env.state()[0].referenceImage).toBeNull();
    expect(env.state()[0].state).toBe('uploaded');
  });

  it('reports a local save failure without claiming the point was stored', async () => {
    const collection = withPoint();
    const env = setup([collection]);
    const deps = { ...env.deps, persist: async () => false };

    const outcome = await capturePointIntoLatest(deps, collection.batchId, fix());

    expect(outcome.status).toBe('persist_failed');
    expect(env.saves).toHaveLength(0);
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
});
