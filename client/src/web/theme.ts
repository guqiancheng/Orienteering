import { useCallback, useEffect, useState } from 'react';

/** Web 双主题：默认暗色绿色，可切换瑞士图纸白。 */
export type WebTheme = 'dark' | 'light';

export const WEB_THEME_STORAGE_KEY = 'orienteering.web-theme';
export const DEFAULT_WEB_THEME: WebTheme = 'dark';

export function parseWebTheme(raw: string | null | undefined): WebTheme {
  return raw === 'light' ? 'light' : 'dark';
}

export function readStoredWebTheme(): WebTheme {
  if (typeof window === 'undefined') return DEFAULT_WEB_THEME;
  try {
    return parseWebTheme(window.localStorage?.getItem(WEB_THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_WEB_THEME;
  }
}

/** 同步到 <html data-web-theme>，让未经过 AdminLayout 的登录页与兜底页也继承当前主题。 */
export function applyWebTheme(theme: WebTheme): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.webTheme = theme;
}

export function storeWebTheme(theme: WebTheme): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage?.setItem(WEB_THEME_STORAGE_KEY, theme);
  } catch {
    // 存储不可用时仍允许本次会话切换，仅无法跨刷新保留。
  }
}

export interface WebThemeState {
  theme: WebTheme;
  setTheme: (theme: WebTheme) => void;
  toggleTheme: () => void;
}

export function useWebTheme(): WebThemeState {
  const [theme, setThemeState] = useState<WebTheme>(readStoredWebTheme);

  useEffect(() => {
    applyWebTheme(theme);
  }, [theme]);

  const setTheme = useCallback((next: WebTheme) => {
    storeWebTheme(next);
    applyWebTheme(next);
    setThemeState(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'dark' ? 'light' : 'dark');
  }, [theme, setTheme]);

  return { theme, setTheme, toggleTheme };
}

// 模块加载即恢复已保存主题，保证首屏（含登录页）不闪回暗色。
if (typeof document !== 'undefined') {
  applyWebTheme(readStoredWebTheme());
}
