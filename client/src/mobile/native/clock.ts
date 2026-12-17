import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * A single, atomic clock reading used to stamp start, photo confirmation and
 * finish. `elapsedMs` is the monotonic clock (Android
 * `SystemClock.elapsedRealtime()`), `wallClockMs` is display-only, and
 * `bootId` changes only when the device reboots.
 */
export interface ClockSnapshot {
  bootId: string;
  elapsedMs: number;
  wallClockMs: number;
}

interface NativeClockPlugin {
  /**
   * Reads boot id, elapsed realtime and wall clock inside one native call so the
   * pair cannot straddle a wall-clock adjustment.
   */
  getSnapshot(): Promise<ClockSnapshot>;
}

const NativeClock = registerPlugin<NativeClockPlugin>('NativeClock');

export function isSameBoot(
  a: Pick<ClockSnapshot, 'bootId'> | null | undefined,
  b: Pick<ClockSnapshot, 'bootId'> | null | undefined,
): boolean {
  return Boolean(a && b && a.bootId && a.bootId === b.bootId);
}

/**
 * Validates a native bridge payload. Any malformed value is rejected instead of
 * being coerced: a bad boot id could otherwise hide a cross-boot timing anomaly.
 */
export function normalizeClockSnapshot(raw: unknown): ClockSnapshot | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const candidate = raw as Partial<ClockSnapshot>;
  if (typeof candidate.bootId !== 'string' || candidate.bootId.trim() === '') {
    return null;
  }
  if (
    typeof candidate.elapsedMs !== 'number' ||
    !Number.isFinite(candidate.elapsedMs) ||
    candidate.elapsedMs < 0
  ) {
    return null;
  }
  if (
    typeof candidate.wallClockMs !== 'number' ||
    !Number.isFinite(candidate.wallClockMs) ||
    candidate.wallClockMs <= 0
  ) {
    return null;
  }
  return {
    bootId: candidate.bootId.trim(),
    elapsedMs: candidate.elapsedMs,
    wallClockMs: candidate.wallClockMs,
  };
}

function randomId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return uuid;
  }
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 8);
  return `${Date.now().toString(36)}-${suffix}`;
}

let webBootId: string | null = null;

/**
 * Web/debug fallback. The id is stable for the lifetime of this JS context and
 * changes after a page reload, which is deliberately conservative: a reloaded
 * run looks like a boot change and is routed to manual review.
 */
export function createWebClockSnapshot(options?: {
  now?: () => number;
  performanceNow?: () => number;
  bootId?: string;
}): ClockSnapshot {
  const now = options?.now ?? (() => Date.now());
  const performanceNow =
    options?.performanceNow ??
    (() => {
      const perf = globalThis.performance;
      return perf && typeof perf.now === 'function' ? perf.now() : 0;
    });
  if (!webBootId) {
    webBootId = options?.bootId ?? `web-${randomId()}`;
  }
  return {
    bootId: webBootId,
    elapsedMs: Math.max(0, Math.round(performanceNow())),
    wallClockMs: now(),
  };
}

export interface ClockReaderDeps {
  isNative?: () => boolean;
  readNative?: () => Promise<unknown>;
  webSnapshot?: () => ClockSnapshot;
}

export interface ClockReader {
  read(): Promise<ClockSnapshot>;
}

/**
 * Creates a reader that prefers the native plugin on device and silently falls
 * back to the web snapshot if the bridge is unavailable. Callers never lose a
 * capture because the clock plugin failed.
 */
export function createClockReader(deps: ClockReaderDeps = {}): ClockReader {
  const isNative = deps.isNative ?? (() => Capacitor.isNativePlatform());
  const readNative = deps.readNative ?? (() => NativeClock.getSnapshot());
  const webSnapshot = deps.webSnapshot ?? (() => createWebClockSnapshot());

  return {
    async read(): Promise<ClockSnapshot> {
      if (isNative()) {
        try {
          const snapshot = normalizeClockSnapshot(await readNative());
          if (snapshot) {
            return snapshot;
          }
        } catch {
          // Fall through to the conservative web snapshot.
        }
      }
      return webSnapshot();
    },
  };
}

const defaultClockReader = createClockReader();

export function readClockSnapshot(): Promise<ClockSnapshot> {
  return defaultClockReader.read();
}
