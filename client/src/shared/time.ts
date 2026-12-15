/** Asia/Shanghai is a fixed UTC+8 zone without daylight saving time. */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Formats an epoch-millisecond timestamp as `HH:MM` in Asia/Shanghai,
 * independent of the runtime's local timezone. Returns null for missing or invalid input.
 */
export function formatShanghaiHHMM(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return null;
  }
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  const hours = String(shifted.getUTCHours()).padStart(2, '0');
  const minutes = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

/** Start-time label for leaderboards: missing device start shows 开始时间未知. */
export function formatStartTimeLabel(ms: number | null | undefined): string {
  return formatShanghaiHHMM(ms) ?? '开始时间未知';
}

/**
 * Leaderboard display label: `姓名 (HH:MM)` (or `姓名 (开始时间未知)`).
 * `player_name` itself stays untouched for search, export and storage.
 */
export function formatLeaderboardName(entry: {
  player_name: string;
  started_at_device?: number | null;
}): string {
  return `${entry.player_name} (${formatStartTimeLabel(entry.started_at_device)})`;
}

/** Server-reported start time must always be labeled as such, never mixed with departure time. */
export function formatServerReportedTime(ms: number | null | undefined): string {
  const time = formatShanghaiHHMM(ms);
  return time ? `上报时间 ${time}` : '上报时间未知';
}
