/** Timer lifecycle shared by pointer and keyboard holds. */
export function createHoldController(onHoldingChange: (holding: boolean) => void, onComplete: () => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = (notify = true) => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    if (notify) onHoldingChange(false);
  };
  return {
    isHolding: () => timer !== null,
    start(duration: number) {
      if (timer !== null) return false;
      onHoldingChange(true);
      timer = setTimeout(() => {
        timer = null;
        onHoldingChange(false);
        onComplete();
      }, Math.max(0, duration));
      return true;
    },
    cancel,
  };
}
