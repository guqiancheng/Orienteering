/**
 * Web 路由路径常量与纯路径构造函数。
 * 不依赖任何页面组件，供页面/hook 与路由表共同引用，避免路由与页面循环依赖。
 */
export const WEB_ROUTES = {
  LOGIN: '/login',
  EVENTS: '/events',
  EVENT_NEW: '/events/new',
  EVENT_DETAIL: '/events/:eventId',
  EVENT_COURSE: '/events/:eventId/course',
  COACH_ANALYSIS: '/events/:eventId/analysis',
  MAP_STUDIO: '/map-studio',
  EVENT_MAP_STUDIO: '/events/:eventId/map-studio',
  HISTORY: '/history',
  HISTORY_DETAIL: '/history/:eventId',
  ATHLETES: '/athletes',
  ATHLETE_HISTORY: '/athletes/:athleteId/history',
  ATHLETE_RECORD_DETAIL: '/athletes/:athleteId/records/:kind/:recordId',
  JOIN_FALLBACK: '/join',
} as const;

export function eventDetailPath(eventId: number): string {
  return WEB_ROUTES.EVENT_DETAIL.replace(':eventId', String(eventId));
}

export function eventCoursePath(eventId: number): string {
  return WEB_ROUTES.EVENT_COURSE.replace(':eventId', String(eventId));
}

export function eventCoachAnalysisPath(eventId: number): string {
  return WEB_ROUTES.COACH_ANALYSIS.replace(':eventId', String(eventId));
}

export function eventMapStudioPath(
  eventId: number,
  renderMode?: 'BASE_MAP' | 'FINISHED_MAP' | null,
): string {
  const path = WEB_ROUTES.EVENT_MAP_STUDIO.replace(':eventId', String(eventId));
  return renderMode ? `${path}?render_mode=${renderMode}` : path;
}

export function athleteHistoryPath(athleteId: number): string {
  return WEB_ROUTES.ATHLETE_HISTORY.replace(':athleteId', String(athleteId));
}

export function athleteRecordDetailPath(
  athleteId: number,
  kind: 'RACE' | 'TRAINING',
  recordId: number,
): string {
  return WEB_ROUTES.ATHLETE_RECORD_DETAIL.replace(':athleteId', String(athleteId))
    .replace(':kind', kind)
    .replace(':recordId', String(recordId));
}
