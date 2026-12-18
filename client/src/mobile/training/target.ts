/**
 * Canonical comparison of training server targets.
 *
 * An empty normalized base URL is a concrete same-origin target, never a
 * wildcard: stored sessions/training slots bound to an explicit server must not
 * be recovered or submitted when the effective target is the default base.
 */
export function normalizeTrainingBaseUrl(raw: string | undefined): string {
  let normalized = (raw ?? '').trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isSameTrainingTarget(
  a: string | undefined,
  b: string | undefined,
): boolean {
  return normalizeTrainingBaseUrl(a) === normalizeTrainingBaseUrl(b);
}

/** Raised before any network call when the current target no longer owns the training slot. */
export class TrainingTargetMismatchError extends Error {
  constructor() {
    super('TRAINING_TARGET_MISMATCH');
    this.name = 'TrainingTargetMismatchError';
  }
}

export function isTrainingTargetMismatchError(
  value: unknown,
): value is TrainingTargetMismatchError {
  return value instanceof TrainingTargetMismatchError;
}
