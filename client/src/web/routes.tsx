import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';
import { EventCoursePage } from './pages/EventCoursePage';
import { EventDetailPage } from './pages/EventDetailPage';
import { EventListPage } from './pages/EventListPage';
import { EventNewPage } from './pages/EventNewPage';
import { HistoryDetailPage, HistoryPage } from './pages/HistoryPage';
import { LoginPage } from './pages/LoginPage';

// Web-OCAD 制图工作台（Paper.js 矢量引擎）单独成块，按需加载，不影响既有页面首屏。
const MapStudioPage = lazy(() =>
  import('./map-studio/MapStudioPage').then((module) => ({ default: module.MapStudioPage })),
);

function MapStudioFallback() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F4F6EF] text-sm text-[#465F59]">
      正在加载 Web-OCAD 制图工作台…
    </div>
  );
}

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
  MAP_STUDIO: '/map-studio',
  EVENT_MAP_STUDIO: '/events/:eventId/map-studio',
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
  mapStudio?: ReactNode;
  eventMapStudio?: ReactNode;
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

export function eventMapStudioPath(
  eventId: number,
  renderMode?: 'BASE_MAP' | 'FINISHED_MAP' | null,
): string {
  const path = WEB_ROUTES.EVENT_MAP_STUDIO.replace(':eventId', String(eventId));
  return renderMode ? `${path}?render_mode=${renderMode}` : path;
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

function WebRoutes({ elements = {} }: { elements?: WebRouteElements }) {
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
        path={WEB_ROUTES.MAP_STUDIO}
        element={
          elements.mapStudio ?? (
            <Suspense fallback={<MapStudioFallback />}>
              <MapStudioPage />
            </Suspense>
          )
        }
      />
      <Route
        path={WEB_ROUTES.EVENT_MAP_STUDIO}
        element={
          elements.eventMapStudio ?? (
            <Suspense fallback={<MapStudioFallback />}>
              <MapStudioPage />
            </Suspense>
          )
        }
      />
      <Route
        path={WEB_ROUTES.HISTORY}
        element={elements.history ?? <HistoryPage />}
      />
      <Route
        path={WEB_ROUTES.HISTORY_DETAIL}
        element={elements.historyDetail ?? <HistoryDetailPage />}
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
