import { Preferences } from '@capacitor/preferences';
import { apiClient, type ApiClientError } from '../../shared/api/client';
import type { ExitIntent, PreferencesLike } from './types';

/**
 * Device-level `pending_exit_notifies` queue (design §2.1).
 *
 * - Stored under `orienteering.player.pending_exit_notifies.v1`, independent from
 *   `pending_cleanup` so it survives cleanup removal and member logout.
 * - Deduplicated by server target, instance and run; unknown targets stay separate.
 * - `200/401/404/410` (and other deterministic 4xx except 408/429) dequeue;
 *   network errors, timeouts and 5xx keep the item with exponential backoff.
 * - Hard cap of 50 items and 7-day expiry.
 */
export const PENDING_EXIT_NOTIFIES_KEY = 'orienteering.player.pending_exit_notifies.v1';
export const MAX_PENDING_EXIT_NOTIFIES = 50;
export const PENDING_EXIT_NOTIFY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PENDING_EXIT_NOTIFY_BACKOFF_BASE_MS = 1_000;
export const PENDING_EXIT_NOTIFY_BACKOFF_MAX_MS = 5 * 60 * 1000;

export interface PendingExitNotify {
  serverInstanceId: string;
  serverBaseUrl?: string;
  runId: number;
  runToken: string;
  intent: ExitIntent;
  createdAt: number;
  retryCount: number;
  /** Earliest next attempt (backoff schedule); absent means immediately due. */
  nextRetryAt?: number;
}

export type PendingExitNotifySend = (
  item: PendingExitNotify,
  timeoutMs: number,
) => Promise<void>;

export interface PendingExitFlushDeps {
  preferences?: PreferencesLike;
  send?: PendingExitNotifySend;
  isOnline?: () => boolean;
  now?: () => number;
  timeoutMs?: number;
}

export interface PendingExitFlushResult {
  sent: number;
  dequeued: number;
  kept: number;
}

interface RunExitRequest {
  intent: ExitIntent;
}

interface RunActionResponse {
  run_id: number;
  phase: string;
  outcome: string | null;
  appeal_state: string | null;
}

export const PENDING_EXIT_TARGET_MISMATCH_CODE = 'PENDING_EXIT_TARGET_MISMATCH';

/** The queued notification belongs to a different server than the active target. */
export class PendingExitTargetMismatchError extends Error {
  readonly code = PENDING_EXIT_TARGET_MISMATCH_CODE;
  constructor() {
    super(PENDING_EXIT_TARGET_MISMATCH_CODE);
    this.name = 'PendingExitTargetMismatchError';
  }
}

export function isPendingExitTargetMismatchError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error as { code?: unknown }).code === PENDING_EXIT_TARGET_MISMATCH_CODE,
  );
}

export function normalizeTargetUrl(raw: string | undefined): string {
  let normalized = (raw ?? '').trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function pendingExitNotifyKey(
  item: Pick<PendingExitNotify, 'serverBaseUrl' | 'serverInstanceId' | 'runId' | 'runToken'>,
): string {
  const target = normalizeTargetUrl(item.serverBaseUrl);
  // Legacy records without a target cannot be associated with a known server.
  // Their token distinguishes otherwise ambiguous records while preserving replay idempotence.
  return JSON.stringify([target, item.serverInstanceId, item.runId, target ? null : item.runToken]);
}

export function pendingExitNotifyBackoffMs(retryCount: number): number {
  const exponent = Math.max(0, retryCount - 1);
  return Math.min(
    PENDING_EXIT_NOTIFY_BACKOFF_MAX_MS,
    PENDING_EXIT_NOTIFY_BACKOFF_BASE_MS * 2 ** Math.min(exponent, 20),
  );
}

function parsePendingExitNotify(raw: unknown): PendingExitNotify | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Partial<PendingExitNotify>;
  if (
    typeof item.serverInstanceId !== 'string' ||
    !item.serverInstanceId ||
    typeof item.runId !== 'number' ||
    !Number.isSafeInteger(item.runId) ||
    item.runId < 1 ||
    typeof item.runToken !== 'string' ||
    !item.runToken ||
    (item.intent !== 'CANCEL_REGISTRATION' && item.intent !== 'ABANDON') ||
    typeof item.createdAt !== 'number' ||
    !Number.isFinite(item.createdAt)
  ) {
    return null;
  }
  return {
    serverInstanceId: item.serverInstanceId,
    ...(typeof item.serverBaseUrl === 'string' ? { serverBaseUrl: item.serverBaseUrl } : {}),
    runId: item.runId,
    runToken: item.runToken,
    intent: item.intent,
    createdAt: item.createdAt,
    retryCount:
      typeof item.retryCount === 'number' && Number.isFinite(item.retryCount) && item.retryCount >= 0
        ? Math.floor(item.retryCount)
        : 0,
    ...(typeof item.nextRetryAt === 'number' && Number.isFinite(item.nextRetryAt)
      ? { nextRetryAt: item.nextRetryAt }
      : {}),
  };
}

