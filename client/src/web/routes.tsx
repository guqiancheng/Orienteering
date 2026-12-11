import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';

/**
 * Frozen Web Admin route table established in M1-1.
 * Subsequent tasks (M2-4, M2-5, M4-2) wire their authorized pages into these paths
 * without registering duplicate route trees.
 */
export const WEB_ROUTES = {
  LOGIN: '/login',
  EVENTS: '/events',
  EVENT_NEW: '/events/new',
  EVENT_DETAIL: '/events/:eventId',
  EVENT_COURSE: '/events/:eventId/course',
  HISTORY: '/history',
  HISTORY_DETAIL: '/history/:eventId',
  JOIN_FALLBACK: '/join',
} as const;

export interface WebRouteElements {
  login?: ReactNode;
  events?: ReactNode;
  eventNew?: ReactNode;
  eventDetail?: ReactNode;
  eventCourse?: ReactNode;
  history?: ReactNode;
  historyDetail?: ReactNode;
  joinFallback?: ReactNode;
}

function WebRoutePlaceholder({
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
      className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-6 py-12"
    >
      <p className="text-xs font-semibold uppercase tracking-widest text-slate-500">
        Orienteering Web Admin · {owner}
      </p>
      <h1 className="mt-2 text-2xl font-bold text-slate-900">{title}</h1>
      <p className="mt-2 text-sm text-slate-600">
        当前路由已由 M1-1 冻结（<code>{route}</code>），页面实现将在 {owner} 接入。
      </p>
    </main>
  );
}

function JoinFallbackNotice() {
  const [params] = useSearchParams();
  const code = params.get('code')?.trim().toUpperCase() ?? '';
  return (
    <main
      data-route={WEB_ROUTES.JOIN_FALLBACK}
      className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 text-center"
    >
      <h1 className="text-2xl font-bold text-slate-900">请使用定向越野 Android App 扫码</h1>
      <p className="mt-3 text-sm leading-6 text-slate-600">
        此二维码仅用于选手通过 Android App 扫码参赛。如已安装 App，请打开扫码或手动输入赛事码。
      </p>
      {code ? (
        <p className="mt-6 rounded-lg border border-slate-200 bg-white py-3 text-2xl font-bold tracking-[0.2em] text-slate-900">
          {code}
        </p>
      ) : null}
    </main>
  );
}

export function WebRoutes({ elements = {} }: { elements?: WebRouteElements }) {
  return (
    <Routes>
      <Route path="/" element={<Navigate to={WEB_ROUTES.EVENTS} replace />} />
      <Route
        path={WEB_ROUTES.LOGIN}
        element={
          elements.login ?? (
            <WebRoutePlaceholder title="管理员登录" route={WEB_ROUTES.LOGIN} owner="M2-5" />
          )
        }
      />
      <Route
        path={WEB_ROUTES.EVENTS}
        element={
          elements.events ?? (
            <WebRoutePlaceholder title="赛事列表" route={WEB_ROUTES.EVENTS} owner="M2-5" />
          )
        }
      />
      <Route
        path={WEB_ROUTES.EVENT_NEW}
        element={
          elements.eventNew ?? (
            <WebRoutePlaceholder title="新建赛事" route={WEB_ROUTES.EVENT_NEW} owner="M2-5" />
          )
        }
      />
      <Route
        path={WEB_ROUTES.EVENT_DETAIL}
        element={
          elements.eventDetail ?? (
            <WebRoutePlaceholder
              title="赛事详情与产物发布"
              route={WEB_ROUTES.EVENT_DETAIL}
              owner="M2-5"
            />
          )
        }
      />
      <Route
        path={WEB_ROUTES.EVENT_COURSE}
        element={
          elements.eventCourse ?? (
            <WebRoutePlaceholder
              title="高德地图路线编辑器"
              route={WEB_ROUTES.EVENT_COURSE}
              owner="M2-4"
            />
          )
        }
      />
      <Route
        path={WEB_ROUTES.HISTORY}
        element={
          elements.history ?? (
            <WebRoutePlaceholder title="历史赛事列表" route={WEB_ROUTES.HISTORY} owner="M4-2" />
          )
        }
      />
      <Route
        path={WEB_ROUTES.HISTORY_DETAIL}
        element={
          elements.historyDetail ?? (
            <WebRoutePlaceholder
              title="历史赛事榜单摘要"
              route={WEB_ROUTES.HISTORY_DETAIL}
              owner="M4-2"
            />
          )
        }
      />
      <Route
        path={WEB_ROUTES.JOIN_FALLBACK}
        element={elements.joinFallback ?? <JoinFallbackNotice />}
      />
      <Route path="*" element={<Navigate to={WEB_ROUTES.EVENTS} replace />} />
    </Routes>
  );
}

export default function WebRouter({ elements }: { elements?: WebRouteElements }) {
  return (
    <BrowserRouter>
      <WebRoutes elements={elements} />
    </BrowserRouter>
  );
}
