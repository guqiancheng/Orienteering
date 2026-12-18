import { describe, expect, it, vi } from 'vitest';
import type { components } from '../../../src/shared/api/schema';
import { buildRedeemedSession } from '../../../src/mobile/pages/settingsFlow';
import { ensureMemberTrackRecording, prepareNewMemberTrackRecording } from '../../../src/mobile/race/trackRecorder';
import type { PlayerSession } from '../../../src/mobile/session/playerSession';

type RedeemTakeoverResponse = components['schemas']['RedeemTakeoverResponse'];

const NOW = 1_700_000_000_000;

function response(entryMode: 'MEMBER' | 'LIGHTWEIGHT'): RedeemTakeoverResponse {
  return {
    event_id: 12,
    run_id: 88,
    run_token: 'tok-target',
    n: 3,
    player_name: '王芳',
    bib: '008',
    rule_version: 'RETAKE_V2',
    entry_mode: entryMode,
  } as RedeemTakeoverResponse;
}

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

describe('takeover track recording wiring (G18)', () => {
  it('starts TrackRecorderService after a MEMBER takeover redeem', async () => {
    const next = buildRedeemedSession(
      response('MEMBER'),
      oldSession,
      NOW,
      {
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
      },
    );
    const startProbe = vi.fn(async () => ({ started: true }));
    expect(await ensureMemberTrackRecording(next.entryMode, undefined, { startProbe })).toBe(true);
    expect(startProbe).toHaveBeenCalledTimes(1);
  });

  it('does not touch TrackRecorderService after a LIGHTWEIGHT takeover redeem', async () => {
    const next = buildRedeemedSession(response('LIGHTWEIGHT'), oldSession, NOW, null);
    const startProbe = vi.fn(async () => ({ started: true }));
    expect(await ensureMemberTrackRecording(next.entryMode, undefined, { startProbe })).toBe(
      false,
    );
    expect(startProbe).not.toHaveBeenCalled();
  });
  it('isolates old disk data before a new owner starts and retains the same run on retry', async () => {
    let owner: string | null = 'old-event';
    let files = ['tracks/old.ndjson.active'];
    const stopProbe = vi.fn(async () => ({ stopped: true }));
    const archiveTracks = vi.fn(async () => { files = []; });
    const deps = {
      getOwner: async () => owner,
      setOwner: async (value: string) => { owner = value; },
      listAllFiles: async () => files,
      stopProbe,
      archiveTracks,
    };
    await prepareNewMemberTrackRecording('new-event', deps);
    expect(stopProbe).toHaveBeenCalledTimes(1);
    expect(archiveTracks).toHaveBeenCalledTimes(1);
    files = ['tracks/new-event.ndjson.active'];
    await prepareNewMemberTrackRecording('new-event', deps);
    expect(archiveTracks).toHaveBeenCalledTimes(1);
    expect(files).toEqual(['tracks/new-event.ndjson.active']);
    expect(owner).toBe('new-event');
  });

});
