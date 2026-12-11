import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';
import { EventCoursePage } from './pages/EventCoursePage';
import { EventDetailPage } from './pages/EventDetailPage';
import { EventListPage } from './pages/EventListPage';
import { EventNewPage } from './pages/EventNewPage';
import { LoginPage } from './pages/LoginPage';

/**
 * Frozen Web Admin route table established in M1-1.
 * M2-5 wires the login, event list, create, detail and course pages into these
 * paths; M4-2 wires the history pages through the same `elements` seam.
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

export function eventDetailPath(eventId: number): string {
  return WEB_ROUTES.EVENT_DETAIL.replace(':eventId', String(eventId));
}

export function eventCoursePath(eventId: number): string {
  return WEB_ROUTES.EVENT_COURSE.replace(':eventId', String(eventId));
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
      <Route path={WEB_ROUTES.LOGIN} element={elements.login ?? <LoginPage />} />
      <Route path={WEB_ROUTES.EVENTS} element={elements.events ?? <EventListPage />} />
      <Route path={WEB_ROUTES.EVENT_NEW} element={elements.eventNew ?? <EventNewPage />} />
      <Route
        path={WEB_ROUTES.EVENT_DETAIL}
        element={elements.eventDetail ?? <EventDetailPage />}
      />
      <Route
        path={WEB_ROUTES.EVENT_COURSE}
        element={elements.eventCourse ?? <EventCoursePage />}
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
