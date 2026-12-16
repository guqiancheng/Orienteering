import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';
import { Compass } from 'lucide-react';
import { StatusPulse, TopoBeamsBackground } from './ui';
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
    <div className="web-tactical relative flex min-h-screen items-center justify-center overflow-hidden bg-tactical-bg px-6 font-tactical text-tactical-ink">
      <TopoBeamsBackground className="opacity-70" />
      <div className="relative z-10 rounded-xl border border-tactical-border bg-[color:var(--tactical-glass)] px-6 py-4 backdrop-blur-xl">
        <StatusPulse label="正在加载 Web-OCAD 制图工作台…" tone="live" />
      </div>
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
      className="web-tactical relative isolate flex min-h-screen flex-col items-center justify-center overflow-hidden bg-tactical-bg px-6 py-12 text-center font-tactical text-tactical-ink"
    >
      <TopoBeamsBackground className="opacity-80" />
      <div className="relative z-10 w-full max-w-md rounded-2xl border border-tactical-border bg-[color:var(--tactical-glass)] p-8 shadow-[0_24px_80px_-32px_rgba(0,0,0,0.9)] backdrop-blur-xl">
        <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-tactical-border-strong bg-tactical-surface-2 text-tactical-accent">
          <Compass size={24} aria-hidden="true" />
        </span>
        <p className="mt-4 text-[11px] font-semibold uppercase tracking-[0.2em] text-tactical-muted">
          Orienteering · Join
        </p>
        <h1 className="mt-2 text-2xl font-bold text-tactical-ink">请使用定向越野 Android App 扫码</h1>
        <p className="mt-3 text-sm leading-6 text-tactical-muted">
          此二维码仅用于选手通过 Android App 扫码参赛。如已安装 App，请打开扫码或手动输入赛事码。
        </p>
        {code ? (
          <p className="mt-6 rounded-xl border border-tactical-border-strong bg-tactical-surface-2 py-3 text-2xl font-bold tracking-[0.2em] text-tactical-accent tabular-nums">
            {code}
          </p>
        ) : null}
      </div>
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
