import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, KeyRound, LogIn, MapPin, ShieldCheck } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import { Button, Card, Field } from '../../shared/ui';
import { MOBILE_ROUTES } from '../paths';
import {
  buildAthleteSession,
  loadActiveAthleteSession,
  saveAthleteSession,
} from '../session/athleteSession';

export function normalizeAthleteMemberCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function describeAthleteLoginError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.status === 429 || error.code === 'ATHLETE_LOCKED') {
      return '尝试次数过多，请稍后再试。';
    }
    if (error.status === 401 || error.code === 'INVALID_CREDENTIALS') {
      return '队员编号或口令不正确，请核对后重试。';
    }
    if (error.status === 403 || error.code === 'ATHLETE_INACTIVE') {
      return '该队员账号已停用，请联系管理员。';
    }
    if (error.status === 422) {
      return '请输入有效的队员编号和口令。';
    }
    return '登录失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

export default function AthleteLoginPage() {
  const navigate = useNavigate();
  const [memberCode, setMemberCode] = useState('');
  const [pin, setPin] = useState('');
  const [codeError, setCodeError] = useState('');
  const [pinError, setPinError] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void loadActiveAthleteSession().then((session) => {
      if (!cancelled && session) {
        navigate(MOBILE_ROUTES.HUB, { replace: true });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setCodeError('');
    setPinError('');
    setMessage(null);

    const normalizedCode = normalizeAthleteMemberCode(memberCode);
    if (!normalizedCode) {
      setCodeError('请填写队员编号。');
      return;
    }
    if (!/^[A-Z0-9_-]{1,64}$/.test(normalizedCode)) {
      setCodeError('队员编号仅支持字母、数字、下划线和短横线。');
      return;
    }
    if (!pin) {
      setPinError('请填写口令。');
      return;
    }

    setSubmitting(true);
    try {
      const response = await apiClient.request('post', '/api/v1/athlete/login', {
        body: { member_code: normalizedCode, pin },
      });
      const session = buildAthleteSession(response);
      try {
        await saveAthleteSession(session);
      } catch {
        setMessage('登录成功，但本机保存队员会话失败。请检查存储空间后重试。');
        return;
      }
      navigate(MOBILE_ROUTES.HUB, { replace: true });
    } catch (error) {
      setMessage(describeAthleteLoginError(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="mobile-topo-banner -mx-4 -mt-6 flex items-center justify-between gap-3 px-4 pb-5 pt-6">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-11 w-11 items-center justify-center rounded-full border-2 border-mobile-telemetry-accent text-mobile-telemetry-accent"
          >
            <MapPin size={22} />
          </span>
          <div>
            <p className="text-xs font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              CAMPUS ORIENTEERING
            </p>
            <p className="text-lg font-bold leading-tight text-mobile-telemetry-ink">队员模式</p>
          </div>
        </div>
        <Button
          variant="secondary"
          className="h-12 w-12 px-0"
          aria-label="返回扫码报名"
          onClick={() => navigate(MOBILE_ROUTES.JOIN)}
        >
          <ArrowLeft size={22} aria-hidden="true" />
        </Button>
      </header>

      <div>
        <p className="text-sm font-semibold text-mobile-primary">队员端 · 登录</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">队员登录</h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          使用管理员发放的队员编号与口令登录。登录后可查看个人历次战绩、下载个人战报，并在起点联网同步历史摘要。
        </p>
      </div>

      <Card className="p-4">
        <form className="grid gap-3" onSubmit={(event) => void handleSubmit(event)}>
          <Field
            id="athlete-member-code"
            label="队员编号"
            value={memberCode}
            onChange={(event) => {
              setMemberCode(normalizeAthleteMemberCode(event.target.value));
              setCodeError('');
              setMessage(null);
            }}
            hint="不区分大小写，由管理员建档或批量导入时分配。"
            error={codeError}
            autoComplete="username"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={64}
            placeholder="例如 A001"
          />
          <Field
            id="athlete-pin"
            label="口令"
            type="password"
            value={pin}
            onChange={(event) => {
              setPin(event.target.value);
              setPinError('');
              setMessage(null);
            }}
            hint="由管理员设置或重置。连续输错 5 次将锁定 5 分钟。"
            error={pinError}
            autoComplete="current-password"
            maxLength={64}
            placeholder="请输入队员口令"
          />
          <Button type="submit" disabled={submitting}>
            <LogIn size={18} aria-hidden="true" />
            {submitting ? '正在登录…' : '登录队员模式'}
          </Button>
        </form>
        {message ? (
          <p role="alert" className="mt-3 text-sm font-bold text-mobile-danger">
            {message}
          </p>
        ) : null}
      </Card>

      <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.JOIN)}>
        <KeyRound size={18} aria-hidden="true" />
        返回扫码报名（轻量模式）
      </Button>

      <div className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-xs leading-5 text-mobile-muted">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        <p>
          队员模式会在本机保留与「服务器 + 队员账号」绑定的历史摘要缓存；退出队员模式后缓存仍隔离保存，需重新登录同一队员账号才能查看。轻量模式不保留本机历史记录。
        </p>
      </div>
    </main>
  );
}
