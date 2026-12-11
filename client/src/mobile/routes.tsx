import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';

/**
 * Frozen Mobile App route table established in M1-1.
 * Subsequent tasks (M3-3, M3-4, M4-2) wire their authorized pages into these paths
 * without registering duplicate route trees.
 */
export const MOBILE_ROUTES = {
  JOIN: '/join',
  LOBBY: '/lobby',
  RACE: '/race',
  UPLOAD: '/upload',
  RESULT: '/result',
  SETTINGS: '/settings',
  ADMIN_LOGIN: '/admin/login',
  ADMIN_MONITOR: '/admin/events/:eventId/monitor',
  ADMIN_CLOCK_REVIEWS: '/admin/events/:eventId/clock-reviews',
  ADMIN_APPEALS: '/admin/events/:eventId/appeals',
  ADMIN_RUN_REVIEW: '/admin/events/:eventId/runs/:runId/review',
  ADMIN_END_EVENT: '/admin/events/:eventId/end',
  ADMIN_LEADERBOARD: '/admin/events/:eventId/leaderboard',
} as const;

export interface MobileRouteElements {
  join?: ReactNode;
  lobby?: ReactNode;
  race?: ReactNode;
  upload?: ReactNode;
  result?: ReactNode;
  settings?: ReactNode;
  adminLogin?: ReactNode;
  adminMonitor?: ReactNode;
  adminClockReviews?: ReactNode;
  adminAppeals?: ReactNode;
  adminRunReview?: ReactNode;
  adminEndEvent?: ReactNode;
  adminLeaderboard?: ReactNode;
}

function MobileRoutePlaceholder({
  title,
  route,
  owner,
}: {
  title: string;
  route: string;
  owner: string;
}) {
  return (
    <main
      data-route={route}
      className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-5 py-10"
    >
      <p className="text-xs font-semibold uppercase tracking-widest text-slate-500">
        Orienteering Mobile · {owner}
      </p>
      <h1 className="mt-2 text-2xl font-bold text-slate-900">{title}</h1>
      <p className="mt-2 text-sm text-slate-600">
        当前移动端路由已由 M1-1 冻结（<code>{route}</code>），页面实现将在 {owner} 接入。
      </p>
    </main>
  );
}

export function MobileRoutes({ elements = {} }: { elements?: MobileRouteElements }) {
  return (
    <Routes>
      <Route path="/" element={<Navigate to={MOBILE_ROUTES.JOIN} replace />} />
      <Route
        path={MOBILE_ROUTES.JOIN}
        element={
          elements.join ?? (
            <MobileRoutePlaceholder title="扫码/输入赛事码参赛" route={MOBILE_ROUTES.JOIN} owner="M3-4" />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.LOBBY}
        element={
          elements.lobby ?? (
            <MobileRoutePlaceholder title="候赛与出发起表" route={MOBILE_ROUTES.LOBBY} owner="M3-4" />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.RACE}
        element={
          elements.race ?? (
            <MobileRoutePlaceholder title="顺序拍照打卡" route={MOBILE_ROUTES.RACE} owner="M3-3" />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.UPLOAD}
        element={
          elements.upload ?? (
            <MobileRoutePlaceholder title="停表回执与集中上传" route={MOBILE_ROUTES.UPLOAD} owner="M3-3" />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.RESULT}
        element={
          elements.result ?? (
            <MobileRoutePlaceholder title="成绩对照与申诉" route={MOBILE_ROUTES.RESULT} owner="M3-4" />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.SETTINGS}
        element={
          elements.settings ?? (
            <MobileRoutePlaceholder title="设置与换机接管" route={MOBILE_ROUTES.SETTINGS} owner="M3-4" />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_LOGIN}
        element={
          elements.adminLogin ?? (
            <MobileRoutePlaceholder
              title="现场管理员 PIN 登录"
              route={MOBILE_ROUTES.ADMIN_LOGIN}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_MONITOR}
        element={
          elements.adminMonitor ?? (
            <MobileRoutePlaceholder
              title="现场赛事看板"
              route={MOBILE_ROUTES.ADMIN_MONITOR}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_CLOCK_REVIEWS}
        element={
          elements.adminClockReviews ?? (
            <MobileRoutePlaceholder
              title="待核时列表"
              route={MOBILE_ROUTES.ADMIN_CLOCK_REVIEWS}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_APPEALS}
        element={
          elements.adminAppeals ?? (
            <MobileRoutePlaceholder
              title="待处理申诉列表"
              route={MOBILE_ROUTES.ADMIN_APPEALS}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_RUN_REVIEW}
        element={
          elements.adminRunReview ?? (
            <MobileRoutePlaceholder
              title="成绩仲裁与补跑 OCR"
              route={MOBILE_ROUTES.ADMIN_RUN_REVIEW}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_END_EVENT}
        element={
          elements.adminEndEvent ?? (
            <MobileRoutePlaceholder
              title="结束比赛与受影响名单确认"
              route={MOBILE_ROUTES.ADMIN_END_EVENT}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={MOBILE_ROUTES.ADMIN_LEADERBOARD}
        element={
          elements.adminLeaderboard ?? (
            <MobileRoutePlaceholder
              title="赛事排行榜"
              route={MOBILE_ROUTES.ADMIN_LEADERBOARD}
              owner="M4-2"
            />
          )
        }
      />
      <Route path="*" element={<Navigate to={MOBILE_ROUTES.JOIN} replace />} />
    </Routes>
  );
}

export default function MobileRouter({ elements }: { elements?: MobileRouteElements }) {
  return (
    <BrowserRouter>
      <MobileRoutes elements={elements} />
    </BrowserRouter>
  );
}
