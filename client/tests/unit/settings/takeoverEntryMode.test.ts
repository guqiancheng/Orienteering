import { describe, expect, it } from 'vitest';
import type { components } from '../../../src/shared/api/schema';
import { buildRedeemedSession } from '../../../src/mobile/pages/settingsFlow';
import type { AthleteSession } from '../../../src/mobile/session/athleteSession';
import type { PlayerSession } from '../../../src/mobile/session/playerSession';

type RedeemTakeoverResponse = components['schemas']['RedeemTakeoverResponse'];

const NOW = 1_700_000_000_000;

function response(overrides: Partial<RedeemTakeoverResponse> = {}): RedeemTakeoverResponse {
  return {
    event_id: 12,
    run_id: 88,
    run_token: 'tok-target',
    n: 3,
    player_name: '王芳',
    bib: '008',
    rule_version: 'RETAKE_V2',
    entry_mode: 'LIGHTWEIGHT',
    ...overrides,
  } as RedeemTakeoverResponse;
}

const athleteSession: AthleteSession = {
  token: 'athlete-token-1',
  expiresAt: NOW + 100_000,
  serverInstanceId: 'srv-target',
  serverBaseUrl: '',
  athlete: {
    id: 5,
    member_code: 'M005',
    name: '王芳',
    group_name: 'B组',
    is_active: true,
    created_at: 1,
    updated_at: 2,
  },
  savedAt: NOW,
};

const oldSession: PlayerSession = {
  ruleVersion: 'RETAKE_V2',
  eventId: 99,
  eventName: '旧赛事',
  playerName: '李明',
  bib: '007',
  runId: 77,
  runToken: 'tok-old',
  n: 3,
  started: true,
  joinedAt: NOW - 1000,
  entryMode: 'LIGHTWEIGHT',
  athleteId: null,
};

describe('takeover entry_mode inheritance (G11)', () => {
  it('inherits MEMBER mode and the current athlete identity from the takeover response', () => {
    const next = buildRedeemedSession(
      response({ entry_mode: 'MEMBER' }),
      oldSession,
      NOW,
      athleteSession,
    );
    expect(next.entryMode).toBe('MEMBER');
    expect(next.athleteId).toBe(5);
    expect(next.serverInstanceId).toBe('srv-target');
    expect(next.runId).toBe(88);
    expect(next.runToken).toBe('tok-target');
  });

  it('keeps LIGHTWEIGHT takeover free of athlete identity and history fields', () => {
    const next = buildRedeemedSession(response(), oldSession, NOW, athleteSession);
    expect(next.entryMode).toBe('LIGHTWEIGHT');
    expect(next.athleteId).toBeNull();
    expect(next.serverInstanceId).toBeUndefined();
  });

  it('does not leak a previous member athleteId into a lightweight takeover', () => {
    const next = buildRedeemedSession(
      response({ entry_mode: 'LIGHTWEIGHT' }),
      { ...oldSession, entryMode: 'MEMBER', athleteId: 9, serverInstanceId: 'srv-old' },
      NOW,
      null,
    );
    expect(next.entryMode).toBe('LIGHTWEIGHT');
    expect(next.athleteId).toBeNull();
    expect(next.serverInstanceId).toBeUndefined();
  });
});
