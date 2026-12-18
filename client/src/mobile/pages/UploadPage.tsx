import { useEffect, useMemo, useState } from 'react';
import { useStore } from 'zustand';
import {
  CheckCircle2,
  CloudUpload,
  Flag,
  MapPin,
  RefreshCw,
  ShieldAlert,
  Timer,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { apiClient, isApiClientError } from '../../shared/api';
import type { components } from '../../shared/api/schema';
import { Badge, Button, Card } from '../../shared/ui';
import {
  conflictingUploadAttempts,
  createRaceApi,
  createTrackUploadQueue,
  createUploadQueue,
  detectTrackSegmentGaps,
  getRaceStore,
  type RaceApi,
  type RaceStoreHandle,
  type TrackUploadApi,
  type TrackUploadQueue,
  type UploadQueue,
  type UploadStatus,
} from '../race';
import { MOBILE_ROUTES } from '../paths';
import { ExitRunDialog } from './ExitRunDialog';
import { useExitFlow } from './useExitFlow';

type UploadState = components['schemas']['UploadState'];

export interface UploadPageProps {
  store?: RaceStoreHandle;
  /** Shared queue from the app wiring; a page-local queue is created when omitted. */
  queue?: UploadQueue;
  /** Shared member track segment queue from the app wiring. */
  trackQueue?: TrackUploadQueue;
  api?: RaceApi;
}

function formatTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

/**
 * 统一走 ErrorResponse 的 code / message 通用分支；409 / 503 只保留通用提示，
 * 不为任何单一状态码写专用分支。
 */
function describeFailure(error: unknown): string {
  if (isApiClientError(error)) {
    if (error.status === 409) {
      return `上传记录不一致，请联系现场管理员核对。详情：${error.message || '请停止重试并联系工作人员核对'}。`;
    }
    if (error.status === 503) {
      return `服务器暂时不可用，请稍后重试。详情：${error.message || '稍后自动重试'}。`;
    }
    return error.message ? `上传失败，请联系现场管理员。详情：${error.message}` : `上传失败，请联系现场管理员核对参赛记录。`;
  }
  if (error instanceof Error && error.message) {
    return `上传失败，请检查网络后重试。详情：${error.message}`;
  }
  return '网络异常，请检查连接后重试。';
}

function uploadStateText(state: UploadState): string {
  if (state === 'NONE') return '未收到停表回执';
  if (state === 'FINISHING') return '已收到停表回执';
  if (state === 'UPLOADING') return '照片上传中';
  if (state === 'VERIFYING') return '核验中';
  return '已出分';
}

function queueStatusText(status: UploadStatus): {
  text: string;
  tone: 'neutral' | 'success' | 'warning' | 'danger';
  badge: string;
} {
  switch (status) {
    case 'running':
      return { text: '正在上传照片…', tone: 'neutral', badge: '上传中' };
    case 'waiting':
      return {
        text: '网络或服务器暂不可用，稍后自动重试（最长间隔 30 秒）。',
        tone: 'warning',
        badge: '待重试',
      };
    case 'complete':
      return { text: '上传完成。点“查看成绩”可查看核验进度或成绩。', tone: 'success', badge: '已收齐' };
    case 'event_ended':
      return {
        text: '赛事已结束，已停止上传。本机照片与参赛凭证已保留。',
        tone: 'warning',
        badge: '已停止',
      };
    case 'conflict':
      return {
        text: '上传记录不一致，已停止自动重试。本机照片已保留，请联系工作人员核对。',
        tone: 'danger',
        badge: '已停止',
      };
    case 'auth_failed':
      return {
        text: '参赛凭证已失效。请在设置页用管理员签发的取回码领用，或联系工作人员。',
        tone: 'danger',
        badge: '已停止',
      };
    case 'rejected':
      return { text: '上传未成功，已停止自动重试。请联系现场管理员核对。', tone: 'danger', badge: '已停止' };
    default:
      return { text: '上传尚未完成，请联网后点“重试上传”。', tone: 'neutral', badge: '待上传' };
  }
}

const TERMINAL_UPLOAD_STATUSES: ReadonlySet<UploadStatus> = new Set([
  'complete',
  'event_ended',
  'conflict',
  'auth_failed',
  'rejected',
]);

function trackSealPendingCopy(trackSealError: string | null | undefined): {
  text: string;
  tone: 'warning';
  badge: string;
} {
  if (trackSealError?.includes('TRACK_UNPUBLISHED_PENDING')) {
    return {
      text: '检测到未发布的本机轨迹残留，已保留且不会在退出时删除；成绩停表与照片上传不受影响。',
      tone: 'warning',
      badge: '残留待处理',
    };
  }
  if (trackSealError?.includes('TRACK_UNPUBLISHED_ENUM_FAILED')) {
    return {
      text: '无法可靠检查本机未发布轨迹残留，暂不标记轨迹完成；成绩停表与照片上传不受影响。',
      tone: 'warning',
      badge: '待检查',
    };
  }
  return {
    text: '轨迹封存尚未完成，稍后会自动重试；成绩停表与照片上传不受影响。',
    tone: 'warning',
    badge: '封存待重试',
  };
}

function trackUploadStatusText(race: {
  trackUploadStatus: string;
  pendingTrackFiles: string[];
  pendingTrackCleanupFiles: string[];
  trackSealPending: boolean;
  trackSealError?: string | null;
  trackUploadComplete: boolean;
}): { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger'; badge: string } {
  switch (race.trackUploadStatus) {
    case 'complete':
      return { text: '轨迹已上传完成。', tone: 'success', badge: '已收齐' };
    case 'running':
      return { text: '正在上传轨迹分段…', tone: 'neutral', badge: '上传中' };
    case 'waiting':
      if (race.trackSealPending) {
        return trackSealPendingCopy(race.trackSealError);
      }
      return {
        text: '轨迹上传暂不可用，稍后自动重试（关赛后 72 小时内均可补传）。',
        tone: 'warning',
        badge: '待重试',
      };
    case 'window_closed':
      return {
        text: '已超过关赛 72 小时补传窗口，不再上传轨迹；已上传的照片与成绩不受影响。',
        tone: 'warning',
        badge: '已关闭',
      };
    case 'auth_failed':
      return {
        text: '参赛凭证已失效，已停止补传并清理本机未传轨迹；可联系工作人员核验。',
        tone: 'danger',
        badge: '已停止',
      };
    case 'conflict':
      return {
        text: '轨迹与服务器记录不一致，已停止自动重试，请联系工作人员核对。',
        tone: 'danger',
        badge: '已停止',
      };
    default:
      if (race.trackSealPending) {
        return trackSealPendingCopy(race.trackSealError);
      }
      if (race.pendingTrackCleanupFiles.length > 0) {
        return {
          text: '轨迹已上传，正在清理本机临时分段文件，稍后自动重试。',
          tone: 'warning',
          badge: '清理中',
        };
      }
      if (race.trackUploadComplete && race.pendingTrackFiles.length === 0) {
        return { text: '本次没有需要上传的轨迹。', tone: 'neutral', badge: '无轨迹' };
      }
      return {
        text: `待上传 ${race.pendingTrackFiles.length} 段轨迹，联网后自动上传。`,
        tone: 'warning',
        badge: '待上传',
      };
  }
}

/**
 * 停表回执与集中上传页（docs/PRD.md §3、docs/TECH_PLAN.md §4.5）。
 * 上传顺序、幂等重试、退避与终态判定全部由 M3-2 队列负责，本页只展示双态与进度。
 */
export default function UploadPage({
  store = getRaceStore(),
  queue,
  trackQueue,
  api,
}: UploadPageProps = {}) {
  const navigate = useNavigate();
  const race = useStore(store.store);
  const [failure, setFailure] = useState<string | null>(null);
  const exitFlow = useExitFlow({ handle: store, scene: 'upload' });

  const uploadQueue = useMemo(
    () =>
      queue ??
      createUploadQueue({
        store: store.store,
        api: api ?? createRaceApi(apiClient),
        ready: store.ready,
      }),
    [api, queue, store],
  );

  const memberTrackQueue = useMemo(
    () =>
      trackQueue ??
      createTrackUploadQueue({
        store: store.store,
        api: (api ?? createRaceApi(apiClient)) as RaceApi & TrackUploadApi,
        ready: store.ready,
        flush: store.flush,
      }),
    [api, store, trackQueue],
  );

  const terminalStatus = TERMINAL_UPLOAD_STATUSES.has(race.upload.status);

  useEffect(() => {
    if (!race.localStopped || terminalStatus) {
      return;
    }
    let cancelled = false;
    void uploadQueue.start().catch((error: unknown) => {
      if (!cancelled) {
        setFailure(describeFailure(error));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [race.localStopped, terminalStatus, uploadQueue]);

  const trackTerminal =
    race.trackUploadComplete ||
    race.trackUploadStatus === 'conflict' ||
    race.trackUploadStatus === 'window_closed' ||
    race.trackUploadStatus === 'auth_failed';

  const trackHasPendingWork =
    race.pendingTrackFiles.length > 0 ||
    race.pendingTrackCleanupFiles.length > 0 ||
    race.trackSealPending;

  useEffect(() => {
    if (
      !race.localStopped ||
      race.entryMode !== 'MEMBER' ||
      !race.receipt ||
      trackTerminal ||
      !trackHasPendingWork
    ) {
      return;
    }
    void memberTrackQueue.start().catch(() => undefined);
  }, [
    race.localStopped,
    race.entryMode,
    race.receipt,
    trackTerminal,
    trackHasPendingWork,
    memberTrackQueue,
  ]);

  const run = race.run;
  const receipt = race.receipt;
  const expected = race.expectedAttemptIds ?? [];
  const expectedIds = new Set(expected);
  const expectedAttempts = race.attempts.filter((attempt) => expectedIds.has(attempt.id));
  const uploadedCount = expectedAttempts.filter(
    (attempt) => attempt.uploadState === 'uploaded',
  ).length;
  const conflicts = conflictingUploadAttempts(race);
  const missing = receipt?.missing ?? [];
  const status = queueStatusText(race.upload.status);
  const trackStatus = trackUploadStatusText(race);
  const trackGaps = detectTrackSegmentGaps(race.expectedSegmentKeys ?? []);

  const handleRetry = () => {
    setFailure(null);
    void uploadQueue.start().catch((error: unknown) => setFailure(describeFailure(error)));
    uploadQueue.nudge();
    if (
      race.entryMode === 'MEMBER' &&
      race.localStopped &&
      race.receipt &&
      !trackTerminal &&
      trackHasPendingWork
    ) {
      void memberTrackQueue.start().catch(() => undefined);
      memberTrackQueue.nudge();
    }
  };

  if (!run) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <div>
          <p className="text-sm font-semibold text-mobile-primary">选手端 · 上传</p>
          <h1 className="mt-1 text-2xl font-bold leading-tight">本机还没有参赛记录</h1>
        </div>
        <Card className="p-4">
          <p className="text-base leading-6 text-mobile-muted">
            请先扫描赛事二维码或输入赛事码报名，再开始比赛。
          </p>
          <Button className="mt-4 w-full" onClick={() => navigate(MOBILE_ROUTES.JOIN)}>
            去报名
          </Button>
        </Card>
      </main>
    );
  }

  if (!race.localStopped) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col gap-4 bg-mobile-bg px-4 pb-10 pt-6 text-mobile-ink">
        <div>
          <p className="text-sm font-semibold text-mobile-primary">选手端 · 上传</p>
          <h1 className="mt-1 text-2xl font-bold leading-tight">本机尚未停表</h1>
        </div>
        <Card className="p-4">
          <p className="text-base leading-6 text-mobile-muted">
            请返回打卡页停表。停表或弃权后，本机会记录停表时间并开始上传。
          </p>
          <Button className="mt-4 w-full" onClick={() => navigate(MOBILE_ROUTES.RACE)}>
            返回打卡页
          </Button>
        </Card>
      </main>
    );
  }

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
        <Badge tone={receipt ? 'success' : 'warning'} className="shrink-0 whitespace-nowrap">
          {receipt ? '已收到停表回执' : '本机已停表'}
        </Badge>
      </header>

      <div>
        <p className="text-sm font-semibold text-mobile-primary">选手端 · 停表与上传</p>
        <h1 className="mt-1 text-2xl font-bold leading-tight">
          {race.finishType === 'ABANDONED' ? '已弃权' : '已停表'}
        </h1>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          上传耗时不计入比赛用时。请尽快联网，确保关赛前上传完成。
        </p>
      </div>

      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold tracking-wide text-mobile-muted">停表状态</p>
            <h2 className="mt-1 text-xl font-bold leading-tight">
              {receipt ? '已收到停表回执' : '本机已停表'}
            </h2>
          </div>
          <Badge tone={receipt ? 'success' : 'warning'}>
            {race.finishType === 'ABANDONED' ? '弃权' : '正常停表'}
          </Badge>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg bg-mobile-surface-2 p-3 text-sm">
          <div>
            <dt className="text-mobile-muted">本机停表时间</dt>
            <dd className="mt-0.5 text-lg font-bold">{formatTime(race.finishSnapshot?.wallClockMs)}</dd>
          </div>
          <div>
            <dt className="text-mobile-muted">回执接收时间</dt>
            <dd className="mt-0.5 text-lg font-bold">
              {receipt ? formatTime(receipt.finishReceivedAt) : '—'}
            </dd>
          </div>
          <div>
            <dt className="text-mobile-muted">服务器记录</dt>
            <dd className="mt-0.5 font-bold">{receipt ? uploadStateText(receipt.uploadState) : '待确认'}</dd>
          </div>
          <div>
            <dt className="text-mobile-muted">待补传照片</dt>
            <dd className="mt-0.5 font-bold">{receipt ? `${missing.length} 张` : '—'}</dd>
          </div>
        </dl>
        {!receipt ? (
          <p className="mt-3 text-sm leading-6 text-mobile-muted">
            尚未收到服务器停表回执。请检查网络和下方上传状态。重试不会改变本机停表时间。
          </p>
        ) : null}
      </Card>

      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold tracking-wide text-mobile-muted">照片上传</p>
            <h2 className="mt-1 text-xl font-bold leading-tight">
              {uploadedCount} / {expected.length}
            </h2>
          </div>
          <Badge tone={status.tone}>{status.badge}</Badge>
        </div>

        <p className="mt-3 text-base leading-6 text-mobile-muted">{status.text}</p>

        {race.upload.lastError ? (
          <p className="mt-2 text-sm leading-6 text-mobile-muted">
            上次失败详情（供管理员核对）：{race.upload.lastError}
          </p>
        ) : null}
        {conflicts.length > 0 ? (
          <p className="mt-2 text-sm leading-6 text-mobile-danger-ink">
            有 {conflicts.length} 张照片与服务器记录冲突，已停止自动重试，请联系工作人员核对。
          </p>
        ) : null}
        {race.upload.nextRetryAt ? (
          <p className="mt-2 text-sm leading-6 text-mobile-muted">
            预计 {formatTime(race.upload.nextRetryAt)} 自动重试。
          </p>
        ) : null}

        {failure ? (
          <div
            role="alert"
            className="mt-3 rounded-xl border border-mobile-danger-border bg-mobile-danger-surface p-3 text-base leading-6 text-mobile-danger-ink"
          >
            <div className="flex items-start gap-2">
              <ShieldAlert size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              <p>{failure}</p>
            </div>
          </div>
        ) : null}

        <div className="mt-4 grid gap-2">
          {race.upload.status === 'idle' || race.upload.status === 'waiting' ? (
            <Button className="w-full" onClick={handleRetry}>
              <RefreshCw size={18} aria-hidden="true" />
              重试上传
            </Button>
          ) : null}
          <Button variant="secondary" className="w-full" onClick={() => navigate(MOBILE_ROUTES.RESULT)}>
            <Timer size={18} aria-hidden="true" />
            查看成绩
          </Button>
        </div>
      </Card>

      {race.entryMode === 'MEMBER' ? (
        <Card className="p-4" data-track-upload-status={race.trackUploadStatus}>
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold tracking-wide text-mobile-muted">轨迹上传</p>
              <h2 className="mt-1 text-xl font-bold leading-tight">
                {race.pendingTrackFiles.length > 0
                  ? `待补传 ${race.pendingTrackFiles.length} 段`
                  : race.trackUploadComplete
                    ? '无待补传分段'
                    : '轨迹处理中'}
              </h2>
            </div>
            <Badge tone={trackStatus.tone}>{trackStatus.badge}</Badge>
          </div>
          <p className="mt-3 text-base leading-6 text-mobile-muted">{trackStatus.text}</p>
          {trackGaps.hasGap ? (
            <p
              className="mt-2 text-sm leading-6 text-mobile-muted"
              data-track-gap={trackGaps.reasons.join(',')}
            >
              {trackGaps.reasons.includes('DEVICE_CHANGE')
                ? '检测到换机断档：轨迹由不同设备的多个分段组成，换机前已上传的分段会保留并标注断档。'
                : '检测到重启断档：轨迹跨越多个启动周期，已按断档标记保存。'}
            </p>
          ) : null}
          {race.trackSealPending && race.trackSealError ? (
            <p className="mt-2 text-sm leading-6 text-mobile-muted">
              封存待处理详情（供管理员核对）：{race.trackSealError}
            </p>
          ) : race.trackUploadError ? (
            <p className="mt-2 text-sm leading-6 text-mobile-muted">
              轨迹状态详情（供管理员核对）：{race.trackUploadError}
            </p>
          ) : null}
          {race.trackNextRetryAt ? (
            <p className="mt-2 text-sm leading-6 text-mobile-muted">
              预计 {formatTime(race.trackNextRetryAt)} 自动重试轨迹上传。
            </p>
          ) : null}
        </Card>
      ) : null}

      <div className="flex items-start gap-2 rounded-xl border border-mobile-divider bg-mobile-surface p-3 text-xs leading-5 text-mobile-muted">
        {race.upload.status === 'complete' ? (
          <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        ) : (
          <CloudUpload size={18} className="mt-0.5 shrink-0 text-mobile-primary" aria-hidden="true" />
        )}
        <p>
          停表后本机保留全部照片与参赛凭证。请勿清除应用数据或卸载 App，直到成绩核对完成。
        </p>
      </div>

      <Card className="p-4">
        <h2 className="text-lg font-bold">退出比赛</h2>
        <p className="mt-2 text-base leading-6 text-mobile-muted">
          {exitFlow.copy.level === 'strong'
            ? (exitFlow.copy.warning ??
              '本机仍有未上传完成的比赛记录或照片。继续退出会永久删除本机未上传资料；服务器已收到的记录将按实际状态保留。')
            : '本机记录已同步至服务器。可以退出或重跑，退出后会清空本机当前记录与照片缓存，回到空白报名页。'}
        </p>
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
        <Button
          variant={exitFlow.copy.level === 'strong' ? 'danger' : 'secondary'}
          className="mt-3 w-full"
          onClick={exitFlow.openDialog}
          disabled={exitFlow.busy}
        >
          {exitFlow.copy.openButtonLabel}
        </Button>
        <p className="mt-3 text-xs leading-5 text-mobile-muted">{exitFlow.copy.privacy}</p>
      </Card>

      <p className="flex items-center gap-2 text-xs leading-5 text-mobile-muted">
        <Flag size={14} aria-hidden="true" />
        <span>
          {run.playerName || '未命名选手'} · 参赛号 {run.bib || '—'} · 共 {run.n} 个打卡点
        </span>
      </p>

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
