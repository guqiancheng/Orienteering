import { describe, expect, it, vi } from 'vitest';
import {
  FixBuffer,
  buildMockFix,
  isMockGpsAllowed,
  selectBestFix,
  type GeoFix,
} from './location';
import { buildPhotoStoragePath } from './files';
import { parseJoinQrPayload } from './scanner';
import { normalizeServerBaseUrl, probeServerConnectivity } from './connectivity';

describe('selectBestFix & FixBuffer', () => {
  const NOW = 1_700_000_010_000;

  it('ignores stale, invalid, negative-accuracy, and far-future fixes', () => {
    const fixes: GeoFix[] = [
      { lat: 39.9, lng: 116.4, accuracy: 5, timestamp: NOW - 10_001, provider: 'gps' }, // stale
      { lat: 95, lng: 116.4, accuracy: 3, timestamp: NOW - 500, provider: 'gps' }, // invalid lat
      { lat: 39.9, lng: 181, accuracy: 3, timestamp: NOW - 500, provider: 'gps' }, // invalid lng
      { lat: 39.9, lng: 116.4, accuracy: -1, timestamp: NOW - 500, provider: 'gps' }, // negative accuracy
      { lat: Number.NaN, lng: 116.4, accuracy: 3, timestamp: NOW - 500, provider: 'gps' }, // NaN
      { lat: 39.9, lng: 116.4, accuracy: 3, timestamp: NOW + 10_000, provider: 'gps' }, // far future
    ];
    expect(selectBestFix(fixes, NOW, 10_000)).toBeNull();
  });

  it('picks the best-accuracy fix within 10s even if an inferior fix is newer', () => {
    const accurateOlder: GeoFix = {
      lat: 39.9087,
      lng: 116.3975,
      accuracy: 6,
      timestamp: NOW - 7_000,
      provider: 'gps',
    };
    const coarseNewer: GeoFix = {
      lat: 39.909,
      lng: 116.398,
      accuracy: 28,
      timestamp: NOW - 500,
      provider: 'network',
    };
    expect(selectBestFix([coarseNewer, accurateOlder], NOW, 10_000)).toEqual(accurateOlder);
  });

  it('breaks accuracy ties by provider priority (gps > mock > network) then recency', () => {
    const netFix: GeoFix = {
      lat: 39.9,
      lng: 116.4,
      accuracy: 10,
      timestamp: NOW - 100,
      provider: 'network',
    };
    const gpsOlder: GeoFix = {
      lat: 39.91,
      lng: 116.41,
      accuracy: 10,
      timestamp: NOW - 3_000,
      provider: 'gps',
    };
    const gpsNewer: GeoFix = {
      lat: 39.92,
      lng: 116.42,
      accuracy: 10,
      timestamp: NOW - 1_000,
      provider: 'gps',
    };
    expect(selectBestFix([netFix, gpsOlder, gpsNewer], NOW, 10_000)).toEqual(gpsNewer);
  });

  it('uses receivedAt for freshness when GPS clock slightly lags device clock', () => {
    const laggingGps: GeoFix = {
      lat: 39.9087,
      lng: 116.3975,
      accuracy: 8,
      timestamp: NOW - 15_000, // GPS clock offset
      receivedAt: NOW - 2_000, // arrived 2s ago
      provider: 'gps',
    };
    expect(selectBestFix([laggingGps], NOW, 10_000)).toEqual(laggingGps);
  });

  it('FixBuffer evicts expired fixes and enforces max capacity', () => {
    const buf = new FixBuffer(3, 5_000);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 20, timestamp: NOW - 6_000, provider: 'gps' }, NOW);
    expect(buf.size()).toBe(0);

    buf.push({ lat: 39.9, lng: 116.4, accuracy: 15, timestamp: NOW - 3_000, provider: 'gps' }, NOW);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 5, timestamp: NOW - 2_000, provider: 'gps' }, NOW);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 12, timestamp: NOW - 1_000, provider: 'gps' }, NOW);
    buf.push({ lat: 39.9, lng: 116.4, accuracy: 18, timestamp: NOW - 500, provider: 'gps' }, NOW);
    expect(buf.size()).toBe(3);
    expect(buf.getBest(NOW, 10_000)?.accuracy).toBe(5);
  });
});

