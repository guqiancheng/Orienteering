import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, MapPin, ShieldCheck, TriangleAlert } from 'lucide-react';
import { Button, Card, Field } from '../../../shared/ui';
import { isApiClientError } from '../../../shared/api';
import { MOBILE_ROUTES } from '../../routes';
import { createEventAdminSession, describeAdminError, isMockAdminApiEnabled, lookupEventByCode } from './api';
import { adminPath, parseEventRef } from './paths';
import { isSessionUsable, loadAdminSession, saveAdminSession } from './session';

export default function AdminLoginPage() {
  const navigate = useNavigate();
  const [eventRef, setEventRef] = useState('');
  const [pin, setPin] = useState('');
  const [refError, setRefError] = useState('');
  const [pinError, setPinError] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void loadAdminSession().then((session) => {
      if (cancelled) return;
      if (session && isSessionUsable(session)) {
        navigate(adminPath(MOBILE_ROUTES.ADMIN_MONITOR, { eventId: session.eventId }), {
          replace: true,
        });
        return;
      }
      setChecking(false);
    });
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  const resolveEvent = async (
    ref: NonNullable<ReturnType<typeof parseEventRef>>,
  ): Promise<{ eventId: number; eventName: string | null }> => {
    if (ref.kind === 'id' && ref.eventId) {
      return { eventId: ref.eventId, eventName: null };
    }
    try {
      const event = await lookupEventByCode(ref.value);
      return { eventId: event.event_id, eventName: event.name };
    } catch (error) {
      // 6 位纯数字既可能是赛事码，也可能是赛事 ID；仅在赛事码不存在时回退。
      if (isApiClientError(error) && error.status === 404 && /^\d{6}$/.test(ref.value)) {
        const fallbackId = Number(ref.value);
        if (Number.isSafeInteger(fallbackId) && fallbackId > 0) {
          return { eventId: fallbackId, eventName: null };
        }
      }
      throw error;
    }
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setRefError('');
    setPinError('');
    setMessage(null);

    const ref = parseEventRef(eventRef);
    if (!ref) {
      setRefError('请输入 6 位赛事码或数字赛事 ID。');
      return;
    }
    if (!/^\d{4,8}$/.test(pin.trim())) {
      setPinError('请输入赛事管理员 PIN（4–8 位数字）。');
      return;
    }

    setSubmitting(true);
    try {
      const resolved = await resolveEvent(ref);
      const response = await createEventAdminSession(resolved.eventId, pin.trim());
      await saveAdminSession({
        eventId: response.event_id,
        eventName: resolved.eventName,
        adminToken: response.admin_token,
        expiresAt: response.expires_at ?? null,
        savedAt: Date.now(),
      });
      navigate(adminPath(MOBILE_ROUTES.ADMIN_MONITOR, { eventId: response.event_id }), {
        replace: true,
      });
    } catch (error) {
      const text = describeAdminError(error);
      if (isApiClientError(error) && error.status === 401) {
        setPinError(text);
      } else {
        setMessage(text);
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (checking) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4">
        <p className="text-base text-[#465F59]">正在读取本机管理员会话…</p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-[#F4F6EF] px-4 pb-10 pt-6 text-[#172E2A]">
      <header className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className="flex h-11 w-11 items-center justify-center rounded-full border-2 border-[#185B48] text-[#185B48]"
        >
          <MapPin size={22} />
        </span>
        <div>
          <p className="text-xs font-semibold tracking-[0.18em] text-[#465F59]">
            CAMPUS ORIENTEERING
          </p>
          <p className="text-lg font-bold leading-tight">现场管理员</p>
        </div>
      </header>

      <div>
        <p className="text-sm font-semibold text-[#185B48]">管理员端 · 身份进入</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">PIN 进入赛事管理</h1>
        <p className="mt-2 text-base leading-6 text-[#465F59]">
          输入赛事码（或赛事 ID）与赛事管理员 PIN。PIN 输错 5 次将锁定 5 分钟。
        </p>
      </div>

      <Card className="p-4">
        <form className="grid gap-3" onSubmit={(event) => void onSubmit(event)}>
          <Field
            id="admin-event-ref"
            label="赛事码或赛事 ID"
            value={eventRef}
            onChange={(inputEvent) => {
              setEventRef(inputEvent.target.value.toUpperCase().slice(0, 6));
              setRefError('');
              setMessage(null);
            }}
            hint="6 位赛事码（如 A7C3K4），或网页端赛事列表中的数字 ID。"
            error={refError}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={6}
            placeholder="A7C3K4"
          />
          <Field
            id="admin-pin"
            label="赛事管理员 PIN"
            type="password"
            inputMode="numeric"
            autoComplete="current-password"
            value={pin}
            onChange={(inputEvent) => {
              setPin(inputEvent.target.value.replace(/\D/g, '').slice(0, 8));
              setPinError('');
              setMessage(null);
            }}
            hint="由网页端创建赛事时设置，仅用于本赛事管理员模式。"
            error={pinError}
            maxLength={8}
            placeholder="••••••"
          />
          <Button type="submit" disabled={submitting}>
            <KeyRound size={18} aria-hidden="true" />
            {submitting ? '正在进入…' : '进入管理模式'}
          </Button>
        </form>

        {message ? (
          <p role="alert" className="mt-3 text-sm font-bold text-[#A22D25]">
            {message}
          </p>
        ) : null}

        {isMockAdminApiEnabled() ? (
          <div className="mt-3 flex items-start gap-2 rounded-lg bg-[#FFF0CB] p-3 text-sm leading-5 text-[#744400]">
            <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p>
              演示模式：任意 6 位赛事码与任意 6 位数字 PIN（如 246810）均可进入；数据由前端 mock 提供。
            </p>
          </div>
        ) : null}
      </Card>

      <div className="flex items-start gap-2 rounded-xl border border-[#C8D3C9] bg-white p-3 text-xs leading-5 text-[#465F59]">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-[#185B48]" aria-hidden="true" />
        <p>
          管理员模式可查看本赛事仲裁原图与定位、签发接管码并结束比赛；操作会即时影响现场记录，请确认后执行。
        </p>
      </div>

      <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.JOIN)}>
        返回选手端
      </Button>
    </main>
  );
}
