import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  KeyRound,
  Link2,
  MapPin,
  QrCode,
  ScanLine,
  ShieldAlert,
  Smartphone,
  Trash2,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import { Badge, Button, Card, Dialog, Field } from '../../shared/ui';
import { startQrVideoScan, type QrScanHandle } from '../native/scanner';
import { MOBILE_ROUTES } from '../routes';
import {
  applyStoredServerUrl,
  getOrCreateDeviceId,
  isValidServerUrl,
  loadPlayerSession,
  normalizeServerUrl,
  savePlayerSession,
  saveServerUrl,
  type PlayerSession,
} from './JoinPage';

export function parseTakeoverCode(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (/^\d{6}$/.test(trimmed)) return trimmed;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { code?: unknown; takeover_code?: unknown };
      for (const value of [parsed.code, parsed.takeover_code]) {
        if (typeof value === 'string' && /^\d{6}$/.test(value.trim())) {
          return value.trim();
        }
      }
    } catch {
      // Fall through to URL parsing.
    }
  }

  try {
    const url = new URL(trimmed);
    for (const key of ['code', 'takeover_code', 'takeover']) {
      const value = url.searchParams.get(key)?.trim();
      if (value && /^\d{6}$/.test(value)) return value;
    }
  } catch {
    // Not a URL or bare six-digit code.
  }
  return null;
}

function describeTakeoverError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.code === 'TAKEOVER_CODE_EXPIRED') {
      return '取回码已过期，请联系管理员重新签发。';
    }
    if (error.status === 409) {
      return '无法领用。请让管理员核对参赛记录，确认取回码是否已使用。';
    }
    if (error.status === 429) {
      return '尝试过于频繁，请稍后再试。';
    }
    if (error.status === 404) {
      return '取回码无效，请核对后重试。';
    }
    if (error.status === 401 || error.status === 403) {
      return '暂时无法在本机领用，请联系管理员核对设备和赛事状态。';
    }
    return '领用失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

export interface SettingsPageProps {
  initialSession?: PlayerSession | null;
  initialServerUrl?: string;
  onRedeemed?: (session: PlayerSession) => void;
}

