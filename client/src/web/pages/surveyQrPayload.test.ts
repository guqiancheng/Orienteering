import { describe, expect, it } from 'vitest';

import { buildSurveyQrPayload, isLoopbackHost } from './surveyQrPayload';

describe('isLoopbackHost', () => {
  it('recognises loopback names and addresses', () => {
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('LOCALHOST')).toBe(true);
    expect(isLoopbackHost('app.localhost')).toBe(true);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
  });

  it('keeps LAN and public hosts addressable', () => {
    expect(isLoopbackHost('192.168.1.20')).toBe(false);
    expect(isLoopbackHost('10.0.0.5')).toBe(false);
    expect(isLoopbackHost('ori.example.com')).toBe(false);
    expect(isLoopbackHost('')).toBe(false);
  });
});

describe('buildSurveyQrPayload', () => {
  it('embeds the origin when the phone can reach it', () => {
    expect(buildSurveyQrPayload(42, 'http://192.168.1.20:8000')).toBe(
      '{"event_id":42,"server_url":"http://192.168.1.20:8000"}',
    );
  });

  it('omits the server address on loopback so the App keeps its own', () => {
    expect(buildSurveyQrPayload(42, 'http://localhost:5173')).toBe('{"event_id":42}');
    expect(buildSurveyQrPayload(42, 'http://127.0.0.1:8000')).toBe('{"event_id":42}');
    expect(buildSurveyQrPayload(42, 'http://[::1]:5173')).toBe('{"event_id":42}');
  });

  it('omits the address for an empty or invalid origin', () => {
    expect(buildSurveyQrPayload(42, '')).toBe('{"event_id":42}');
    expect(buildSurveyQrPayload(42, 'not a url')).toBe('{"event_id":42}');
  });
});
