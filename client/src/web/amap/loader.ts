import type { AmapNamespace } from './types';

export type AmapConfigErrorCode = 'AMAP_KEY_MISSING' | 'AMAP_LOAD_FAILED';

/** Configuration-level failure surfaced to the editor instead of a bare string. */
export class AmapConfigError extends Error {
  readonly code: AmapConfigErrorCode;

  constructor(code: AmapConfigErrorCode, message: string) {
    super(message);
    this.name = 'AmapConfigError';
    this.code = code;
  }
}

export interface AmapLoadOptions {
  /** Defaults to `VITE_AMAP_JS_KEY` (Web 端 Key, not the Web 服务 Key). */
  key?: string;
  /** Defaults to `VITE_AMAP_SECURITY_CODE`; only for local/proxy setups. */
  securityJsCode?: string;
  /** JSAPI version, defaults to 2.0. */
  version?: string;
  plugins?: string[];
}

export interface AmapConfig {
  key: string;
  securityJsCode: string;
  version: string;
  plugins: string[];
}

export interface AmapEnv {
  VITE_AMAP_JS_KEY?: string;
  VITE_AMAP_SECURITY_CODE?: string;
}

export const DEFAULT_AMAP_VERSION = '2.0';

export function resolveAmapConfig(
  options: AmapLoadOptions = {},
  env: AmapEnv = import.meta.env,
): AmapConfig {
  return {
    key: (options.key ?? env.VITE_AMAP_JS_KEY ?? '').trim(),
    securityJsCode: (options.securityJsCode ?? env.VITE_AMAP_SECURITY_CODE ?? '').trim(),
    version: options.version ?? DEFAULT_AMAP_VERSION,
    plugins: options.plugins ?? [],
  };
}

/** Returns an already injected SDK (for example in tests or a local mock). */
export function getLoadedAmap(): AmapNamespace | null {
  if (typeof window === 'undefined') return null;
  return window.AMap ?? null;
}

let pendingLoad: Promise<AmapNamespace> | null = null;

/**
 * Loads AMap JSAPI 2.0 once per page and reuses a pre-injected `window.AMap`.
 *
 * The loader package is imported dynamically because its UMD bundle touches
 * `window` at import time, which would break Node-based unit tests.
 */
export async function loadAmap(options: AmapLoadOptions = {}): Promise<AmapNamespace> {
  const existing = getLoadedAmap();
  if (existing) return existing;
  if (pendingLoad) return pendingLoad;

  const config = resolveAmapConfig(options);
  if (!config.key) {
    throw new AmapConfigError(
      'AMAP_KEY_MISSING',
      '未配置高德 Web 端 Key（VITE_AMAP_JS_KEY），无法加载地图。',
    );
  }
  if (typeof window === 'undefined') {
    throw new AmapConfigError('AMAP_LOAD_FAILED', '高德地图只能在浏览器中加载。');
  }

  if (config.securityJsCode) {
    window._AMapSecurityConfig = {
      ...window._AMapSecurityConfig,
      securityJsCode: config.securityJsCode,
    };
  }

  pendingLoad = import('@amap/amap-jsapi-loader')
    .then(({ load }) => load({ key: config.key, version: config.version, plugins: config.plugins }))
    .then((sdk: AmapNamespace) => {
      if (!sdk) throw new Error('SDK 返回为空');
      return sdk;
    })
    .catch((error: unknown) => {
      // Allow a later retry after a network or key failure.
      pendingLoad = null;
      if (error instanceof AmapConfigError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new AmapConfigError(
        'AMAP_LOAD_FAILED',
        `高德地图加载失败：${detail || '请检查 Key、安全密钥与网络'}`,
      );
    });

  return pendingLoad;
}

declare global {
  interface Window {
    AMap?: AmapNamespace;
    _AMapSecurityConfig?: { securityJsCode?: string };
  }
}
