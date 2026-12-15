import type { ClockSnapshot } from '../native/clock';

export class RaceStoreError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'RaceStoreError';
  }
}

export function assertSeq(seq: number, n: number): void {
  if (!Number.isInteger(seq) || seq < 1 || seq > n) {
    throw new RaceStoreError('SEQ_OUT_OF_RANGE', `seq must be an integer in 1..${n}`);
  }
}

export function assertSnapshot(snapshot: ClockSnapshot): void {
  if (
    !snapshot ||
    typeof snapshot.bootId !== 'string' ||
    !snapshot.bootId ||
    !Number.isFinite(snapshot.elapsedMs) ||
    !Number.isFinite(snapshot.wallClockMs)
  ) {
    throw new RaceStoreError('INVALID_CLOCK_SNAPSHOT');
  }
}
