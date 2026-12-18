import { MOBILE_ROUTES } from '../paths';
import {
  exitCurrentRun,
  getRaceStore,
  type ExitCurrentRunOptions,
  type ExitCurrentRunResult,
  type ExitIntent,
  type RaceData,
  type RaceStoreHandle,
} from '../race';
import type { AthleteSession } from '../session/athleteSession';
import type { PlayerSession } from './JoinPage';

export type ExitWarningLevel = 'normal' | 'strong';
export type ExitScene = 'lobby' | 'upload' | 'result' | 'settings';

/** Design §4.2 neutral copy, shared by every exit confirmation dialog. */
const EXIT_STRONG_WARNING_TEXT =
  '本机仍有未上传的比赛记录或照片。继续退出后，本机未上传资料将被永久删除且无法找回；服务器已收到的记录将按实际状态保留。';
const EXIT_TRACKS_PENDING_WARNING_TEXT =
  '轨迹尚未传完，继续离开将丢弃未传轨迹但不影响已上传成绩。';
const EXIT_TRACKS_RESIDUE_WARNING_TEXT =
  '检测到异常未发布轨迹残留或目录检查失败，无法安全自动删除。继续离开将把该残留隔离保留在本机，不用于新赛事；已上传成绩与照片不受影响。';
const EXIT_STRONG_RESIDUE_WARNING_TEXT =
  '本机仍有未上传的比赛记录或照片，继续退出后将永久删除；异常未发布轨迹残留无法安全自动删除，将隔离保留在本机且不用于新赛事。';
const EXIT_AFTERMATH_TEXT =
  '退出后本机将无法再查看本次结果或发起新申诉；已提交的申诉与待核时仍由管理员继续处理。';
const EXIT_PRIVACY_TEXT = '本机当前无其他选手的个人参赛记录与照片。';
const EXIT_OFFLINE_NOTICE_TEXT = '当前无网络，退出后仅清空本机记录，不阻塞退出。';

/** Optional V2 P4 track facts keep P3 compile-compatible before tracks land. */
export type ExitTrackFacts = {
  pendingTrackFiles?: string[] | null;
  trackSealPending?: boolean;
  trackSealError?: string | null;
  trackUploadComplete?: boolean;
};

function hasUnverifiedTrackResidue(state: ExitTrackFacts): boolean {
  const err = state.trackSealError ?? '';
  return (
    state.trackSealPending === true &&
    (err.includes('TRACK_UNPUBLISHED_PENDING') || err.includes('TRACK_UNPUBLISHED_ENUM_FAILED'))
  );
}

export type ExitStateFacts = Pick<
  RaceData,
  'startSnapshot' | 'localStopped' | 'receipt' | 'upload' | 'attempts' | 'pendingCapture'
> &
  ExitTrackFacts;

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
 * G07: independent payload-complete predicate — local clock stopped, finish-intent
 * receipt received and every expected photo uploaded. When true, leaving must
 * NEVER call `/exit` (the server keeps the VERIFYING record untouched).
 */
export function isRacePayloadComplete(
  state: Pick<RaceData, 'localStopped' | 'receipt' | 'upload'>,
): boolean {
  return isExitUploadComplete(state);
}

export function hasPendingTracks(state: ExitTrackFacts): boolean {
  return (
    (Array.isArray(state.pendingTrackFiles) && state.pendingTrackFiles.length > 0) ||
    state.trackSealPending === true ||
    state.trackUploadComplete === false
  );
}

/**
 * Design §4.2 + G07: the only criterion for the regular confirmation is that the
 * device holds nothing unsynced. `eventEnded` never exempts the strong warning;
 * payload-complete runs with pending tracks still get a strong track-only warning.
 */
