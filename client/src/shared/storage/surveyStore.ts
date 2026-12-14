import { Preferences } from '@capacitor/preferences';

/**
 * Offline survey collections of an IMAGE-mode draft event.
 *
 * Everything here is local-first: the only network call in the whole feature is
 * the explicit upload (see `uploadSurvey.ts`). The three persistent states are
 * `local` (never confirmed by the server), `uploading` (request in flight) and
 * `uploaded` (server receipt stored, collection locked read-only).
 */

export const SURVEY_STORE_KEY = 'orienteering.survey.collections.v1';
/** v2 adds the per-collection `serverKey` namespace; v1 payloads stay readable. */
export const SURVEY_STORE_VERSION = 2;
export const SURVEY_MAX_POINTS = 64;
export const SURVEY_MAX_NAME_LENGTH = 100;
export const SURVEY_MAX_NOTE_LENGTH = 500;

const SURVEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,127}$/;

export type SurveyCollectionState = 'local' | 'uploading' | 'uploaded';

export interface SurveyPointRecord {
  clientPointId: string;
  seq: number;
  lngWgs84: number;
  latWgs84: number;
  accuracyM: number | null;
  capturedAtDevice: number | null;
  note: string | null;
}

export interface SurveyReferenceImageRecord {
  /** Filesystem path relative to Directory.Data. */
  file: string;
  mimeType: string;
  addedAt: number;
}

export interface SurveyUploadReceipt {
  collectionId: number;
  contentSha256: string;
  pointCount: number;
  serverCreatedAt: number;
  uploadedAt: number;
  deduplicated: boolean;
}

export interface SurveyCollectionRecord {
  batchId: string;
  eventId: number;
  /**
   * Normalized base URL of the server this collection belongs to. Numeric event
   * ids are only unique per server, so switching LAN servers must not expose or
   * upload another server's collection. `null` only appears in v1 data.
   */
  serverKey: string | null;
  name: string;
  state: SurveyCollectionState;
  points: SurveyPointRecord[];
  referenceImage: SurveyReferenceImageRecord | null;
  createdAt: number;
  updatedAt: number;
  receipt: SurveyUploadReceipt | null;
  /** Last upload failure; kept so a restart still explains why the upload stopped. */
  lastError: string | null;
}

export interface SurveyUploadPointPayload {
  client_point_id: string;
  seq: number;
  lng_wgs84: number;
  lat_wgs84: number;
  accuracy_m: number | null;
  captured_at_device: number | null;
  note: string | null;
}

export interface SurveyUploadPayload {
  batch_id: string;
  name: string | null;
  points: SurveyUploadPointPayload[];
}

export interface SurveyKeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export function createPreferencesSurveyKeyValueStore(): SurveyKeyValueStore {
  return {
    async get(key: string): Promise<string | null> {
      const { value } = await Preferences.get({ key });
      return value ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      await Preferences.set({ key, value });
    },
  };
}

export interface MemorySurveyKeyValueStore extends SurveyKeyValueStore {
  dump(): Record<string, string>;
}

export function createMemorySurveyKeyValueStore(
  initial: Record<string, string> = {},
): MemorySurveyKeyValueStore {
  const data = new Map(Object.entries(initial));
  return {
    async get(key: string): Promise<string | null> {
      return data.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      data.set(key, value);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(data.entries());
    },
  };
}

function defaultUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `batch_id` must satisfy the shared `SurveyBatchId` contract (lowercase, 8+ chars). */
export function createSurveyBatchId(uuid: () => string = defaultUuid): string {
  const candidate = uuid().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (SURVEY_ID_PATTERN.test(candidate)) return candidate;
  const hex = Array.from({ length: 32 }, () =>
    Math.floor(Math.random() * 16).toString(16),
  ).join('');
  return `batch-${hex}`;
}

