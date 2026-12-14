import { describe, expect, it } from 'vitest';
import { parseDraftSurveyQrPayload } from './surveyQr';

describe('parseDraftSurveyQrPayload', () => {
  it('reads a draft survey page URL with a numeric event id', () => {
    expect(parseDraftSurveyQrPayload('http://192.168.1.20:8000/admin/survey?event=42')).toEqual({
      serverUrl: 'http://192.168.1.20:8000',
      eventId: 42,
      joinCode: null,
    });
  });

  it('reads the event id from the admin survey path', () => {
    expect(parseDraftSurveyQrPayload('https://ori.example.com/admin/survey/1234')).toEqual({
      serverUrl: 'https://ori.example.com',
      eventId: 1234,
      joinCode: null,
    });
  });

  it('accepts a custom scheme and a JSON payload', () => {
    expect(parseDraftSurveyQrPayload('orienteering://survey?event=8')).toEqual({
      serverUrl: null,
      eventId: 8,
      joinCode: null,
    });
    expect(
      parseDraftSurveyQrPayload(
        JSON.stringify({ event_id: 15, server_url: 'http://10.0.0.5:8000/' }),
      ),
    ).toEqual({
      serverUrl: 'http://10.0.0.5:8000',
      eventId: 15,
      joinCode: null,
    });
  });

  it('still accepts the existing join code QR and bare ids', () => {
    const join = parseDraftSurveyQrPayload('http://10.0.0.5:8000/join?code=A7C3K4');
    expect(join?.joinCode).toBe('A7C3K4');
    expect(join?.serverUrl).toBe('http://10.0.0.5:8000');
    expect(parseDraftSurveyQrPayload('A7C3K4')?.joinCode).toBe('A7C3K4');
    expect(parseDraftSurveyQrPayload('20261214')?.eventId).toBe(20261214);
  });

  it('rejects unrelated or malformed payloads', () => {
    expect(parseDraftSurveyQrPayload('')).toBeNull();
    expect(parseDraftSurveyQrPayload('hello world')).toBeNull();
    expect(parseDraftSurveyQrPayload('ftp://example.com/admin/survey?event=3')).toBeNull();
    expect(parseDraftSurveyQrPayload('{"name":"no event"}')).toBeNull();
    expect(parseDraftSurveyQrPayload('0')?.eventId).toBeUndefined();
  });
});
