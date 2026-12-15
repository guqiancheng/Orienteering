import type { RaceStore } from './raceStore';

/**
 * Global monotonic session generation. Every async callback that captured a
 * session ticket must re-check it before writing to the store or navigating:
 * `currentRunId === runId && currentGen === gen`, otherwise it is silently
 * dropped. The generation is bumped whenever the active run is replaced or
 * exited, so a late finish-intent / upload / photo result from the previous
 * session can never pollute the next one.
 */
let sessionGeneration = 0;

export function getSessionGeneration(): number {
  return sessionGeneration;
}

export function bumpSessionGeneration(): number {
  sessionGeneration += 1;
  return sessionGeneration;
}

/** Test-only helper: resets the module-level counter between isolated suites. */
export function resetSessionGenerationForTests(): void {
  sessionGeneration = 0;
}

export interface SessionTicket {
  runId: number | null;
  generation: number;
}

/** Snapshot of the session an async operation was started for. */
export function captureSession(store: Pick<RaceStore, 'getState'>): SessionTicket {
  const state = store.getState();
  return { runId: state.run?.runId ?? null, generation: getSessionGeneration() };
}

/** True while the store still belongs to the session the ticket was issued for. */
export function isSessionCurrent(
  store: Pick<RaceStore, 'getState'>,
  ticket: SessionTicket,
): boolean {
  const state = store.getState();
  return (
    (state.run?.runId ?? null) === ticket.runId &&
    getSessionGeneration() === ticket.generation
  );
}
