import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useSearchParams } from 'react-router-dom';
import { Compass } from 'lucide-react';
import { StatusPulse, TacticalCanvasField } from './ui';
import { AthleteHistoryPage } from './pages/AthleteHistoryPage';
import { AthleteRecordDetailPage } from './pages/AthleteRecordDetailPage';
import { AthletesPage } from './pages/AthletesPage';
import { EventCoursePage } from './pages/EventCoursePage';
import { EventDetailPage } from './pages/EventDetailPage';
import { EventListPage } from './pages/EventListPage';
import { EventNewPage } from './pages/EventNewPage';
import { HistoryDetailPage, HistoryPage } from './pages/HistoryPage';
import { LoginPage } from './pages/LoginPage';
import { WEB_ROUTES } from './paths';

export {
  WEB_ROUTES,
  athleteHistoryPath,
  athleteRecordDetailPath,
  eventCoachAnalysisPath,
  eventCoursePath,
  eventDetailPath,
  eventMapStudioPath,
} from './paths';

// Web-OCAD 制图工作台（Paper.js 矢量引擎）单独成块，按需加载，不影响既有页面首屏。
const MapStudioPage = lazy(() =>
  import('./map-studio/MapStudioPage').then((module) => ({ default: module.MapStudioPage })),
);

// 教练分析台单独成块，按需加载，不影响既有页面首屏。
const CoachAnalysisPage = lazy(() =>
  import('./pages/CoachAnalysisPage').then((module) => ({ default: module.CoachAnalysisPage })),
);

function MapStudioFallback() {
  return (
    <div className="web-tactical relative flex min-h-screen items-center justify-center overflow-hidden bg-tactical-bg px-6 font-tactical text-tactical-ink">
      <TacticalCanvasField variant="terrain3d" className="opacity-70" />
      <div className="relative z-10 rounded-xl border border-tactical-border bg-[color:var(--tactical-glass)] px-6 py-4 backdrop-blur-xl">
        <StatusPulse label="正在加载 Web-OCAD 制图工作台…" tone="live" />
      </div>
    </div>
  );
}

export interface WebRouteElements {
  login?: ReactNode;
  events?: ReactNode;
  eventNew?: ReactNode;
  eventDetail?: ReactNode;
  eventCourse?: ReactNode;
  eventAnalysis?: ReactNode;
  mapStudio?: ReactNode;
  eventMapStudio?: ReactNode;
  history?: ReactNode;
  historyDetail?: ReactNode;
  athletes?: ReactNode;
  athleteHistory?: ReactNode;
  athleteRecordDetail?: ReactNode;
  joinFallback?: ReactNode;
}

function JoinFallbackNotice() {
  const [params] = useSearchParams();
  const code = params.get('code')?.trim().toUpperCase() ?? '';
  return (
    <main
      data-route={WEB_ROUTES.JOIN_FALLBACK}
      className="web-tactical relative isolate flex min-h-screen flex-col items-center justify-center overflow-hidden bg-tactical-bg px-6 py-12 text-center font-tactical text-tactical-ink"
    >
      <TacticalCanvasField variant="nighto" className="opacity-80" />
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
        path={WEB_ROUTES.COACH_ANALYSIS}
        element={
          elements.eventAnalysis ?? (
            <Suspense fallback={<MapStudioFallback />}>
              <CoachAnalysisPage />
            </Suspense>
          )
        }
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
      <Route path={WEB_ROUTES.ATHLETES} element={elements.athletes ?? <AthletesPage />} />
      <Route
        path={WEB_ROUTES.ATHLETE_HISTORY}
        element={elements.athleteHistory ?? <AthleteHistoryPage />}
      />
      <Route
        path={WEB_ROUTES.ATHLETE_RECORD_DETAIL}
        element={elements.athleteRecordDetail ?? <AthleteRecordDetailPage />}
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
