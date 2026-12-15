import {
  exitCurrentRun,
  getRaceStore,
  type ExitCurrentRunOptions,
  type ExitCurrentRunResult,
  type ExitIntent,
  type RaceData,
  type RaceStoreHandle,
} from '../race';
import type { PlayerSession } from './JoinPage';

export type ExitWarningLevel = 'normal' | 'strong';
export type ExitScene = 'lobby' | 'upload' | 'result' | 'settings';

/** Design §4.2 neutral copy, shared by every exit confirmation dialog. */
export const EXIT_STRONG_WARNING_TEXT =
  '本机仍有未上传的比赛记录或照片。继续退出后，本机未上传资料将被永久删除且无法找回；服务器已收到的记录将按实际状态保留。';
export const EXIT_AFTERMATH_TEXT =
  '退出后本机将无法再查看本次结果或发起新申诉；已提交的申诉与待核时仍由管理员继续处理。';
export const EXIT_PRIVACY_TEXT = '本机当前无其他选手的个人参赛记录与照片。';
export const EXIT_OFFLINE_NOTICE_TEXT = '当前无网络，退出后仅清空本机记录，不阻塞退出。';

export type ExitStateFacts = Pick<
  RaceData,
  'startSnapshot' | 'localStopped' | 'receipt' | 'upload' | 'attempts' | 'pendingCapture'
>;

export function isOnlineNow(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
    return navigator.onLine;
  }
  return true;
}

export function hasLocalPhotos(
  state: Pick<RaceData, 'attempts' | 'pendingCapture'>,
): boolean {
  return (state.attempts?.length ?? 0) > 0 || Boolean(state.pendingCapture?.photoFile);
}

/** 常规确认第 2 类：本机已停表、已收到服务端回执且上传队列已全部收齐。 */
export function isExitUploadComplete(
  state: Pick<RaceData, 'localStopped' | 'receipt' | 'upload'>,
): boolean {
  return Boolean(
    state.localStopped && state.receipt !== null && state.upload.status === 'complete',
  );
}

/**
 * Design §4.2: the only criterion for the regular confirmation is that the device
 * holds nothing unsynced. `eventEnded` never exempts the strong warning.
 */
export function isExitLocallyClean(state: ExitStateFacts): boolean {
  const waitingRoomClean = !state.startSnapshot && !hasLocalPhotos(state);
  return waitingRoomClean || isExitUploadComplete(state);
}

export function getExitWarningLevel(state: ExitStateFacts): ExitWarningLevel {
  return isExitLocallyClean(state) ? 'normal' : 'strong';
}

/**
 * Design §3.3: CANCEL_REGISTRATION only while the local run never started;
 * a started or locally stopped run uses ABANDON.
 */
export function getExitIntent(
  state: Pick<RaceData, 'startSnapshot' | 'localStopped'>,
): ExitIntent {
  return !state.startSnapshot && !state.localStopped ? 'CANCEL_REGISTRATION' : 'ABANDON';
}

/**
 * When the server already has the receipt and every photo, exiting only clears
 * the device and keeps the server result untouched. Otherwise notify best-effort.
 */
export function shouldNotifyServerForExit(
  state: Pick<RaceData, 'startSnapshot' | 'localStopped' | 'receipt' | 'upload' | 'attempts' | 'pendingCapture'>,
): boolean {
  return !isExitUploadComplete(state);
}

export interface ExitPlayerIdentity {
  playerName?: string | null;
  bib?: string | null;
}

export interface ExitConfirmCopy {
  level: ExitWarningLevel;
  title: string;
  description: string;
  warning: string | null;
  confirmLabel: string;
  openButtonLabel: string;
  offlineNotice: string | null;
  aftermath: string;
  privacy: string;
}

function identityText(identity: ExitPlayerIdentity | undefined): string {
  const name = identity?.playerName?.trim() || '当前选手';
  const bib = identity?.bib?.trim();
  return bib ? `${name}（${bib} 号）` : name;
}