function isExitLocallyClean(state: ExitStateFacts): boolean {
  const waitingRoomClean = !state.startSnapshot && !hasLocalPhotos(state);
  return waitingRoomClean || (isRacePayloadComplete(state) && !hasPendingTracks(state));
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
 * Pending tracks never trigger `/exit` once the race payload is complete.
 */
export function shouldNotifyServerForExit(
  state: Pick<RaceData, 'startSnapshot' | 'localStopped' | 'receipt' | 'upload' | 'attempts' | 'pendingCapture'> &
    ExitTrackFacts,
): boolean {
  return !isRacePayloadComplete(state);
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
  const payloadComplete = isRacePayloadComplete(state);
  const tracksPending = hasPendingTracks(state);

  if (strong && payloadComplete && tracksPending) {
    const residue = hasUnverifiedTrackResidue(state);
    return {
      level,
      title: residue ? '警告：检测到未发布轨迹残留' : '警告：轨迹尚未传完',
      description: residue
        ? `继续离开将清空本机${who}的已确认未上传轨迹，并将异常未发布残留隔离保留在本机（不用于新赛事）；已上传的照片与成绩不受影响。`
        : `继续离开将清空本机${who}的未上传轨迹；已上传的照片与成绩不受影响。`,
      warning: residue ? EXIT_TRACKS_RESIDUE_WARNING_TEXT : EXIT_TRACKS_PENDING_WARNING_TEXT,
      confirmLabel: residue ? '离开并保留异常残留' : '放弃轨迹并离开',
      openButtonLabel: scene === 'settings' ? '离开并丢弃未传轨迹' : '放弃轨迹并离开',
      offlineNotice,
      aftermath: EXIT_AFTERMATH_TEXT,
      privacy: EXIT_PRIVACY_TEXT,
    };
  }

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
    const residue = hasUnverifiedTrackResidue(state);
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
      warning: residue ? EXIT_STRONG_RESIDUE_WARNING_TEXT : EXIT_STRONG_WARNING_TEXT,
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
    state.entryMode === session.entryMode &&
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
    entryMode: session.entryMode,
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
  memberSession?: AthleteSession | null;
}

/**
 * Single entry for every page exit: syncs the session into raceStore if needed,
 * derives intent/warning from local state and delegates the strict v2 cleanup
 * protocol to `exitCurrentRun` (always with an explicit scope).
 */
export async function exitCurrentRunFromPage(
  options: PageExitOptions,
): Promise<ExitCurrentRunResult> {
  const handle = options.handle ?? getRaceStore();
  const scope = options.scope ?? 'RACE_LEAVE';
  ensureSessionRunInStore(handle, options.session);
  const state = handle.store.getState();
  const { session, notifyServer, memberSession, ...rest } = options;
  const trackingActive =
    Boolean(session?.started) || state.startSnapshot !== null || state.localStopped;
  // Lightweight runs never start the native TrackRecorderService (G04).
  const memberContext = session
    ? session.entryMode === 'MEMBER'
    : Boolean(memberSession) || scope === 'MEMBER_LOGOUT' || options.preserveCredentials === true;
  const needStopService = options.needStopService ?? (trackingActive && memberContext);
  return exitCurrentRun({
    ...rest,
    handle,
    scope,
    intent: getExitIntent(state),
    notifyServer: notifyServer ?? shouldNotifyServerForExit(state),
    needStopService,
    memberSession,
    playerSession: options.playerSession ?? session ?? null,
  } as ExitCurrentRunOptions);
}

export interface ReturnToMemberHubOptions
  extends Omit<PageExitOptions, 'scope' | 'redirectTo' | 'preserveCredentials'> {
  session?: PlayerSession | null;
  memberSession?: AthleteSession | null;
  /** Confirmed/locked/ended runs must not be retained as active credentials. */
  runClosed?: boolean;
}

/**
 * Member-mode "返回队员主页":
 * - payload complete (finished + receipt + all photos): never call `/exit`,
 *   keep `activeRunCredentials_<serverInstanceId>_<athleteId>` for later
 *   confirmation/appeal inside the team area, clear local run files, route /hub;
 * - otherwise it is a mid-race exit: notify ABANDON through pending_exit_notifies,
 *   clear local credentials and route /hub while keeping the member session.
 */
export async function returnToMemberHub(
  options: ReturnToMemberHubOptions,
): Promise<ExitCurrentRunResult> {
  const handle = options.handle ?? getRaceStore();
  ensureSessionRunInStore(handle, options.session);
  const state = handle.store.getState();
  const waitingRoom = !state.startSnapshot && !hasLocalPhotos(state);
  const payloadComplete = isRacePayloadComplete(state);
  const keepCredentials = (payloadComplete || waitingRoom) && options.runClosed !== true;
  const trackingActive =
    Boolean(options.session?.started) || state.startSnapshot !== null || state.localStopped;
  const needStopService =
    options.needStopService ??
    (trackingActive && options.session?.entryMode !== 'LIGHTWEIGHT');
  return exitCurrentRunFromPage({
    ...options,
    handle,
    scope: 'RACE_LEAVE',
    redirectTo: MOBILE_ROUTES.HUB,
    notifyServer: keepCredentials ? false : shouldNotifyServerForExit(state),
    preserveCredentials: keepCredentials,
    needStopService,
  });
}

export interface MemberLogoutOptions
  extends Omit<PageExitOptions, 'scope' | 'redirectTo' | 'preserveCredentials' | 'intent'> {
  session?: PlayerSession | null;
  memberSession?: AthleteSession | null;
}

/**
 * Manual "退出队员模式": MEMBER_LOGOUT through the same atomic cleanup —
 * immediately clears memberSession + activeRunCredentials while preserving
 * `athlete_history_*` and device-level `pending_exit_notifies`.
 */
export async function logoutMemberMode(
  options: MemberLogoutOptions = {},
): Promise<ExitCurrentRunResult> {
  const handle = options.handle ?? getRaceStore();
  if (options.session) ensureSessionRunInStore(handle, options.session);
  const state = handle.store.getState();
  const hasLocalRun = state.run !== null;
  const trackingActive = Boolean(
    state.startSnapshot || state.localStopped || options.session?.started,
  );
  const memberContext = options.session
    ? options.session.entryMode === 'MEMBER'
    : Boolean(options.memberSession) || hasLocalRun;
  return exitCurrentRunFromPage({
    ...options,
    handle,
    scope: 'MEMBER_LOGOUT',
    notifyServer: hasLocalRun ? shouldNotifyServerForExit(state) : false,
    redirectTo: MOBILE_ROUTES.JOIN,
    needStopService: options.needStopService ?? (trackingActive && memberContext),
    preserveCredentials: false,
  });
}
