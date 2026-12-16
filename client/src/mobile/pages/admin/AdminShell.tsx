import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Gauge,
  ListOrdered,
  LogOut,
  ShieldCheck,
  Siren,
  Timer,
  TriangleAlert,
} from 'lucide-react';
import { Badge, Button } from '../../../shared/ui';
import { MOBILE_ROUTES } from '../../routes';
import { isMockAdminApiEnabled } from './api';
import { adminPath } from './paths';
import { clearAdminSession, type AdminSession } from './session';

type AdminSection = 'monitor' | 'clock' | 'appeals' | 'end' | 'leaderboard';

interface AdminNavItem {
  section: AdminSection;
  label: string;
  template: string;
}

const SECTION_ICON: Record<AdminSection, ReactNode> = {
  monitor: <Gauge size={18} aria-hidden="true" />,
  clock: <Timer size={18} aria-hidden="true" />,
  appeals: <TriangleAlert size={18} aria-hidden="true" />,
  end: <Siren size={18} aria-hidden="true" />,
  leaderboard: <ListOrdered size={18} aria-hidden="true" />,
};

export interface AdminShellProps {
  session: AdminSession;
  active: AdminSection;
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
}

export function AdminShell({
  session,
  active,
  title,
  description,
  actions,
  children,
}: AdminShellProps) {
  const navigate = useNavigate();
  const eventLabel = session.eventName ?? `赛事 #${session.eventId}`;
  // 放在组件内读取，避免与 routes.tsx 形成模块级循环依赖。
  const nav: AdminNavItem[] = [
    { section: 'monitor', label: '看板', template: MOBILE_ROUTES.ADMIN_MONITOR },
    { section: 'clock', label: '待核时', template: MOBILE_ROUTES.ADMIN_CLOCK_REVIEWS },
    { section: 'appeals', label: '申诉', template: MOBILE_ROUTES.ADMIN_APPEALS },
    { section: 'end', label: '关赛', template: MOBILE_ROUTES.ADMIN_END_EVENT },
    { section: 'leaderboard', label: '排行榜', template: MOBILE_ROUTES.ADMIN_LEADERBOARD },
  ];

  const logout = () => {
    void clearAdminSession();
    navigate(MOBILE_ROUTES.ADMIN_LOGIN, { replace: true });
  };

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="mobile-telemetry-bar -mx-4 -mt-6 flex items-start justify-between gap-3 px-4 pb-4 pt-5">
        <div>
          <p className="flex items-center gap-1 text-xs font-semibold tracking-wide text-mobile-telemetry-muted">
            <ShieldCheck size={14} aria-hidden="true" />
            现场管理员 · 赛事 #{session.eventId}
          </p>
          <p className="mt-1 text-sm font-bold leading-tight text-mobile-telemetry-ink">{eventLabel}</p>
        </div>
        <Button
          variant="secondary"
          className="h-12 px-3"
          onClick={logout}
          aria-label="退出管理员模式"
        >
          <LogOut size={18} aria-hidden="true" />
          退出
        </Button>
      </header>

      <nav aria-label="管理员页面切换" className="grid grid-cols-5 gap-2">
        {nav.map((item) => {
          const isActive = item.section === active;
          return (
            <Button
              key={item.section}
              variant={isActive ? 'primary' : 'secondary'}
              className="h-12 flex-col gap-0.5 px-1 text-xs"
              aria-current={isActive ? 'page' : undefined}
              onClick={() =>
                navigate(adminPath(item.template, { eventId: session.eventId }))
              }
            >
              {SECTION_ICON[item.section]}
              {item.label}
            </Button>
          );
        })}
      </nav>

      {isMockAdminApiEnabled() ? (
        <div className="flex items-start gap-2 rounded-xl border border-mobile-warning-border bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
          <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p>
            当前为演示模式，显示的是模拟数据。操作不会影响真实赛事。
          </p>
        </div>
      ) : null}

      <div className="flex items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold leading-tight">{title}</h1>
          {description ? (
            <p className="mt-2 text-base leading-6 text-mobile-muted">{description}</p>
          ) : null}
        </div>
        {actions}
      </div>

      {children}

      <div className="flex items-center justify-center gap-2 text-xs text-mobile-muted">
        <Badge tone="neutral">现场操作</Badge>
        <span>提交前请核对赛事和选手信息</span>
      </div>
    </main>
  );
}
