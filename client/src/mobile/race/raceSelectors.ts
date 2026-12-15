import type { RaceState } from './raceActions';
import { hasAttemptForEveryControl } from './raceData';
import type { RaceAttempt, RaceData } from './types';

export function attemptsForSeq(
  state: Pick<RaceData, 'attempts'>,
  seq: number,
): RaceAttempt[] {
  return state.attempts.filter((attempt) => attempt.seq === seq);
}

export function latestAttempt(
  state: Pick<RaceData, 'attempts'>,
  seq: number,
): RaceAttempt | null {
  let latest: RaceAttempt | null = null;
  for (const attempt of state.attempts) {
    if (attempt.seq !== seq) {
      continue;
    }
    if (!latest || attempt.attemptSeq > latest.attemptSeq) {
      latest = attempt;
    }
  }
  return latest;
}

export function canFinishRun(state: RaceState | RaceData): boolean {
  return Boolean(
    state.run && !state.pendingCapture && !state.localStopped && hasAttemptForEveryControl(state),
  );
}

/** Attempts frozen at stop time that still need to be uploaded to the server. */
export function pendingUploadAttempts(state: RaceData): RaceAttempt[] {
  if (!state.localStopped || !state.expectedAttemptIds) {
    return [];
  }
  if (state.receipt) {
    const missing = new Set(state.receipt.missing);
    return state.attempts
      .filter((attempt) => missing.has(attempt.id) && attempt.uploadState !== 'conflict')
      .sort((a, b) => a.attemptSeq - b.attemptSeq);
  }
  const expected = new Set(state.expectedAttemptIds);
  return state.attempts
    .filter((attempt) => expected.has(attempt.id) && attempt.uploadState === 'pending')
    .sort((a, b) => a.attemptSeq - b.attemptSeq);
}

export function conflictingUploadAttempts(state: RaceData): RaceAttempt[] {
  return state.attempts.filter((attempt) => attempt.uploadState === 'conflict');
}
