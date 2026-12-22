/**
 * W3 API 轻量封装：教练分析时间范围查询与队员赛季积分榜。
 * 仅转调共享 apiClient，不修改生成契约类型。
 */
import { apiClient } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import type { AnalysisScope } from './model';

export type EventAnalysisResponse = components['schemas']['EventAnalysisResponse'];
export type AthleteLeaderboardResponse = components['schemas']['AthleteLeaderboardResponse'];

export interface AnalysisTimeQueryRange {
  /** 包含下限（UTC ms）。 */
  startAt?: number;
  /** 包含上限（UTC ms）。 */
  endAt?: number;
}

export function getEventAnalysisInRange(
  eventId: number,
  scope: AnalysisScope = 'RACE',
  range: AnalysisTimeQueryRange = {},
  signal?: AbortSignal,
): Promise<EventAnalysisResponse> {
  return apiClient.request('get', '/api/v1/admin/events/{id}/analysis', {
    pathParams: { id: eventId },
    query: {
      scope,
      ...(range.startAt !== undefined ? { start_at: range.startAt } : {}),
      ...(range.endAt !== undefined ? { end_at: range.endAt } : {}),
    },
    signal,
  });
}

export interface AthletesLeaderboardQuery {
  startAt?: number;
  endAt?: number;
  groupName?: string;
}

export function getAthletesLeaderboard(
  params: AthletesLeaderboardQuery = {},
  signal?: AbortSignal,
): Promise<AthleteLeaderboardResponse> {
  return apiClient.request('get', '/api/v1/admin/athletes/leaderboard', {
    query: {
      ...(params.startAt !== undefined ? { start_at: params.startAt } : {}),
      ...(params.endAt !== undefined ? { end_at: params.endAt } : {}),
      ...(params.groupName !== undefined ? { group_name: params.groupName } : {}),
    },
    signal,
  });
}
