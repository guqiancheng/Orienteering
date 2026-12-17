import { parseJoinQrPayload } from '../native/scanner';

/**
 * Draft survey QR payload: identifies the draft event (and optionally the LAN
 * server) but never carries the admin PIN. The PIN is still typed by the admin.
 *
 * Accepted shapes, from most to least explicit:
 * - `https://host/admin/survey?event=123` or `/admin/survey/123`
 * - `https://host/join?code=A7C3K4` (6-character join code)
 * - `orienteering://survey?event=123`
 * - JSON `{"event_id":123,"server_url":"http://host:8000"}`
 * - bare numeric event id, or a bare 6-character join code
 */
export interface DraftSurveyQrPayload {
  serverUrl: string | null;
  eventId: number | null;
  joinCode: string | null;
}

const MAX_EVENT_ID_DIGITS = 10;

function toEventId(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!new RegExp(`^\\d{1,${MAX_EVENT_ID_DIGITS}}$`).test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function normalizeServerUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    let basePath = parsed.pathname;
    while (basePath.endsWith('/')) {
      basePath = basePath.slice(0, -1);
    }
    return `${parsed.origin}${basePath === '/' ? '' : basePath}`;
  } catch {
    return null;
  }
}

function serverUrlFromPageUrl(parsed: URL): string {
  let basePath = parsed.pathname
    .replace(/\/admin\/survey(\/\d+)?\/?$/i, '')
    .replace(/\/join\/?$/i, '');
  while (basePath.endsWith('/')) {
    basePath = basePath.slice(0, -1);
  }
  return `${parsed.origin}${basePath === '/' ? '' : basePath}`;
}

function eventIdFromSurveyPath(pathname: string): number | null {
  const match = /\/admin\/survey\/(\d{1,10})\/?$/i.exec(pathname);
  return match ? toEventId(match[1]) : null;
}

function parseJsonPayload(rawText: string): DraftSurveyQrPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  const rawEvent = value.event_id ?? value.eventId ?? value.event;
  const eventId =
    typeof rawEvent === 'number' && Number.isSafeInteger(rawEvent) && rawEvent > 0
      ? rawEvent
      : toEventId(typeof rawEvent === 'string' ? rawEvent : null);
  const rawCode = value.code ?? value.join_code ?? value.joinCode;
  const joinCode =
    typeof rawCode === 'string' && /^[A-Z0-9]{6}$/i.test(rawCode.trim())
      ? rawCode.trim().toUpperCase()
      : null;
  const serverUrl = normalizeServerUrl(
    typeof (value.server_url ?? value.serverUrl) === 'string'
      ? ((value.server_url ?? value.serverUrl) as string)
      : null,
  );
  if (!eventId && !joinCode) return null;
  return { serverUrl, eventId, joinCode };
}

export function parseDraftSurveyQrPayload(rawText: string): DraftSurveyQrPayload | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    const json = parseJsonPayload(trimmed);
    if (json) return json;
  }

  const bareEventId = toEventId(trimmed);
  if (bareEventId) {
    return { serverUrl: null, eventId: bareEventId, joinCode: null };
  }

  const join = parseJoinQrPayload(trimmed);
  if (join) {
    return { serverUrl: join.serverUrl, eventId: null, joinCode: join.joinCode };
  }

  try {
    const parsed = new URL(trimmed);
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    const isCustom = parsed.protocol === 'orienteering:';
    if (!isHttp && !isCustom) return null;

    const queryEvent =
      toEventId(parsed.searchParams.get('event')) ??
      toEventId(parsed.searchParams.get('event_id')) ??
      toEventId(parsed.searchParams.get('eventId'));
    const pathEvent = isHttp ? eventIdFromSurveyPath(parsed.pathname) : null;
    const eventId = queryEvent ?? pathEvent;
    const rawCode = parsed.searchParams.get('code') ?? parsed.searchParams.get('join_code');
    const joinCode =
      rawCode && /^[A-Z0-9]{6}$/i.test(rawCode.trim())
        ? rawCode.trim().toUpperCase()
        : null;
    if (!eventId && !joinCode) return null;
    return {
      serverUrl: isHttp ? serverUrlFromPageUrl(parsed) : null,
      eventId,
      joinCode,
    };
  } catch {
    return null;
  }
}
