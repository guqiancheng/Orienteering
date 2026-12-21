import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  KeyRound,
  MapPin,
  QrCode,
  ScanLine,
  Settings as SettingsIcon,
  ShieldCheck,
  Ticket,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { Badge, Button, Card, Dialog, Field } from '../../shared/ui';
import {
  parseJoinQrPayload,
  startQrVideoScan,
  type QrScanHandle,
} from '../native/scanner';
import { MOBILE_ROUTES } from '../paths';
import {
  loadActiveAthleteSession,
  type AthleteSession,
} from '../session/athleteSession';
import {
  applyStoredServerUrl,
  clearJoinRequest,
  getOrCreateDeviceId,
  getOrCreateJoinRequestId,
  loadPlayerSession,
  normalizeServerUrl,
  savePlayerSession,
  saveServerUrl,
  type PlayerSession,
} from '../session/playerSession';

export {
  applyStoredServerUrl,
  clearPlayerSession,
  getOrCreateDeviceId,
  isValidServerUrl,
  loadPlayerSession,
  loadServerUrl,
  normalizeServerUrl,
  savePlayerSession,
  saveServerUrl,
  type PlayerSession,
} from '../session/playerSession';

type EventByCode = components['schemas']['EventByCodeResponse'];

export function normalizeJoinCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

export function isJoinCode(raw: string): boolean {
  return parseJoinQrPayload(raw)?.joinCode === raw;
}

type LookupState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; event: EventByCode }
  | { status: 'error'; message: string };

function describeLookupError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.status === 404) {
      return '未找到对应赛事，请核对赛事码后重试。';
    }
    if (error.status === 410 || error.code === 'EVENT_ENDED') {
      return '赛事已结束，无法再查询或报名。';
    }
    return '查询赛事失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

function describeJoinError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.code === 'TOKEN_REISSUED') {
      return '参赛记录已由其他手机接管。如需换回本机，请向管理员申请取回码，在“设置”中领用。';
    }
    if (error.code === 'JOIN_CONFLICT') {
      return '无法报名：该报名记录已存在，但队员模式或队员身份与本次不一致，请联系现场管理员处理。';
    }
    if (error.status === 410 || error.code === 'EVENT_ENDED') {
      return '赛事已结束，无法报名。';
    }
    if (error.status === 401 || error.status === 403) {
      return '队员登录状态已失效，请重新登录队员，或在设置中退出队员模式后重试。';
    }
    if (error.status === 409) {
      return '无法报名：名额可能已满或赛事状态已变化，请稍后重试或联系现场管理员。';
    }
    if (error.status === 404) {
      return '赛事不存在或已被删除，请重新查询赛事码。';
    }
    if (error.status === 422) {
      return '姓名不符合要求，请检查后重试。';
    }
    return '报名失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

function statusLabel(status: EventByCode['status']): {
  text: string;
  tone: 'success' | 'warning' | 'neutral';
} {
  if (status === 'PUBLISHED') return { text: '已发布 · 可报名', tone: 'success' };
  if (status === 'ENDED') return { text: '已结束', tone: 'warning' };
  return { text: '未发布', tone: 'neutral' };
}

export interface JoinPageProps {
  initialSession?: PlayerSession | null;
  initialAthleteSession?: AthleteSession | null;
  initialEvent?: EventByCode | null;
  initialCode?: string;
  initialName?: string;
}

