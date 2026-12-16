import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

const prefs = vi.hoisted(() => ({
  map: new Map<string, string>(),
  failGet: false,
  failSet: false,
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => {
      if (prefs.failGet) throw new Error('storage read failed');
      return { value: prefs.map.get(key) ?? null };
    },
    set: async ({ key, value }: { key: string; value: string }) => {
      if (prefs.failSet) throw new Error('storage write failed');
      prefs.map.set(key, value);
    },
    remove: async ({ key }: { key: string }) => {
      prefs.map.delete(key);
    },
  },
}));

import JoinPage from '../../../src/mobile/pages/JoinPage';
import SettingsPage from '../../../src/mobile/pages/SettingsPage';
import { formatElapsedClock } from '../../../src/mobile/pages/RacePage';
import {
  DEFAULT_MOBILE_OPTICAL_MODE,
  MOBILE_THEME_STORAGE_KEY,
  loadMobileOpticalMode,
  mobileThemeClass,
  parseMobileOpticalMode,
  saveMobileOpticalMode,
} from '../../../src/mobile/pages/mobileTheme';
import { MOBILE_ROUTES } from '../../../src/mobile/routes';

beforeEach(() => {
  // react-router warns about useLayoutEffect on every server render; the pages are client-only.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function render(node: React.ReactNode, path: string): string {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);
}

describe('mobile dual optical theme persistence', () => {
  it('defaults to the outdoor high-contrast mode and parses stored values safely', () => {
    expect(DEFAULT_MOBILE_OPTICAL_MODE).toBe('outdoor');
    expect(parseMobileOpticalMode(null)).toBe('outdoor');
    expect(parseMobileOpticalMode(undefined)).toBe('outdoor');
    expect(parseMobileOpticalMode('unknown')).toBe('outdoor');
    expect(parseMobileOpticalMode('night')).toBe('night');
    expect(mobileThemeClass('outdoor')).toBe('mobile-outdoor');
    expect(mobileThemeClass('night')).toBe('mobile-night');
  });

  it('saves and restores the night mode across restarts via local Preferences', async () => {
    prefs.map.clear();
    expect(await loadMobileOpticalMode()).toBe('outdoor');

    await saveMobileOpticalMode('night');
    expect(prefs.map.get(MOBILE_THEME_STORAGE_KEY)).toBe('night');
    expect(await loadMobileOpticalMode()).toBe('night');

    await saveMobileOpticalMode('outdoor');
    expect(await loadMobileOpticalMode()).toBe('outdoor');
  });

  it('falls back to outdoor when local storage is unavailable', async () => {
    prefs.failGet = true;
    prefs.failSet = true;
    try {
      expect(await loadMobileOpticalMode()).toBe('outdoor');
      await expect(saveMobileOpticalMode('night')).resolves.toBeUndefined();
    } finally {
      prefs.failGet = false;
      prefs.failSet = false;
    }
  });
});

describe('mobile sport UI dual optical markup', () => {
  it('renders the settings theme switch for night-run OLED mode', () => {
    const html = render(<SettingsPage initialSession={null} />, MOBILE_ROUTES.SETTINGS);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('暗黑夜跑 OLED 模式');
    expect(html).toContain('data-testid="optical-mode-switch"');
    expect(html).not.toContain('web-tactical');
    expect(html).toContain('bg-mobile-bg');
  });

  it('renders join page with dark topo banner and six monospace code cells', () => {
    const html = render(<JoinPage initialSession={null} />, MOBILE_ROUTES.JOIN);
    expect(html).toContain('mobile-topo-banner');
    expect((html.match(/class="mobile-code-cell"/g) ?? []).length).toBe(6);
    expect(html).toMatch(/id="join-code"/);
    expect(html).toContain('bg-mobile-bg');
    expect(html).not.toContain('web-tactical');
  });

  it('formats the race telemetry clock as a display-only readout', () => {
    expect(formatElapsedClock(0)).toBe('00:00.0');
    expect(formatElapsedClock(61234)).toBe('01:01.2');
    expect(formatElapsedClock(3_723_456)).toBe('1:02:03.4');
    expect(formatElapsedClock(-5)).toBe('00:00.0');
    expect(formatElapsedClock(Number.NaN)).toBe('00:00.0');
  });
});
