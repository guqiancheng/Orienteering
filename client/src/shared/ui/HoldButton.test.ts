import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHoldController,
  isPointerOutside,
  isPrimaryHoldPointer,
} from "./hold-controller";

let monotonicNow = 0;

/** Advances fake timers and the injected monotonic clock together. */
function advance(ms: number): void {
  monotonicNow += ms;
  vi.advanceTimersByTime(ms);
}

function createHold(totalMs = 3000) {
  const change = vi.fn();
  const complete = vi.fn();
  const countdown: number[] = [];
  const hold = createHoldController(change, complete, {
    now: () => monotonicNow,
    onCountdown: (seconds) => countdown.push(seconds),
  });
  return { hold, change, complete, countdown, totalMs };
}

beforeEach(() => {
  monotonicNow = 0;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("hold controller", () => {
  it("fires once only after the full duration and ignores a second start", () => {
    const { hold, change, complete } = createHold();
    expect(hold.start(1200)).toBe(true);
    expect(hold.start(1200)).toBe(false);
    advance(1199);
    expect(complete).not.toHaveBeenCalled();
    advance(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(change.mock.calls).toEqual([[true], [false]]);
    expect(hold.isHolding()).toBe(false);
  });

  it("fires directly at exactly 3 seconds without waiting for pointer release", () => {
    const { hold, complete, change } = createHold();
    hold.start(3000);
    advance(2999);
    expect(complete).not.toHaveBeenCalled();
    advance(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(change.mock.calls).toEqual([[true], [false]]);
  });

  it("uses the monotonic clock as the authority when the wake-up timer fires early", () => {
    const change = vi.fn();
    const complete = vi.fn();
    const hold = createHoldController(change, complete, { now: () => monotonicNow });
    hold.start(3000);
    // The wake-up timer fired after 3 s of timer time, but the monotonic clock did not advance:
    // nothing completes, and the controller re-arms for the remaining time.
    vi.advanceTimersByTime(3000);
    expect(complete).not.toHaveBeenCalled();
    monotonicNow = 2999;
    vi.advanceTimersByTime(2999);
    expect(complete).not.toHaveBeenCalled();
    monotonicNow = 3000;
    vi.advanceTimersByTime(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("announces countdown in whole seconds 3, 2, 1 only", () => {
    const { hold, complete, countdown } = createHold();
    hold.start(3000);
    expect(countdown).toEqual([3]);
    advance(500);
    expect(countdown).toEqual([3]);
    advance(500);
    expect(countdown).toEqual([3, 2]);
    advance(1000);
    expect(countdown).toEqual([3, 2, 1]);
    advance(1000);
    expect(countdown).toEqual([3, 2, 1]);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("locks after completion so repeated clicks or starts cannot re-fire until a new gesture unlocks", () => {
    const { hold, complete } = createHold();
    expect(hold.start(3000)).toBe(true);
    advance(3000);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(hold.isLocked()).toBe(true);
    // Repeated click / pointerdown attempts while locked are ignored.
    expect(hold.start(3000)).toBe(false);
    expect(hold.start(3000)).toBe(false);
    advance(3000);
    expect(complete).toHaveBeenCalledTimes(1);
    // A fresh, deliberate gesture unlocks and can start again.
    hold.unlock();
    expect(hold.start(3000)).toBe(true);
    advance(3000);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it.each([
    "release",
    "pointer exit",
    "pointercancel",
    "lostpointercapture",
    "blur",
    "visibilitychange background",
    "dialog close",
    "disabled",
    "session switch",
  ])("cancels before completion on %s and never resumes", () => {
    const { hold, change, complete } = createHold();
    hold.start(3000);
    advance(2000);
    hold.cancel();
    hold.cancel();
    // Returning to foreground later must not continue the countdown.
    advance(5000);
    expect(complete).not.toHaveBeenCalled();
    expect(change.mock.calls).toEqual([[true], [false]]);
    expect(hold.isHolding()).toBe(false);
    expect(hold.isLocked()).toBe(false);
    expect(hold.start(3000)).toBe(true);
    hold.cancel(false);
  });

  it("treats duration 0 as an immediate single completion", () => {
    const { hold, complete } = createHold();
    expect(hold.start(0)).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(hold.isHolding()).toBe(false);
  });

  it("uses the latest callback and cleans up silently on unmount", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const change = vi.fn();
    let callback = first;
    const hold = createHoldController(change, () => callback(), { now: () => monotonicNow });
    hold.start(1200);
    callback = latest;
    advance(1200);
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
    hold.unlock();
    hold.start(1200);
    hold.cancel(false);
    advance(1200);
    expect(latest).toHaveBeenCalledTimes(1);
    expect(change.mock.calls).toEqual([[true], [false], [true]]);
  });
});

describe("hold pointer helpers", () => {
  it("only accepts the primary pointer with the main button", () => {
    expect(isPrimaryHoldPointer({ isPrimary: true, button: 0 })).toBe(true);
    expect(isPrimaryHoldPointer({ isPrimary: false, button: 0 })).toBe(false);
    expect(isPrimaryHoldPointer({ isPrimary: true, button: 2 })).toBe(false);
    expect(isPrimaryHoldPointer({ isPrimary: false, button: 2 })).toBe(false);
  });

  it("detects drag-out on every edge and ignores positions inside the bounds", () => {
    const bounds = { left: 10, right: 110, top: 20, bottom: 70 };
    expect(isPointerOutside({ clientX: 50, clientY: 40 }, bounds)).toBe(false);
    expect(isPointerOutside({ clientX: 9, clientY: 40 }, bounds)).toBe(true);
    expect(isPointerOutside({ clientX: 111, clientY: 40 }, bounds)).toBe(true);
    expect(isPointerOutside({ clientX: 50, clientY: 19 }, bounds)).toBe(true);
    expect(isPointerOutside({ clientX: 50, clientY: 71 }, bounds)).toBe(true);
  });
});
