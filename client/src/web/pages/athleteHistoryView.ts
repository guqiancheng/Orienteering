import type { AthleteRunSummary } from './adminApi';
import type { components } from '../../shared/api/schema';

type TrackOwnerType = components['schemas']['TrackOwnerType'];
type TrackStatus = components['schemas']['TrackStatus'];

export type AthleteKindFilter = 'ALL' | 'RACE' | 'TRAINING';
export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger';

export const ATHLETE_KIND_FILTERS: readonly { value: AthleteKindFilter; label: string }[] = [
  { value: 'ALL', label: '全部' },
  { value: 'RACE', label: '正式赛' },
  { value: 'TRAINING', label: '赛后训练' },
];

export const ATHLETE_KIND_META: Record<TrackOwnerType, { label: string }> = {
  RACE: { label: '正式赛' },
  TRAINING: { label: '赛后训练' },
};

export const TRACK_STATUS_META: Record<TrackStatus, { label: string; tone: BadgeTone }> = {
  NONE: { label: '无轨迹', tone: 'neutral' },
  RECORDING: { label: '记录中', tone: 'neutral' },
  PARTIAL: { label: '部分上传', tone: 'warning' },
  UPLOADED: { label: '已上传', tone: 'success' },
  FAILED: { label: '上传失败', tone: 'danger' },
};

const RACE_OUTCOME_META: Record<string, { label: string; tone: BadgeTone }> = {
  VALID: { label: '有效', tone: 'success' },
  INVALID: { label: '无效', tone: 'danger' },
  ABANDONED: { label: '弃权', tone: 'warning' },
  DNF: { label: 'DNF', tone: 'warning' },
  INCOMPLETE_UPLOAD: { label: '缺件', tone: 'warning' },
};

const TRAINING_OUTCOME_META: Record<string, { label: string; tone: BadgeTone }> = {
  VALID: { label: '有效', tone: 'success' },
  INVALID: { label: '无效', tone: 'danger' },
  ABANDONED: { label: '弃权', tone: 'warning' },
};

export interface AthleteRecordStatus {
  key: string;
  label: string;
  tone: BadgeTone;
  provisional: boolean;
  expired: boolean;
  clockHidden: boolean;
}

/** 服务端在核时待处理或核时驳回时会同时置空 duration_ms 与 effective_duration_ms。 */
export function isClockHiddenRecord(
  record: Pick<AthleteRunSummary, 'kind' | 'outcome' | 'duration_ms' | 'effective_duration_ms'>,
): boolean {
  return (
    record.kind === 'RACE' &&
    record.outcome === 'VALID' &&
    record.duration_ms == null &&
    record.effective_duration_ms == null
  );
}

export function classifyAthleteRecord(record: AthleteRunSummary): AthleteRecordStatus {
  const provisional = record.kind === 'RACE' && record.provisional === true;
  const expired = record.kind === 'TRAINING' && record.expired === true;
  const clockHidden = isClockHiddenRecord(record);
  const flags = { provisional, expired, clockHidden };

  if (record.kind === 'TRAINING') {
    if (expired) {
      return { key: 'EXPIRED', label: '已过期', tone: 'warning', ...flags };
    }
    if (record.training_status === 'IN_PROGRESS') {
      return { key: 'IN_PROGRESS', label: '进行中', tone: 'neutral', ...flags };
    }
    if (record.training_status === 'ABANDONED') {
      return { key: 'ABANDONED', label: '弃权', tone: 'warning', ...flags };
    }
    if (record.training_status === 'SUBMITTED') {
      const meta = record.outcome ? TRAINING_OUTCOME_META[record.outcome] : undefined;
      if (meta) return { key: record.outcome ?? 'VALID', ...meta, ...flags };
      return { key: 'SUBMITTED', label: '已提交', tone: 'neutral', ...flags };
    }
    return { key: 'UNKNOWN', label: '未提交', tone: 'neutral', ...flags };
  }

  const meta = record.outcome ? RACE_OUTCOME_META[record.outcome] : undefined;
  if (meta) return { key: record.outcome ?? 'VALID', ...meta, ...flags };
  return { key: 'PENDING', label: '未出分', tone: 'neutral', ...flags };
}

export function filterAthleteRecords(
  items: AthleteRunSummary[],
  filter: AthleteKindFilter,
): AthleteRunSummary[] {
  if (filter === 'ALL') return items;
  return items.filter((item) => item.kind === filter);
}

export function effectiveDurationMs(record: AthleteRunSummary): number | null {
  for (const candidate of [record.effective_duration_ms, record.duration_ms]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return null;
}

export function recordTimestamp(record: AthleteRunSummary): number {
  const candidates = [
    record.result_ready_at,
    record.finished_at_device,
    record.started_at_device,
    record.prepared_at,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return 0;
}

/** 配速（秒/公里）：duration_ms / distance_m 的量纲恰为 s/km。 */
export function computePaceSecPerKm(
  durationMs: number | null | undefined,
  distanceM: number | null | undefined,
): number | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  if (typeof distanceM !== 'number' || !Number.isFinite(distanceM) || distanceM <= 0) return null;
  return durationMs / distanceM;
}

export interface AthleteTrendPoint {
  key: string;
  kind: TrackOwnerType;
  label: string;
  timestamp: number;
  durationMs: number;
  paceSecPerKm: number | null;
  provisional: boolean;
  expired: boolean;
}

/** 按时间正序输出可用于趋势的记录；核时隐藏、未完赛或已过期记录自动跳过。 */
export function buildTrendPoints(
  items: AthleteRunSummary[],
  distancesByEvent: Record<number, number | null | undefined>,
): AthleteTrendPoint[] {
  const points: AthleteTrendPoint[] = [];
  for (const item of items) {
    const durationMs = effectiveDurationMs(item);
    if (durationMs === null) continue;
    points.push({
      key: `${item.kind}-${item.id}`,
      kind: item.kind,
      label: item.event_name,
      timestamp: recordTimestamp(item),
      durationMs,
      paceSecPerKm: computePaceSecPerKm(durationMs, distancesByEvent[item.event_id]),
      provisional: item.kind === 'RACE' && item.provisional === true,
      expired: item.kind === 'TRAINING' && item.expired === true,
    });
  }
  points.sort((a, b) => a.timestamp - b.timestamp || a.key.localeCompare(b.key));
  return points;
}

export interface AthleteRecordsSummary {
  total: number;
  race: number;
  training: number;
  valid: number;
  provisional: number;
  expired: number;
  clockHidden: number;
}

export function summarizeAthleteRecords(items: AthleteRunSummary[]): AthleteRecordsSummary {
  const summary: AthleteRecordsSummary = {
    total: items.length,
    race: 0,
    training: 0,
    valid: 0,
    provisional: 0,
    expired: 0,
    clockHidden: 0,
  };
  for (const item of items) {
    if (item.kind === 'RACE') summary.race += 1;
    else summary.training += 1;
    const status = classifyAthleteRecord(item);
    if (status.key === 'VALID' && !status.expired) summary.valid += 1;
    if (status.provisional) summary.provisional += 1;
    if (status.expired) summary.expired += 1;
    if (status.clockHidden) summary.clockHidden += 1;
  }
  return summary;
}
