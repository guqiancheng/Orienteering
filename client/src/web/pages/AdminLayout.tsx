import type { ReactNode } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../../shared/ui';
import { WEB_ROUTES } from '../routes';
import { clearAdminToken, hasValidAdminToken } from './adminApi';

interface AdminLayoutProps {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
}

export function AdminLayout({ title, description, actions, children }: AdminLayoutProps) {
  const navigate = useNavigate();
  const location = useLocation();

  if (!hasValidAdminToken()) {
    return <Navigate to={WEB_ROUTES.LOGIN} replace state={{ from: location.pathname }} />;
  }

  return (
    <div className="min-h-screen bg-[#F4F6EF] text-[#172E2A]">
      <header className="border-b border-[#C9D4CB] bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-start justify-between gap-4 px-6 py-5">
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-[#465F59]">
              Orienteering · 网页制图端
            </p>
            <h1 className="mt-1 text-2xl font-bold">{title}</h1>
            {description ? (
              <p className="mt-1 text-sm leading-6 text-[#465F59]">{description}</p>
            ) : null}
          </div>
          <nav aria-label="主导航" className="flex flex-wrap items-center gap-2">
            {actions}
            <Button variant="secondary" onClick={() => navigate(WEB_ROUTES.EVENTS)}>
              赛事列表
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                clearAdminToken();
                navigate(WEB_ROUTES.LOGIN, { replace: true });
              }}
            >
              退出登录
            </Button>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-6 py-8">{children}</main>
    </div>
  );
}
