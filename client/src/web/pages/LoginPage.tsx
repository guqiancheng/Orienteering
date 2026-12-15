import { useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, Card, Field } from '../../shared/ui';
import { WEB_ROUTES } from '../routes';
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
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center bg-[#F4F6EF] px-6 py-12">
      <Card>
        <h1 className="text-2xl font-bold text-[#172E2A]">管理员登录</h1>
        <p className="mt-2 text-sm leading-6 text-[#465F59]">
          网页制图端仅供赛事管理员使用，登录后可创建赛事、选点出图与发布。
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
            hint="口令由部署时的 ADMIN_PASSWORD 配置。"
          />
          <Button type="submit" disabled={submitting}>
            {submitting ? '正在登录…' : '登录'}
          </Button>
        </form>
      </Card>
    </main>
  );
}
