import { Preferences } from '@capacitor/preferences';
import { resolveRequestBase, surveyServerKey } from '../../../shared/api/survey';
import type { components } from '../../../shared/api/schema';

type EventStatus = components['schemas']['EventStatus'];

export interface AdminSession {
  eventId: number;
  eventName: string | null;
  adminToken: string;
  expiresAt: number | null;
  savedAt: number;
  /** Event status at login; DRAFT routes straight to the offline survey page. */
  eventStatus: EventStatus | null;
  /** Local collection namespace, also usable offline with a legacy session. */
  serverKey: string | null;
  /** Concrete destination used to issue this token. Legacy sessions lack this proof. */
  issuerBaseUrl?: string | null;
}

const SESSION_KEY = 'orienteering.event_admin.session.v1';

function isSession(value: unknown): value is AdminSession {
  if (!value || typeof value !== 'object') return false;
  const parsed = value as Partial<AdminSession>;
  return (
    typeof parsed.eventId === 'number' &&
    Number.isSafeInteger(parsed.eventId) &&
    parsed.eventId > 0 &&
    typeof parsed.adminToken === 'string' &&
    parsed.adminToken.length > 0
  );
}

export function isSessionUsable(session: AdminSession, now = Date.now()): boolean {
  return session.expiresAt === null || session.expiresAt > now;
}

export function getSurveySessionDestination(session: AdminSession, configuredBase: string): string | null {
  const issuer = session.issuerBaseUrl;
  if (
    !issuer ||
    session.eventStatus !== 'DRAFT' ||
    !isSessionUsable(session) ||
    resolveRequestBase(configuredBase) !== issuer ||
    session.serverKey !== surveyServerKey(issuer)
  ) return null;
  return issuer;
}

export type AdminSessionStatus = 'missing' | 'mismatch' | 'ready' | 'expired';

/**
 * Expired is deliberately distinct from missing: local survey collections stay
 * usable offline, only the upload needs a fresh server login.
 */
export function classifyAdminSession(
  session: AdminSession | null,
  eventId: number | null,
  now = Date.now(),
): AdminSessionStatus {
  if (!session || eventId === null) return 'missing';
  if (session.eventId !== eventId) return 'mismatch';
  return isSessionUsable(session, now) ? 'ready' : 'expired';
}

/** A draft event can keep collecting offline after the admin token expired. */
export function canResumeOfflineSurvey(
  session: AdminSession | null,
  now = Date.now(),
): boolean {
  return session !== null && session.eventStatus === 'DRAFT' && !isSessionUsable(session, now);
}

function parseEventStatus(value: unknown): EventStatus | null {
  return value === 'DRAFT' || value === 'PUBLISHED' || value === 'ENDED' ? value : null;
}

export async function loadAdminSession(): Promise<AdminSession | null> {
  try {
    const { value } = await Preferences.get({ key: SESSION_KEY });
    if (!value) return null;
    const parsed: unknown = JSON.parse(value);
    if (!isSession(parsed)) return null;
    return {
      eventId: parsed.eventId,
      eventName: typeof parsed.eventName === 'string' && parsed.eventName ? parsed.eventName : null,
      adminToken: parsed.adminToken,
      expiresAt:
        typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
          ? parsed.expiresAt
          : null,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      eventStatus: parseEventStatus((parsed as { eventStatus?: unknown }).eventStatus),
      serverKey:
        typeof parsed.serverKey === 'string' && parsed.serverKey ? parsed.serverKey : null,
      issuerBaseUrl: typeof parsed.issuerBaseUrl === 'string' ? parsed.issuerBaseUrl : null,
    };
  } catch {
    return null;
  }
}

export async function saveAdminSession(session: AdminSession): Promise<void> {
  await Preferences.set({ key: SESSION_KEY, value: JSON.stringify(session) });
}

export async function clearAdminSession(): Promise<void> {
  try {
    await Preferences.remove({ key: SESSION_KEY });
  } catch {
    // A missing session is equivalent to a cleared session.
  }
}

export function createRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
