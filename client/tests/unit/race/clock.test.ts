import { describe, expect, it } from 'vitest';
import {
  createClockReader,
  createWebClockSnapshot,
  isSameBoot,
  normalizeClockSnapshot,
} from '../../../src/mobile/native/clock';

const T0 = 1_700_000_000_000;

describe('clock snapshot validation', () => {
  it('accepts a complete native snapshot and trims the boot id', () => {
    expect(
      normalizeClockSnapshot({ bootId: ' boot-7 ', elapsedMs: 12_345, wallClockMs: T0 }),
    ).toEqual({ bootId: 'boot-7', elapsedMs: 12_345, wallClockMs: T0 });
  });

  it('rejects malformed bridge payloads instead of coercing them', () => {
    expect(normalizeClockSnapshot(null)).toBeNull();
    expect(normalizeClockSnapshot({ elapsedMs: 1, wallClockMs: T0 })).toBeNull();
    expect(normalizeClockSnapshot({ bootId: '  ', elapsedMs: 1, wallClockMs: T0 })).toBeNull();
    expect(normalizeClockSnapshot({ bootId: 'b', elapsedMs: -1, wallClockMs: T0 })).toBeNull();
    expect(normalizeClockSnapshot({ bootId: 'b', elapsedMs: Number.NaN, wallClockMs: T0 })).toBeNull();
    expect(normalizeClockSnapshot({ bootId: 'b', elapsedMs: 1, wallClockMs: 0 })).toBeNull();
  });

  it('compares boot identity across start and finish snapshots', () => {
    expect(isSameBoot({ bootId: 'boot-a' }, { bootId: 'boot-a' })).toBe(true);
    expect(isSameBoot({ bootId: 'boot-a' }, { bootId: 'boot-b' })).toBe(false);
    expect(isSameBoot(null, { bootId: 'boot-a' })).toBe(false);
  });
});

describe('clock reader', () => {
  it('prefers the native snapshot on device', async () => {
    const reader = createClockReader({
      isNative: () => true,
      readNative: async () => ({ bootId: 'boot-7', elapsedMs: 55, wallClockMs: T0 }),
      webSnapshot: () => ({ bootId: 'web-x', elapsedMs: 1, wallClockMs: T0 }),
    });
    await expect(reader.read()).resolves.toEqual({
      bootId: 'boot-7',
      elapsedMs: 55,
      wallClockMs: T0,
    });
  });

  it('falls back to a conservative web snapshot when the bridge fails or returns junk', async () => {
    const fallback = { bootId: 'web-x', elapsedMs: 7, wallClockMs: T0 };
    const throwing = createClockReader({
      isNative: () => true,
      readNative: async () => {
        throw new Error('plugin unavailable');
      },
      webSnapshot: () => fallback,
    });
    await expect(throwing.read()).resolves.toEqual(fallback);

    const malformed = createClockReader({
      isNative: () => true,
      readNative: async () => ({ bootId: '', elapsedMs: 1 }),
      webSnapshot: () => fallback,
    });
    await expect(malformed.read()).resolves.toEqual(fallback);

    const webOnly = createClockReader({
      isNative: () => false,
      readNative: async () => {
        throw new Error('must not be called');
      },
      webSnapshot: () => fallback,
    });
    await expect(webOnly.read()).resolves.toEqual(fallback);
  });

  it('keeps the web fallback boot id stable within one JS context', () => {
    const first = createWebClockSnapshot({
      now: () => T0,
      performanceNow: () => 10,
      bootId: 'web-session-1',
    });
    const second = createWebClockSnapshot({
      now: () => T0 + 1_000,
      performanceNow: () => 1_010,
    });
    expect(first.bootId).toBe('web-session-1');
    expect(second.bootId).toBe(first.bootId);
    expect(second.elapsedMs).toBe(1_010);
  });
});
