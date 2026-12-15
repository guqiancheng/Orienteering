import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Preferences } from '@capacitor/preferences';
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
import { MOBILE_ROUTES } from '../routes';

type EventByCode = components['schemas']['EventByCodeResponse'];

/**
 * M3-4 为轻量拆分，仅获授权修改本页，因此本机会话、设备标识与服务器地址等
 * 跨页辅助暂置于此。M3-2 raceStore 与 M3-3 路由接线稳定后，可迁移到共享 store。
 */
export interface PlayerSession {
  ruleVersion?: 'LEGACY' | 'RETAKE_V2';
  eventId: number;
  eventName: string;
  playerName: string;
  bib: string;
  runId: number;
  runToken: string;
  n: number;
  started: boolean;
  joinedAt: number;
}

const SESSION_KEY = 'orienteering.player.session.v1';
const DEVICE_ID_KEY = 'orienteering.player.device_id.v1';
const JOIN_REQUEST_KEY = 'orienteering.player.join_request.v1';
const SERVER_URL_KEY = 'orienteering.server_url.v1';
const DEFAULT_BASE_URL = apiClient.getBaseUrl();

export function normalizeJoinCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

export function isJoinCode(raw: string): boolean {
  return parseJoinQrPayload(raw)?.joinCode === raw;
}

function createUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function readPreference(key: string): Promise<string | null> {
  try {
    const { value } = await Preferences.get({ key });
    return value;
  } catch {
    return null;
  }
}

function parseSession(raw: string): PlayerSession | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PlayerSession>;
    if (
      typeof parsed.eventId !== 'number' ||
      typeof parsed.runId !== 'number' ||
      typeof parsed.runToken !== 'string' ||
      !parsed.runToken ||
      typeof parsed.n !== 'number' ||
      typeof parsed.eventName !== 'string'
    ) {
      return null;
    }
    return {
      ruleVersion: parsed.ruleVersion === 'RETAKE_V2' ? 'RETAKE_V2' : 'LEGACY',
      eventId: parsed.eventId,
      eventName: parsed.eventName,
      playerName: typeof parsed.playerName === 'string' ? parsed.playerName : '',
      bib: typeof parsed.bib === 'string' ? parsed.bib : '',
      runId: parsed.runId,
      runToken: parsed.runToken,
      n: parsed.n,
      started: parsed.started === true,
      joinedAt: typeof parsed.joinedAt === 'number' ? parsed.joinedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function loadPlayerSession(): Promise<PlayerSession | null> {
  const raw = await readPreference(SESSION_KEY);
  return raw ? parseSession(raw) : null;
}

export async function savePlayerSession(session: PlayerSession): Promise<void> {
  await Preferences.set({ key: SESSION_KEY, value: JSON.stringify(session) });
}

export async function clearPlayerSession(): Promise<void> {
  try {
    await Preferences.remove({ key: SESSION_KEY });
  } catch {
    // A missing session is equivalent to a cleared session.
  }
}

export async function getOrCreateDeviceId(): Promise<string> {
  const existing = await readPreference(DEVICE_ID_KEY);
  if (existing) return existing;
  const created = createUuid();
  await Preferences.set({ key: DEVICE_ID_KEY, value: created });
  return created;
}

interface PendingJoinRequest {
  id: string;
  name: string;
  bib: string;
}

async function getOrCreateJoinRequestId(name: string, bib: string): Promise<string> {
  const raw = await readPreference(JOIN_REQUEST_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<PendingJoinRequest>;
      if (parsed.id && parsed.name === name && parsed.bib === bib) {
        return parsed.id;
      }
    } catch {
      // Regenerate below when the stored request is unreadable.
    }
  }
  const id = createUuid();
  await Preferences.set({ key: JOIN_REQUEST_KEY, value: JSON.stringify({ id, name, bib }) });
  return id;
}

async function clearJoinRequest(): Promise<void> {
  try {
    await Preferences.remove({ key: JOIN_REQUEST_KEY });
  } catch {
    // The next submission regenerates a request id when content changes.
  }
}

