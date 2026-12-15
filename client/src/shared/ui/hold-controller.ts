export interface HoldControllerOptions {
  /** Monotonic clock; defaults to `performance.now()`. */
  now?: () => number;
  /** Called once per remaining whole second (3, 2, 1 …) while a hold is in progress. */
  onCountdown?: (remainingSeconds: number) => void;
}

export interface HoldPointerLike {
  isPrimary: boolean;
  button: number;
}

/** Only the primary pointer with the main button may drive a hold. */
export function isPrimaryHoldPointer(event: HoldPointerLike): boolean {
  return event.isPrimary === true && event.button === 0;
}

export interface HoldPointLike {
  clientX: number;
  clientY: number;
}

export function isPointerOutside(event: HoldPointLike, bounds: DOMRect | DOMRectLike): boolean {
  return (
    event.clientX < bounds.left ||
    event.clientX > bounds.right ||
    event.clientY < bounds.top ||
    event.clientY > bounds.bottom
  );
}

export interface DOMRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Timer lifecycle shared by pointer and keyboard holds.
 *
 * The setTimeout callbacks are wake-ups only: completion and countdown are
 * judged against the monotonic clock, so an early or late timer never fires the
 * action before the full duration has really elapsed.
 */
export function createHoldController(
  onHoldingChange: (holding: boolean) => void,
  onComplete: () => void,
  options: HoldControllerOptions = {},
) {
  const now = options.now ?? monotonicNow;
  const onCountdown = options.onCountdown;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let countdownTimer: ReturnType<typeof setTimeout> | null = null;
  let startedAt = 0;
  let duration = 0;
  let lastAnnounced: number | null = null;
  let locked = false;

  const clearTimers = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (countdownTimer !== null) {
      clearTimeout(countdownTimer);
      countdownTimer = null;
    }
  };

  const cancel = (notify = true) => {
    if (timer === null) return;
    clearTimers();
    lastAnnounced = null;
    if (notify) onHoldingChange(false);
  };

  const finish = () => {
    clearTimers();
    lastAnnounced = null;
    locked = true;
    onHoldingChange(false);
    onComplete();
  };

  const armCompletion = () => {
    const remaining = duration - (now() - startedAt);
    if (remaining <= 0) {
      finish();
      return;
    }
    timer = setTimeout(armCompletion, remaining);
  };

  const armCountdown = () => {
    if (!onCountdown) return;
    const remaining = duration - (now() - startedAt);
    if (remaining <= 0) return;
    const seconds = Math.ceil(remaining / 1000);
    if (seconds !== lastAnnounced) {
      lastAnnounced = seconds;
      onCountdown(seconds);
    }
    // Wake up exactly when the remaining time crosses the next whole second.
    const nextIn = remaining - (seconds - 1) * 1000;
    countdownTimer = setTimeout(armCountdown, Math.max(0, nextIn));
  };

  return {
    isHolding: () => timer !== null,
    /**
     * True after a completed hold until the caller explicitly calls `unlock()`
     * (HoldButton does so when `resetKey` changes or a new instance mounts).
     */
    isLocked: () => locked,
    unlock() {
      locked = false;
    },
    start(totalDuration: number): boolean {
      if (timer !== null || locked) return false;
      duration = Math.max(0, totalDuration);
      startedAt = now();
      lastAnnounced = null;
      onHoldingChange(true);
      if (duration === 0) {
        finish();
        return true;
      }
      armCountdown();
      timer = setTimeout(armCompletion, duration);
      return true;
    },
    cancel,
  };
}