export function buildExitConfirmCopy(
  state: ExitStateFacts,
  scene: ExitScene,
  options: { identity?: ExitPlayerIdentity; online?: boolean } = {},
): ExitConfirmCopy {
  const level = getExitWarningLevel(state);
  const strong = level === 'strong';
  const online = options.online ?? true;
  const who = identityText(options.identity);
  const offlineNotice = online ? null : EXIT_OFFLINE_NOTICE_TEXT;

  const openButtonLabel =
    scene === 'lobby'
      ? '退出候赛 / 更换选手'
      : scene === 'settings'
        ? strong
          ? '放弃并退出本机记录'
          : '退出本机记录'
        : strong
          ? '放弃上传并退出'
          : '重跑或退出比赛';

  if (strong) {
    const confirmLabel =
      scene === 'lobby'
        ? '放弃并退出'
        : scene === 'settings'
          ? '放弃并退出'
          : '放弃上传并退出';
    return {
      level,
      title: '警告：当前记录尚未上传完成',
      description: `继续退出将清空本机${who}的比赛记录与照片。`,
      warning: EXIT_STRONG_WARNING_TEXT,
      confirmLabel,
      openButtonLabel,
      offlineNotice,
      aftermath: EXIT_AFTERMATH_TEXT,
      privacy: EXIT_PRIVACY_TEXT,
    };
  }

  switch (scene) {
    case 'lobby':
      return {
        level,
        title: '确认退出候赛？',
        description: `退出后将清空本机${who}的候赛记录并回到空白报名页。有网络时将尽力通知服务器取消该候赛记录，不阻塞本机退出。`,
        warning: null,
        confirmLabel: '确认退出候赛',
        openButtonLabel,
        offlineNotice,
        aftermath: EXIT_AFTERMATH_TEXT,
        privacy: EXIT_PRIVACY_TEXT,
      };
    case 'settings':
      return {
        level,
        title: '确认退出本机参赛记录？',
        description: `退出后将清空本机${who}的参赛记录与照片，回到空白报名页。`,
        warning: null,
        confirmLabel: '确认退出',
        openButtonLabel,
        offlineNotice,
        aftermath: EXIT_AFTERMATH_TEXT,
        privacy: EXIT_PRIVACY_TEXT,
      };
    case 'upload':
    case 'result':
    default:
      return {
        level,
        title: '确认重跑或退出比赛？',
        description: `退出后将清空本机${who}的记录与照片缓存，回到空白报名页。已提交的成绩与服务器已收到的记录不受影响；如需申诉请先在结果页操作。`,
        warning: null,
        confirmLabel: '确认退出',
        openButtonLabel,
        offlineNotice,
        aftermath: EXIT_AFTERMATH_TEXT,
        privacy: EXIT_PRIVACY_TEXT,
      };
  }
}

/**
 * Pages may know the current PlayerSession before the runtime has written it to
 * raceStore (e.g. waiting room before starting). Mirror it into the store so
 * `exitCurrentRun` can still notify the server with the session's run token.
 */
export function ensureSessionRunInStore(
  handle: RaceStoreHandle,
  session: PlayerSession | null | undefined,
): void {
  if (!session) {
    return;
  }
  const state = handle.store.getState();
  const current = state.run;
  const same =
    current?.runId === session.runId &&
    current?.runToken === session.runToken &&
    current?.playerName === session.playerName &&
    current?.bib === session.bib &&
    current?.n === session.n &&
    state.event?.eventId === session.eventId &&
    state.event?.name === session.eventName &&
    state.event?.controlCount === session.n;
  if (same) {
    return;
  }
  state.applyJoinResult({
    event: {
      ruleVersion: session.ruleVersion,
      eventId: session.eventId,
      name: session.eventName,
      controlCount: session.n,
    },
    run: {
      runId: session.runId,
      runToken: session.runToken,
      playerName: session.playerName,
      bib: session.bib,
      n: session.n,
    },
    joinRequestId: `session-${session.runId}`,
  });
}

export interface PageExitOptions extends Omit<ExitCurrentRunOptions, 'intent' | 'notifyServer'> {
  session?: PlayerSession | null;
  notifyServer?: boolean;
}

/**
 * Single entry for every page exit: syncs the session into raceStore if needed,
 * derives intent/warning from local state and delegates the strict cleanup order
 * to task 2's `exitCurrentRun`.
 */
export async function exitCurrentRunFromPage(
  options: PageExitOptions,
): Promise<ExitCurrentRunResult> {
  const handle = options.handle ?? getRaceStore();
  ensureSessionRunInStore(handle, options.session);
  const state = handle.store.getState();
  const { session: _session, notifyServer, ...rest } = options;
  return exitCurrentRun({
    ...rest,
    handle,
    intent: getExitIntent(state),
    notifyServer: notifyServer ?? shouldNotifyServerForExit(state),
  });
}