export default function JoinPage({
  initialSession,
  initialAthleteSession,
  initialEvent,
  initialCode,
  initialName,
}: JoinPageProps = {}) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryCode = normalizeJoinCode(searchParams.get('code') ?? '');
  const sessionLoadSkipped = initialSession !== undefined;
  const bootstrapped = useRef(false);

  const [session, setSession] = useState<PlayerSession | null>(initialSession ?? null);
  const [athleteSession, setAthleteSession] = useState<AthleteSession | null>(
    initialAthleteSession ?? null,
  );
  const [code, setCode] = useState(initialCode ?? '');
  const [lookup, setLookup] = useState<LookupState>(
    initialEvent ? { status: 'ready', event: initialEvent } : { status: 'idle' },
  );
  const [name, setName] = useState(
    initialAthleteSession?.athlete.name ?? initialName ?? '',
  );
  const [nameError, setNameError] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanVideo, setScanVideo] = useState<HTMLVideoElement | null>(null);
  const bannerRef = useRef<HTMLElement | null>(null);
  const bannerCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const container = bannerRef.current;
    const canvas = bannerCanvasRef.current;
    if (!container || !canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const state = { w: 360, h: 96, px: 180, py: 48, down: false, bw: 0, bh: 0 };
    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    let reduced = mediaQuery?.matches ?? false;
    let rafId: number | null = null;
    let last = 0;
    let t = 0;

    const fit = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const bw = Math.floor(rect.width * dpr);
      const bh = Math.floor(rect.height * dpr);
      state.w = rect.width;
      state.h = rect.height;
      if (bw !== state.bw || bh !== state.bh) {
        state.bw = bw;
        state.bh = bh;
        canvas.width = bw;
        canvas.height = bh;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    };

    const renderFrame = () => {
      fit();
      ctx.clearRect(0, 0, state.w, state.h);
      for (let r = 0; r < 9; r += 1) {
        const y0 = (state.h / 8) * r;
        ctx.beginPath();
        for (let x = 0; x <= state.w; x += 14) {
          let y = y0 + Math.sin(x * 0.025 + t + r * 0.8) * 10;
          const d = Math.hypot(x - state.px, y - state.py);
          if (d < 90) {
            y +=
              Math.pow(1 - d / 90, 2) *
              (state.down ? 24 : 10) *
              (y >= state.py ? 1 : -1);
          }
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle =
          r % 3 === 0 ? 'rgba(52,211,153,0.48)' : 'rgba(148,226,213,0.18)';
        ctx.lineWidth = r % 3 === 0 ? 1.4 : 1;
        ctx.stroke();
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (now: number) => {
      if (reduced || document.visibilityState !== 'visible') {
        rafId = null;
        return;
      }
      rafId = window.requestAnimationFrame(tick);
      if (now - last < 33) return;
      last = now;
      t += 0.03;
      renderFrame();
    };

    const startLoop = () => {
      if (reduced || document.visibilityState !== 'visible' || rafId !== null) return;
      last = 0;
      rafId = window.requestAnimationFrame(tick);
    };

    const updatePointer = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      state.px = event.clientX - rect.left;
      state.py = event.clientY - rect.top;
    };

    const handlePointerDown = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest('button, a, input')) return;
      state.down = true;
      updatePointer(event);
      if (reduced) renderFrame();
    };
    const handlePointerMove = (event: PointerEvent) => {
      updatePointer(event);
    };
    const handlePointerUp = () => {
      state.down = false;
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        startLoop();
      } else {
        stopLoop();
      }
    };
    const handleMotionChange = (event: MediaQueryListEvent) => {
      reduced = event.matches;
      if (reduced) {
        stopLoop();
        renderFrame();
      } else {
        startLoop();
      }
    };

    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    document.addEventListener('visibilitychange', handleVisibility);
    mediaQuery?.addEventListener?.('change', handleMotionChange);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        fit();
        if (reduced) renderFrame();
      });
      resizeObserver.observe(container);
    } else {
      window.addEventListener('resize', fit);
    }

    renderFrame();
    startLoop();

    return () => {
      stopLoop();
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      document.removeEventListener('visibilitychange', handleVisibility);
      mediaQuery?.removeEventListener?.('change', handleMotionChange);
      if (resizeObserver) {
        resizeObserver.disconnect();
      } else {
        window.removeEventListener('resize', fit);
      }
    };
  }, []);

  const lookupEvent = useCallback(async (rawCode: string) => {
    const normalized = normalizeJoinCode(rawCode);
    setCode(normalized);
    setJoinError(null);
    if (!isJoinCode(normalized)) {
      setLookup({ status: 'error', message: '请输入 6 位赛事码（字母与数字组合，不区分大小写）。' });
      return;
    }
    setLookup({ status: 'loading' });
    try {
      const event = await apiClient.request('get', '/api/v1/events/by-code/{join_code}', {
        pathParams: { join_code: normalized },
      });
      setLookup({ status: 'ready', event });
    } catch (error) {
      setLookup({ status: 'error', message: describeLookupError(error) });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await applyStoredServerUrl();
      if (cancelled) return;
      if (initialAthleteSession === undefined) {
        const activeAthlete = await loadActiveAthleteSession();
        if (cancelled) return;
        setAthleteSession(activeAthlete);
        if (activeAthlete) {
          setName(activeAthlete.athlete.name);
        }
      }
      if (!sessionLoadSkipped) {
        const stored = await loadPlayerSession();
        if (!cancelled) setSession(stored);
      }
      if (cancelled || bootstrapped.current) return;
      bootstrapped.current = true;
      if (queryCode && isJoinCode(queryCode)) {
        setCode(queryCode);
        if (!initialEvent) {
          void lookupEvent(queryCode);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialAthleteSession, initialEvent, lookupEvent, queryCode, sessionLoadSkipped]);

  useEffect(() => {
    if (!scanOpen || !scanVideo) return;
    const video = scanVideo;
    let handle: QrScanHandle | null = null;
    let cancelled = false;
    setScanError(null);

    startQrVideoScan(
      video,
      (_rawText, parsed) => {
        if (cancelled) return;
        if (!parsed) {
          setScanError('无法识别该二维码，请使用赛事二维码或手动输入赛事码。');
          return;
        }
        cancelled = true;
        handle?.stop();
        setScanOpen(false);
        setCode(parsed.joinCode);
        void (async () => {
          if (parsed.serverUrl) {
            try {
              await saveServerUrl(parsed.serverUrl);
            } catch {
              apiClient.setBaseUrl(parsed.serverUrl);
            }
            const nextAthlete = await loadActiveAthleteSession();
            if (!cancelled) {
              setAthleteSession(nextAthlete);
              if (nextAthlete) setName(nextAthlete.athlete.name);
            }
          }
          await lookupEvent(parsed.joinCode);
        })();
      },
      () => {
        if (!cancelled) {
          setScanError('无法打开相机。请在系统设置中允许使用相机，或关闭扫码窗口，手动输入赛事码。');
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
          setScanError('无法打开相机。请在系统设置中允许使用相机，或关闭扫码窗口，手动输入赛事码。');
        }
      });

    return () => {
      cancelled = true;
      handle?.stop();
    };
  }, [lookupEvent, scanOpen, scanVideo]);

  const handleCodeSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void lookupEvent(code);
  };

  const handleJoin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const current = lookup.status === 'ready' ? lookup.event : null;
    if (!current || current.status !== 'PUBLISHED') return;

    const memberLocked = Boolean(athleteSession);
    const playerName = memberLocked ? athleteSession!.athlete.name : name.trim();
    if (!playerName) {
      setNameError('请填写姓名。');
      return;
    }

    setJoining(true);
    setJoinError(null);
    try {
      const deviceId = await getOrCreateDeviceId();
      const joinRequestId = await getOrCreateJoinRequestId(playerName);
      const response = await apiClient.request('post', '/api/v1/events/{id}/runs', {
        pathParams: { id: current.event_id },
        ...(athleteSession ? { token: athleteSession.token } : {}),
        body: {
          player_name: playerName,
          device_id: deviceId,
          join_request_id: joinRequestId,
        },
      });
      const nextSession: PlayerSession = {
        ruleVersion: response.rule_version,
        eventId: current.event_id,
        eventName: current.name,
        playerName,
        bib: response.bib,
        runId: response.run_id,
        runToken: response.run_token,
        n: response.n,
        started: false,
        joinedAt: Date.now(),
        entryMode: athleteSession ? 'MEMBER' : 'LIGHTWEIGHT',
        athleteId: athleteSession ? athleteSession.athlete.id : null,
        ...(athleteSession ? { serverInstanceId: athleteSession.serverInstanceId } : {}),
        serverBaseUrl: normalizeServerUrl(apiClient.getBaseUrl()),
      };
      try {
        await savePlayerSession(nextSession);
      } catch {
        setJoinError('报名成功，但本机保存参赛凭证失败。请检查存储空间后重试。');
        return;
      }
      await clearJoinRequest();
      setSession(nextSession);
      navigate(MOBILE_ROUTES.LOBBY, { replace: true });
    } catch (error) {
      setJoinError(describeJoinError(error));
    } finally {
      setJoining(false);
    }
  };

  const eventStatus = lookup.status === 'ready' ? statusLabel(lookup.event.status) : null;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
      <header
        ref={bannerRef}
        className="mobile-topo-banner -mx-4 -mt-6 flex items-center justify-between gap-3 px-4 pb-5 pt-6"
      >
        <canvas
          ref={bannerCanvasRef}
          aria-hidden="true"
          data-testid="join-topo-canvas"
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
        <div className="relative z-10 flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-11 w-11 items-center justify-center rounded-full border-2 border-mobile-telemetry-accent text-mobile-telemetry-accent"
          >
            <MapPin size={22} />
          </span>
          <div>
            <p className="text-xs font-semibold tracking-[0.18em] text-mobile-telemetry-muted">
              <span aria-hidden="true" style={{ color: 'var(--mobile-north)' }}>
                ●{' '}
              </span>
              CAMPUS ORIENTEERING
            </p>
            <p className="text-lg font-bold leading-tight text-mobile-telemetry-ink">校园定向</p>
          </div>
        </div>
        <Button
          variant="secondary"
          className="relative z-10 h-12 w-12 px-0"
          aria-label="打开设置"
          onClick={() => navigate(MOBILE_ROUTES.SETTINGS)}
        >
          <SettingsIcon size={22} aria-hidden="true" />
        </Button>
      </header>

      <div>
        <p className="text-sm font-semibold text-mobile-primary">选手端 · 加入比赛</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">扫码或输入赛事码</h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          扫码后自动查询赛事。如果二维码包含服务器地址，应用会切换到该地址。也可手动输入赛事码查询。
        </p>
      </div>

      {session ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">
                本机已有参赛记录
              </p>
              <p className="mt-1 text-lg font-bold">{session.eventName}</p>
              <p className="mt-1 text-sm text-mobile-muted">
                {session.playerName || '未命名选手'} · 参赛号 {session.bib || '—'} ·{' '}
                {session.n} 个打卡点
                {session.entryMode === 'MEMBER' ? ' · 队员模式' : ''}
              </p>
            </div>
            <Badge tone={session.started ? 'success' : 'neutral'}>
              {session.started ? '已起表' : '候赛中'}
            </Badge>
          </div>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.LOBBY)}>
              <Ticket size={18} aria-hidden="true" />
              进入候赛
            </Button>
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.RESULT)}>
              查看成绩
            </Button>
          </div>
          <p className="mt-3 text-xs leading-5 text-mobile-muted">
            如需更换选手或重跑，可进入候赛页退出候赛，或在本机参赛记录退出。
            换手机请向管理员申请取回码，在新手机的“设置”中领用。
          </p>
        </Card>
      ) : null}

      <Card className="p-4">
        <form className="grid gap-3" onSubmit={handleCodeSubmit}>
          <div className="grid gap-2">
            <label htmlFor="join-code" className="font-bold text-mobile-ink">
              赛事码
            </label>
            <div className="mobile-code-field">
              <div className="mobile-code-grid" aria-hidden="true">
                {Array.from({ length: 6 }, (_, index) => {
                  const char = code[index] ?? '';
                  return (
                    <span
                      key={index}
                      className="mobile-code-cell"
                      data-filled={char ? 'true' : 'false'}
                      data-active={index === Math.min(code.length, 5) ? 'true' : 'false'}
                    >
                      {char || '·'}
                    </span>
                  );
                })}
              </div>
              <input
                id="join-code"
                value={code}
                onChange={(event) => {
                  setCode(normalizeJoinCode(event.target.value));
                  if (lookup.status === 'error') setLookup({ status: 'idle' });
                }}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="characters"
                maxLength={6}
                placeholder="例如 A7C3K4"
                aria-describedby="join-code-hint"
              />
            </div>
            <span id="join-code-hint" className="ui-hint text-sm">
              6 位赛事码，字母与数字组合，不区分大小写。
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <Button type="submit" disabled={lookup.status === 'loading'}>
              <ScanLine size={18} aria-hidden="true" />
              {lookup.status === 'loading' ? '查询中…' : '查询赛事'}
            </Button>
            <Button variant="secondary" onClick={() => setScanOpen(true)}>
              <QrCode size={18} aria-hidden="true" />
              扫描二维码
            </Button>
          </div>
        </form>

        {lookup.status === 'error' ? (
          <p role="alert" className="mt-3 text-sm font-bold text-mobile-danger">
            {lookup.message}
          </p>
        ) : null}
      </Card>

      {lookup.status === 'ready' ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">请核对赛事信息</p>
              <h2 className="mt-1 text-xl font-bold leading-tight">{lookup.event.name}</h2>
              <p className="mt-1 text-sm text-mobile-muted">
                {lookup.event.control_count} 个打卡点
              </p>
            </div>
            {eventStatus ? <Badge tone={eventStatus.tone}>{eventStatus.text}</Badge> : null}
          </div>

          {lookup.event.status === 'PUBLISHED' ? (
            <form className="mt-4 grid gap-3" onSubmit={handleJoin}>
              {athleteSession ? (
                <p
                  role="status"
                  className="rounded-lg bg-mobile-surface p-3 text-sm font-semibold text-mobile-primary"
                >
                  队员模式：{athleteSession.athlete.name}（{athleteSession.athlete.member_code}）
                  {athleteSession.athlete.group_name ? ` · ${athleteSession.athlete.group_name}` : ''}
                  ，姓名已由队员档案锁定。
                </p>
              ) : null}
              <Field
                id="player-name"
                label="姓名"
                value={athleteSession ? athleteSession.athlete.name : name}
                readOnly={Boolean(athleteSession)}
                onChange={(event) => {
                  if (athleteSession) return;
                  setName(event.target.value);
                  setNameError('');
                }}
                hint={
                  athleteSession
                    ? '队员模式下姓名由队员档案锁定，不可修改；报名记录将标记为 MEMBER 并保留分组快照。'
                    : '报名后系统将自动分配 3 位顺序参赛号；重名不会拦截，排行榜会通过开始时间区分。'
                }
                error={nameError}
                autoComplete="name"
                maxLength={40}
                placeholder="例如：李明"
              />
              <Button type="submit" className="w-full" disabled={joining}>
                {joining
                  ? '报名中…'
                  : athleteSession
                    ? '以队员模式报名并进入候赛'
                    : '报名并进入候赛'}
              </Button>
              {joinError ? (
                <p role="alert" className="text-sm font-bold text-mobile-danger">
                  {joinError}
                </p>
              ) : null}
            </form>
          ) : (
            <p className="mt-4 rounded-lg bg-mobile-warning-surface p-3 text-sm font-semibold text-mobile-warning">
              {lookup.event.status === 'ENDED'
                ? '赛事已结束，无法报名。'
                : '赛事尚未发布，请等待管理员发布后再报名。'}
            </p>
          )}
        </Card>
      ) : null}

      <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.ATHLETE_LOGIN)}>
        <ShieldCheck size={18} aria-hidden="true" />
        队员登录
      </Button>
      <p className="-mt-2 px-1 text-xs leading-5 text-mobile-muted">
        队员可使用编号与口令登录，查看个人历史战绩；轻量扫码报名不保留本机历史记录。
      </p>

      <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.ADMIN_LOGIN)}>
        <KeyRound size={18} aria-hidden="true" />
        现场管理员登录
      </Button>

      <div className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-xs leading-5 text-mobile-muted">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        <p>
          照片和定位用于判分、核对成绩和处理申诉。赛后管理员会按规定期限删除服务器上的原图和各点定位。
          本机当前无其他选手的个人参赛记录与照片。
        </p>
      </div>

      <Dialog
        open={scanOpen}
        onOpenChange={setScanOpen}
        title="扫描赛事二维码"
        description="将赛事二维码置于取景框内。相机不可用时，可关闭后手动输入赛事码。"
        cancelLabel="关闭"
      >
        <div className="grid gap-3">
          <div className="mobile-scan-frame">
            <video
              ref={setScanVideo}
              className="aspect-[4/3] w-full object-cover"
              muted
              playsInline
              autoPlay
              aria-label="赛事二维码扫描取景框"
            />
            <div className="mobile-scan-reticle" aria-hidden="true">
              <span className="mobile-scan-reticle-corner" data-corner="tl" />
              <span className="mobile-scan-reticle-corner" data-corner="tr" />
              <span className="mobile-scan-reticle-corner" data-corner="bl" />
              <span className="mobile-scan-reticle-corner" data-corner="br" />
              <span className="mobile-scan-line" />
            </div>
          </div>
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
