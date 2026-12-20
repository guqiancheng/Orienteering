import { Capacitor, registerPlugin } from '@capacitor/core';

interface NativeBatteryPromptPlugin {
  isIgnoringBatteryOptimizations(): Promise<{ ignoring: boolean }>;
  openBatteryOptimizationSettings(): Promise<{ opened: boolean }>;
}

const NativeBatteryPrompt = registerPlugin<NativeBatteryPromptPlugin>('NativeBatteryPrompt');

export interface BatteryOptimizationStatus {
  /** False on Web or when the native bridge is unavailable; callers must stay silent. */
  supported: boolean;
  /** True when the app is already exempt from battery optimizations or no prompt is needed. */
  ignored: boolean;
}

export interface BatteryOptimizationBridgeDeps {
  isNative?: () => boolean;
  checkNative?: () => Promise<unknown>;
  openNative?: () => Promise<unknown>;
}

export function normalizeIgnoringPayload(raw: unknown): boolean | null {
  if (!raw || typeof raw !== 'object') return null;
  const ignoring = (raw as { ignoring?: unknown }).ignoring;
  return typeof ignoring === 'boolean' ? ignoring : null;
}

export function normalizeOpenedPayload(raw: unknown): boolean | null {
  if (!raw || typeof raw !== 'object') return null;
  const opened = (raw as { opened?: unknown }).opened;
  return typeof opened === 'boolean' ? opened : null;
}

export function shouldPromptBatteryOptimization(status: BatteryOptimizationStatus): boolean {
  return status.supported && !status.ignored;
}

const UNAVAILABLE: BatteryOptimizationStatus = { supported: false, ignored: true };

export function createBatteryOptimizationBridge(deps: BatteryOptimizationBridgeDeps = {}) {
  const isNative = deps.isNative ?? (() => Capacitor.isNativePlatform());
  const checkNative =
    deps.checkNative ?? (() => NativeBatteryPrompt.isIgnoringBatteryOptimizations());
  const openNative =
    deps.openNative ?? (() => NativeBatteryPrompt.openBatteryOptimizationSettings());

  return {
    async checkStatus(): Promise<BatteryOptimizationStatus> {
      if (!isNative()) return UNAVAILABLE;
      try {
        const ignoring = normalizeIgnoringPayload(await checkNative());
        if (ignoring === null) return UNAVAILABLE;
        return { supported: true, ignored: ignoring };
      } catch {
        return UNAVAILABLE;
      }
    },
    async openSettings(): Promise<boolean> {
      if (!isNative()) return false;
      try {
        return normalizeOpenedPayload(await openNative()) === true;
      } catch {
        return false;
      }
    },
  };
}

const defaultBridge = createBatteryOptimizationBridge();

export function checkBatteryOptimizationStatus(): Promise<BatteryOptimizationStatus> {
  return defaultBridge.checkStatus();
}

export function openBatteryOptimizationSettings(): Promise<boolean> {
  return defaultBridge.openSettings();
}
