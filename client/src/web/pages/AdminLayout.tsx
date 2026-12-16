import { useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  Compass,
  History as HistoryIcon,
  ListChecks,
  LogOut,
  Map as MapIcon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
} from 'lucide-react';
import { Button } from '../../shared/ui';
import { cn, StatusPulse, TopoBeamsBackground } from '../ui';
import { WEB_ROUTES } from '../routes';
import { clearAdminToken, hasValidAdminToken } from './adminApi';

interface AdminLayoutProps {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
}

function buildNavItems() {
  return [
    { to: WEB_ROUTES.EVENTS, label: '赛事列表', icon: ListChecks },
    { to: WEB_ROUTES.HISTORY, label: '历史赛事', icon: HistoryIcon },
    { to: WEB_ROUTES.MAP_STUDIO, label: '制图台', icon: MapIcon },
    { to: WEB_ROUTES.EVENT_NEW, label: '新建赛事', icon: Plus },
  ] as const;
}

function isNavActive(pathname: string, to: string): boolean {
  if (to === WEB_ROUTES.EVENT_NEW) return pathname === WEB_ROUTES.EVENT_NEW;
  if (to === WEB_ROUTES.EVENTS) {
    return pathname === WEB_ROUTES.EVENTS || /^\/events\/\d+(\/course)?$/.test(pathname);
  }
  if (to === WEB_ROUTES.HISTORY) return pathname.startsWith(WEB_ROUTES.HISTORY);
  return pathname === WEB_ROUTES.MAP_STUDIO || pathname.endsWith('/map-studio');
}

export function AdminLayout({ title, description, actions, children }: AdminLayoutProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(false);

  if (!hasValidAdminToken()) {
    return <Navigate to={WEB_ROUTES.LOGIN} replace state={{ from: location.pathname }} />;
  }

  return (
    <div className="web-tactical relative min-h-screen bg-tactical-bg font-tactical text-tactical-ink">
      <div className="pointer-events-none fixed inset-0 z-0 opacity-60">
        <TopoBeamsBackground />
      </div>
      <div className="relative z-10 flex min-h-screen">
        <aside
          id="admin-sidebar"
          aria-label="导航栏"
          className={cn(
            'sticky top-0 z-20 flex h-screen shrink-0 flex-col border-r border-tactical-border bg-[color:var(--tactical-glass-strong)] backdrop-blur-xl transition-[width] duration-200',
            collapsed ? 'w-16' : 'w-[220px]',
          )}
        >
          <div
            className={cn(
              'flex h-14 items-center gap-2 border-b border-tactical-border px-3',
              collapsed && 'justify-center px-0',
            )}
          >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-tactical-border-strong bg-tactical-surface-2 text-tactical-accent">
              <Compass size={18} aria-hidden="true" />
            </span>
            {collapsed ? null : (
              <span className="min-w-0">
                <span className="block truncate text-sm font-bold tracking-widest text-tactical-ink">
                  ORIENTEERING
                </span>
                <span className="block truncate text-[11px] font-semibold tracking-[0.16em] text-tactical-muted">
                  战术指挥台
                </span>
              </span>
            )}
          </div>
          <nav aria-label="主导航" className="flex flex-1 flex-col gap-1 p-2">
            {buildNavItems().map((item) => {
              const Icon = item.icon;
              const active = isNavActive(location.pathname, item.to);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-current={active ? 'page' : undefined}
                  title={collapsed ? item.label : undefined}
                  className={cn(
                    'flex min-h-[44px] items-center gap-3 rounded-lg border border-transparent px-3 text-sm font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus',
                    collapsed && 'justify-center px-0',
                    active
                      ? 'border-tactical-border-strong bg-tactical-surface-2 text-tactical-accent'
                      : 'text-tactical-muted hover:bg-tactical-surface-2 hover:text-tactical-ink',
                  )}
                >
                  <Icon size={18} aria-hidden="true" className="shrink-0" />
                  <span className={cn('truncate', collapsed && 'sr-only')}>{item.label}</span>
                </Link>
              );
            })}
          </nav>
          <div className={cn('border-t border-tactical-divider p-3', collapsed && 'px-2')}>
            {collapsed ? (
              <span className="sr-only">网页制图端</span>
            ) : (
              <p className="text-[11px] leading-5 text-tactical-muted">网页制图端 · 管理员控制台</p>
            )}
          </div>
        </aside>

        <div className="flex min-h-screen min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-tactical-border bg-[color:var(--tactical-glass)] px-3 backdrop-blur-xl sm:px-5">
            <button
              type="button"
              onClick={() => setCollapsed((value) => !value)}
              aria-label={collapsed ? '展开导航栏' : '折叠导航栏'}
              aria-expanded={!collapsed}
              aria-controls="admin-sidebar"
              title={collapsed ? '展开导航栏' : '折叠导航栏'}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-tactical-border bg-tactical-surface-2 text-tactical-ink transition-colors hover:border-tactical-border-strong hover:text-tactical-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-tactical-focus"
            >
              {collapsed ? (
                <PanelLeftOpen size={18} aria-hidden="true" />
              ) : (
                <PanelLeftClose size={18} aria-hidden="true" />
              )}
            </button>
            <div className="min-w-0">
              <p className="truncate text-[11px] font-semibold uppercase tracking-[0.18em] text-tactical-muted">
                Orienteering · 网页制图端
              </p>
              <p className="truncate text-sm font-bold text-tactical-ink">{title}</p>
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <StatusPulse label="管理端在线" tone="success" className="hidden lg:inline-flex" />
              {actions}
              <Button
                variant="secondary"
                className="min-h-11 px-3 py-1.5 text-sm"
                onClick={() => {
                  clearAdminToken();
                  navigate(WEB_ROUTES.LOGIN, { replace: true });
                }}
              >
                <LogOut size={16} aria-hidden="true" />
                退出登录
              </Button>
            </div>
          </header>
          <main className="relative mx-auto w-full max-w-[1600px] flex-1 px-4 py-6 sm:px-6 lg:px-8">
            <div className="mb-6 border-b border-tactical-divider pb-4">
              <h1 className="text-2xl font-bold tracking-tight text-tactical-ink sm:text-3xl">
                {title}
              </h1>
              {description ? (
                <p className="mt-1 text-sm leading-6 text-tactical-muted">{description}</p>
              ) : null}
            </div>
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
