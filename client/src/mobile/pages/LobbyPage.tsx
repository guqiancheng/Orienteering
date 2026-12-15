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
import { Badge, Button, Card, Dialog } from '../../shared/ui';
import { LobbyCompassCard } from '../compass';
import { MOBILE_ROUTES } from '../routes';
import { ExitRunDialog } from './ExitRunDialog';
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
  const exitFlow = useExitFlow({ session, scene: 'lobby' });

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
      }
      setStartError(describeStartError(error));
      setConflict(isApiClientError(error) && error.status === 409);
    } finally {
      setStarting(false);
    }
  };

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
        <p className="text-sm font-semibold text-[#185B48]">选手端 · 候赛</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">等候出发</h1>
        <p className="mt-2 text-base leading-6 text-[#465F59]">
          请核对姓名和参赛号。听到出发指令后，点“开始比赛”，确认起表后立即计时。
        </p>
      </div>

      {!session ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">本机还没有参赛记录</h2>
          <p className="mt-2 text-base leading-6 text-[#465F59]">
            请先扫描赛事二维码或输入赛事码报名。若已换机，请使用管理员签发的 6 位取回码在设置页领用。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.JOIN)}>去报名</Button>
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.SETTINGS)}>
              打开设置
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <Card className="p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold tracking-wide text-[#465F59]">当前赛事</p>
                <h2 className="mt-1 text-xl font-bold leading-tight">{session.eventName}</h2>
                <p className="mt-1 text-sm text-[#465F59]">
                  {session.playerName || '未命名选手'} · 参赛号 {session.bib || '—'}
                </p>
              </div>
              <Badge tone={session.started ? 'success' : 'neutral'}>
                {session.started ? '已起表' : '候赛中'}
              </Badge>
            </div>
            <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-[#F4F6EF] p-3 text-sm">
              <div>
                <dt className="text-[#465F59]">打卡点</dt>
                <dd className="mt-0.5 text-lg font-bold">{session.n} 个</dd>
              </div>
              <div>
                <dt className="text-[#465F59]">起表状态</dt>
                <dd className="mt-0.5 font-bold">{session.started ? '本机已起表' : '未起表'}</dd>
              </div>
            </dl>
          </Card>

          <Card className="p-4">
            <h2 className="text-lg font-bold">出发前确认</h2>
            <ul className="mt-3 grid gap-3 text-base leading-6 text-[#465F59]">
              <li className="flex items-start gap-2">
                <CheckCircle2
                  size={18}
                  className="mt-0.5 shrink-0 text-[#185B48]"
                  aria-hidden="true"
                />
                <span>请允许应用使用定位和相机，并检查电量和存储空间。</span>
              </li>
              <li className="flex items-start gap-2">
                <ListOrdered
                  size={18}
                  className="mt-0.5 shrink-0 text-[#185B48]"
                  aria-hidden="true"
                />
                <span>按 1 到 {session.n} 的顺序打卡，每个点确认照片清晰后再前往下一点。</span>
              </li>
              <li className="flex items-start gap-2">
                <RotateCcw
                  size={18}
                  className="mt-0.5 shrink-0 text-[#185B48]"
                  aria-hidden="true"
                />
                <span>{session?.ruleVersion === 'RETAKE_V2' ? '比赛中可返回已拍过的点位补拍，停表后不能补拍。' : '本赛事使用旧版顺序核验规则，补拍前请检查后续点位记录。'}</span>
              </li>
              <li className="flex items-start gap-2">
                <Camera
                  size={18}
                  className="mt-0.5 shrink-0 text-[#185B48]"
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
              className="rounded-xl border border-[#E3B4AC] bg-[#FBE5E0] p-3 text-base leading-6 text-[#8B251E]"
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
            <div className="rounded-lg bg-[#FFF0CB] p-3 text-base leading-6 text-[#744400]">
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
              className="mt-3 rounded-xl border border-[#E3B4AC] bg-[#FBE5E0] p-3 text-base leading-6 text-[#8B251E]"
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

          <p className="mt-3 text-xs leading-5 text-[#465F59]">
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
        <p className="text-base leading-6 text-[#465F59]">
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
