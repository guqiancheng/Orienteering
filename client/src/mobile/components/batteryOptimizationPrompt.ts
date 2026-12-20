import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import {
  checkBatteryOptimizationStatus,
  openBatteryOptimizationSettings,
  shouldPromptBatteryOptimization,
  type BatteryOptimizationStatus,
} from '../native/batteryOptimization';

export interface BatteryPromptSnapshot {
  visible: boolean;
  dismissed: boolean;
}

export interface BatteryPromptControllerOptions {
  checkStatus?: () => Promise<BatteryOptimizationStatus>;
  openSettings?: () => Promise<boolean>;
  subscribeForeground?: (listener: () => void) => () => void;
}

export interface BatteryPromptController {
  getSnapshot(): BatteryPromptSnapshot;
  subscribe(listener: () => void): () => void;
  start(): () => void;
  refresh(): Promise<void>;
  dismiss(): void;
  openSettings(): Promise<boolean>;
}

const HIDDEN: BatteryPromptSnapshot = { visible: false, dismissed: false };

function defaultSubscribeForeground(listener: () => void): () => void {
  const cleanups: Array<() => void> = [];
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') listener();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
  }
  if (Capacitor.isNativePlatform()) {
    let cancelled = false;
    let handle: { remove: () => Promise<void> } | null = null;
    void App.addListener('appStateChange', (state) => {
      if (state.isActive) listener();
    })
      .then((registered) => {
        if (cancelled) {
          void Promise.resolve(registered.remove()).catch(() => undefined);
          return;
        }
        handle = registered;
      })
      .catch(() => undefined);
    cleanups.push(() => {
      cancelled = true;
      const current = handle;
      handle = null;
      if (current) void Promise.resolve(current.remove()).catch(() => undefined);
    });
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

/**
 * State machine behind the battery optimization notice. Detection failures and
 * Web builds stay silent; dismissing hides the notice for the current page
 * session, and returning to the foreground re-checks the native status.
 */
export function createBatteryPromptController(
  options: BatteryPromptControllerOptions = {},
): BatteryPromptController {
  const checkStatus = options.checkStatus ?? checkBatteryOptimizationStatus;
  const openSettingsFn = options.openSettings ?? openBatteryOptimizationSettings;
  const subscribeForeground = options.subscribeForeground ?? defaultSubscribeForeground;

  let needsPrompt = false;
  let dismissed = false;
  let disposed = false;
  let requestSeq = 0;
  let stopForeground: (() => void) | null = null;
  let snapshot: BatteryPromptSnapshot = HIDDEN;
  const listeners = new Set<() => void>();

  const emit = () => {
    const next: BatteryPromptSnapshot = { visible: needsPrompt && !dismissed, dismissed };
    if (next.visible === snapshot.visible && next.dismissed === snapshot.dismissed) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const refresh = async () => {
    const seq = (requestSeq += 1);
    let status: BatteryOptimizationStatus;
    try {
      status = await checkStatus();
    } catch {
      status = { supported: false, ignored: true };
    }
    if (disposed || seq !== requestSeq) return;
    needsPrompt = shouldPromptBatteryOptimization(status);
    emit();
  };

  const start = () => {
    disposed = false;
    stopForeground?.();
    stopForeground = subscribeForeground(() => {
      void refresh();
    });
    void refresh();
    return () => {
      disposed = true;
      requestSeq += 1;
      stopForeground?.();
      stopForeground = null;
    };
  };

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    emit();
  };

  const openSettings = async () => {
    try {
      return await openSettingsFn();
    } catch {
      return false;
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    refresh,
    dismiss,
    openSettings,
  };
}
