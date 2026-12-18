import type { components } from '../../shared/api/schema';
import type { AthleteSession } from '../session/athleteSession';
import type { PlayerSession } from './JoinPage';

type RedeemTakeoverResponse = components['schemas']['RedeemTakeoverResponse'];

/** True when this device already holds a player record (session or race store). */
export function hasLocalPlayerRecord(
  session: PlayerSession | null | undefined,
  hasStoreRun: boolean,
): boolean {
  return Boolean(session) || hasStoreRun;
}

/**
 * Builds the local PlayerSession from the server-returned takeover result.
 * Uses the target record's real `player_name` and `bib` instead of guessing
 * from the previous same-event session.
 */
export function buildRedeemedSession(
  response: RedeemTakeoverResponse,
  existingSession: PlayerSession | null | undefined,
  nowMs: number = Date.now(),
  athleteSession?: AthleteSession | null,
): PlayerSession {
  const sameEvent = Boolean(existingSession && existingSession.eventId === response.event_id);
  const sameRun = Boolean(existingSession && existingSession.runId === response.run_id);
  const entryMode = response.entry_mode === 'MEMBER' ? 'MEMBER' : 'LIGHTWEIGHT';
  const athleteId =
    entryMode === 'MEMBER'
      ? (athleteSession?.athlete.id ?? existingSession?.athleteId ?? null)
      : null;
  const serverInstanceId =
    entryMode === 'MEMBER'
      ? (athleteSession?.serverInstanceId ?? existingSession?.serverInstanceId)
      : undefined;
  return {
    ruleVersion: response.rule_version,
    eventId: response.event_id,
    eventName: sameEvent && existingSession ? existingSession.eventName : `赛事 #${response.event_id}`,
    playerName: response.player_name,
    bib: response.bib,
    runId: response.run_id,
    runToken: response.run_token,
    n: response.n,
    started: sameRun && existingSession ? existingSession.started : false,
    joinedAt: nowMs,
    entryMode,
    athleteId,
    ...(serverInstanceId ? { serverInstanceId } : {}),
  };
}
