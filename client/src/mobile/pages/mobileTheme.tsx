import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { Preferences } from '@capacitor/preferences';
import './mobile-theme.css';

/** App 双光学模式：默认户外高对比码表风，可切换暗黑夜跑 OLED。 */
export type MobileOpticalMode = 'outdoor' | 'night';

export const MOBILE_THEME_STORAGE_KEY = 'orienteering.mobile.theme.v1';
export const DEFAULT_MOBILE_OPTICAL_MODE: MobileOpticalMode = 'outdoor';
export const MOBILE_THEME_CLASS: Record<MobileOpticalMode, string> = {
  outdoor: 'mobile-outdoor',
  night: 'mobile-night',
};

export function parseMobileOpticalMode(raw: string | null | undefined): MobileOpticalMode {
  return raw === 'night' ? 'night' : 'outdoor';
}

export function mobileThemeClass(mode: MobileOpticalMode): string {
  return MOBILE_THEME_CLASS[mode];
}

export async function loadMobileOpticalMode(): Promise<MobileOpticalMode> {
  try {
    const { value } = await Preferences.get({ key: MOBILE_THEME_STORAGE_KEY });
    return parseMobileOpticalMode(value);
  } catch {
    return DEFAULT_MOBILE_OPTICAL_MODE;
  }
}

export async function saveMobileOpticalMode(mode: MobileOpticalMode): Promise<void> {
  try {
    await Preferences.set({ key: MOBILE_THEME_STORAGE_KEY, value: mode });
  } catch {
    // 存储不可用时仍允许本次会话切换，仅无法跨重启保留。
  }
}

export interface MobileThemeContextValue {
  mode: MobileOpticalMode;
  themeClass: string;
  setMode: (mode: MobileOpticalMode) => void;
  toggleMode: () => void;
}

const FALLBACK_THEME: MobileThemeContextValue = {
  mode: DEFAULT_MOBILE_OPTICAL_MODE,
  themeClass: MOBILE_THEME_CLASS[DEFAULT_MOBILE_OPTICAL_MODE],
  setMode: () => undefined,
  toggleMode: () => undefined,
};

const MobileThemeContext = createContext<MobileThemeContextValue>(FALLBACK_THEME);

export function useMobileTheme(): MobileThemeContextValue {
  return useContext(MobileThemeContext);
}

/**
 * App 根主题容器：挂载 `.mobile-outdoor` 或 `.mobile-night`，并把同一主题类同步到
 * `document.body`，使 Radix Dialog 的 Portal 也继承对应光学令牌；不使用 `.web-tactical`。
 */
export function MobileThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<MobileOpticalMode>(DEFAULT_MOBILE_OPTICAL_MODE);

  useEffect(() => {
    let cancelled = false;
    void loadMobileOpticalMode().then((stored) => {
      if (!cancelled) setModeState(stored);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const themeClass = mobileThemeClass(mode);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const body = document.body;
    body.classList.remove(MOBILE_THEME_CLASS.outdoor, MOBILE_THEME_CLASS.night);
    body.classList.add(themeClass);
    return () => {
      body.classList.remove(MOBILE_THEME_CLASS.outdoor, MOBILE_THEME_CLASS.night);
    };
  }, [themeClass]);

  const setMode = useCallback((next: MobileOpticalMode) => {
    setModeState(next);
    void saveMobileOpticalMode(next);
  }, []);

  const toggleMode = useCallback(() => {
    setMode(mode === 'night' ? 'outdoor' : 'night');
  }, [mode, setMode]);

  const value = useMemo<MobileThemeContextValue>(
    () => ({ mode, themeClass, setMode, toggleMode }),
    [mode, themeClass, setMode, toggleMode],
  );

  return (
    <MobileThemeContext.Provider value={value}>
      <div
        className={`${themeClass} min-h-screen bg-mobile-bg text-mobile-ink`}
        data-optical-mode={mode}
      >
        {children}
      </div>
    </MobileThemeContext.Provider>
  );
}
