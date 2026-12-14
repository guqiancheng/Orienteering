import { describe, expect, it } from 'vitest';
import {
  canResumeOfflineSurvey,
  classifyAdminSession,
  isSessionUsable,
  type AdminSession,
} from './session';

const NOW = 1_700_000_000_000;

function session(overrides: Partial<AdminSession> = {}): AdminSession {
  return {
    eventId: 7,
    eventName: '测试赛事',
    adminToken: 'token',
    expiresAt: NOW + 60_000,
    savedAt: NOW - 60_000,
    eventStatus: 'DRAFT',
    serverKey: 'http://192.168.1.10:8000',
    ...overrides,
  };
}

describe('admin session classification', () => {
  it('separates missing, mismatched, ready and expired sessions', () => {
    expect(classifyAdminSession(null, 7, NOW)).toBe('missing');
    expect(classifyAdminSession(session(), null, NOW)).toBe('missing');
    expect(classifyAdminSession(session({ eventId: 8 }), 7, NOW)).toBe('mismatch');
    expect(classifyAdminSession(session(), 7, NOW)).toBe('ready');
    expect(classifyAdminSession(session({ expiresAt: NOW - 1 }), 7, NOW)).toBe('expired');
  });

  it('treats a session without an expiry as usable', () => {
    const neverExpires = session({ expiresAt: null });
    expect(isSessionUsable(neverExpires, NOW)).toBe(true);
    expect(classifyAdminSession(neverExpires, 7, NOW)).toBe('ready');
  });

  it('only offers the offline survey entry for an expired draft event', () => {
    const expired = session({ expiresAt: NOW - 1 });
    expect(canResumeOfflineSurvey(expired, NOW)).toBe(true);
    expect(canResumeOfflineSurvey({ ...expired, eventStatus: 'PUBLISHED' }, NOW)).toBe(false);
    expect(canResumeOfflineSurvey({ ...expired, eventStatus: 'ENDED' }, NOW)).toBe(false);
    expect(canResumeOfflineSurvey(session(), NOW)).toBe(false);
    expect(canResumeOfflineSurvey(null, NOW)).toBe(false);
  });
});
