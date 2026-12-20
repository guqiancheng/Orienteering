import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  KeyRound,
  Link2,
  MapPin,
  Moon,
  QrCode,
  ScanLine,
  ShieldAlert,
  Smartphone,
  Sun,
  Trash2,
  UserRound,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import { Badge, Button, Card, Dialog, Field, HoldButton } from '../../shared/ui';
import {
  EXIT_LOCAL_CLEANUP_ERROR_MESSAGE,
  ensureMemberTrackRecording,
  getRaceStore,
} from '../race';
import { startQrVideoScan, type QrScanHandle } from '../native/scanner';
import {
  clearAllRetainedTrackDirectories,
  listRetainedTrackDirectories,
  type RetainedTrackDirectory,
} from '../native/files';
import { prepareNewMemberTrackRecording, trackDirectoryOwner } from '../race/trackRecorder';
import { getSessionGeneration } from '../race/session';
import { MOBILE_ROUTES } from '../paths';
import { ExitRunDialog } from './ExitRunDialog';
import { exitCurrentRunFromPage, logoutMemberMode } from './exitFlow';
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
import { useMobileTheme } from './mobileTheme';
import { buildRedeemedSession, hasLocalPlayerRecord } from './settingsFlow';
import { useExitFlow } from './useExitFlow';
import {
  clearActiveRunCredentials,
  loadActiveAthleteSession,
  type AthleteSession,
} from '../session/athleteSession';

const SERVER_URL_EXAMPLE = 'http://192.168.1.23:8000'; // NOSONAR: 局域网调试地址示例，用户可配置 HTTPS。

function formatRetainedSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function parseTakeoverCode(rawText: string): string | null {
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
  const [athleteSession, setAthleteSession] = useState<AthleteSession | null>(null);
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
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  const [takeoverResetKey, setTakeoverResetKey] = useState(0);
  const [memberLogoutOpen, setMemberLogoutOpen] = useState(false);
  const [memberLogoutBusy, setMemberLogoutBusy] = useState(false);
  const [memberLogoutError, setMemberLogoutError] = useState<string | null>(null);
  const [retainedTracks, setRetainedTracks] = useState<RetainedTrackDirectory[]>([]);
  const [retainedOpen, setRetainedOpen] = useState(false);
  const [retainedBusy, setRetainedBusy] = useState(false);
  const [retainedError, setRetainedError] = useState<string | null>(null);
  const takeoverCleanupAttemptedRef = useRef(false);
  const exitFlow = useExitFlow({ session, scene: 'settings' });
  const localRecordExists = hasLocalPlayerRecord(session, exitFlow.state.run !== null);
  const { mode: opticalMode, toggleMode } = useMobileTheme();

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

  const refreshAthleteSession = useCallback(async () => {
    const stored = await loadActiveAthleteSession().catch(() => null);
    setAthleteSession(stored);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadActiveAthleteSession()
      .then((stored) => {
        if (!cancelled) setAthleteSession(stored);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void listRetainedTrackDirectories()
      .then((dirs) => {
        if (!cancelled) setRetainedTracks(dirs);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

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
      await refreshAthleteSession();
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
      await refreshAthleteSession();
      setUrlNotice({ tone: 'success', text: '已恢复为默认地址，后续请求将使用默认地址。' });
    } catch {
      setUrlNotice({ tone: 'error', text: '恢复默认地址失败：无法写入本机存储，请检查存储权限后重试。' });
    } finally {
      setUrlPending(null);
    }
  };

  const redeemCode = async (code: string, existingSession: PlayerSession | null) => {
    setRedeeming(true);
    setRedeemError(null);
    setRedeemedSession(null);
    try {
      const deviceId = await getOrCreateDeviceId();
      const response = await apiClient.request('post', '/api/v1/takeover/redeem', {
        body: { code, device_id: deviceId },
      });
      const nextSession: PlayerSession = {
        ...buildRedeemedSession(response, existingSession, Date.now(), athleteSession),
        serverBaseUrl: normalizeServerUrl(apiClient.getBaseUrl()),
      };
      // A takeover invalidates the old device's unfinished member credentials.
      if (existingSession?.serverInstanceId && existingSession.athleteId) {
        await clearActiveRunCredentials(
          existingSession.serverInstanceId,
          existingSession.athleteId,
        ).catch(() => undefined);
      }
      await savePlayerSession(nextSession);
      setSession(nextSession);
      setRedeemedSession(nextSession);
      setTakeoverCode('');
      if (nextSession.entryMode === 'MEMBER') {
        // Persist the redeemed credentials before local admission. A failed
        // move can be retried at the lobby without redeeming the code again.
        const generation = getSessionGeneration();
        await prepareNewMemberTrackRecording(trackDirectoryOwner(nextSession));
        if (generation !== getSessionGeneration()) return;
        await ensureMemberTrackRecording(nextSession.entryMode);
      }
      onRedeemed?.(nextSession);
    } catch (error) {
      setRedeemError(describeTakeoverError(error));
    } finally {
      setRedeeming(false);
    }
  };

  const handleRedeem = async () => {
    const code = takeoverCode.trim();
    if (!/^\d{6}$/.test(code)) {
      setRedeemError('请输入 6 位数字取回码。');
      return;
    }
    if (localRecordExists) {
      takeoverCleanupAttemptedRef.current = false;
      setTakeoverError(null);
      setTakeoverResetKey((value) => value + 1);
      setTakeoverOpen(true);
      return;
    }
    await redeemCode(code, session);
  };

  const confirmTakeoverCleanup = async () => {
    const code = takeoverCode.trim();
    if (!/^\d{6}$/.test(code)) {
      setTakeoverOpen(false);
      setRedeemError('请输入 6 位数字取回码。');
      return;
    }
    setTakeoverBusy(true);
    setTakeoverError(null);
    const sessionToApply = takeoverCleanupAttemptedRef.current ? null : session;
    takeoverCleanupAttemptedRef.current = true;
    try {
      await exitCurrentRunFromPage({
        session: sessionToApply,
        handle: getRaceStore(),
        navigate: null,
      });
      setSession(null);
      setTakeoverOpen(false);
      await redeemCode(code, null);
    } catch {
      setTakeoverError(EXIT_LOCAL_CLEANUP_ERROR_MESSAGE);
      setTakeoverResetKey((value) => value + 1);
    } finally {
      setTakeoverBusy(false);
    }
  };

  const handleMemberLogout = async () => {
    setMemberLogoutBusy(true);
    setMemberLogoutError(null);
    try {
      await logoutMemberMode({
        session,
        memberSession: athleteSession,
        handle: getRaceStore(),
        navigate: (to, options) => navigate(to, options),
      });
      setAthleteSession(null);
      setSession(null);
      setMemberLogoutOpen(false);
    } catch {
      setMemberLogoutError(EXIT_LOCAL_CLEANUP_ERROR_MESSAGE);
    } finally {
      setMemberLogoutBusy(false);
    }
  };

  const handleClearRetainedTracks = async () => {
    setRetainedBusy(true);
    setRetainedError(null);
    try {
      const result = await clearAllRetainedTrackDirectories();
      setRetainedTracks(result.remaining);
      if (result.failed.length > 0) {
        setRetainedError(`仍有 ${result.failed.length} 份残留未能删除，请检查存储状态后重试。`);
      } else {
        setRetainedOpen(false);
      }
    } catch {
      setRetainedError('清空失败：无法访问本机存储，请稍后重试。');
    } finally {
      setRetainedBusy(false);
    }
  };

  const retainedTotalBytes = retainedTracks.reduce((sum, dir) => sum + dir.sizeBytes, 0);
  const effectiveBaseUrl = apiClient.getBaseUrl() || '默认地址';

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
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
          <MapPin size={18} className="text-mobile-primary" aria-hidden="true" />
          <p className="text-sm font-bold">设置</p>
        </div>
        <span className="h-12 w-12" aria-hidden="true" />
      </header>

      <div>
        <p className="text-sm font-semibold text-mobile-primary">选手端 · 设置</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">参赛设置</h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          可在这里查看参赛记录、换机领用或更改服务器地址。
        </p>
      </div>

      <Card className="p-4">
        <div className="flex items-center gap-2">
          {opticalMode === 'night' ? (
            <Moon size={20} className="text-mobile-primary" aria-hidden="true" />
          ) : (
            <Sun size={20} className="text-mobile-primary" aria-hidden="true" />
          )}
          <h2 className="text-lg font-bold">光学模式</h2>
        </div>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          默认户外高对比码表风适合白天强光；暗黑夜跑 OLED 模式使用纯黑底降低夜间眩光。选择会保存在本机，重启后保持。
        </p>
        <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-mobile-divider bg-mobile-surface-2 p-3">
          <div className="min-w-0">
            <p id="optical-mode-label" className="font-bold">
              暗黑夜跑 OLED 模式
            </p>
            <p className="mt-0.5 text-sm text-mobile-muted" data-testid="optical-mode-status">
              {opticalMode === 'night'
                ? '已开启 · 当前为暗黑夜跑 OLED 模式'
                : '已关闭 · 当前为户外高对比运动码表风'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={opticalMode === 'night'}
            aria-labelledby="optical-mode-label"
            aria-describedby="optical-mode-status"
            data-testid="optical-mode-switch"
            onClick={toggleMode}
            className="mobile-switch"
          >
            <span className="mobile-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </Card>

      <Card className="p-4">
        <div className="flex items-center gap-2">
          <UserRound size={20} className="text-mobile-primary" aria-hidden="true" />
          <h2 className="text-lg font-bold">队员模式</h2>
        </div>
        {athleteSession ? (
          <>
            <p className="mt-2 text-base leading-6 text-mobile-muted">
              当前已登录队员：{athleteSession.athlete.name}（队员编号 {athleteSession.athlete.member_code}）。
              历史摘要按当前服务器与队员账号隔离保存。
            </p>
            <Button className="mt-3 w-full" onClick={() => navigate(MOBILE_ROUTES.HUB)}>
              进入队员主页
            </Button>
            <Button
              variant="secondary"
              className="mt-2 w-full"
              onClick={() => {
                setMemberLogoutError(null);
                setMemberLogoutOpen(true);
              }}
            >
              退出队员模式
            </Button>
          </>
        ) : (
          <>
            <p className="mt-2 text-base leading-6 text-mobile-muted">
              本机未登录队员账号。队员登录后可查看个人历史战绩与个人战报；切换服务器后，各服务器的队员记录分开保存，需重新登录该服务器的队员账号。
            </p>
            <Button
              variant="secondary"
              className="mt-3 w-full"
              onClick={() => navigate(MOBILE_ROUTES.ATHLETE_LOGIN)}
            >
              队员登录
            </Button>
          </>
        )}
      </Card>

      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold tracking-wide text-mobile-muted">本机参赛记录</p>
            {session ? (
              <>
                <p className="mt-1 text-lg font-bold">{session.eventName}</p>
                <p className="mt-1 text-sm text-mobile-muted">
                  {session.playerName || '未命名选手'} · 参赛号 {session.bib || '—'} ·{' '}
                  {session.n} 个打卡点
                </p>
              </>
            ) : (
              <p className="mt-1 text-base leading-6 text-mobile-muted">
                本机暂无参赛记录。请先加入比赛，或使用下方的取回码领用。
              </p>
            )}
          </div>
          <Badge
            tone={session ? (session.started ? 'success' : 'neutral') : 'neutral'}
            className="shrink-0 whitespace-nowrap"
          >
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
        {localRecordExists ? (
          <div className="mt-3 grid gap-2">
            {exitFlow.error ? (
              <div
                role="alert"
                className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <p>{exitFlow.error}</p>
                </div>
                <Button
                  variant="secondary"
                  className="mt-3 w-full"
                  onClick={exitFlow.retry}
                  disabled={exitFlow.busy}
                >
                  {exitFlow.busy ? '正在清理本机…' : '重试清理'}
                </Button>
              </div>
            ) : null}
            <Button
              variant={exitFlow.copy.level === 'strong' ? 'danger' : 'secondary'}
              className="w-full"
              onClick={exitFlow.openDialog}
              disabled={exitFlow.busy}
            >
              {exitFlow.copy.openButtonLabel}
            </Button>
            <p className="text-xs leading-5 text-mobile-muted">
              {exitFlow.copy.privacy}
            </p>
          </div>
        ) : null}
      </Card>

      <Card className="p-4">
        <div className="flex items-center gap-2">
          <KeyRound size={20} className="text-mobile-primary" aria-hidden="true" />
          <h2 className="text-lg font-bold">换机领用</h2>
        </div>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          请与管理员核对姓名和参赛号，再用新手机扫描接管二维码，或输入 6 位取回码。
        </p>
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-mobile-warning-surface p-3 text-base leading-6 text-mobile-warning">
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
            <p role="alert" className="text-sm font-bold text-mobile-danger">
              {redeemError}
            </p>
          ) : null}
          {redeemedSession ? (
            <div
              role="status"
              className="rounded-lg border border-mobile-success-border bg-mobile-success-surface p-3 text-base leading-6 text-mobile-success-ink"
            >
              <div className="flex items-start gap-2">
                <CheckCircle2 size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                <p>
                  本机已接管参赛记录：{redeemedSession.playerName}（参赛号 {redeemedSession.bib || '—'}）。
                  旧手机的参赛凭证已失效，未上传的照片不会转移。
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
          <Link2 size={20} className="text-mobile-primary" aria-hidden="true" />
          <h2 className="text-lg font-bold">服务器地址</h2>
        </div>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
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
            placeholder={SERVER_URL_EXAMPLE}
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
                  ? 'flex items-start gap-2 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base font-bold leading-6 text-mobile-danger-ink'
                  : 'flex items-start gap-2 rounded-xl border border-mobile-success-border bg-mobile-success-surface p-3 text-base font-bold leading-6 text-mobile-success-ink'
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

      {retainedTracks.length > 0 ? (
        <Card className="p-4" data-testid="retained-tracks-card">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <Trash2 size={20} className="text-mobile-warning" aria-hidden="true" />
              <h2 className="text-lg font-bold">异常残留轨迹</h2>
            </div>
            <Badge tone="warning">{retainedTracks.length} 份</Badge>
          </div>
          <p className="mt-2 text-base leading-6 text-mobile-muted" data-testid="retained-tracks-summary">
            检测到 {retainedTracks.length} 份未发布或归属不明的隔离轨迹目录，共约{' '}
            {formatRetainedSize(retainedTotalBytes)}。超过 7 天的残留会在启动时自动清理；可确认隔离时间的残留还会按最近 5 份上限淘汰。
          </p>
          <Button
            variant="secondary"
            className="mt-3 w-full"
            onClick={() => {
              setRetainedError(null);
              setRetainedOpen(true);
            }}
            disabled={retainedBusy}
          >
            清空异常残留轨迹
          </Button>
        </Card>
      ) : null}

      <div className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-xs leading-5 text-mobile-muted">
        <Trash2 size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        <p>
          赛后默认 7 天内由管理员清理服务器原片、逐点定位及相关导出。请同步删除本机赛事照片、缓存、下载与分享副本；保留的赛事与最终榜单摘要不受影响。
        </p>
      </div>

      <div className="flex items-center gap-2 text-xs text-mobile-muted">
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
            <p role="alert" className="text-sm font-bold text-mobile-danger">
              {scanError}
            </p>
          ) : (
            <p className="text-sm text-mobile-muted">正在扫描，请保持二维码清晰完整。</p>
          )}
        </div>
      </Dialog>

      <Dialog
        open={takeoverOpen}
        onOpenChange={(next) => {
          if (!takeoverBusy) setTakeoverOpen(next);
        }}
        title="本机已有参赛记录"
        description="继续领用前将先清空本机现有参赛记录与照片，再领用新的参赛记录。旧手机未上传的照片无法转移。"
        initialFocusCancel
        cancelLabel="取消"
        actions={
          takeoverError ? (
            <Button
              variant="danger"
              onClick={() => void confirmTakeoverCleanup()}
              disabled={takeoverBusy}
            >
              {takeoverBusy ? '正在清理本机…' : '重试清理'}
            </Button>
          ) : (
            <HoldButton
              variant="danger"
              duration={3000}
              disabled={takeoverBusy}
              resetKey={takeoverResetKey}
              onComplete={() => void confirmTakeoverCleanup()}
            >
              {takeoverBusy ? '正在清理本机…' : '清空本机并领用（长按 3 秒）'}
            </HoldButton>
          )
        }
      >
        {takeoverError ? (
          <p
            role="alert"
            className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
          >
            {takeoverError}
          </p>
        ) : (
          <div className="grid gap-3 text-base leading-6">
            {exitFlow.copy.level === 'strong' && exitFlow.copy.warning ? (
              <p
                role="alert"
                className="rounded-xl border-2 border-mobile-danger bg-mobile-danger-surface p-3 font-bold text-mobile-danger-ink"
              >
                {exitFlow.copy.warning}
              </p>
            ) : null}
            <p className="text-mobile-muted">
              本机当前记录：{session?.playerName || exitFlow.state.run?.playerName || '未命名选手'} ·
              参赛号 {session?.bib || exitFlow.state.run?.bib || '—'}。
              领用后本机原有记录与照片将按退出流程清理，本机凭证仅保留新领用的记录。
            </p>
            <p className="text-sm text-mobile-muted">{exitFlow.copy.privacy}</p>
          </div>
        )}
      </Dialog>

      <Dialog
        open={memberLogoutOpen}
        onOpenChange={(next) => {
          if (!memberLogoutBusy) setMemberLogoutOpen(next);
        }}
        title="退出队员模式？"
        description="退出后将立即注销本机队员会话并清空未闭环的参赛凭证；个人历史摘要与待发退出通知会保留，下次登录可继续查看。"
        initialFocusCancel
        cancelLabel="取消"
        actions={
          <Button
            variant="danger"
            onClick={() => void handleMemberLogout()}
            disabled={memberLogoutBusy}
          >
            {memberLogoutBusy ? '正在退出…' : '确认退出队员模式'}
          </Button>
        }
      >
        {memberLogoutError ? (
          <p
            role="alert"
            className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
          >
            {memberLogoutError}
          </p>
        ) : (
          <p className="text-base leading-6 text-mobile-muted">
            本机当前队员：{athleteSession?.athlete.name}（{athleteSession?.athlete.member_code}）。
          </p>
        )}
      </Dialog>

      <Dialog
        open={retainedOpen}
        onOpenChange={(next) => {
          if (!retainedBusy) setRetainedOpen(next);
        }}
        title="清空异常残留轨迹？"
        description={`将永久删除本机 ${retainedTracks.length} 份隔离轨迹残留（约 ${formatRetainedSize(retainedTotalBytes)}）。不会影响已上传成绩或当前比赛，且无法撤销。`}
        initialFocusCancel
        cancelLabel="取消"
        actions={
          <Button
            variant="danger"
            onClick={() => void handleClearRetainedTracks()}
            disabled={retainedBusy}
          >
            {retainedBusy
              ? '正在清空…'
              : retainedError
                ? '重试清空'
                : '确认清空'}
          </Button>
        }
      >
        {retainedError ? (
          <p
            role="alert"
            className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
          >
            {retainedError}
          </p>
        ) : (
          <p className="text-base leading-6 text-mobile-muted">
            仅清理本机 `tracks-retained-*` 隔离目录；若存在需要排查的异常轨迹，请先联系管理员核对。
          </p>
        )}
      </Dialog>

      <ExitRunDialog
        open={exitFlow.open}
        onOpenChange={exitFlow.setOpen}
        copy={exitFlow.copy}
        busy={exitFlow.busy}
        resetKey={exitFlow.resetKey}
        onConfirm={() => void exitFlow.confirm()}
      />
    </main>
  );
}
