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
import { MOBILE_ROUTES } from '../routes';
import { loadPlayerSession, savePlayerSession, type PlayerSession } from './JoinPage';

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
      return '参赛凭证无效或已失效。请重新报名，或在设置页使用管理员签发的取回码。';
    }
    if (error.status === 404) {
      return '未找到本机参赛记录，请返回加入页重新报名。';
    }
    if (error.status === 409) {
      return '起表状态冲突。若已起表，可进入比赛页继续；否则请稍后重试或联系工作人员。';
    }
    return error.message || '起表失败，请稍后重试。';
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
      setStartError('服务器尚未记录本机起表，请重试“开始比赛”。');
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
        setStartError('起表成功，但本机保存参赛状态失败。请点击“我已在服务器起表，继续”。');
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
          确认参赛信息后，听从工作人员指引点击“开始比赛”起表。
        </p>
      </div>

      {!session ? (
        <Card className="p-4">
          <h2 className="text-lg font-bold">本机还没有参赛记录</h2>
          <p className="mt-2 text-base leading-6 text-[#465F59]">
            请先扫描赛事二维码或输入赛事码报名。若已换机，请使用管理员签发的 6 位取回码在设置页领用。
          </p>
          <div className="mt-4 grid gap-2">
            <Button onClick={() => navigate(MOBILE_ROUTES.JOIN)}>前往加入比赛</Button>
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
                {session.started ? '比赛进行中' : '候赛中'}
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
                <span>手机定位与相机权限已允许，电量与存储空间充足。</span>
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
                <span>回头补拍较早的点位后，后续点可能需要依次重拍。</span>
              </li>
              <li className="flex items-start gap-2">
                <Camera
                  size={18}
                  className="mt-0.5 shrink-0 text-[#185B48]"
                  aria-hidden="true"
                />
                <span>开始后请勿强制关闭 App；相机被系统回收时可返回待确认页继续。</span>
              </li>
            </ul>
          </Card>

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
                  我已在服务器起表，继续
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
                我已起表，继续比赛
              </Button>
            ) : null}
            <Button variant="secondary" onClick={() => navigate(MOBILE_ROUTES.RESULT)}>
              <Timer size={18} aria-hidden="true" />
              查看成绩
            </Button>
          </div>

          <p className="text-xs leading-5 text-[#465F59]">
            本机参赛凭证仅保存在此设备。换机请联系管理员签发取回码；旧手机未上传的照片无法随令牌取回。
          </p>
        </>
      )}

      <Dialog
        open={startOpen}
        onOpenChange={setStartOpen}
        title="确认开始比赛？"
        description="点击确认后立即起表并开始计时。请确认已就位，并听从工作人员指引出发。"
        actions={
          <Button
            onClick={() => void handleStart()}
            disabled={!startRun || starting || eventEnded}
          >
            {eventEnded ? '赛事已结束' : starting ? '正在起表…' : '确认开始'}
          </Button>
        }
        cancelLabel="再等等"
      >
        <p className="text-base leading-6 text-[#465F59]">
          起表后请按顺序前往各打卡点；中途放弃需在打卡页长按确认弃权。
        </p>
      </Dialog>
    </main>
  );
}
