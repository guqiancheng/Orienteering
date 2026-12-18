export function formatTrainingElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00.0';
  const totalTenths = Math.floor(ms / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const body = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
  return hours > 0 ? `${hours}:${body}` : body;
}

export function formatTrainingDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Shanghai',
  }).format(new Date(ms));
}

export function formatTrainingWindowRemaining(expiresAt: number, nowMs: number): string {
  const remaining = expiresAt - nowMs;
  if (!Number.isFinite(remaining)) return '窗口时间未知';
  if (remaining <= 0) return '本地时间已超过 72 小时窗口，提交时如服务器确认超期将清理并返回主页';
  const totalMinutes = Math.floor(remaining / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `窗口剩余 ${hours} 小时 ${minutes} 分钟`;
  return `窗口剩余 ${Math.max(1, minutes)} 分钟`;
}

export function formatTrainingDuration(ms: number | null | undefined): string {
  return formatTrainingElapsed(ms ?? 0);
}
