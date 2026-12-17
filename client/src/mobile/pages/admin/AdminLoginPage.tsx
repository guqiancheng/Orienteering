import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, MapPin, QrCode, ShieldCheck, TriangleAlert } from 'lucide-react';
import { Button, Card, Dialog, Field } from '../../../shared/ui';
import { apiClient, isApiClientError } from '../../../shared/api';
import { saveServerUrl } from '../JoinPage';
import { parseDraftSurveyQrPayload } from '../../survey/surveyQr';
import { startQrVideoScan, type QrScanHandle } from '../../native/scanner';
import { MOBILE_ROUTES } from '../../routes';
import {
  describeAdminError,
  isMockAdminApiEnabled,
  loginEventAdmin,
} from './api';
import { resolveAdminLanding } from './loginRouting';
import { adminPath, parseEventRef } from './paths';
import {
  canResumeOfflineSurvey,
  getSurveySessionDestination,
  isSessionUsable,
  loadAdminSession,
  saveAdminSession,
  type AdminSession,
} from './session';

export default function AdminLoginPage() {
  const navigate = useNavigate();
  const [eventRef, setEventRef] = useState('');
  const [pin, setPin] = useState('');
  const [refError, setRefError] = useState('');
  const [pinError, setPinError] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [scanHint, setScanHint] = useState<string | null>(null);
  const [savingScanServer, setSavingScanServer] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [checking, setChecking] = useState(true);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanVideo, setScanVideo] = useState<HTMLVideoElement | null>(null);
  const [offlineSession, setOfflineSession] = useState<AdminSession | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadAdminSession().then((session) => {
      if (cancelled) return;
      const offlineOnly = session?.eventStatus === 'DRAFT' &&
        !getSurveySessionDestination(session, apiClient.getBaseUrl());
      if (session && isSessionUsable(session) && !offlineOnly) {
        const landing = resolveAdminLanding(session.eventStatus);
        navigate(
          adminPath(
            landing === 'survey' ? MOBILE_ROUTES.ADMIN_SURVEY : MOBILE_ROUTES.ADMIN_MONITOR,
            { eventId: session.eventId },
          ),
          { replace: true },
        );
        return;
      }
      setOfflineSession(offlineOnly || canResumeOfflineSurvey(session) ? session : null);
      setChecking(false);
    });
    return () => {
      cancelled = true;
    };
  }, [navigate]);

  useEffect(() => {
    if (!scanOpen || !scanVideo) return;
    const video = scanVideo;
    let handle: QrScanHandle | null = null;
    let cancelled = false;
    setScanError(null);

    startQrVideoScan(
      video,
      (rawText) => {
        if (cancelled) return;
        const parsed = parseDraftSurveyQrPayload(rawText);
        if (!parsed) {
          setScanError('无法识别该二维码。请扫描正式参赛码或草稿采点码，也可手动输入赛事 ID 或赛事码。');
          return;
        }
        cancelled = true;
        handle?.stop();
        setSavingScanServer(true);
        setScanOpen(false);
        void (async () => {
          if (parsed.serverUrl) {
            try {
              await saveServerUrl(parsed.serverUrl);
            } catch {
              apiClient.setBaseUrl(parsed.serverUrl);
            }
          }
          if (parsed.eventId) {
            setEventRef(String(parsed.eventId));
            setScanHint(`已识别赛事 #${parsed.eventId}，请输入管理员 PIN 登录。`);
          } else if (parsed.joinCode) {
            setEventRef(parsed.joinCode);
            setScanHint(`已识别赛事码 ${parsed.joinCode}，请输入管理员 PIN 登录。`);
          }
          setMessage(null);
          setRefError('');
        })().finally(() => setSavingScanServer(false));
      },
      () => {
        if (!cancelled) {
          setScanError('无法打开相机。请在系统设置中允许使用相机，或关闭扫码窗口，手动输入赛事 ID。');
        }
      },
    )
      .then((scanner) => {
        if (cancelled) {
          scanner.stop();
        } else {
          handle = scanner;
        }
      })
      .catch(() => {
        if (!cancelled) {
          setScanError('无法打开相机。请在系统设置中允许使用相机，或关闭扫码窗口，手动输入赛事 ID。');
        }
      });

    return () => {
      cancelled = true;
      handle?.stop();
    };
  }, [scanOpen, scanVideo]);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || savingScanServer) return;
    setRefError('');
    setPinError('');
    setMessage(null);

    const ref = parseEventRef(eventRef);
    if (!ref) {
      setRefError('请输入数字赛事 ID 或 6 位赛事码。');
      return;
    }
    if (!/^\d{4,8}$/.test(pin.trim())) {
      setPinError('请输入赛事管理员 PIN（4–8 位数字）。');
      return;
    }

    setSubmitting(true);
    try {
      const session = await loginEventAdmin(ref, pin.trim());
      await saveAdminSession(session);
      const landing = resolveAdminLanding(session.eventStatus);
      navigate(
        adminPath(
          landing === 'survey' ? MOBILE_ROUTES.ADMIN_SURVEY : MOBILE_ROUTES.ADMIN_MONITOR,
          { eventId: session.eventId },
        ),
        { replace: true },
      );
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
        <p className="text-base text-mobile-muted">正在检查管理员登录状态…</p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header className="mobile-topo-banner -mx-4 -mt-6 flex items-center gap-3 px-4 pb-5 pt-6">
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
          <p className="text-lg font-bold leading-tight text-mobile-telemetry-ink">现场管理员</p>
        </div>
      </header>

      <div>
        <p className="text-sm font-semibold text-mobile-primary">管理员端 · 登录</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">登录赛事管理</h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          请输入数字赛事 ID（或 6 位赛事码），再输入管理员密码（PIN）。可扫描正式参赛码或草稿采点码。草稿赛事登录后直接进入离线采点。连续输错 5 次将锁定 5 分钟。
        </p>
      </div>

      {offlineSession ? (
        <Card className="p-4">
          <p className="text-sm font-bold text-mobile-warning">本机有可继续的离线采点会话</p>
          <p className="mt-1 text-sm leading-5 text-mobile-muted">
            赛事 #{offlineSession.eventId} 仍可在本机继续采点。上传前请连接原服务器并重新登录。
          </p>
          <Button
            className="mt-3 w-full"
            variant="secondary"
            onClick={() =>
              navigate(
                adminPath(MOBILE_ROUTES.ADMIN_SURVEY, { eventId: offlineSession.eventId }),
                { replace: true },
              )
            }
          >
            离线继续采点
          </Button>
        </Card>
      ) : null}

      <Card className="p-4">
        <form className="grid gap-3" onSubmit={(event) => void onSubmit(event)}>
          <Field
            id="admin-event-ref"
            label="数字赛事 ID 或赛事码"
            value={eventRef}
            onChange={(inputEvent) => {
              setEventRef(
                inputEvent.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10),
              );
              setRefError('');
              setMessage(null);
              setScanHint(null);
            }}
            hint="网页端赛事列表中的数字 ID（草稿赛事亦可），或 6 位赛事码。"
            error={refError}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={10}
            placeholder="例如 12 或 A7C3K4"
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
            hint="在网页端创建赛事时设置的 4 至 8 位数字密码。"
            error={pinError}
            maxLength={8}
            placeholder="••••••"
          />
          <Button type="submit" disabled={submitting || savingScanServer}>
            <KeyRound size={18} aria-hidden="true" />
            {submitting ? '正在登录…' : '登录赛事管理'}
          </Button>
          <Button variant="secondary" disabled={submitting || savingScanServer} onClick={() => setScanOpen(true)}>
            <QrCode size={18} aria-hidden="true" />
            扫描参赛码或草稿采点码
          </Button>
        </form>

        {scanHint ? (
          <p role="status" className="mt-3 rounded-lg bg-mobile-success-surface p-3 text-sm leading-5 text-mobile-success-ink">
            {scanHint}
          </p>
        ) : null}

        {message ? (
          <p role="alert" className="mt-3 text-sm font-bold text-mobile-danger">
            {message}
          </p>
        ) : null}

        {isMockAdminApiEnabled() ? (
          <div className="mt-3 flex items-start gap-2 rounded-lg bg-mobile-warning-surface p-3 text-sm leading-5 text-mobile-warning">
            <TriangleAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p>
              演示模式使用模拟数据。请输入任意 6 位赛事码和 6 位数字 PIN。
            </p>
          </div>
        ) : null}
      </Card>

      <div className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-xs leading-5 text-mobile-muted">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        <p>
          登录后可查看本赛事打卡原图和定位、签发取回码、处理核时和申诉，也可关赛。请妥善保管 PIN。
        </p>
      </div>

      <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.JOIN)}>
        返回选手端
      </Button>

      <Dialog
        open={scanOpen}
        onOpenChange={setScanOpen}
        title="扫描参赛码或草稿采点码"
        description="将正式参赛二维码（选手报名使用）或网页端草稿采点二维码置于取景框内。识别后仍需输入管理员 PIN，相机不可用时可关闭后手动输入。"
        cancelLabel="关闭"
      >
        <div className="grid gap-3">
          <video
            ref={setScanVideo}
            className="aspect-[4/3] w-full rounded-lg bg-black object-cover"
            muted
            playsInline
            autoPlay
            aria-label="参赛码或草稿采点码扫描取景框"
          />
          {scanError ? (
            <p role="alert" className="text-sm font-bold text-mobile-danger">
              {scanError}
            </p>
          ) : (
            <p className="text-sm text-mobile-muted">正在扫描，请保持二维码清晰完整。</p>
          )}
        </div>
      </Dialog>
    </main>
  );
}
