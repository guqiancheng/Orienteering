/**
 * Draft survey QR payload. The App scanner adopts `server_url` as its server
 * address, so a loopback origin (localhost / 127.0.0.1 / ::1) must never be
 * embedded: the phone would point at itself and overwrite a working address.
 * On loopback the QR carries only the event id and the App keeps its own
 * configured server address; the manual id entry stays available.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host === '::1'
  );
}

export function buildSurveyQrPayload(eventId: number, origin: string): string {
  let hostname = '';
  try {
    hostname = new URL(origin).hostname;
  } catch {
    hostname = '';
  }
  if (!hostname || isLoopbackHost(hostname)) {
    return JSON.stringify({ event_id: eventId });
  }
  return JSON.stringify({ event_id: eventId, server_url: origin });
}