export function sanitizePendingExitNotifies(
  items: readonly PendingExitNotify[],
  now: number,
): PendingExitNotify[] {
  const seen = new Set<string>();
  const kept: PendingExitNotify[] = [];
  for (const item of items) {
    if (now - item.createdAt > PENDING_EXIT_NOTIFY_TTL_MS) continue;
    const key = pendingExitNotifyKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(item);
  }
  if (kept.length <= MAX_PENDING_EXIT_NOTIFIES) return kept;
  return kept.slice(kept.length - MAX_PENDING_EXIT_NOTIFIES);
}

export async function readPendingExitNotifies(
  preferences: Pick<PreferencesLike, 'get'> = Preferences,
  now: number = Date.now(),
): Promise<PendingExitNotify[]> {
  const { value } = await preferences.get({ key: PENDING_EXIT_NOTIFIES_KEY });
  if (value === null) return [];
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed)) throw new Error('INVALID_PENDING_EXIT_NOTIFIES');
  const items = parsed.map(parsePendingExitNotify);
  if (items.some((item) => item === null)) throw new Error('INVALID_PENDING_EXIT_NOTIFIES');
  return sanitizePendingExitNotifies(items as PendingExitNotify[], now);
}

async function writePendingExitNotifies(
  preferences: PreferencesLike,
  items: PendingExitNotify[],
): Promise<void> {
  if (items.length === 0) {
    await preferences.remove({ key: PENDING_EXIT_NOTIFIES_KEY });
    return;
  }
  await preferences.set({ key: PENDING_EXIT_NOTIFIES_KEY, value: JSON.stringify(items) });
}

let queueOperation: Promise<unknown> = Promise.resolve();
function serializeQueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = queueOperation.then(operation, operation);
  queueOperation = result.catch(() => undefined);
  return result;
}

const queueListeners = new Set<() => void>();
export function onPendingExitQueueChanged(listener: () => void): () => void {
  queueListeners.add(listener);
  return () => { queueListeners.delete(listener); };
}
function signalQueueChanged(): void {
  queueListeners.forEach((listener) => listener());
}

export async function enqueuePendingExitNotify(
  preferences: PreferencesLike,
  notify: Omit<PendingExitNotify, 'retryCount'> & { retryCount?: number },
  now: number = Date.now(),
): Promise<PendingExitNotify[]> {
  return serializeQueue(async () => {
  const items = await readPendingExitNotifies(preferences, now);
  const key = pendingExitNotifyKey(notify);
  const existing = items.find((item) => pendingExitNotifyKey(item) === key);
  if (existing) {
    existing.runToken = notify.runToken;
    existing.intent = notify.intent;
    existing.serverBaseUrl = notify.serverBaseUrl;
  } else {
    items.push({
      serverInstanceId: notify.serverInstanceId,
      serverBaseUrl: notify.serverBaseUrl,
      runId: notify.runId,
      runToken: notify.runToken,
      intent: notify.intent,
      createdAt: notify.createdAt,
      retryCount: notify.retryCount ?? 0,
    });
  }
  const next = sanitizePendingExitNotifies(items, now);
  await writePendingExitNotifies(preferences, next);
  signalQueueChanged();
  return next;
  });
}

function extractStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as Partial<ApiClientError> & {
    status?: unknown;
    response?: { status?: unknown };
  };
  if (typeof candidate.status === 'number' && Number.isFinite(candidate.status)) {
    return candidate.status;
  }
  if (typeof candidate.response?.status === 'number' && Number.isFinite(candidate.response.status)) {
    return candidate.response.status;
  }
  return null;
}

/** Returns true when the notification must stay queued for a later retry. */
export function shouldRetryPendingExitNotify(error: unknown): boolean {
  const status = extractStatus(error);
  if (status === null) {
    // Network error, timeout/abort and other transport failures.
    return true;
  }
  if (status >= 500 || status === 408 || status === 429) return true;
  // 2xx never throws; 401/404/410 and other deterministic 4xx are terminal.
  return false;
}