export default function SettingsPage({
  initialSession,
  initialServerUrl,
  onRedeemed,
}: SettingsPageProps = {}) {
  const navigate = useNavigate();
  const [session, setSession] = useState<PlayerSession | null>(initialSession ?? null);
  const [serverUrl, setServerUrl] = useState(initialServerUrl ?? '');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [urlNotice, setUrlNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [urlPending, setUrlPending] = useState<'save' | 'reset' | null>(null);
  const [takeoverCode, setTakeoverCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [redeemedSession, setRedeemedSession] = useState<PlayerSession | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanVideo, setScanVideo] = useState<HTMLVideoElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const stored = await applyStoredServerUrl();
      if (cancelled) return;
      if (initialServerUrl === undefined) setServerUrl(stored);
      if (initialSession === undefined) {
        const storedSession = await loadPlayerSession();
        if (!cancelled) setSession(storedSession);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialSession, initialServerUrl]);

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
        const parsed = parseTakeoverCode(rawText);
        if (!parsed) {
          setScanError('无法识别接管二维码。请让管理员重新出示，或手动输入 6 位取回码。');
          return;
        }
        cancelled = true;
        handle?.stop();
        setScanOpen(false);
        setTakeoverCode(parsed);
        setRedeemError(null);
      },
      () => {
        if (!cancelled) {
          setScanError('无法打开相机。请在系统设置中允许使用相机，或关闭扫码窗口，手动输入 6 位取回码。');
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
          setScanError('无法打开相机。请在系统设置中允许使用相机，或关闭扫码窗口，手动输入 6 位取回码。');
        }
      });

    return () => {
      cancelled = true;
      handle?.stop();
    };
  }, [scanOpen, scanVideo]);

  const handleSaveUrl = async () => {
    setUrlError(null);
    setUrlNotice(null);
    const normalized = normalizeServerUrl(serverUrl);
    if (!isValidServerUrl(normalized)) {
      setUrlError('请输入以 http:// 或 https:// 开头的有效地址；留空表示恢复默认。');
      return;
    }
    setUrlPending('save');
    try {
      const saved = await saveServerUrl(normalized);
      setServerUrl(saved);
      setUrlNotice({
        tone: 'success',
        text: saved ? '服务器地址已保存，后续请求将使用该地址。' : '已恢复为默认地址。',
      });
    } catch {
      setUrlNotice({ tone: 'error', text: '保存失败：无法写入本机存储，请检查存储权限后重试。' });
    } finally {
      setUrlPending(null);
    }
  };

  const handleResetUrl = async () => {
    setUrlError(null);
    setUrlNotice(null);
    setUrlPending('reset');
    try {
      await saveServerUrl('');
      setServerUrl('');
      setUrlNotice({ tone: 'success', text: '已恢复为默认地址，后续请求将使用默认地址。' });
    } catch {
      setUrlNotice({ tone: 'error', text: '恢复默认地址失败：无法写入本机存储，请检查存储权限后重试。' });
    } finally {
      setUrlPending(null);
    }
  };

  const handleRedeem = async () => {
    const code = takeoverCode.trim();
    if (!/^\d{6}$/.test(code)) {
      setRedeemError('请输入 6 位数字取回码。');
      return;
    }
    setRedeeming(true);
    setRedeemError(null);
    setRedeemedSession(null);
    try {
      const deviceId = await getOrCreateDeviceId();
      const response = await apiClient.request('post', '/api/v1/takeover/redeem', {
        body: { code, device_id: deviceId },
      });
      const sameEvent = session?.eventId === response.event_id;
      const nextSession: PlayerSession = {
        ruleVersion: response.rule_version,
        eventId: response.event_id,
        eventName: sameEvent && session ? session.eventName : `赛事 #${response.event_id}`,
        playerName: sameEvent && session ? session.playerName : '已接管',
        bib: sameEvent && session ? session.bib : '',
        runId: response.run_id,
        runToken: response.run_token,
        n: response.n,
        started: session && session.runId === response.run_id ? session.started : false,
        joinedAt: Date.now(),
      };
      await savePlayerSession(nextSession);
      setSession(nextSession);
      setRedeemedSession(nextSession);
      setTakeoverCode('');
      onRedeemed?.(nextSession);
    } catch (error) {
      setRedeemError(describeTakeoverError(error));
    } finally {
      setRedeeming(false);
    }
  };

  const effectiveBaseUrl = apiClient.getBaseUrl() || '当前页面地址';

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-[#F4F6EF] px-4 pb-10 pt-6 text-[#172E2A]">
      <header className="flex items-center justify-between gap-2">
        <Button
          variant="secondary"
          className="h-12 w-12 px-0"
          aria-label="返回候赛"
          onClick={() => navigate(MOBILE_ROUTES.LOBBY)}
        >
          <ArrowLeft size={22} aria-hidden="true" />
        </Button>
        <div className="flex items-center gap-2">
          <MapPin size={18} className="text-[#185B48]" aria-hidden="true" />
          <p className="text-sm font-bold">设置</p>
        </div>
        <span className="h-12 w-12" aria-hidden="true" />
      </header>

      <div>
        <p className="text-sm font-semibold text-[#185B48]">选手端 · 设置</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">参赛设置</h1>
        <p className="mt-2 text-base leading-6 text-[#465F59]">
          可在这里查看参赛记录、换机领用或更改服务器地址。
        </p>
      </div>

      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold tracking-wide text-[#465F59]">本机参赛记录</p>
            {session ? (
              <>
                <p className="mt-1 text-lg font-bold">{session.eventName}</p>
                <p className="mt-1 text-sm text-[#465F59]">
                  {session.playerName || '未命名选手'} · 参赛号 {session.bib || '—'} ·{' '}
                  {session.n} 个打卡点
                </p>
              </>
            ) : (
              <p className="mt-1 text-base leading-6 text-[#465F59]">
                本机暂无参赛记录。请先加入比赛，或使用下方的取回码领用。
              </p>
            )}
          </div>
          <Badge tone={session ? (session.started ? 'success' : 'neutral') : 'neutral'}>
            {session ? (session.started ? '已起表' : '候赛中') : '未报名'}
          </Badge>
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {session ? (
            <>
              <Button onClick={() => navigate(MOBILE_ROUTES.LOBBY)}>进入候赛</Button>
              <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.RESULT)}>
                查看成绩
              </Button>
            </>
          ) : (
            <Button onClick={() => navigate(MOBILE_ROUTES.JOIN)}>前往加入比赛</Button>
          )}
        </div>
      </Card>

      <Card className="p-4">
        <div className="flex items-center gap-2">
          <KeyRound size={20} className="text-[#185B48]" aria-hidden="true" />
          <h2 className="text-lg font-bold">换机领用</h2>
        </div>
        <p className="mt-2 text-base leading-6 text-[#465F59]">
          请与管理员核对姓名和参赛号，再用新手机扫描接管二维码，或输入 6 位取回码。
        </p>
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-[#FFF0CB] p-3 text-base leading-6 text-[#744400]">
          <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p>领用后，旧手机的参赛凭证立即失效。旧手机未上传的照片无法转移。</p>
        </div>
        <div className="mt-3 grid gap-3">
          <Field
            id="takeover-code"
            label="6 位取回码"
            value={takeoverCode}
            onChange={(event) => {
              setTakeoverCode(event.target.value.replace(/\D/g, '').slice(0, 6));
              setRedeemError(null);
            }}
            hint="开头的 0 也要输入。取回码只能用一次，过期请联系管理员重新签发。"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="one-time-code"
            placeholder="例如 003817"
          />
          <div className="grid gap-2 sm:grid-cols-2">
            <Button variant="secondary" onClick={() => setScanOpen(true)}>
              <QrCode size={18} aria-hidden="true" />
              扫描接管二维码
            </Button>
            <Button
              onClick={() => void handleRedeem()}
              disabled={redeeming || takeoverCode.length !== 6}
            >
              <ScanLine size={18} aria-hidden="true" />
              {redeeming ? '领用中…' : '领用参赛记录'}
            </Button>
          </div>
          {redeemError ? (
            <p role="alert" className="text-sm font-bold text-[#A22D25]">
              {redeemError}
            </p>
          ) : null}
          {redeemedSession ? (
            <div
              role="status"
              className="rounded-lg border border-[#B7D8C6] bg-[#D9EEE3] p-3 text-base leading-6 text-[#14513C]"
            >
              <div className="flex items-start gap-2">
                <CheckCircle2 size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                <p>
                  本机已接管参赛记录。旧手机的参赛凭证已失效，未上传的照片不会转移。
                </p>
              </div>
              <Button className="mt-3 w-full" onClick={() => navigate(MOBILE_ROUTES.LOBBY)}>
                进入候赛
              </Button>
            </div>
          ) : null}
        </div>
      </Card>

      <Card className="p-4">
        <div className="flex items-center gap-2">
          <Link2 size={20} className="text-[#185B48]" aria-hidden="true" />
          <h2 className="text-lg font-bold">服务器地址</h2>
        </div>
        <p className="mt-2 text-base leading-6 text-[#465F59]">
          扫码时若二维码含有地址，应用会切换到该地址。正式比赛请使用管理员提供的固定 HTTPS 地址。
        </p>
        <div className="mt-3 grid gap-3">
          <Field
            id="server-url"
            label="服务器地址"
            value={serverUrl}
            onChange={(event) => {
              setServerUrl(event.target.value);
              setUrlError(null);
              setUrlNotice(null);
            }}
            hint={`留空表示使用默认地址。当前生效：${effectiveBaseUrl}`}
            error={urlError ?? undefined}
            type="url"
            inputMode="url"
            autoComplete="url"
            placeholder="http://192.168.1.23:8000"
          />
          <div className="grid gap-2 sm:grid-cols-2">
            <Button onClick={() => void handleSaveUrl()} disabled={urlPending !== null}>
              {urlPending === 'save' ? '保存中…' : '保存地址'}
            </Button>
            <Button
              variant="secondary"
              onClick={() => void handleResetUrl()}
              disabled={urlPending !== null}
            >
              {urlPending === 'reset' ? '恢复中…' : '恢复默认'}
            </Button>
          </div>
          {urlNotice ? (
            <div
              role={urlNotice.tone === 'error' ? 'alert' : 'status'}
              aria-live={urlNotice.tone === 'error' ? 'assertive' : 'polite'}
              className={
                urlNotice.tone === 'error'
                  ? 'flex items-start gap-2 rounded-xl border border-[#E3B4AC] bg-[#FBE5E0] p-3 text-base font-bold leading-6 text-[#8B251E]'
                  : 'flex items-start gap-2 rounded-xl border border-[#B7D8C6] bg-[#D9EEE3] p-3 text-base font-bold leading-6 text-[#14513C]'
              }
            >
              {urlNotice.tone === 'error' ? (
                <ShieldAlert size={20} className="mt-0.5 shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 size={20} className="mt-0.5 shrink-0" aria-hidden="true" />
              )}
              <span>{urlNotice.text}</span>
            </div>
          ) : null}
        </div>
      </Card>

      <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.ADMIN_LOGIN)}>
        <KeyRound size={18} aria-hidden="true" />
        现场管理员登录
      </Button>

      <div className="flex items-start gap-2 rounded-xl border border-[#C8D3C9] bg-white p-3 text-xs leading-5 text-[#465F59]">
        <Trash2 size={18} className="mt-0.5 shrink-0 text-[#185B48]" aria-hidden="true" />
        <p>
          赛后默认 7 天内由管理员清理服务器原片、逐点定位及相关导出。请同步删除本机赛事照片、缓存、下载与分享副本；保留的赛事与最终榜单摘要不受影响。
        </p>
      </div>

      <div className="flex items-center gap-2 text-xs text-[#465F59]">
        <Smartphone size={16} aria-hidden="true" />
        <p>定向越野选手端 · 本机凭证仅保存在此设备</p>
      </div>

      <Dialog
        open={scanOpen}
        onOpenChange={setScanOpen}
        title="扫描接管二维码"
        description="将管理员出示的接管二维码置于取景框内。相机不可用时，可关闭后手动输入 6 位取回码。"
        cancelLabel="关闭"
      >
        <div className="grid gap-3">
          <video
            ref={setScanVideo}
            className="aspect-[4/3] w-full rounded-lg bg-black object-cover"
            muted
            playsInline
            autoPlay
            aria-label="接管二维码扫描取景框"
          />
          {scanError ? (
            <p role="alert" className="text-sm font-bold text-[#A22D25]">
              {scanError}
            </p>
          ) : (
            <p className="text-sm text-[#465F59]">正在扫描，请保持二维码清晰完整。</p>
          )}
        </div>
      </Dialog>
    </main>
  );
}
