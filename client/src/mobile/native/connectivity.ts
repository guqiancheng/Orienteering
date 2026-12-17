export interface ConnectivityProbeResult {
  /** True when the HTTP response is 2xx. */
  ok: boolean;
  /** True whenever an HTTP response was received (distinguishes 404/503 from network/cleartext block). */
  reachable: boolean;
  url: string;
  status: number | null;
  latencyMs: number;
  bodySnippet: string;
  error?: string;
}

export interface ConnectivityProbeOptions {
  /** Path appended to baseUrl (defaults to '/' so probes do not rely on an uncontracted endpoint). */
  path?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Normalizes a user-entered LAN server URL (e.g. "192.168.1.23:8000" -> "http://192.168.1.23:8000").
 * Rejects non-HTTP(S) schemes.
 */
export function normalizeServerBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Server URL must not be empty');
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid server URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  let pathname = parsed.pathname;
  while (pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  return `${parsed.origin}${pathname}`;
}

/**
 * Probes cleartext HTTP / HTTPS connectivity from the Android WebView to the LAN PC server.
 */
export async function probeServerConnectivity(
  baseUrl: string,
  options?: ConnectivityProbeOptions,
): Promise<ConnectivityProbeResult> {
  const normalizedBase = normalizeServerBaseUrl(baseUrl);
  const rawPath = options?.path ?? '/';
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const targetUrl = `${normalizedBase}${normalizedPath}`;
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 5_000);
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const resp = await fetchFn(targetUrl, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    let bodySnippet = '';
    try {
      bodySnippet = (await resp.text()).slice(0, 200);
    } catch {
      bodySnippet = '';
    }
    return {
      ok: resp.ok,
      reachable: true,
      url: targetUrl,
      status: resp.status,
      latencyMs,
      bodySnippet,
      error: resp.ok ? undefined : `HTTP ${resp.status}`,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      reachable: false,
      url: targetUrl,
      status: null,
      latencyMs,
      bodySnippet: '',
      error: isAbort
        ? `Request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
