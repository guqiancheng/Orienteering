import {
  asName,
  asNote,
  createSurveyBatchId,
  createSurveyPointId,
  isFiniteNumber,
  isSameSurveyCollectionTarget,
} from './surveyParsing';
import {
  SURVEY_MAX_NAME_LENGTH,
  SURVEY_MAX_NOTE_LENGTH,
  SURVEY_MAX_POINTS,
  type CopySurveyCollectionOptions,
  type CreateSurveyCollectionOptions,
  type NewSurveyPointInput,
  type SurveyCollectionRecord,
  type SurveyCollectionTarget,
  type SurveyFixInput,
  type SurveyMutationResult,
  type SurveyPointRecord,
  type SurveyReferenceImageRecord,
  type SurveyUploadPlan,
  type SurveyUploadReceipt,
} from './surveyTypes';

export const INTERRUPTED_UPLOAD_NOTICE =
  '重启时发现上次上传未收到服务器回执，已恢复为未上传。采集内容完整，可直接重试同一批次。';

/** A crash mid-upload leaves `uploading`; restart must not strand the collection. */
export function recoverInterruptedUpload(
  collection: SurveyCollectionRecord,
): SurveyCollectionRecord {
  if (collection.state !== 'uploading') return collection;
  return {
    ...collection,
    state: 'local',
    lastError: INTERRUPTED_UPLOAD_NOTICE,
    updatedAt: collection.updatedAt,
  };
}

export function isSurveyCollectionEditable(collection: SurveyCollectionRecord): boolean {
  return collection.state === 'local';
}

function matchesCollectionTarget(
  collection: SurveyCollectionRecord,
  target: string | SurveyCollectionTarget,
): boolean {
  return typeof target === 'string'
    ? collection.batchId === target
    : isSameSurveyCollectionTarget(collection, target);
}

function replaceCollection(
  collections: readonly SurveyCollectionRecord[],
  target: string | SurveyCollectionTarget,
  update: (collection: SurveyCollectionRecord) => SurveyCollectionRecord,
): SurveyCollectionRecord[] {
  return collections.map((collection) =>
    matchesCollectionTarget(collection, target) ? update(collection) : collection,
  );
}

function nextSurveyCollectionName(
  collections: readonly SurveyCollectionRecord[],
  eventId: number,
): string {
  const used = new Set(
    collections
      .filter((collection) => collection.eventId === eventId)
      .map((collection) => collection.name),
  );
  let index = 1;
  while (used.has(`采集集合 ${index}`)) {
    index += 1;
  }
  return `采集集合 ${index}`;
}

export function createSurveyCollection(
  collections: readonly SurveyCollectionRecord[],
  eventId: number,
  options: CreateSurveyCollectionOptions = {},
): { collections: SurveyCollectionRecord[]; collection: SurveyCollectionRecord } {
  const now = options.now ?? Date.now();
  const collection: SurveyCollectionRecord = {
    batchId: createSurveyBatchId(),
    eventId,
    serverKey: options.serverKey ?? null,
    name: asName(options.name, nextSurveyCollectionName(collections, eventId)),
    state: 'local',
    points: (options.points ?? []).map((point, index) => ({ ...point, seq: index + 1 })),
    referenceImage: options.referenceImage ?? null,
    createdAt: now,
    updatedAt: now,
    receipt: null,
    lastError: null,
  };
  return { collections: [...collections, collection], collection };
}

