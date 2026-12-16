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
  /** Only honoured in development builds; production must use `serviceHost`. */
  securityJsCode?: string;
  /** Production proxy host for JSAPI requests (正式版经生产代理). */
  serviceHost?: string;
  /** JSAPI version, defaults to 2.0. */
  version?: string;
  plugins?: string[];
}

export interface AmapConfig {
  key: string;
  securityJsCode: string;
  serviceHost: string;
  version: string;
  plugins: string[];
}

export interface AmapEnv {
  VITE_AMAP_JS_KEY?: string;
  VITE_AMAP_SECURITY_CODE?: string;
}

export const DEFAULT_AMAP_VERSION = '2.0';

/**
 * Build-time env. The security code is only referenced inside the development
 * branch so production bundles never inline it (TECH_PLAN 1.3 / 7.2).
 */
function readBuildEnv(): AmapEnv {
  const key = import.meta.env.VITE_AMAP_JS_KEY;
  // Compile-time DEV guard: production builds fold this away so the security
  // code literal is never inlined into the web bundle.
  const securityJsCode = import.meta.env.DEV
    ? import.meta.env.VITE_AMAP_SECURITY_CODE
    : undefined;
  return {
    VITE_AMAP_JS_KEY: key,
    VITE_AMAP_SECURITY_CODE: securityJsCode,
  };
}

export function resolveAmapConfig(
  options: AmapLoadOptions = {},
  env: AmapEnv = readBuildEnv(),
  dev: boolean = import.meta.env.DEV,
): AmapConfig {
  return {
    key: (options.key ?? env.VITE_AMAP_JS_KEY ?? '').trim(),
    securityJsCode: dev ? (options.securityJsCode ?? env.VITE_AMAP_SECURITY_CODE ?? '').trim() : '',
    serviceHost: (options.serviceHost ?? '').trim(),
    version: options.version ?? DEFAULT_AMAP_VERSION,
    plugins: options.plugins ?? [],
  };
}

/** Returns an already injected SDK (for example in tests or a local mock). */
export function getLoadedAmap(): AmapNamespace | null {
  if (typeof window === 'undefined') return null;
  return window.AMap ?? null;
}

interface AmapLoaderModule {
  load(options: { key: string; version: string; plugins: string[] }): Promise<unknown>;
  /** Present in the locked package but missing from its type declarations. */
  reset?: () => void;
}

function removeAmapScripts() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('script[src*="webapi.amap.com/maps"]').forEach((script) => {
    script.remove();
  });
}

function resetLockedLoader(loader: AmapLoaderModule) {
  try {
    loader.reset?.();
  } catch {
    // A reset failure must not mask the original load error.
  }
  removeAmapScripts();
}

let pendingLoad: Promise<AmapNamespace> | null = null;

/**
 * Loads AMap JSAPI 2.0 once per page and reuses a pre-injected `window.AMap`.
 *
 * The loader package is imported dynamically because its UMD bundle touches
 * `window` at import time, which would break Node-based unit tests.  On failure
 * the package keeps an internal `failed` state, so `reset()` plus removing the
 * failed script tag is required for the editor retry button to work.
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
  } else if (config.serviceHost) {
    window._AMapSecurityConfig = {
      ...window._AMapSecurityConfig,
      serviceHost: config.serviceHost,
    };
  }

  pendingLoad = (async () => {
    const loader = (await import('@amap/amap-jsapi-loader')) as unknown as AmapLoaderModule;
    try {
      const sdk = (await loader.load({
        key: config.key,
        version: config.version,
        plugins: config.plugins,
      })) as AmapNamespace | null;
      if (!sdk) throw new Error('SDK 返回为空');
      return sdk;
    } catch (error) {
      resetLockedLoader(loader);
      throw error;
    }
  })().catch((error: unknown) => {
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
    _AMapSecurityConfig?: { securityJsCode?: string; serviceHost?: string };
  }
}