describe('Mock GPS gating', () => {
  it('disables mock GPS in production builds unless explicitly enabled', () => {
    expect(isMockGpsAllowed({ DEV: false })).toBe(false);
    expect(isMockGpsAllowed({ DEV: false, VITE_ENABLE_MOCK_GPS: 'false' })).toBe(false);
    expect(isMockGpsAllowed({ DEV: true })).toBe(true);
    expect(isMockGpsAllowed({ DEV: false, VITE_ENABLE_MOCK_GPS: 'true' })).toBe(true);
  });

  it('rejects out-of-range mock coordinates', () => {
    expect(buildMockFix({ enabled: true, lat: 99, lng: 116.4 })).toBeNull();
    expect(buildMockFix({ enabled: true, lat: 39.9, lng: 116.4, accuracy: 4 })?.provider).toBe(
      'mock',
    );
  });
});

describe('parseJoinQrPayload', () => {
  it('parses LAN HTTP and HTTPS join QR URLs and normalizes case', () => {
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join?code=a73k4c')).toEqual({
      serverUrl: 'http://192.168.1.23:8000',
      joinCode: 'A73K4C',
    });
    expect(parseJoinQrPayload('https://race.school.edu/app/join/?code=3K7A4D')).toEqual({
      serverUrl: 'https://race.school.edu/app',
      joinCode: '3K7A4D',
    });
  });

  it('accepts a bare 6-character code and rejects unsafe or malformed payloads', () => {
    expect(parseJoinQrPayload('  a73k4c  ')).toEqual({ serverUrl: null, joinCode: 'A73K4C' });
    expect(parseJoinQrPayload('javascript:alert(1)?code=A73K4C')).toBeNull();
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join?code=SHORT')).toBeNull();
    expect(parseJoinQrPayload('http://192.168.1.23:8000/join')).toBeNull();
  });
});

describe('buildPhotoStoragePath', () => {
  it('sanitizes traversal attempts and rejects empty identifiers', () => {
    expect(buildPhotoStoragePath('../../attempt-01_a', 'JPEG')).toBe('photos/attempt-01_a.jpeg');
    expect(() => buildPhotoStoragePath('../../../')).toThrow();
  });
});

describe('LAN cleartext HTTP connectivity helpers', () => {
  it('normalizes bare LAN IP:port to http:// and rejects unsafe schemes', () => {
    expect(normalizeServerBaseUrl('192.168.1.23:8000/')).toBe('http://192.168.1.23:8000');
    expect(normalizeServerBaseUrl('http://192.168.1.23:8000/api///')).toBe(
      'http://192.168.1.23:8000/api',
    );
    expect(() => normalizeServerBaseUrl('file:///etc/passwd')).toThrow();
    expect(() => normalizeServerBaseUrl('   ')).toThrow();
  });

  it('probes server health and cleanly reports success, HTTP errors, and timeouts', async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    const okRes = await probeServerConnectivity('192.168.1.23:8000', { fetchImpl: okFetch });
    expect(okRes.ok).toBe(true);
    expect(okRes.url).toBe('http://192.168.1.23:8000/health');
    expect(okRes.status).toBe(200);
    expect(okRes.bodySnippet).toContain('ok');

    const failFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('oops', { status: 503 }));
    const failRes = await probeServerConnectivity('http://192.168.1.23:8000', {
      fetchImpl: failFetch,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.status).toBe(503);
    expect(failRes.error).toBe('HTTP 503');

    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    const timeoutFetch = vi.fn<typeof fetch>().mockRejectedValue(abortErr);
    const timeoutRes = await probeServerConnectivity('http://192.168.1.23:8000', {
      timeoutMs: 1200,
      fetchImpl: timeoutFetch,
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.status).toBeNull();
    expect(timeoutRes.error).toContain('1200ms');
  });
});
