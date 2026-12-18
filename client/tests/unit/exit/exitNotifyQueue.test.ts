import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PENDING_EXIT_NOTIFIES,
  PENDING_EXIT_NOTIFIES_KEY,
  PENDING_EXIT_NOTIFY_BACKOFF_MAX_MS,
  PENDING_EXIT_NOTIFY_TTL_MS,
  attemptPendingExitNotify,
  enqueuePendingExitNotify,
  flushPendingExitNotifies,
  pendingExitNotifyBackoffMs,
  readPendingExitNotifies,
  resetPendingExitNotifyBackoff,
  shouldRetryPendingExitNotify,
  type PendingExitNotify,
} from '../../../src/mobile/race/exitNotifyQueue';
import type { PreferencesLike } from '../../../src/mobile/race/types';
import { ApiClientError, apiClient } from '../../../src/shared/api';

const NOW = 1_700_000_000_000;

function memoryPreferences(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async get({ key }: { key: string }) {
      return { value: data.get(key) ?? null };
    },
    async set({ key, value }: { key: string; value: string }) {
      data.set(key, value);
    },
    async remove({ key }: { key: string }) {
      data.delete(key);
    },
    async keys() {
      return { keys: [...data.keys()] };
    },
  } satisfies PreferencesLike & { data: Map<string, string> };
}

function notify(overrides: Partial<PendingExitNotify> = {}): PendingExitNotify {
  return {
    serverInstanceId: 'srv-a',
    serverBaseUrl: 'https://server-a.example',
    runId: 42,
    runToken: 'run-token-1',
    intent: 'ABANDON',
    createdAt: NOW,
    retryCount: 0,
    ...overrides,
  };
}

