import { flushPendingExitNotifies, onPendingExitQueueChanged, readPendingExitNotifies } from './exitNotifyQueue';

/** Keeps the device queue progressing while the app is running. */
export function startPendingExitNotifyScheduler(): () => void {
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
  wake();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
    if (typeof window !== 'undefined') window.removeEventListener('online', wake);
  };
}
