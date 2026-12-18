import { normalizeTrainingBaseUrl } from './target';
import type {
  TrainingIdentity,
  TrainingPrepareDraft,
} from './types';

export function createTrainingClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2);
  return `training-${Date.now().toString(36)}-${random}`;
}

/**
 * Reuses the same `client_training_id` only for the same athlete/server/event.
 * A lost prepare response can therefore be replayed idempotently; choosing a
 * different course always gets a fresh ID instead of hitting TRAINING_CONFLICT.
 */
export function resolveTrainingPrepareDraft(options: {
  existing: TrainingPrepareDraft | null;
  identity: TrainingIdentity;
  eventId: number;
  nowMs?: number;
  idFactory?: () => string;
}): { draft: TrainingPrepareDraft; reused: boolean } {
  const { existing, identity, eventId } = options;
  if (
    existing &&
    existing.serverInstanceId === identity.serverInstanceId &&
    existing.athleteId === identity.athleteId &&
    existing.eventId === eventId &&
    normalizeTrainingBaseUrl(existing.serverBaseUrl) ===
      normalizeTrainingBaseUrl(identity.serverBaseUrl) &&
    existing.clientTrainingId
  ) {
    return { draft: existing, reused: true };
  }
  const idFactory = options.idFactory ?? createTrainingClientId;
  return {
    draft: {
      version: 1,
      serverInstanceId: identity.serverInstanceId,
      serverBaseUrl: normalizeTrainingBaseUrl(identity.serverBaseUrl),
      athleteId: identity.athleteId,
      eventId,
      clientTrainingId: idFactory(),
      createdAt: options.nowMs ?? Date.now(),
    },
    reused: false,
  };
}

export function trainingPrepareBlockMessage(options: { hasFormalRun: boolean }): string | null {
  if (options.hasFormalRun) {
    return '当前有进行中的正式赛记录，请先完成或退出后再开始训练。';
  }
  return null;
}
