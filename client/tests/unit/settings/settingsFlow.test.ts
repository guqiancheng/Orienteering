import { describe, expect, it } from 'vitest';
import type { components } from '../../../src/shared/api/schema';
import type { PlayerSession } from '../../../src/mobile/pages/JoinPage';
import {
  buildRedeemedSession,
  hasLocalPlayerRecord,
} from '../../../src/mobile/pages/settingsFlow';

type RedeemTakeoverResponse = components['schemas']['RedeemTakeoverResponse'];

function response(overrides: Partial<RedeemTakeoverResponse> = {}): RedeemTakeoverResponse {
  return {
    event_id: 12,
    run_id: 88,
    run_token: 'tok-target',
    n: 3,
    player_name: '王芳',
    bib: '008',
    rule_version: 'RETAKE_V2',
    ...overrides,
  } as RedeemTakeoverResponse;
}

function existingSession(overrides: Partial<PlayerSession> = {}): PlayerSession {
  return {
    ruleVersion: 'RETAKE_V2',
    eventId: 99,
    eventName: '旧赛事',
    playerName: '李明',
    bib: '007',
    runId: 77,
    runToken: 'tok-old',
    n: 3,
    started: true,
    joinedAt: 1_000,
    ...overrides,
  };
}

describe('takeover real identity', () => {
  it('uses server-returned player_name and bib instead of guessing from the old session', () => {
    const next = buildRedeemedSession(response(), existingSession(), 5_000);
    expect(next.playerName).toBe('王芳');
    expect(next.bib).toBe('008');
    expect(next.runId).toBe(88);
    expect(next.runToken).toBe('tok-target');
    expect(next.eventName).toBe('赛事 #12');
    expect(next.started).toBe(false);
    expect(next.joinedAt).toBe(5_000);
  });

  it('keeps the old event name when redeeming the same event but still takes real target name and bib', () => {
    const next = buildRedeemedSession(
      response(),
      existingSession({ eventId: 12, eventName: '校园短距离赛' }),
      5_000,
    );
    expect(next.eventName).toBe('校园短距离赛');
    expect(next.playerName).toBe('王芳');
    expect(next.bib).toBe('008');
  });

  it('works with no existing local session', () => {
    const next = buildRedeemedSession(response(), null, 5_000);
    expect(next.playerName).toBe('王芳');
    expect(next.bib).toBe('008');
    expect(next.eventName).toBe('赛事 #12');
    expect(next.started).toBe(false);
  });

  it('detects whether the device already holds a local player record', () => {
    expect(hasLocalPlayerRecord(null, false)).toBe(false);
    expect(hasLocalPlayerRecord(existingSession(), false)).toBe(true);
    expect(hasLocalPlayerRecord(null, true)).toBe(true);
  });
});
