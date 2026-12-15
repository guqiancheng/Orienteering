export const SURVEY_STORE_KEY = 'orienteering.survey.collections.v1';
/** v2 adds the per-collection `serverKey` namespace; v1 payloads stay readable. */
export const SURVEY_STORE_VERSION = 2;
export const SURVEY_MAX_POINTS = 64;
export const SURVEY_MAX_NAME_LENGTH = 100;
export const SURVEY_MAX_NOTE_LENGTH = 500;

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

export interface MemorySurveyKeyValueStore extends SurveyKeyValueStore {
  dump(): Record<string, string>;
}

export interface SurveyCollectionTarget {
  batchId: string;
  eventId: number;
  serverKey: string | null;
}

export type SurveyCollectionsListener = (collections: SurveyCollectionRecord[]) => void;

export interface SurveyStoreUpdateResult<T> {
  collections: SurveyCollectionRecord[];
  /** Defaults to true; set false when nothing changed to avoid redundant writes. */
  persist?: boolean;
  result: T;
}

export interface CreateSurveyCollectionOptions {
  name?: string;
  points?: SurveyPointRecord[];
  referenceImage?: SurveyReferenceImageRecord | null;
  serverKey?: string | null;
  now?: number;
}

export interface SurveyMutationResult {
  collections: SurveyCollectionRecord[];
  ok: boolean;
  reason?: 'not_found' | 'locked' | 'limit' | 'invalid_name' | 'invalid_note';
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

export interface CopySurveyCollectionOptions {
  batchId?: string;
  referenceImage?: SurveyReferenceImageRecord | null;
  now?: number;
}

export type SurveyUploadPlan =
  | { ok: true; payload: SurveyUploadPayload }
  | { ok: false; error: string };
