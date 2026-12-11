import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHoldController } from "./hold-controller";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("hold controller", () => {
  it("fires once only after the full duration and ignores a second start", () => {
    const change = vi.fn();
    const complete = vi.fn();
    const hold = createHoldController(change, complete);
    expect(hold.start(1200)).toBe(true);
    expect(hold.start(1200)).toBe(false);
    vi.advanceTimersByTime(1199);
    expect(complete).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(change.mock.calls).toEqual([[true], [false]]);
    expect(hold.isHolding()).toBe(false);
  });
  it.each(["release", "pointer exit", "disabled", "Escape", "blur"]) (
    "cancels before completion on %s", () => {
      const change = vi.fn();
      const complete = vi.fn();
      const hold = createHoldController(change, complete);
      hold.start(1200);
      vi.advanceTimersByTime(500);
      hold.cancel();
      hold.cancel();
      vi.advanceTimersByTime(1200);
      expect(complete).not.toHaveBeenCalled();
      expect(change.mock.calls).toEqual([[true], [false]]);
      expect(hold.isHolding()).toBe(false);
      expect(hold.start(1200)).toBe(true);
      hold.cancel(false);
    },
  );
  it("uses the latest callback and cleans up silently on unmount", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const change = vi.fn();
    let callback = first;
    const hold = createHoldController(change, () => callback());
    hold.start(1200);
    callback = latest;
    vi.advanceTimersByTime(1200);
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
    hold.start(1200);
    hold.cancel(false);
    vi.advanceTimersByTime(1200);
    expect(latest).toHaveBeenCalledTimes(1);
    expect(change.mock.calls).toEqual([[true], [false], [true]]);
  });
});
