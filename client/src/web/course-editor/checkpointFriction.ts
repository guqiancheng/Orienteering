import { apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';

export type CheckpointFrictionResponse = components['schemas']['CheckpointFrictionResponse'];
export type CheckpointFrictionItem = components['schemas']['CheckpointFrictionItem'];
export type CheckpointFrictionLevel = components['schemas']['CheckpointFrictionLevel'];

export interface CheckpointFrictionState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  response: CheckpointFrictionResponse | null;
}

export const CHECKPOINT_FRICTION_LEVEL_LABELS: Record<CheckpointFrictionLevel, string> = {
  OK: '正常',
  WARNING: '需关注',
  HIGH: '高摩擦',
};

const LEVEL_SEVERITY: Record<CheckpointFrictionLevel, number> = {
  OK: 0,
  WARNING: 1,
  HIGH: 2,
};

/** Read-only source-event friction lookup; never writes or mutates the event. */
export function fetchCheckpointFriction(
  eventId: number,
  signal?: AbortSignal,
): Promise<CheckpointFrictionResponse> {
  return apiClient.request('get', '/api/v1/admin/events/{id}/checkpoint-friction', {
    pathParams: { id: eventId },
    signal,
  });
}

export function formatFrictionRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0%';
  return `${Math.round(rate * 100)}%`;
}

export function checkpointFrictionLabel(
  item: Pick<CheckpointFrictionItem, 'seq' | 'code'>,
): string {
  return item.code ? `第 ${item.seq} 点（${item.code}）` : `第 ${item.seq} 点`;
}

/** HIGH items first, then WARNING, then OK in course order. */
export function sortCheckpointFrictionItems(
  items: CheckpointFrictionItem[] = [],
): CheckpointFrictionItem[] {
  return [...items].sort(
    (left, right) =>
      LEVEL_SEVERITY[right.level] - LEVEL_SEVERITY[left.level] || left.seq - right.seq,
  );
}

export interface CheckpointFrictionSummary {
  hasSource: boolean;
  totalCount: number;
  warningCount: number;
  highCount: number;
  hasAttention: boolean;
  attentionItems: CheckpointFrictionItem[];
  summaryText: string;
}

export function summarizeCheckpointFriction(
  response: CheckpointFrictionResponse | null | undefined,
): CheckpointFrictionSummary {
  const items = response?.items ?? [];
  const attentionItems = sortCheckpointFrictionItems(items).filter((item) => item.level !== 'OK');
  const warningCount = attentionItems.filter((item) => item.level === 'WARNING').length;
  const highCount = attentionItems.filter((item) => item.level === 'HIGH').length;
  const hasAttention = attentionItems.length > 0;
  let summaryText = '';
  if (hasAttention) {
    const labels = attentionItems
      .slice(0, 3)
      .map(
        (item) =>
          `${checkpointFrictionLabel(item)}${CHECKPOINT_FRICTION_LEVEL_LABELS[item.level]}`,
      )
      .join('、');
    const suffix =
      attentionItems.length > 3 ? ` 等共 ${attentionItems.length} 处` : '';
    summaryText = `克隆源赛事 #${response?.source_event_id ?? '—'} 发现 ${attentionItems.length} 个摩擦度需关注检查点（高摩擦 ${highCount}、需关注 ${warningCount}）：${labels}${suffix}`;
  }
  return {
    hasSource: response?.source_event_id != null,
    totalCount: items.length,
    warningCount,
    highCount,
    hasAttention,
    attentionItems,
    summaryText,
  };
}