export async function notifyServerExitStrict(
  item: PendingExitNotify,
  timeoutMs: number,
  client: Pick<typeof apiClient, 'requestUnchecked'> = apiClient,
): Promise<void> {
  const targetUrl = normalizeTargetUrl(item.serverBaseUrl);
  if (!targetUrl || targetUrl !== normalizeTargetUrl(apiClient.getBaseUrl())) {
    throw new PendingExitTargetMismatchError();
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    await client.requestUnchecked<RunActionResponse>('post', '/api/v1/runs/{id}/exit', {
      pathParams: { id: item.runId },
      token: item.runToken,
      body: { intent: item.intent } satisfies RunExitRequest,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends one queued notification and persists the outcome atomically:
 * delivered or deterministic rejection dequeues; retryable failure bumps
 * `retryCount` and schedules `nextRetryAt` with exponential backoff.
 */
export async function attemptPendingExitNotify(
  options: PendingExitFlushDeps & { item: PendingExitNotify },
): Promise<'delivered' | 'retry'> {
  return serializeQueue(async () => {
  const preferences = options.preferences ?? Preferences;
  const send: PendingExitNotifySend =
    options.send ?? ((item, timeoutMs) => notifyServerExitStrict(item, timeoutMs));
  const timeoutMs = options.timeoutMs ?? 2_500;
  const now = (options.now ?? Date.now)();
  const items = await readPendingExitNotifies(preferences, now);
  const key = pendingExitNotifyKey(options.item);
  const queued = items.find((item) => pendingExitNotifyKey(item) === key);
  if (!queued) return 'delivered';
  let outcome: 'delivered' | 'retry';
  let targetMismatch = false;
  try {
    await send(queued, timeoutMs);
    outcome = 'delivered';
  } catch (error) {
    targetMismatch = isPendingExitTargetMismatchError(error);
    outcome = shouldRetryPendingExitNotify(error) ? 'retry' : 'delivered';
  }
  if (outcome === 'delivered') {
    const remaining = items.filter((item) => pendingExitNotifyKey(item) !== key);
    await writePendingExitNotifies(preferences, remaining);
    return 'delivered';
  }
  const retryCount = targetMismatch ? queued.retryCount : queued.retryCount + 1;
  const updated: PendingExitNotify = {
    ...queued,
    retryCount,
    // Target mismatch is not a transport failure: keep the item without
    // consuming retry budget and wait at max backoff until the active server
    // switches back (resetting the backoff wakes it immediately).
    nextRetryAt: targetMismatch
      ? now + PENDING_EXIT_NOTIFY_BACKOFF_MAX_MS
      : now + pendingExitNotifyBackoffMs(retryCount),
  };
  const next = items.some((item) => pendingExitNotifyKey(item) === key)
    ? items.map((item) => (pendingExitNotifyKey(item) === key ? updated : item))
    : [...items, updated];
  await writePendingExitNotifies(preferences, sanitizePendingExitNotifies(next, now));
  return 'retry';
  });
}

/** Makes every queued item immediately due again (e.g. after a server switch). */
export async function resetPendingExitNotifyBackoff(
  preferences: PreferencesLike = Preferences,
  now: number = Date.now(),
): Promise<void> {
  return serializeQueue(async () => {
    const items = await readPendingExitNotifies(preferences, now);
    if (!items.some((item) => item.nextRetryAt !== undefined)) return;
    const reset = items.map((item) => {
      const copy: PendingExitNotify = { ...item };
      delete copy.nextRetryAt;
      return copy;
    });
    await writePendingExitNotifies(preferences, reset);
    signalQueueChanged();
  });
}

export async function flushPendingExitNotifies(
  options: PendingExitFlushDeps = {},
): Promise<PendingExitFlushResult> {
  const preferences = options.preferences ?? Preferences;
  const isOnline =
    options.isOnline ??
    (() =>
      typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean'
        ? true
        : navigator.onLine);
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const items = await readPendingExitNotifies(preferences, now);
  if (items.length === 0) {
    return { sent: 0, dequeued: 0, kept: 0 };
  }
  if (!isOnline()) {
    return { sent: 0, dequeued: 0, kept: items.length };
  }
  let sent = 0;
  let dequeued = 0;
  for (const item of items) {
    if (item.nextRetryAt && item.nextRetryAt > now) continue;
    sent += 1;
    const outcome = await attemptPendingExitNotify({ ...options, preferences, item });
    if (outcome === 'delivered') dequeued += 1;
  }
  const remaining = await readPendingExitNotifies(preferences, nowFn());
  return { sent, dequeued, kept: remaining.length };
}
