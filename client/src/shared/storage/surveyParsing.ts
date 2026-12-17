import {
  SURVEY_MAX_NAME_LENGTH,
  SURVEY_MAX_NOTE_LENGTH,
  SURVEY_STORE_VERSION,
  type SurveyCollectionRecord,
  type SurveyCollectionState,
  type SurveyCollectionTarget,
  type SurveyPointRecord,
  type SurveyReferenceImageRecord,
  type SurveyUploadReceipt,
} from './surveyTypes';

const SURVEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,127}$/;

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function randomHex(length: number): string {
  const bytes = randomBytes(Math.ceil(length / 2));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, length);
}

function defaultUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID().toLowerCase();
  }
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `batch_id` must satisfy the shared `SurveyBatchId` contract (lowercase, 8+ chars). */
export function createSurveyBatchId(uuid: () => string = defaultUuid): string {
  const candidate = uuid().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (SURVEY_ID_PATTERN.test(candidate)) return candidate;
  return `batch-${randomHex(32)}`;
}

/** Stable point id; re-capturing a point keeps it so a reloaded marker can be paired. */
export function createSurveyPointId(uuid: () => string = defaultUuid): string {
  const candidate = `pt-${uuid().toLowerCase().replace(/[^a-z0-9._-]/g, '')}`;
  if (SURVEY_ID_PATTERN.test(candidate)) return candidate;
  return `pt-${Date.now().toString(36)}-${randomHex(6)}`;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function asNote(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, SURVEY_MAX_NOTE_LENGTH) : null;
}

export function asName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, SURVEY_MAX_NAME_LENGTH) : fallback;
}

function parsePoint(value: unknown): SurveyPointRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<SurveyPointRecord>;
  if (typeof raw.clientPointId !== 'string' || !raw.clientPointId) return null;
  if (!isFiniteNumber(raw.seq) || !Number.isInteger(raw.seq) || raw.seq < 0) return null;
  if (!isFiniteNumber(raw.lngWgs84) || raw.lngWgs84 < -180 || raw.lngWgs84 > 180) return null;
  if (!isFiniteNumber(raw.latWgs84) || raw.latWgs84 < -90 || raw.latWgs84 > 90) return null;
  return {
    clientPointId: raw.clientPointId,
    seq: raw.seq,
    lngWgs84: raw.lngWgs84,
    latWgs84: raw.latWgs84,
    accuracyM: isFiniteNumber(raw.accuracyM) && raw.accuracyM >= 0 ? raw.accuracyM : null,
    capturedAtDevice:
      isFiniteNumber(raw.capturedAtDevice) && raw.capturedAtDevice >= 0
        ? Math.round(raw.capturedAtDevice)
        : null,
    note: asNote(raw.note),
  };
}

function parseReferenceImage(value: unknown): SurveyReferenceImageRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<SurveyReferenceImageRecord>;
  if (typeof raw.file !== 'string' || !raw.file) return null;
  return {
    file: raw.file,
    mimeType: typeof raw.mimeType === 'string' && raw.mimeType ? raw.mimeType : 'image/jpeg',
    addedAt: isFiniteNumber(raw.addedAt) ? raw.addedAt : 0,
  };
}

function parseReceipt(value: unknown): SurveyUploadReceipt | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<SurveyUploadReceipt>;
  if (!isFiniteNumber(raw.collectionId) || raw.collectionId < 1) return null;
  return {
    collectionId: raw.collectionId,
    contentSha256: typeof raw.contentSha256 === 'string' ? raw.contentSha256 : '',
    pointCount: isFiniteNumber(raw.pointCount) ? raw.pointCount : 0,
    serverCreatedAt: isFiniteNumber(raw.serverCreatedAt) ? raw.serverCreatedAt : 0,
    uploadedAt: isFiniteNumber(raw.uploadedAt) ? raw.uploadedAt : 0,
    deduplicated: raw.deduplicated === true,
  };
}

function parseCollection(value: unknown): SurveyCollectionRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<SurveyCollectionRecord>;
  if (typeof raw.batchId !== 'string' || !SURVEY_ID_PATTERN.test(raw.batchId)) return null;
  if (!isFiniteNumber(raw.eventId) || !Number.isSafeInteger(raw.eventId) || raw.eventId < 1) {
    return null;
  }
  const state: SurveyCollectionState =
    raw.state === 'uploading' || raw.state === 'uploaded' ? raw.state : 'local';
  const points = Array.isArray(raw.points)
    ? raw.points.map(parsePoint).filter((point): point is SurveyPointRecord => point !== null)
    : [];
  return {
    batchId: raw.batchId,
    eventId: raw.eventId,
    serverKey:
      typeof raw.serverKey === 'string' ? normalizeSurveyServerKey(raw.serverKey) : null,
    name: asName(raw.name, '采集集合'),
    state,
    points,
    referenceImage: parseReferenceImage(raw.referenceImage),
    createdAt: isFiniteNumber(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: isFiniteNumber(raw.updatedAt) ? raw.updatedAt : 0,
    receipt: parseReceipt(raw.receipt),
    lastError: typeof raw.lastError === 'string' && raw.lastError ? raw.lastError : null,
  };
}

export function parseSurveyStore(raw: string | null): SurveyCollectionRecord[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { collections?: unknown }).collections)
        ? (parsed as { collections: unknown[] }).collections
        : [];
    return list.map(parseCollection).filter((item): item is SurveyCollectionRecord => item !== null);
  } catch {
    return [];
  }
}

export function serializeSurveyStore(collections: readonly SurveyCollectionRecord[]): string {
  return JSON.stringify({ version: SURVEY_STORE_VERSION, collections });
}

/**
 * Server namespace key: the normalized base URL. Event ids are per-server, so
 * every persisted collection carries this key and the page filters by it.
 */
export function normalizeSurveyServerKey(raw: string | null | undefined): string {
  let normalized = (raw ?? '').trim().toLowerCase();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isSurveyCollectionOnServer(
  collection: SurveyCollectionRecord,
  serverKey: string,
): boolean {
  return collection.serverKey !== null && collection.serverKey === serverKey;
}

export function selectSurveyCollections(
  collections: readonly SurveyCollectionRecord[],
  eventId: number | null,
  serverKey: string,
): SurveyCollectionRecord[] {
  if (eventId === null) return [];
  return collections.filter(
    (collection) =>
      collection.eventId === eventId && isSurveyCollectionOnServer(collection, serverKey),
  );
}

/**
 * v1 records have no `serverKey`; they are adopted by the server active on the
 * first v2 start. IMG-3 R1 never shipped, so no field data depends on the old
 * event-id-only grouping.
 */
export function bindLegacySurveyCollections(
  collections: readonly SurveyCollectionRecord[],
  serverKey: string,
): { collections: SurveyCollectionRecord[]; bound: number } {
  let bound = 0;
  const next = collections.map((collection) => {
    if (collection.serverKey !== null) return collection;
    bound += 1;
    return { ...collection, serverKey };
  });
  return { collections: next, bound };
}

export function surveyCollectionTargetKey(target: SurveyCollectionTarget): string {
  return `${target.serverKey ?? ''}\u0000${target.eventId}\u0000${target.batchId}`;
}

export function isSameSurveyCollectionTarget(
  collection: SurveyCollectionRecord,
  target: SurveyCollectionTarget,
): boolean {
  return (
    collection.batchId === target.batchId &&
    collection.eventId === target.eventId &&
    collection.serverKey === target.serverKey
  );
}
