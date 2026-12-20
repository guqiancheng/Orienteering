import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  checkBatteryOptimizationStatus,
  createBatteryOptimizationBridge,
  normalizeIgnoringPayload,
  normalizeOpenedPayload,
  openBatteryOptimizationSettings,
  shouldPromptBatteryOptimization,
  type BatteryOptimizationStatus,
} from '../../../src/mobile/native/batteryOptimization';
import { createBatteryPromptController } from '../../../src/mobile/components/batteryOptimizationPrompt';
import BatteryOptimizationCard, {
  BATTERY_OPTIMIZATION_PROMPT_TEXT,
  BatteryOptimizationNotice,
} from '../../../src/mobile/components/BatteryOptimizationCard';

afterEach(() => {
  vi.restoreAllMocks();
});

function status(supported: boolean, ignored: boolean): BatteryOptimizationStatus {
  return { supported, ignored };
}

describe('battery optimization native bridge', () => {
  it('silently skips on Web without touching the native plugin', async () => {
    const checkNative = vi.fn(async () => ({ ignoring: false }));
    const openNative = vi.fn(async () => ({ opened: true }));
    const bridge = createBatteryOptimizationBridge({
      isNative: () => false,
      checkNative,
      openNative,
    });

    await expect(bridge.checkStatus()).resolves.toEqual({ supported: false, ignored: true });
    await expect(bridge.openSettings()).resolves.toBe(false);
    expect(checkNative).not.toHaveBeenCalled();
    expect(openNative).not.toHaveBeenCalled();

    // The default bridge is silent in the Node/Web test environment as well.
    await expect(checkBatteryOptimizationStatus()).resolves.toEqual({
      supported: false,
      ignored: true,
    });
    await expect(openBatteryOptimizationSettings()).resolves.toBe(false);
  });

  it('maps native payloads and falls back silently on malformed or failed calls', async () => {
    const checkNative = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ ignoring: false })
      .mockResolvedValueOnce({ ignoring: true })
      .mockResolvedValueOnce({ ignoring: 'no' })
      .mockRejectedValueOnce(new Error('bridge unavailable'));
    const openNative = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ opened: true })
      .mockResolvedValueOnce({ opened: false })
      .mockRejectedValueOnce(new Error('no activity'));
    const bridge = createBatteryOptimizationBridge({
      isNative: () => true,
      checkNative,
      openNative,
    });

    await expect(bridge.checkStatus()).resolves.toEqual({ supported: true, ignored: false });
    await expect(bridge.checkStatus()).resolves.toEqual({ supported: true, ignored: true });
    await expect(bridge.checkStatus()).resolves.toEqual({ supported: false, ignored: true });
    await expect(bridge.checkStatus()).resolves.toEqual({ supported: false, ignored: true });
    await expect(bridge.openSettings()).resolves.toBe(true);
    await expect(bridge.openSettings()).resolves.toBe(false);
    await expect(bridge.openSettings()).resolves.toBe(false);
  });

  it('validates payloads and only prompts when supported and not ignored', () => {
    expect(normalizeIgnoringPayload({ ignoring: false })).toBe(false);
    expect(normalizeIgnoringPayload({ ignoring: true })).toBe(true);
    expect(normalizeIgnoringPayload(null)).toBeNull();
    expect(normalizeIgnoringPayload({})).toBeNull();
    expect(normalizeOpenedPayload({ opened: true })).toBe(true);
    expect(normalizeOpenedPayload({ opened: 1 })).toBeNull();
    expect(shouldPromptBatteryOptimization(status(true, false))).toBe(true);
    expect(shouldPromptBatteryOptimization(status(true, true))).toBe(false);
    expect(shouldPromptBatteryOptimization(status(false, false))).toBe(false);
  });
});