describe('device-level pending_exit_notifies queue', () => {
  it('deduplicates a known server and run and updates token/intent in place', async () => {
    const prefs = memoryPreferences();
    await enqueuePendingExitNotify(prefs, notify(), NOW);
    await enqueuePendingExitNotify(
      prefs,
      notify({ runToken: 'run-token-new', intent: 'CANCEL_REGISTRATION' }),
      NOW + 1,
    );
    await enqueuePendingExitNotify(prefs, notify({ runId: 43 }), NOW + 2);
    await enqueuePendingExitNotify(prefs, notify({ serverInstanceId: 'srv-b' }), NOW + 3);
    const items = await readPendingExitNotifies(prefs, NOW + 10);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      serverInstanceId: 'srv-a',
      runId: 42,
      runToken: 'run-token-new',
      intent: 'CANCEL_REGISTRATION',
      createdAt: NOW,
    });
  });

  it('keeps equal lightweight run IDs on separate servers and delivers only the selected target', async () => {
    const prefs = memoryPreferences();
    const a = notify({ serverInstanceId: 'local', runId: 1, serverBaseUrl: 'https://a.example/', runToken: 'a' });
    const b = notify({ serverInstanceId: 'local', runId: 1, serverBaseUrl: 'https://b.example', runToken: 'b' });
    await Promise.all([enqueuePendingExitNotify(prefs, a, NOW), enqueuePendingExitNotify(prefs, b, NOW)]);
    await enqueuePendingExitNotify(prefs, { ...a, serverBaseUrl: ' https://a.example ', runToken: 'a-new' }, NOW);
    expect(await readPendingExitNotifies(prefs, NOW)).toHaveLength(2);
    const send = vi.fn(async () => undefined);
    await attemptPendingExitNotify({ preferences: prefs, item: a, send, now: () => NOW });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ runToken: 'a-new' }), expect.any(Number));
    expect(await readPendingExitNotifies(prefs, NOW)).toEqual([expect.objectContaining({ runToken: 'b' })]);
  });

  it('keeps legacy unknown targets separate from known targets and never sends them to the current server', async () => {
    const legacy = notify({ serverInstanceId: 'local', serverBaseUrl: undefined, runToken: 'old' });
    const known = notify({ serverInstanceId: 'local', runToken: 'new' });
    const prefs = memoryPreferences({ [PENDING_EXIT_NOTIFIES_KEY]: JSON.stringify([legacy]) });
    await enqueuePendingExitNotify(prefs, known, NOW);
    await enqueuePendingExitNotify(prefs, legacy, NOW);
    expect(await readPendingExitNotifies(prefs, NOW)).toHaveLength(2);
    const request = vi.spyOn(apiClient, 'requestUnchecked').mockResolvedValue(undefined as never);
    try {
      expect(await attemptPendingExitNotify({ preferences: prefs, item: legacy, now: () => NOW })).toBe('retry');
      expect(request).not.toHaveBeenCalled();
      expect(await readPendingExitNotifies(prefs, NOW)).toHaveLength(2);
    } finally {
      request.mockRestore();
    }
  });

  it('dequeues deterministic 200/401/404/410 and keeps network/timeout/5xx', async () => {
    for (const status of [401, 404, 410, 409, 422]) {
      expect(shouldRetryPendingExitNotify(new ApiClientError(status, 'X', 'x'))).toBe(false);
    }
    for (const status of [500, 502, 503, 408, 429]) {
      expect(shouldRetryPendingExitNotify(new ApiClientError(status, 'X', 'x'))).toBe(true);
    }
    expect(shouldRetryPendingExitNotify(new Error('Failed to fetch'))).toBe(true);
    expect(shouldRetryPendingExitNotify(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(
      true,
    );

    const prefs = memoryPreferences();
    await enqueuePendingExitNotify(prefs, notify(), NOW);
    const send = vi.fn(async () => {
      throw new ApiClientError(410, 'EVENT_ENDED', 'ended');
    });
    await expect(
      attemptPendingExitNotify({
        preferences: prefs,
        item: notify(),
        send,
        timeoutMs: 2500,
        now: () => NOW,
      }),
    ).resolves.toBe('delivered');
    expect(send).toHaveBeenCalledTimes(1);
    expect(await readPendingExitNotifies(prefs, NOW)).toEqual([]);
    expect(prefs.data.has(PENDING_EXIT_NOTIFIES_KEY)).toBe(false);
  });

  it('keeps retryable failures with exponential backoff and clears after delivery', async () => {
    const prefs = memoryPreferences();
    await enqueuePendingExitNotify(prefs, notify(), NOW);
    const failing = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(
      attemptPendingExitNotify({ preferences: prefs, item: notify(), send: failing, now: () => NOW }),
    ).resolves.toBe('retry');
    let items = await readPendingExitNotifies(prefs, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].retryCount).toBe(1);
    expect(items[0].nextRetryAt).toBe(NOW + pendingExitNotifyBackoffMs(1));
    expect(pendingExitNotifyBackoffMs(1)).toBe(1000);
    expect(pendingExitNotifyBackoffMs(2)).toBe(2000);
    expect(pendingExitNotifyBackoffMs(30)).toBe(5 * 60 * 1000);

    // Before nextRetryAt the item is skipped by the flush.
    const skippedSend = vi.fn(async () => undefined);
    const skipped = await flushPendingExitNotifies({
      preferences: prefs,
      send: skippedSend,
      isOnline: () => true,
      now: () => NOW + 500,
      timeoutMs: 2500,
    });
    expect(skippedSend).not.toHaveBeenCalled();
    expect(skipped).toEqual({ sent: 0, dequeued: 0, kept: 1 });

    // After the backoff window a successful attempt dequeues it.
    const send = vi.fn(async () => undefined);
    const outcome = await attemptPendingExitNotify({
      preferences: prefs,
      item: items[0],
      send,
      now: () => NOW + 2000,
    });
    expect(outcome).toBe('delivered');
    items = await readPendingExitNotifies(prefs, NOW + 2000);
    expect(items).toEqual([]);
  });

  it('caps the queue at 50 newest entries and drops entries older than 7 days', async () => {
    const prefs = memoryPreferences();
    const many: PendingExitNotify[] = Array.from({ length: MAX_PENDING_EXIT_NOTIFIES + 5 }, (_, i) =>
      notify({ runId: i + 1, createdAt: NOW + i }),
    );
    await prefs.set({ key: PENDING_EXIT_NOTIFIES_KEY, value: JSON.stringify(many) });
    const capped = await readPendingExitNotifies(prefs, NOW + 100);
    expect(capped).toHaveLength(MAX_PENDING_EXIT_NOTIFIES);
    expect(capped[0].runId).toBe(6);
    expect(capped[capped.length - 1].runId).toBe(55);

    const expired = [
      notify({ runId: 1, createdAt: NOW - PENDING_EXIT_NOTIFY_TTL_MS - 1 }),
      notify({ runId: 2, createdAt: NOW - 1000 }),
    ];
    await prefs.set({ key: PENDING_EXIT_NOTIFIES_KEY, value: JSON.stringify(expired) });
    const remaining = await readPendingExitNotifies(prefs, NOW);
    expect(remaining.map((item) => item.runId)).toEqual([2]);
    await enqueuePendingExitNotify(prefs, notify({ runId: 3 }), NOW);
    const persisted = JSON.parse(prefs.data.get(PENDING_EXIT_NOTIFIES_KEY) ?? '[]') as PendingExitNotify[];
    expect(persisted.map((item) => item.runId)).toEqual([2, 3]);
  });

  it('flush stays offline-safe and processes due items in order', async () => {
    const prefs = memoryPreferences();
    await enqueuePendingExitNotify(prefs, notify({ runId: 1 }), NOW);
    await enqueuePendingExitNotify(prefs, notify({ runId: 2 }), NOW);
    const send = vi.fn(async () => undefined);
    const offline = await flushPendingExitNotifies({
      preferences: prefs,
      send,
      isOnline: () => false,
      now: () => NOW,
    });
    expect(offline).toEqual({ sent: 0, dequeued: 0, kept: 2 });
    expect(send).not.toHaveBeenCalled();

    const online = await flushPendingExitNotifies({
      preferences: prefs,
      send,
      isOnline: () => true,
      now: () => NOW,
    });
    expect(online).toEqual({ sent: 2, dequeued: 2, kept: 0 });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('serializes enqueue while a send is in flight and propagates read errors', async () => {
    const prefs = memoryPreferences();
    await enqueuePendingExitNotify(prefs, notify(), NOW);
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const attempt = attemptPendingExitNotify({ preferences: prefs, item: notify(), now: () => NOW,
      send: async () => { started(); await blocked; } });
    await begun;
    const enqueue = enqueuePendingExitNotify(prefs, notify({ serverBaseUrl: 'https://server-b.example' }), NOW);
    release();
    await Promise.all([attempt, enqueue]);
    expect(await readPendingExitNotifies(prefs, NOW)).toEqual([
      expect.objectContaining({ runId: 42, serverBaseUrl: 'https://server-b.example' }),
    ]);
    const broken = { ...prefs, get: async () => { throw new Error('read failed'); } };
    await expect(enqueuePendingExitNotify(broken, notify(), NOW)).rejects.toThrow('read failed');
    prefs.data.set(PENDING_EXIT_NOTIFIES_KEY, '{');
    await expect(readPendingExitNotifies(prefs, NOW)).rejects.toThrow();
  });

  it('retains a notification without consuming retry budget when its saved server differs, and retries after switching back', async () => {
    const prefs = memoryPreferences();
    const previousBaseUrl = apiClient.getBaseUrl();
    apiClient.setBaseUrl('https://server-b.example');
    const requestUnchecked = vi
      .spyOn(apiClient, 'requestUnchecked')
      .mockResolvedValue(undefined as never);
    try {
      const item = notify({ serverBaseUrl: 'https://server-a.example' });
      await enqueuePendingExitNotify(prefs, item, NOW);
      await expect(
        attemptPendingExitNotify({ preferences: prefs, item, now: () => NOW }),
      ).resolves.toBe('retry');
      const retained = await readPendingExitNotifies(prefs, NOW);
      expect(retained).toHaveLength(1);
      expect(retained[0].retryCount).toBe(0);
      expect(retained[0].nextRetryAt).toBe(NOW + PENDING_EXIT_NOTIFY_BACKOFF_MAX_MS);
      expect(requestUnchecked).not.toHaveBeenCalled();

      // Switching back to the target server resets backoff and retries immediately.
      apiClient.setBaseUrl('https://server-a.example/');
      await resetPendingExitNotifyBackoff(prefs, NOW);
      const reset = await readPendingExitNotifies(prefs, NOW);
      expect(reset[0].nextRetryAt).toBeUndefined();
      const flushed = await flushPendingExitNotifies({
        preferences: prefs,
        isOnline: () => true,
        now: () => NOW,
        timeoutMs: 2500,
      });
      expect(flushed).toEqual({ sent: 1, dequeued: 1, kept: 0 });
      expect(requestUnchecked).toHaveBeenCalledTimes(1);
      expect(await readPendingExitNotifies(prefs, NOW)).toEqual([]);
    } finally {
      requestUnchecked.mockRestore();
      apiClient.setBaseUrl(previousBaseUrl);
    }
  });

});
