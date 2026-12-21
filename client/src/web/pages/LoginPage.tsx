import { useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Compass } from 'lucide-react';
import { Button, Field } from '../../shared/ui';
import { MotionGrid, MotionGridItem, SpotlightCard, StatusPulse, TacticalCanvasField } from '../ui';
import { WEB_ROUTES } from '../paths';
import { describeApiError, loginAdmin } from './adminApi';

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password) {
      setError('请输入管理员口令。');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await loginAdmin(password);
      const from = (location.state as { from?: string } | null)?.from;
      navigate(from ?? WEB_ROUTES.EVENTS, { replace: true });
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="web-tactical relative isolate flex min-h-screen items-center justify-center overflow-hidden bg-tactical-bg px-4 py-12 font-tactical text-tactical-ink">
      <TacticalCanvasField variant="nighto" className="opacity-90" />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0"
        style={{
          background:
            'radial-gradient(ellipse at center, transparent 10%, var(--tactical-bg) 78%)',
        }}
      />
      <MotionGrid className="relative z-10 w-full max-w-md"><MotionGridItem><SpotlightCard interactive={false} className="tac-spotlight--strong p-6 sm:p-8">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-tactical-border-strong bg-tactical-surface-2 text-tactical-accent">
              <Compass size={20} aria-hidden="true" />
            </span>
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-tactical-muted">
                Orienteering
              </p>
              <p className="text-sm font-bold text-tactical-ink">战术指挥台</p>
            </div>
          </div>
          <StatusPulse label="管理员认证" tone="idle" />
        </div>
        <h1 className="mt-6 text-2xl font-bold text-tactical-ink">管理员登录</h1>
        <p className="mt-2 text-sm leading-6 text-tactical-muted">
          网页管理端仅供赛事管理员使用，登录后可创建赛事、选点出图与发布。
        </p>
        <form className="mt-6 grid gap-4" onSubmit={onSubmit}>
          <Field
            id="admin-password"
            label="管理员口令"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            error={error}
            hint="口令由系统管理员在部署时配置。"
          />
          <Button type="submit" disabled={submitting} className="w-full">
            {submitting ? '正在登录…' : '登录'}
          </Button>
        </form>
      </SpotlightCard></MotionGridItem></MotionGrid>
    </main>
  );
}