describe('battery prompt controller', () => {
  it('shows only when native reports the app is not exempt', async () => {
    const controller = createBatteryPromptController({
      checkStatus: async () => status(true, false),
      subscribeForeground: () => () => undefined,
    });

    expect(controller.getSnapshot()).toEqual({ visible: false, dismissed: false });
    await controller.refresh();
    expect(controller.getSnapshot()).toEqual({ visible: true, dismissed: false });
  });

  it('stays silent when already exempt, unavailable, or detection fails', async () => {
    const cases: Array<() => Promise<BatteryOptimizationStatus>> = [
      async () => status(true, true),
      async () => status(false, true),
      async () => {
        throw new Error('bridge failed');
      },
    ];
    for (const checkStatus of cases) {
      const controller = createBatteryPromptController({
        checkStatus,
        subscribeForeground: () => () => undefined,
      });
      await controller.refresh();
      expect(controller.getSnapshot().visible).toBe(false);
    }
  });

  it('hides after dismiss and stays hidden when returning to the foreground', async () => {
    let trigger: () => void = () => undefined;
    const unsubscribe = vi.fn();
    const controller = createBatteryPromptController({
      checkStatus: async () => status(true, false),
      subscribeForeground: (listener) => {
        trigger = listener;
        return unsubscribe;
      },
    });

    const stop = controller.start();
    await vi.waitFor(() => expect(controller.getSnapshot().visible).toBe(true));

    controller.dismiss();
    expect(controller.getSnapshot()).toEqual({ visible: false, dismissed: true });

    trigger();
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot()).toEqual({ visible: false, dismissed: true });

    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('re-checks on foreground return and toggles visibility with the native status', async () => {
    let trigger: () => void = () => undefined;
    let current = status(true, false);
    const controller = createBatteryPromptController({
      checkStatus: async () => current,
      subscribeForeground: (listener) => {
        trigger = listener;
        return () => undefined;
      },
    });

    const stop = controller.start();
    await vi.waitFor(() => expect(controller.getSnapshot().visible).toBe(true));

    current = status(true, true);
    trigger();
    await vi.waitFor(() => expect(controller.getSnapshot().visible).toBe(false));

    current = status(true, false);
    trigger();
    await vi.waitFor(() => expect(controller.getSnapshot().visible).toBe(true));
    stop();
  });

  it('opens settings through the injected callback and reports failures', async () => {
    const openSettings = vi.fn(async () => true);
    const controller = createBatteryPromptController({
      checkStatus: async () => status(true, false),
      openSettings,
      subscribeForeground: () => () => undefined,
    });
    await expect(controller.openSettings()).resolves.toBe(true);
    expect(openSettings).toHaveBeenCalledTimes(1);

    const failing = createBatteryPromptController({
      openSettings: async () => {
        throw new Error('activity missing');
      },
      subscribeForeground: () => () => undefined,
    });
    await expect(failing.openSettings()).resolves.toBe(false);
  });

  it('ignores late detection results after stop', async () => {
    let resolveCheck: (value: BatteryOptimizationStatus) => void = () => undefined;
    const controller = createBatteryPromptController({
      checkStatus: () =>
        new Promise<BatteryOptimizationStatus>((resolve) => {
          resolveCheck = resolve;
        }),
      subscribeForeground: () => () => undefined,
    });

    const stop = controller.start();
    stop();
    resolveCheck(status(true, false));
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().visible).toBe(false);
  });
});

describe('BatteryOptimizationCard markup', () => {
  it('renders nothing while hidden and before native detection completes', () => {
    expect(
      renderToStaticMarkup(
        <BatteryOptimizationNotice
          visible={false}
          onOpenSettings={() => undefined}
          onDismiss={() => undefined}
        />,
      ),
    ).toBe('');
    expect(renderToStaticMarkup(<BatteryOptimizationCard />)).toBe('');
  });

  it('renders the guidance text and both actions with mobile optical-mode tokens', () => {
    const html = renderToStaticMarkup(
      <BatteryOptimizationNotice
        visible
        onOpenSettings={() => undefined}
        onDismiss={() => undefined}
      />,
    );
    expect(BATTERY_OPTIMIZATION_PROMPT_TEXT).toBe(
      '为避免锁屏录迹中断，请将本应用省电策略设为无限制',
    );
    expect(html).toContain('为避免锁屏录迹中断，请将本应用省电策略设为无限制');
    expect(html).toContain('去设置');
    expect(html).toContain('暂不提示');
    expect(html).toContain('bg-mobile-warning-surface');
    expect(html).toContain('border-mobile-warning-border');
  });
});
