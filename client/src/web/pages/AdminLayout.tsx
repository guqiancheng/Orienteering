import { useEffect, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Compass, History as HistoryIcon, ListChecks, LogOut, Map as MapIcon, Moon, Plus, Sun, Users, Waves } from 'lucide-react';
import {
  AnimatedTabs,
  cn,
  StatusPulse,
  TacticalCanvasField,
  type TacticalCanvasVariant,
} from '../ui';
import { useTacticalReducedMotion } from '../ui/useTacticalReducedMotion';
import { WEB_ROUTES } from '../paths';
import { useWebTheme } from '../theme';
import { clearAdminToken, hasValidAdminToken } from './adminApi';

interface AdminLayoutProps {
  title: string;
  description?: string;
  actions?: ReactNode;
  backgroundVariant?: TacticalCanvasVariant;
  children: ReactNode;
}

const focusRing = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus';
const backgroundKey = 'orienteering.web.background-paused';
// routes.tsx also imports the page modules. Resolve route constants after initialization.
function buildNavItems() {
  return [
    { to: WEB_ROUTES.EVENTS, label: '赛事列表', icon: ListChecks },
    { to: WEB_ROUTES.HISTORY, label: '历史赛事', icon: HistoryIcon },
    { to: WEB_ROUTES.EVENT_NEW, label: '新建赛事', icon: Plus },
    { to: WEB_ROUTES.ATHLETES, label: '队员管理', icon: Users },
    { to: WEB_ROUTES.MAP_STUDIO, label: '制图台', icon: MapIcon },
  ] as const;
}

function isNavActive(pathname: string, to: string): boolean {
  if (to === WEB_ROUTES.EVENT_NEW) return pathname === WEB_ROUTES.EVENT_NEW;
  if (to === WEB_ROUTES.EVENTS) {
    return pathname === WEB_ROUTES.EVENTS || /^\/events\/\d+(\/course)?$/.test(pathname);
  }
  if (to === WEB_ROUTES.HISTORY) return pathname.startsWith(WEB_ROUTES.HISTORY);
  if (to === WEB_ROUTES.ATHLETES) {
    return pathname === WEB_ROUTES.ATHLETES || /^\/athletes\/\d+(\/history)?$/.test(pathname);
  }
  return pathname === WEB_ROUTES.MAP_STUDIO || pathname.endsWith('/map-studio');
}

export function AdminLayout({
  title,
  description,
  actions,
  backgroundVariant = 'terrain3d',
  children,
}: AdminLayoutProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const reducedMotion = useTacticalReducedMotion();
  const { theme, toggleTheme } = useWebTheme();
  const [backgroundPaused, setBackgroundPaused] = useState(
    () => typeof window !== 'undefined' && window.sessionStorage?.getItem(backgroundKey) === 'true',
  );

  useEffect(() => {
    document.body.classList.add('web-tactical');
    return () => {
      document.body.classList.remove('web-tactical');
    };
  }, []);

  if (!hasValidAdminToken()) {
    return <Navigate to={WEB_ROUTES.LOGIN} replace state={{ from: location.pathname }} />;
  }

  const navItems = buildNavItems();
  const activeIndex = navItems.findIndex((item) => isNavActive(location.pathname, item.to));
  const backgroundMoving = !backgroundPaused && !reducedMotion;
  return (
    <div
      className="web-tactical relative isolate min-h-screen overflow-x-clip bg-tactical-bg font-tactical text-tactical-ink"
      data-bg-variant={backgroundVariant}
      data-web-theme={theme}
    >
      <div className="pointer-events-none fixed inset-0 -z-10">
        <TacticalCanvasField variant={backgroundVariant} paused={backgroundPaused} theme={theme} />
      </div>

      <div className="mx-auto w-full max-w-[1600px] px-3 pt-4 sm:px-6">
        <header aria-label="导航栏" className="tac-admin-header">
          <div className="tac-admin-header__brand">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full border border-tactical-border-strong bg-tactical-surface-2 text-tactical-accent">
              <Compass size={18} aria-hidden="true" />
            </span>
            <span className="hidden text-xs font-bold tracking-[0.14em] text-tactical-ink sm:inline">ORIENTEERING</span>
          </div>

          <AnimatedTabs label="主导航" activeIndex={activeIndex} count={navItems.length}>
            {navItems.map(({ to, label, icon: Icon }, index) => (
              <Link
                key={to}
                to={to}
                aria-current={index === activeIndex ? 'page' : undefined}
                className={cn('tac-tabs__link', focusRing)}
              >
                <Icon size={16} aria-hidden="true" className="hidden shrink-0 sm:block" />
                <span>{label}</span>
              </Link>
            ))}
          </AnimatedTabs>

          <div className="tac-admin-header__controls">
            <StatusPulse label="管理端在线" tone="success" pulse className="tac-admin-header__status" />
            <button
              type="button"
              aria-label="背景流动"
              aria-pressed={backgroundMoving}
              disabled={reducedMotion}
              title={reducedMotion ? '系统已减少动态效果' : '背景流动'}
              className={cn('tac-header-control', focusRing)}
              onClick={() => {
                const paused = !backgroundPaused;
                window.sessionStorage?.setItem(backgroundKey, String(paused));
                setBackgroundPaused(paused);
              }}
            >
              <Waves size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              role="switch"
              aria-label="暗色 / 图纸白"
              aria-checked={theme === 'light'}
              data-theme-mode={theme}
              title={
                theme === 'light' ? '当前：瑞士图纸白，点击切换暗色' : '当前：暗色，点击切换瑞士图纸白'
              }
              className={cn('tac-theme-switch', focusRing)}
              onClick={toggleTheme}
            >
              <span className="tac-theme-switch__thumb" aria-hidden="true" />
              <span
                className="tac-theme-switch__slot tac-theme-switch__slot--dark"
                aria-hidden="true"
              >
                <Moon size={15} strokeWidth={2.2} />
              </span>
              <span
                className="tac-theme-switch__slot tac-theme-switch__slot--light"
                aria-hidden="true"
              >
                <Sun size={15} strokeWidth={2.2} />
              </span>
            </button>
            <button
              type="button"
              aria-label="退出登录"
              title="退出登录"
              className={cn('tac-header-control', focusRing)}
              onClick={() => {
                clearAdminToken();
                navigate(WEB_ROUTES.LOGIN, { replace: true });
              }}
            >
              <LogOut size={17} aria-hidden="true" />
              <span className="hidden xl:inline">退出登录</span>
            </button>
          </div>
        </header>
      </div>

      <main className="relative mx-auto w-full min-w-0 max-w-[1600px] px-4 py-6 sm:px-6 lg:px-8">
        <div className="mb-6 flex flex-wrap items-start justify-between gap-4 border-b border-tactical-divider pb-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-tactical-ink sm:text-3xl">{title}</h1>
            {description ? <p className="mt-1 text-sm leading-6 text-tactical-muted">{description}</p> : null}
          </div>
          {actions}
        </div>
        {children}
      </main>
    </div>
  );
}