export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function isValidServerUrl(raw: string): boolean {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) return true;
  try {
    const parsed = new URL(normalized);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function loadServerUrl(): Promise<string> {
  return (await readPreference(SERVER_URL_KEY)) ?? '';
}

export async function saveServerUrl(raw: string): Promise<string> {
  const normalized = normalizeServerUrl(raw);
  if (normalized) {
    await Preferences.set({ key: SERVER_URL_KEY, value: normalized });
  } else {
    await Preferences.remove({ key: SERVER_URL_KEY });
  }
  apiClient.setBaseUrl(normalized || DEFAULT_BASE_URL);
  return normalized;
}

export async function applyStoredServerUrl(): Promise<string> {
  const stored = await loadServerUrl();
  if (stored) {
    apiClient.setBaseUrl(stored);
  }
  return stored;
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
    if (error.status === 410 || error.code === 'EVENT_ENDED') {
      return '赛事已结束，无法报名。';
    }
    if (error.status === 409) {
      return '无法报名。请核对参赛号，或查看本机是否已有参赛记录。';
    }
    if (error.status === 404) {
      return '赛事不存在或已被删除，请重新查询赛事码。';
    }
    if (error.status === 422) {
      return '姓名或参赛号不符合要求，请检查后重试。';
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
  initialEvent?: EventByCode | null;
  initialCode?: string;
  initialName?: string;
  initialBib?: string;
}

export default function JoinPage({
  initialSession,
  initialEvent,
  initialCode,
  initialName,
  initialBib,
}: JoinPageProps = {}) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryCode = normalizeJoinCode(searchParams.get('code') ?? '');
  const sessionLoadSkipped = initialSession !== undefined;
  const bootstrapped = useRef(false);

  const [session, setSession] = useState<PlayerSession | null>(initialSession ?? null);
  const [code, setCode] = useState(initialCode ?? '');
  const [lookup, setLookup] = useState<LookupState>(
    initialEvent ? { status: 'ready', event: initialEvent } : { status: 'idle' },
  );
  const [name, setName] = useState(initialName ?? '');
  const [bib, setBib] = useState(initialBib ?? '');
  const [nameError, setNameError] = useState('');
  const [bibError, setBibError] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanVideo, setScanVideo] = useState<HTMLVideoElement | null>(null);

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
  }, [initialEvent, lookupEvent, queryCode, sessionLoadSkipped]);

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

    const playerName = name.trim();
    const playerBib = bib.trim();
    let invalid = false;
    if (!playerName) {
      setNameError('请填写姓名。');
      invalid = true;
    }
    if (!playerBib) {
      setBibError('请填写参赛号。');
      invalid = true;
    }
    if (invalid) return;

    setJoining(true);
    setJoinError(null);
    try {
      const deviceId = await getOrCreateDeviceId();
      const joinRequestId = await getOrCreateJoinRequestId(playerName, playerBib);
      const response = await apiClient.request('post', '/api/v1/events/{id}/runs', {
        pathParams: { id: current.event_id },
        body: {
          player_name: playerName,
          bib: playerBib,
          device_id: deviceId,
          join_request_id: joinRequestId,
        },
      });
      const nextSession: PlayerSession = {
        ruleVersion: response.rule_version,
        eventId: current.event_id,
        eventName: current.name,
        playerName,
        bib: playerBib,
        runId: response.run_id,
        runToken: response.run_token,
        n: response.n,
        started: false,
        joinedAt: Date.now(),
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
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-[#F4F6EF] px-4 pb-10 pt-6 text-[#172E2A]">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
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
            <p className="text-lg font-bold leading-tight">校园定向</p>
          </div>
        </div>
        <Button
          variant="secondary"
          className="h-12 w-12 px-0"
          aria-label="打开设置"
          onClick={() => navigate(MOBILE_ROUTES.SETTINGS)}
        >
          <SettingsIcon size={22} aria-hidden="true" />
        </Button>
      </header>

      <div>
        <p className="text-sm font-semibold text-[#185B48]">选手端 · 加入比赛</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">扫码或输入赛事码</h1>
        <p className="mt-2 text-base leading-6 text-[#465F59]">
          扫码后自动查询赛事。如果二维码包含服务器地址，应用会切换到该地址。也可手动输入赛事码查询。
        </p>
      </div>

      {session ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-wide text-[#465F59]">
                本机已有参赛记录
              </p>
              <p className="mt-1 text-lg font-bold">{session.eventName}</p>
              <p className="mt-1 text-sm text-[#465F59]">
                {session.playerName || '未命名选手'} · 参赛号 {session.bib || '—'} ·{' '}
                {session.n} 个打卡点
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
          <p className="mt-3 text-xs leading-5 text-[#465F59]">
            同一赛事不能重复报名。换手机请向管理员申请取回码，在新手机的“设置”中领用。
          </p>
        </Card>
      ) : null}

      <Card className="p-4">
        <form className="grid gap-3" onSubmit={handleCodeSubmit}>
          <Field
            id="join-code"
            label="赛事码"
            value={code}
            onChange={(event) => {
              setCode(normalizeJoinCode(event.target.value));
              if (lookup.status === 'error') setLookup({ status: 'idle' });
            }}
            hint="6 位赛事码，字母与数字组合，不区分大小写。"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            maxLength={6}
            placeholder="例如 A7C3K4"
          />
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
          <p role="alert" className="mt-3 text-sm font-bold text-[#A22D25]">
            {lookup.message}
          </p>
        ) : null}
      </Card>

      {lookup.status === 'ready' ? (
        <Card className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-wide text-[#465F59]">请核对赛事信息</p>
              <h2 className="mt-1 text-xl font-bold leading-tight">{lookup.event.name}</h2>
              <p className="mt-1 text-sm text-[#465F59]">
                {lookup.event.control_count} 个打卡点
              </p>
            </div>
            {eventStatus ? <Badge tone={eventStatus.tone}>{eventStatus.text}</Badge> : null}
          </div>

          {lookup.event.status === 'PUBLISHED' ? (
            <form className="mt-4 grid gap-3" onSubmit={handleJoin}>
              <Field
                id="player-name"
                label="姓名"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameError('');
                }}
                hint="请填写与参赛名单一致的姓名。"
                error={nameError}
                autoComplete="name"
                maxLength={40}
              />
              <Field
                id="player-bib"
                label="参赛号"
                value={bib}
                onChange={(event) => {
                  setBib(event.target.value);
                  setBibError('');
                }}
                hint="同一赛事内参赛号不能重复。"
                error={bibError}
                autoComplete="off"
                maxLength={32}
              />
              <Button type="submit" className="w-full" disabled={joining}>
                {joining ? '报名中…' : '报名并进入候赛'}
              </Button>
              {joinError ? (
                <p role="alert" className="text-sm font-bold text-[#A22D25]">
                  {joinError}
                </p>
              ) : null}
            </form>
          ) : (
            <p className="mt-4 rounded-lg bg-[#FFF0CB] p-3 text-sm font-semibold text-[#744400]">
              {lookup.event.status === 'ENDED'
                ? '赛事已结束，无法报名。'
                : '赛事尚未发布，请等待管理员发布后再报名。'}
            </p>
          )}
        </Card>
      ) : null}

      <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.ADMIN_LOGIN)}>
        <KeyRound size={18} aria-hidden="true" />
        现场管理员登录
      </Button>

      <div className="flex items-start gap-2 rounded-xl border border-[#C8D3C9] bg-white p-3 text-xs leading-5 text-[#465F59]">
        <ShieldCheck size={18} className="mt-0.5 shrink-0 text-[#185B48]" aria-hidden="true" />
        <p>
          照片和定位用于判分、核对成绩和处理申诉。赛后管理员会按规定期限删除服务器上的原图和各点定位。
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
          <video
            ref={setScanVideo}
            className="aspect-[4/3] w-full rounded-lg bg-black object-cover"
            muted
            playsInline
            autoPlay
            aria-label="赛事二维码扫描取景框"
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