/** Stable point id; re-capturing a point keeps it so a reloaded marker can be paired. */
export function createSurveyPointId(uuid: () => string = defaultUuid): string {
  const candidate = `pt-${uuid().toLowerCase().replace(/[^a-z0-9._-]/g, '')}`;
  if (SURVEY_ID_PATTERN.test(candidate)) return candidate;
  return `pt-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function asNote(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, SURVEY_MAX_NOTE_LENGTH) : null;
}

function asName(value: unknown, fallback: string): string {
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
  return (raw ?? '').trim().replace(/\/+$/, '').toLowerCase();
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

export interface SurveyCollectionTarget {
  batchId: string;
  eventId: number;
  serverKey: string | null;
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

export type SurveyCollectionsListener = (collections: SurveyCollectionRecord[]) => void;

export interface SurveyStoreUpdateResult<T> {
  collections: SurveyCollectionRecord[];
  /** Defaults to true; set false when nothing changed to avoid redundant writes. */
  persist?: boolean;
  result: T;
}

export class SurveyCollectionsRepository {
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<SurveyCollectionsListener>();

  constructor(private readonly store: SurveyKeyValueStore = createPreferencesSurveyKeyValueStore()) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async readRaw(): Promise<SurveyCollectionRecord[]> {
    const raw = await this.store.get(SURVEY_STORE_KEY);
    return parseSurveyStore(raw);
  }

  private async writeRaw(collections: readonly SurveyCollectionRecord[]): Promise<void> {
    await this.store.set(SURVEY_STORE_KEY, serializeSurveyStore(collections));
    const snapshot = [...collections];
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  subscribe(listener: SurveyCollectionsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Returns the raw persisted state. Recovery of an interrupted `uploading`
   * marker is a caller concern (`recoverInterruptedUpload`) so the caller can
   * distinguish active in-process uploads from process-restart leftovers.
   */
  load(): Promise<SurveyCollectionRecord[]> {
    return this.enqueue(() => this.readRaw());
  }

  save(collections: readonly SurveyCollectionRecord[]): Promise<void> {
    return this.enqueue(() => this.writeRaw(collections));
  }

  /**
   * Serializes read-modify-write across all callers and page instances so a
   * slow operation never overwrites newer writes from another instance.
   */
  update<T>(
    mutate: (current: SurveyCollectionRecord[]) => SurveyStoreUpdateResult<T>,
  ): Promise<T> {
    return this.enqueue(async () => {
      const current = await this.readRaw();
      const { collections, persist = true, result } = mutate(current);
      if (persist) {
        await this.writeRaw(collections);
      }
      return result;
    });
  }
}

export function createSurveyCollectionsRepository(
  store?: SurveyKeyValueStore,
): SurveyCollectionsRepository {
  return new SurveyCollectionsRepository(store);
}

let sharedSurveyCollectionsRepository: SurveyCollectionsRepository | null = null;

/** Process-wide shared repository so page logout/re-login and uploads share one queue. */
export function getSharedSurveyCollectionsRepository(): SurveyCollectionsRepository {
  if (!sharedSurveyCollectionsRepository) {
    sharedSurveyCollectionsRepository = new SurveyCollectionsRepository(
      createPreferencesSurveyKeyValueStore(),
    );
  }
  return sharedSurveyCollectionsRepository;
}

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

export function isSurveyCollectionUploaded(collection: SurveyCollectionRecord): boolean {
  return collection.state === 'uploaded';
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

export function nextSurveyCollectionName(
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

export interface CreateSurveyCollectionOptions {
  name?: string;
  points?: SurveyPointRecord[];
  referenceImage?: SurveyReferenceImageRecord | null;
  serverKey?: string | null;
  now?: number;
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

export interface SurveyMutationResult {
  collections: SurveyCollectionRecord[];
  ok: boolean;
  reason?: 'not_found' | 'locked' | 'limit' | 'invalid_name' | 'invalid_note';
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

export interface SurveyFixInput {
  lngWgs84: number;
  latWgs84: number;
  accuracyM: number | null;
  capturedAtDevice: number | null;
}

export interface NewSurveyPointInput extends SurveyFixInput {
  note?: string | null;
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

export interface CopySurveyCollectionOptions {
  batchId?: string;
  referenceImage?: SurveyReferenceImageRecord | null;
  now?: number;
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

export type SurveyUploadPlan =
  | { ok: true; payload: SurveyUploadPayload }
  | { ok: false; error: string };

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
