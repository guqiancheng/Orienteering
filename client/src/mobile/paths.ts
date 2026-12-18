/**
 * Mobile 路由路径常量。
 * 不依赖任何页面组件，供页面/hook 与路由表共同引用，避免路由与页面循环依赖。
 */
export const MOBILE_ROUTES = {
  JOIN: '/join',
  ATHLETE_LOGIN: '/athlete/login',
  HUB: '/hub',
  LOBBY: '/lobby',
  RACE: '/race',
  UPLOAD: '/upload',
  RESULT: '/result',
  SETTINGS: '/settings',
  TRAINING_COURSES: '/training/courses',
  TRAINING_RUN: '/training/run',
  TRAINING_UPLOAD: '/training/upload',
  TRAINING_RESULT: '/training/result',
  ADMIN_LOGIN: '/admin/login',
  ADMIN_SURVEY: '/admin/events/:eventId/survey',
  ADMIN_MONITOR: '/admin/events/:eventId/monitor',
  ADMIN_CLOCK_REVIEWS: '/admin/events/:eventId/clock-reviews',
  ADMIN_APPEALS: '/admin/events/:eventId/appeals',
  ADMIN_RUN_REVIEW: '/admin/events/:eventId/runs/:runId/review',
  ADMIN_END_EVENT: '/admin/events/:eventId/end',
  ADMIN_LEADERBOARD: '/admin/events/:eventId/leaderboard',
} as const;
