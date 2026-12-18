import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ flush: vi.fn(), read: vi.fn(), subscribe: vi.fn() }));
vi.mock('../../../src/mobile/race/exitNotifyQueue', () => ({
  flushPendingExitNotifies: mocks.flush,
  readPendingExitNotifies: mocks.read,
  onPendingExitQueueChanged: mocks.subscribe,
}));
import { startPendingExitNotifyScheduler } from '../../../src/mobile/race/exitNotifyScheduler';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('exit notification scheduling', () => {
  it('wakes on connectivity and retries at backoff deadlines', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    const events = new EventTarget();
    const network = { onLine: false };
    vi.stubGlobal('window', events);
    vi.stubGlobal('navigator', network);
    mocks.subscribe.mockReturnValue(() => undefined);
    mocks.flush.mockResolvedValue({ sent: 0, dequeued: 0, kept: 1 });
    mocks.read.mockResolvedValue([{ nextRetryAt: 11000 }]);
    const stop = startPendingExitNotifyScheduler();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.flush).toHaveBeenCalledTimes(1);
    network.onLine = true;
    events.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.flush).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.flush).toHaveBeenCalledTimes(3);
    stop();
  });

  it('reuses a single scheduler instance when started repeatedly', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    const events = new EventTarget();
    const addListener = vi.spyOn(events, 'addEventListener');
    const removeListener = vi.spyOn(events, 'removeEventListener');
    vi.stubGlobal('window', events);
    vi.stubGlobal('navigator', { onLine: true });
    mocks.subscribe.mockReturnValue(() => undefined);
    mocks.flush.mockResolvedValue({ sent: 0, dequeued: 0, kept: 0 });
    mocks.read.mockResolvedValue([]);
    const stopA = startPendingExitNotifyScheduler();
    try {
      const stopB = startPendingExitNotifyScheduler();
      expect(stopB).toBe(stopA);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.flush).toHaveBeenCalledTimes(1);
      expect(addListener).toHaveBeenCalledTimes(1);
      expect(mocks.subscribe).toHaveBeenCalledTimes(1);
      stopA();
      expect(removeListener).toHaveBeenCalledTimes(1);
      const stopC = startPendingExitNotifyScheduler();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.flush).toHaveBeenCalledTimes(2);
      stopC();
    } finally {
      stopA();
    }
  });
});
