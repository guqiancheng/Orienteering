import { describe, expect, it, vi } from 'vitest';
import { bindOverlayClose } from './backButton';

function deferred<T>() {
  const holder: { resolve: (value: T) => void; reject: (error: unknown) => void } = {
    resolve: () => undefined,
    reject: () => undefined,
  };
  const promise = new Promise<T>((resolve, reject) => {
    holder.resolve = resolve;
    holder.reject = reject;
  });
  return { promise, ...holder };
}

function fakeTarget() {
  const listeners = new Set<(event: { key: string; preventDefault: () => void }) => void>();
  return {
    addEventListener: vi.fn((_type: 'keydown', listener: (event: never) => void) => {
      listeners.add(listener as (event: { key: string; preventDefault: () => void }) => void);
    }),
    removeEventListener: vi.fn((_type: 'keydown', listener: (event: never) => void) => {
      listeners.delete(listener as (event: { key: string; preventDefault: () => void }) => void);
    }),
    press: (key: string) => {
      const event = { key, preventDefault: vi.fn() };
      listeners.forEach((listener) => listener(event));
      return event;
    },
    size: () => listeners.size,
  };
}

describe('bindOverlayClose', () => {
  it('subscribes once and always calls the latest close handler', async () => {
    const backListeners = new Set<() => void>();
    const remove = vi.fn(async () => {
      backListeners.clear();
    });
    const addListener = vi.fn(async (_name: 'backButton', listener: () => void) => {
      backListeners.add(listener);
      return { remove };
    });
    const target = fakeTarget();
    let handler = vi.fn();
    const first = handler;

    // The overlay binds with a stable accessor; the page swaps its handler on re-render.
    const cleanup = bindOverlayClose(
      { addListener },
      target,
      () => handler,
    );
    await vi.waitFor(() => expect(backListeners.size).toBe(1));
    handler = vi.fn();

    for (const listener of Array.from(backListeners)) listener();
    target.press('Escape');
    expect(first).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(2);
    // Still one native subscription and one key listener after repeated presses.
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(target.size()).toBe(1);
    cleanup();
  });

  it('removes the back-button listener and the key listener when the overlay closes', async () => {
    const backListeners = new Set<() => void>();
    const remove = vi.fn(async () => {
      backListeners.clear();
    });
    const addListener = vi.fn(async (_name: 'backButton', listener: () => void) => {
      backListeners.add(listener);
      return { remove };
    });
    const target = fakeTarget();
    const onClose = vi.fn();

    const cleanup = bindOverlayClose({ addListener }, target, () => onClose);
    await vi.waitFor(() => expect(backListeners.size).toBe(1));
    const registered = Array.from(backListeners)[0];
    registered();
    expect(onClose).toHaveBeenCalledTimes(1);

    cleanup();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(backListeners.size).toBe(0);
    expect(target.size()).toBe(0);

    // Escape can no longer close anything; the native listener itself is detached
    // from the plugin, so the platform stops delivering back presses to it.
    target.press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('removes a native listener whose registration completes after the overlay closed', async () => {
    const registration = deferred<{ remove: () => Promise<void> }>();
    const remove = vi.fn(async () => undefined);
    const addListener = vi.fn(() => registration.promise);

    const cleanup = bindOverlayClose({ addListener }, null, () => vi.fn());
    cleanup();
    registration.resolve({ remove });
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(addListener).toHaveBeenCalledTimes(1);
  });

  it('ignores other keys and a failing native bridge', async () => {
    const addListener = vi.fn(async () => {
      throw new Error('bridge down');
    });
    const target = fakeTarget();
    const onClose = vi.fn();

    bindOverlayClose({ addListener }, target, () => onClose);
    target.press('Enter');
    expect(onClose).not.toHaveBeenCalled();

    const event = target.press('Escape');
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
