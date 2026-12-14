/**
 * 管理员路由路径与参数解析。模板值统一取自 M1-1 冻结的 MOBILE_ROUTES，
 * 本模块只做字符串替换与输入解析，避免页面各自拼接路径导致漂移。
 */

export function adminPath(
  template: string,
  params: { eventId: number; runId?: number },
): string {
  return template
    .replace(':eventId', String(params.eventId))
    .replace(':runId', String(params.runId ?? ''));
}

export function parseEventIdParam(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function parseRunIdParam(raw: string | undefined): number | null {
  return parseEventIdParam(raw);
}

export interface EventRef {
  kind: 'code' | 'id';
  value: string;
  eventId?: number;
}

/**
 * 登录页允许输入赛事码或纯数字赛事 ID。
 * 6 位字母数字优先按赛事码查询；1–5 位或 7–10 位纯数字按赛事 ID 处理；
 * 6 位纯数字先按赛事码查询，查询不到时由页面回退为 ID。
 */
export function parseEventRef(raw: string): EventRef | null {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  if (/^[A-Z0-9]{6}$/.test(trimmed)) {
    return { kind: 'code', value: trimmed };
  }
  if (/^\d{1,10}$/.test(trimmed)) {
    const eventId = Number(trimmed);
    return Number.isSafeInteger(eventId) && eventId > 0
      ? { kind: 'id', value: trimmed, eventId }
      : null;
  }
  return null;
}
