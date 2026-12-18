import { flushPendingExitNotifies, onPendingExitQueueChanged, readPendingExitNotifies } from './exitNotifyQueue';

let activeStop: (() => void) | null = null;

/** Keeps the device queue progressing while the app is running (single instance). */
export function startPendingExitNotifyScheduler(): () => void {
  if (activeStop) {
    return activeStop;
  }
  let stopped = false;
  let running = false;
  let rerun = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
  const schedule = (delay: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(wake, Math.max(0, delay));
  };
  const wake = () => {
    if (stopped) return;
    if (running) { rerun = true; return; }
    if (timer) clearTimeout(timer);
    timer = undefined;
    running = true;
    void (async () => {
      try {
        await flushPendingExitNotifies();
        const items = await readPendingExitNotifies();
        if (online() && items.length) {
          const next = Math.min(...items.map((item) => item.nextRetryAt ?? Date.now()));
          schedule(Math.max(1000, next - Date.now()));
        }
      } catch {
        schedule(30_000);
      } finally {
        running = false;
        if (rerun) { rerun = false; schedule(0); }
      }
    })();
  };
  const unsubscribe = onPendingExitQueueChanged(wake);
  if (typeof window !== 'undefined') window.addEventListener('online', wake);
  const stop = () => {
    if (activeStop !== stop) return;
    activeStop = null;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    unsubscribe();
    if (typeof window !== 'undefined') window.removeEventListener('online', wake);
  };
  activeStop = stop;
  wake();
  return stop;
}