export function renameSurveyCollection(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
  name: string,
  now: number = Date.now(),
): SurveyMutationResult {
  const target = collections.find((collection) => collection.batchId === batchId);
  if (!target) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (target.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  const trimmed = name.trim().slice(0, SURVEY_MAX_NAME_LENGTH);
  if (!trimmed) return { collections: [...collections], ok: false, reason: 'invalid_name' };
  return {
    collections: replaceCollection(collections, batchId, (collection) => ({
      ...collection,
      name: trimmed,
      updatedAt: now,
    })),
    ok: true,
  };
}

export function setSurveyReferenceImage(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
  referenceImage: SurveyReferenceImageRecord | null,
  now: number = Date.now(),
): SurveyMutationResult {
  const target = collections.find((collection) => collection.batchId === batchId);
  if (!target) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (target.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  return {
    collections: replaceCollection(collections, batchId, (collection) => ({
      ...collection,
      referenceImage,
      updatedAt: now,
    })),
    ok: true,
  };
}

export function appendSurveyPoint(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
  point: NewSurveyPointInput,
  now: number = Date.now(),
): SurveyMutationResult {
  const target = collections.find((collection) => collection.batchId === batchId);
  if (!target) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (target.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  if (target.points.length >= SURVEY_MAX_POINTS) {
    return { collections: [...collections], ok: false, reason: 'limit' };
  }
  const nextSeq = target.points.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
  const record: SurveyPointRecord = {
    clientPointId: createSurveyPointId(),
    seq: nextSeq,
    lngWgs84: point.lngWgs84,
    latWgs84: point.latWgs84,
    accuracyM: point.accuracyM,
    capturedAtDevice: point.capturedAtDevice,
    note: asNote(point.note),
  };
  return {
    collections: replaceCollection(collections, batchId, (collection) => ({
      ...collection,
      points: [...collection.points, record],
      updatedAt: now,
      lastError: null,
    })),
    ok: true,
  };
}

/** Re-capture keeps `client_point_id` and `seq`, only the position/time change. */
export function recaptureSurveyPoint(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
  clientPointId: string,
  fix: SurveyFixInput,
  now: number = Date.now(),
): SurveyMutationResult {
  const target = collections.find((collection) => collection.batchId === batchId);
  if (!target) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (target.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  if (!target.points.some((point) => point.clientPointId === clientPointId)) {
    return { collections: [...collections], ok: false, reason: 'not_found' };
  }
  return {
    collections: replaceCollection(collections, batchId, (collection) => ({
      ...collection,
      points: collection.points.map((point) =>
        point.clientPointId === clientPointId
          ? {
              ...point,
              lngWgs84: fix.lngWgs84,
              latWgs84: fix.latWgs84,
              accuracyM: fix.accuracyM,
              capturedAtDevice: fix.capturedAtDevice,
            }
          : point,
      ),
      updatedAt: now,
      lastError: null,
    })),
    ok: true,
  };
}

export function updateSurveyPointNote(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
  clientPointId: string,
  note: string,
  now: number = Date.now(),
): SurveyMutationResult {
  const target = collections.find((collection) => collection.batchId === batchId);
  if (!target) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (target.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  if (!target.points.some((point) => point.clientPointId === clientPointId)) {
    return { collections: [...collections], ok: false, reason: 'not_found' };
  }
  const trimmed = note.trim();
  if (trimmed.length > SURVEY_MAX_NOTE_LENGTH) {
    return { collections: [...collections], ok: false, reason: 'invalid_note' };
  }
  return {
    collections: replaceCollection(collections, batchId, (collection) => ({
      ...collection,
      points: collection.points.map((point) =>
        point.clientPointId === clientPointId ? { ...point, note: asNote(note) } : point,
      ),
      updatedAt: now,
    })),
    ok: true,
  };
}

export function deleteSurveyPoint(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
  clientPointId: string,
  now: number = Date.now(),
): SurveyMutationResult {
  const target = collections.find((collection) => collection.batchId === batchId);
  if (!target) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (target.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  if (!target.points.some((point) => point.clientPointId === clientPointId)) {
    return { collections: [...collections], ok: false, reason: 'not_found' };
  }
  return {
    collections: replaceCollection(collections, batchId, (collection) => ({
      ...collection,
      // Keep seq contiguous so the server-side ordering stays unambiguous.
      points: collection.points
        .filter((point) => point.clientPointId !== clientPointId)
        .map((point, index) => ({ ...point, seq: index + 1 })),
      updatedAt: now,
    })),
    ok: true,
  };
}

export function deleteSurveyCollection(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
): SurveyMutationResult {
  const target = collections.find((collection) => collection.batchId === batchId);
  if (!target) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (target.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  return {
    collections: collections.filter((collection) => collection.batchId !== batchId),
    ok: true,
  };
}

/**
 * An uploaded collection is read-only, so editing means copying it into a new
 * local collection with a fresh `batch_id` and fresh point ids.
 */
export function copySurveyCollection(
  collections: readonly SurveyCollectionRecord[],
  batchId: string,
  options: CopySurveyCollectionOptions = {},
): { collections: SurveyCollectionRecord[]; collection: SurveyCollectionRecord | null } {
  const source = collections.find((collection) => collection.batchId === batchId);
  if (!source) return { collections: [...collections], collection: null };
  const now = options.now ?? Date.now();
  const copy: SurveyCollectionRecord = {
    batchId: options.batchId ?? createSurveyBatchId(),
    eventId: source.eventId,
    serverKey: source.serverKey,
    name: asName(`${source.name} 副本`, nextSurveyCollectionName(collections, source.eventId)),
    state: 'local',
    points: source.points.map((point, index) => ({
      ...point,
      clientPointId: createSurveyPointId(),
      seq: index + 1,
    })),
    referenceImage: options.referenceImage ?? null,
    createdAt: now,
    updatedAt: now,
    receipt: null,
    lastError: null,
  };
  return { collections: [...collections, copy], collection: copy };
}

export function beginSurveyUpload(
  collections: readonly SurveyCollectionRecord[],
  target: string | SurveyCollectionTarget,
  now: number = Date.now(),
): SurveyMutationResult {
  const record = collections.find((collection) => matchesCollectionTarget(collection, target));
  if (!record) return { collections: [...collections], ok: false, reason: 'not_found' };
  if (record.state !== 'local') return { collections: [...collections], ok: false, reason: 'locked' };
  return {
    collections: replaceCollection(collections, target, (collection) => ({
      ...collection,
      state: 'uploading',
      lastError: null,
      updatedAt: now,
    })),
    ok: true,
  };
}

export function completeSurveyUpload(
  collections: readonly SurveyCollectionRecord[],
  target: string | SurveyCollectionTarget,
  receipt: SurveyUploadReceipt,
  now: number = Date.now(),
): SurveyMutationResult {
  const record = collections.find((collection) => matchesCollectionTarget(collection, target));
  if (!record) return { collections: [...collections], ok: false, reason: 'not_found' };
  return {
    collections: replaceCollection(collections, target, (collection) => ({
      ...collection,
      state: 'uploaded',
      receipt,
      lastError: null,
      updatedAt: now,
    })),
    ok: true,
  };
}

/** Any failure returns the collection to `local` without dropping a single point. */
export function failSurveyUpload(
  collections: readonly SurveyCollectionRecord[],
  target: string | SurveyCollectionTarget,
  message: string,
  now: number = Date.now(),
): SurveyMutationResult {
  const record = collections.find((collection) => matchesCollectionTarget(collection, target));
  if (!record) return { collections: [...collections], ok: false, reason: 'not_found' };
  return {
    collections: replaceCollection(collections, target, (collection) => ({
      ...collection,
      state: 'local',
      lastError: message,
      updatedAt: now,
    })),
    ok: true,
  };
}

function sanitizeAccuracy(value: number | null): number | null {
  if (!isFiniteNumber(value)) return null;
  if (value < 0 || value > 1000) return null;
  return value;
}

function sanitizeCapturedAt(value: number | null): number | null {
  if (!isFiniteNumber(value) || value < 0) return null;
  return Math.round(value);
}

/** Builds the idempotent upload body; retries reuse the stored `batch_id`. */
export function buildSurveyUploadPayload(collection: SurveyCollectionRecord): SurveyUploadPlan {
  if (collection.state !== 'local') {
    return { ok: false, error: '该采集集合已上传或正在上传，不能重复提交。' };
  }
  if (collection.points.length === 0) {
    return { ok: false, error: '请先采集至少一个点位再上传。' };
  }
  if (collection.points.length > SURVEY_MAX_POINTS) {
    return { ok: false, error: `单个采集集合最多 ${SURVEY_MAX_POINTS} 个点位。` };
  }
  const ordered = [...collection.points].sort((a, b) => a.seq - b.seq);
  return {
    ok: true,
    payload: {
      batch_id: collection.batchId,
      name: collection.name.trim() ? collection.name.trim().slice(0, SURVEY_MAX_NAME_LENGTH) : null,
      points: ordered.map((point, index) => ({
        client_point_id: point.clientPointId,
        seq: index + 1,
        lng_wgs84: point.lngWgs84,
        lat_wgs84: point.latWgs84,
        accuracy_m: sanitizeAccuracy(point.accuracyM),
        captured_at_device: sanitizeCapturedAt(point.capturedAtDevice),
        note: asNote(point.note),
      })),
    },
  };
}
