import { useEffect, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Flag,
  ListOrdered,
  MapPin,
  Play,
  RotateCcw,
  Settings as SettingsIcon,
  ShieldAlert,
  Timer,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import { Button, Card, Dialog } from '../../shared/ui';
import { LobbyCompassCard } from '../compass';
import { MOBILE_ROUTES } from '../paths';
import { EXIT_LOCAL_CLEANUP_ERROR_MESSAGE, getRaceStore } from '../race';
import {
  clearActiveRunCredentials,
  loadActiveAthleteSession,
  type AthleteSession,
} from '../session/athleteSession';
import { ExitRunDialog } from './ExitRunDialog';
import { returnToMemberHub } from './exitFlow';
import { loadPlayerSession, savePlayerSession, type PlayerSession } from './JoinPage';
import { useExitFlow } from './useExitFlow';

/**
 * 起表仅通过 M3-2/M3-3 注入的 startRun 入口执行。未注入时保持 fail-closed：
 * 不生成任何本地时钟快照，也不直接调用 /runs/{id}/start，避免与原生
 * SystemClock.elapsedRealtime()/bootId 不一致，导致停表回执 409 与防 DNF 风险。
 */

function describeStartError(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.status === 410 || error.code === 'EVENT_ENDED') {
      return '赛事已结束，无法开始比赛。仍可在结果页查看本机已有成绩。';
    }
    if (error.status === 401 || error.status === 403) {
      return '参赛凭证已失效。请联系现场管理员，换机后需在“设置”中领用取回码。';
    }
    if (error.status === 404) {
      return '未找到本机参赛记录，请返回加入页重新报名。';
    }
    if (error.status === 409) {
      return '起表记录不一致。请点“核对起表状态”，仍无法继续时请联系现场管理员。';
    }
    return '起表失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

export interface LobbyPageProps {
  initialSession?: PlayerSession | null;
  startRun?: (session: PlayerSession) => Promise<void>;
  onStarted?: (session: PlayerSession) => void;
}

export default function LobbyPage({
  initialSession,
  startRun,
  onStarted,
}: LobbyPageProps = {}) {
  const navigate = useNavigate();
  const [session, setSession] = useState<PlayerSession | null>(initialSession ?? null);
  const [startOpen, setStartOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [eventEnded, setEventEnded] = useState(false);
  const [memberSession, setMemberSession] = useState<AthleteSession | null>(null);
  const [returningHome, setReturningHome] = useState(false);
  const [returnHomeError, setReturnHomeError] = useState<string | null>(null);
  const exitFlow = useExitFlow({ session, scene: 'lobby' });

  useEffect(() => {
    let cancelled = false;
    void loadActiveAthleteSession()
      .then((stored) => {
        if (!cancelled) setMemberSession(stored);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (initialSession !== undefined) return;
    let cancelled = false;
    void loadPlayerSession().then((stored) => {
      if (!cancelled) setSession(stored);
    });
    return () => {
      cancelled = true;
    };
  }, [initialSession]);

  const isMemberRun = Boolean(memberSession || session?.entryMode === 'MEMBER');

  const clearMemberCredentialsIfAny = () => {
    const serverInstanceId = session?.serverInstanceId ?? memberSession?.serverInstanceId;
    const athleteId = session?.athleteId ?? memberSession?.athlete.id;
    if (serverInstanceId && athleteId) {
      void clearActiveRunCredentials(serverInstanceId, athleteId).catch(() => undefined);
    }
  };

  const handleReturnToMemberHub = async () => {
    if (!session) return;
    setReturningHome(true);
    setReturnHomeError(null);
    try {
      await returnToMemberHub({
        session,
        memberSession,
        handle: getRaceStore(),
        navigate: (to, options) => navigate(to, options),
      });
      setSession(null);
    } catch {
      setReturnHomeError(EXIT_LOCAL_CLEANUP_ERROR_MESSAGE);
    } finally {
      setReturningHome(false);
    }
  };

  const navigateToRace = (nextSession: PlayerSession) => {
    setSession(nextSession);
    onStarted?.(nextSession);
    setStartOpen(false);
    navigate(MOBILE_ROUTES.RACE);
  };

  const continueAfterConflict = async () => {
    if (!session) return;
    setStarting(true);
    setStartError(null);
    try {
      const result = await apiClient.request('get', '/api/v1/runs/{id}/result', {
        pathParams: { id: session.runId },
        token: session.runToken,
      });
      if (
        result.phase === 'RUNNING' ||
        result.phase === 'FINISHING' ||
        result.phase === 'SUBMITTED' ||
        result.phase === 'CLOSED'
      ) {
        const nextSession = { ...session, started: true };
        await savePlayerSession(nextSession);
        if (result.phase === 'RUNNING') {
          navigateToRace(nextSession);
        } else {
          setSession(nextSession);
          setStartOpen(false);
          navigate(MOBILE_ROUTES.RESULT);
        }
        return;
      }
      setStartError('服务器还没有起表记录。若本机已起表，请检查网络后重新核对。');
    } catch (error) {
      if (isApiClientError(error) && (error.status === 410 || error.code === 'EVENT_ENDED')) {
        setEventEnded(true);
        clearMemberCredentialsIfAny();
      }
      setStartError(describeStartError(error));
    } finally {
      setStarting(false);
    }
  };

  const handleStart = async () => {
    if (!session || !startRun) return;
    setStarting(true);
    setStartError(null);
    setConflict(false);
    try {
      await startRun(session);
      const nextSession = { ...session, started: true };
      try {
        await savePlayerSession(nextSession);
      } catch {
        setStartOpen(false);
        setStartError('本机已起表，但参赛状态未保存。请联网后点“核对起表状态”。');
        setConflict(true);
        return;
      }
      navigateToRace(nextSession);
    } catch (error) {
      setStartOpen(false);
      if (isApiClientError(error) && (error.status === 410 || error.code === 'EVENT_ENDED')) {
        setEventEnded(true);
        clearMemberCredentialsIfAny();
      }
      setStartError(describeStartError(error));
      setConflict(isApiClientError(error) && error.status === 409);
    } finally {
      setStarting(false);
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
            <p className="text-lg font-bold leading-tight text-mobile-telemetry-ink">校园定向</p>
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
        <p className="text-sm font-semibold text-mobile-primary">选手端 · 候赛</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">等候出发</h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          请核对姓名和参赛号。听到出发指令后，点“开始比赛”，确认起表后立即计时。
        </p>
      </div>

      {!session ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">本机还没有参赛记录</h2>
          <p className="mt-2 text-base leading-6 text-mobile-muted">
            请先扫描赛事二维码或输入赛事码报名。若已换机，请使用管理员签发的 6 位取回码在设置页领用。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.JOIN)}>去报名</Button>
            {memberSession ? (
              <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.HUB)}>
                返回队员主页
              </Button>
            ) : null}
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.SETTINGS)}>
              打开设置
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <section className="mobile-precheck-capsule p-4" aria-label="战前检录舱">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold tracking-[0.16em] text-mobile-telemetry-muted">
                  战前检录 · 当前赛事
                </p>
                <h2 className="mt-1 text-xl font-bold leading-tight text-mobile-telemetry-ink">
                  {session.eventName}
                </h2>
                <p className="mt-1 text-sm text-mobile-telemetry-muted">
                  {session.playerName || '未命名选手'} · 参赛号{' '}
                  <span className="font-mono text-base font-bold tabular-nums text-mobile-telemetry-ink">
                    {session.bib || '—'}
                  </span>
                </p>
              </div>
              <span
                className={`inline-flex shrink-0 items-center rounded-full border px-2.5 py-1 text-xs font-bold ${
                  session.started
                    ? 'border-mobile-telemetry-accent text-mobile-telemetry-accent'
                    : 'border-mobile-telemetry-amber text-mobile-telemetry-amber'
                }`}
              >
                {session.started ? '已起表' : '候赛中'}
              </span>
            </div>
            <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-white/10 bg-black/25 p-3 text-sm">
              <div>
                <dt className="text-mobile-telemetry-muted">打卡点</dt>
                <dd className="mt-0.5 text-lg font-bold tabular-nums text-mobile-telemetry-ink">
                  {session.n} 个
                </dd>
              </div>
              <div>
                <dt className="text-mobile-telemetry-muted">起表状态</dt>
                <dd className="mt-0.5 font-bold text-mobile-telemetry-ink">
                  {session.started ? '本机已起表' : '未起表'}
                </dd>
              </div>
            </dl>
          </section>

          <Card className="p-4">
            <h2 className="text-lg font-bold">出发前确认</h2>
            <ul className="mt-3 grid gap-3 text-base leading-6 text-mobile-muted">
              <li className="flex items-start gap-2">
                <CheckCircle2
                  size={18}
                  className="mt-0.5 shrink-0 text-mobile-primary"
                  aria-hidden="true"
                />
                <span>请允许应用使用定位和相机，并检查电量和存储空间。</span>
              </li>
              <li className="flex items-start gap-2">
                <ListOrdered
                  size={18}
                  className="mt-0.5 shrink-0 text-mobile-primary"
                  aria-hidden="true"
                />
                <span>按 1 到 {session.n} 的顺序打卡，每个点确认照片清晰后再前往下一点。</span>
              </li>
              <li className="flex items-start gap-2">
                <RotateCcw
                  size={18}
                  className="mt-0.5 shrink-0 text-mobile-primary"
                  aria-hidden="true"
                />
                <span>{session?.ruleVersion === 'RETAKE_V2' ? '比赛中可返回已拍过的点位补拍，停表后不能补拍。' : '本赛事使用旧版顺序核验规则，补拍前请检查后续点位记录。'}</span>
              </li>
              <li className="flex items-start gap-2">
                <Camera
                  size={18}
                  className="mt-0.5 shrink-0 text-mobile-primary"
                  aria-hidden="true"
                />
                <span>起表后请勿强制关闭应用。拍照中断时，返回打卡页检查待确认的照片。</span>
              </li>
            </ul>
          </Card>

          <LobbyCompassCard />

          {startError ? (
            <div
              role="alert"
              className="rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
                <p>{startError}</p>
              </div>
              {conflict ? (
                <Button
                  variant="secondary"
                  className="mt-3 w-full"
                  onClick={() => void continueAfterConflict()}
                  disabled={starting}
                >
                  核对起表状态
                </Button>
              ) : null}
            </div>
          ) : null}

          {!session.started && !startRun ? (
            <div className="rounded-lg bg-mobile-warning-surface p-3 text-base leading-6 text-mobile-warning">
              当前版本暂不能起表。请等待工作人员更新 App，或联系工作人员协助。
            </div>
          ) : null}

          <div className="grid gap-2">
            {session.started && !eventEnded ? (
              <Button className="w-full" onClick={() => navigate(MOBILE_ROUTES.RACE)}>
                <Play size={18} aria-hidden="true" />
                继续比赛
              </Button>
            ) : (
              <Button
                className="w-full"
                onClick={() => setStartOpen(true)}
                disabled={!startRun || starting || eventEnded}
              >
                <Flag size={18} aria-hidden="true" />
                {eventEnded ? '赛事已结束' : starting ? '正在起表…' : '开始比赛'}
              </Button>
            )}
            {!session.started && !startRun ? (
              <Button
                variant="secondary"
                onClick={() => void continueAfterConflict()}
                disabled={starting}
              >
                核对起表状态
              </Button>
            ) : null}
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.RESULT)}>
              <Timer size={18} aria-hidden="true" />
              查看成绩
            </Button>
          </div>

          {exitFlow.error ? (
            <div
              role="alert"
              className="mt-3 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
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

          {isMemberRun && !session.started ? (
            <div className="mt-3 grid gap-2">
              {returnHomeError ? (
                <p role="alert" className="text-sm font-bold text-mobile-danger">
                  {returnHomeError}
                </p>
              ) : null}
              <Button
                variant="secondary"
                className="w-full"
                onClick={() => void handleReturnToMemberHub()}
                disabled={returningHome || exitFlow.busy}
              >
                {returningHome ? '正在返回队员主页…' : '返回队员主页'}
              </Button>
              <p className="text-xs leading-5 text-mobile-muted">
                返回队员主页不会退赛，本机将保留本场参赛凭证，可随时返回候赛继续参赛。
              </p>
            </div>
          ) : null}

          <div className="mt-3 grid gap-2">
            <Button
              variant="secondary"
              className="w-full"
              onClick={exitFlow.openDialog}
              disabled={exitFlow.busy}
            >
              退出候赛 / 更换选手
            </Button>
          </div>

          <p className="mt-3 text-xs leading-5 text-mobile-muted">
            换机前请联系管理员。新手机领用取回码后，旧手机的参赛凭证立即失效，未上传的照片无法转移。
          </p>
        </>
      )}

      <Dialog
        open={startOpen}
        onOpenChange={setStartOpen}
        title={`确认起表 · ${session?.playerName || '未命名选手'} · 参赛号 ${session?.bib || '—'}`}
        description="确认起表后，本机立即开始计时。请在起点等候出发指令。"
        actions={
          <Button
            onClick={() => void handleStart()}
            disabled={!startRun || starting || eventEnded}
          >
            {eventEnded ? '赛事已结束' : starting ? '正在起表…' : '确认起表'}
          </Button>
        }
        cancelLabel="再等等"
      >
        <p className="text-base leading-6 text-mobile-muted">
          起表后请按顺序打卡。中途弃权会立即停表，无法继续比赛。
        </p>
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
