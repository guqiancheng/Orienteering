import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  cn,
  MetricTile,
  SpotlightCard,
  StatusPulse,
  TopoBeamsBackground,
} from '../../../src/web/ui';

const INDEX_CSS = readFileSync(new URL('../../../src/index.css', import.meta.url), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);
const WEB_UI_CSS = readFileSync(
  new URL('../../../src/web/ui/web-ui.css', import.meta.url),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');
const PACKAGE_JSON = JSON.parse(
  readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

function blockFor(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `missing CSS rule ${selector}`).not.toBeNull();
  return match![1];
}

function token(block: string, name: string): string {
  const match = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
  expect(match, `missing token --${name}`).not.toBeNull();
  return match![1].trim();
}

function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255);
  return channels
    .map((channel) =>
      channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    )
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
}

function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background));
  const darker = Math.min(luminance(foreground), luminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

describe('cn', () => {
  it('merges conditional classes and resolves conflicting Tailwind utilities', () => {
    expect(cn('px-2 text-sm', false && 'hidden', 'px-4')).toBe('text-sm px-4');
    expect(cn('tac-spotlight', undefined, null, 'bg-tactical-surface')).toBe(
      'tac-spotlight bg-tactical-surface',
    );
  });
});

describe('v1.6 design tokens', () => {
  it('locks the required client dependencies without heavy UI frameworks', () => {
    const deps = PACKAGE_JSON.dependencies ?? {};
    expect(deps['framer-motion']).toBeTruthy();
    expect(deps['clsx']).toBeTruthy();
    expect(deps['tailwind-merge']).toBeTruthy();
    expect(Object.keys(deps).some((name) => /antd|@mui|@chakra-ui|@mantine/.test(name))).toBe(false);
  });

  it('defines the Web tactical palette and keeps it isolated from App themes', () => {
    const web = blockFor(INDEX_CSS, '.web-tactical');
    expect(token(web, 'tactical-bg')).toBe('#09090b');
    expect(token(web, 'tactical-surface')).toBe('#111318');
    expect(token(web, 'tactical-accent')).toBe('#d946ef');
    expect(token(web, 'tactical-accent-iof')).toBe('#a626a4');
    expect(token(web, 'tactical-green')).toBe('#10b981');
    expect(token(web, 'tactical-amber')).toBe('#f59e0b');
    expect(web).not.toContain('--mobile-');

    expect(blockFor(INDEX_CSS, '.mobile-outdoor')).not.toContain('--tactical-');
    expect(blockFor(INDEX_CSS, '.mobile-night')).not.toContain('--tactical-');
  });

  it('defines distinct outdoor and night optical variables', () => {
    const outdoor = blockFor(INDEX_CSS, '.mobile-outdoor');
    const night = blockFor(INDEX_CSS, '.mobile-night');
    expect(token(outdoor, 'mobile-bg')).toBe('#f8faf7');
    expect(token(outdoor, 'mobile-ink')).toBe('#0b1f1a');
    expect(token(night, 'mobile-bg')).toBe('#000000');
    expect(token(night, 'mobile-ink')).toBe('#f8fafc');
    expect(token(outdoor, 'mobile-bg')).not.toBe(token(night, 'mobile-bg'));
    expect(token(outdoor, 'mobile-telemetry-bg')).not.toBe(token(outdoor, 'mobile-bg'));
  });

  it('meets WCAG contrast for text and key control boundaries', () => {
    const web = blockFor(INDEX_CSS, '.web-tactical');
    const webSurface = token(web, 'tactical-surface');
    expect(contrast(token(web, 'tactical-ink'), token(web, 'tactical-bg'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-ink-muted'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-accent'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-green'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-amber'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-danger'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-focus'), webSurface)).toBeGreaterThanOrEqual(4.5);
    // IOF 原色仅作线条/图形，要求达到非文本 3:1 边界
    expect(contrast(token(web, 'tactical-accent-iof'), webSurface)).toBeGreaterThanOrEqual(3);

    for (const selector of ['.mobile-outdoor', '.mobile-night']) {
      const theme = blockFor(INDEX_CSS, selector);
      const bg = token(theme, 'mobile-bg');
      const surface = token(theme, 'mobile-surface');
      expect(contrast(token(theme, 'mobile-ink'), bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(theme, 'mobile-ink-muted'), surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(theme, 'mobile-on-primary'), token(theme, 'mobile-primary'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(theme, 'mobile-accent'), surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(theme, 'mobile-danger'), surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(theme, 'mobile-telemetry-ink'), token(theme, 'mobile-telemetry-bg'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(theme, 'mobile-telemetry-accent'), token(theme, 'mobile-telemetry-bg'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token(theme, 'mobile-border'), surface)).toBeGreaterThanOrEqual(3);
    }
  });

  it('maps shared UI controls into theme containers while preserving base defaults', () => {
    const sharedCss = readFileSync(
      new URL('../../../src/shared/ui/ui.css', import.meta.url),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    const base = blockFor(sharedCss, ':root');
    expect(token(base, 'ui-ink')).toBe('#172e2a');
    expect(token(base, 'ui-primary')).toBe('#185b48');
    expect(token(base, 'ui-danger')).toBe('#a22d25');

    const web = blockFor(sharedCss, '.web-tactical');
    expect(web).toContain('--ui-ink: var(--tactical-ink)');
    expect(web).toContain('--ui-surface: var(--tactical-surface)');
    expect(web).toContain('--ui-focus: var(--tactical-focus)');
    expect(contrast(token(web, 'ui-border'), '#111318')).toBeGreaterThanOrEqual(3);
    expect(contrast(token(web, 'ui-on-danger'), token(web, 'ui-danger-surface'))).toBeGreaterThanOrEqual(4.5);

    const outdoor = blockFor(sharedCss, '.mobile-outdoor');
    expect(outdoor).toContain('--ui-primary: var(--mobile-primary)');
    expect(outdoor).toContain('--ui-ink: var(--mobile-ink)');

    const night = blockFor(sharedCss, '.mobile-night');
    expect(night).toContain('--ui-surface: var(--mobile-surface)');
    expect(night).toContain('--ui-primary: var(--mobile-primary)');
    expect(night).toContain('--ui-focus: var(--mobile-focus)');
  });

  it('disables primitive animations and transitions under prefers-reduced-motion', () => {
    const reduceBlock = WEB_UI_CSS.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*)\}\s*$/);
    expect(reduceBlock, 'missing reduced-motion media block').not.toBeNull();
    expect(reduceBlock![1]).toContain('.tac-topo__beam');
    expect(reduceBlock![1]).toContain('.tac-status--pulsing');
    expect(reduceBlock![1]).toContain('animation: none');
    expect(reduceBlock![1]).toContain('transition: none');
    expect(INDEX_CSS).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });
});

describe('Web UI motion primitives', () => {
  it('renders SpotlightCard with a decorative glow layer and merged classes', () => {
    const html = renderToStaticMarkup(
      <SpotlightCard className="p-6">遥测内容</SpotlightCard>,
    );
    expect(html).toContain('tac-spotlight tac-spotlight--interactive p-6');
    expect(html).toContain('tac-spotlight__glow');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('遥测内容');

    const staticHtml = renderToStaticMarkup(
      <SpotlightCard interactive={false}>静态卡片</SpotlightCard>,
    );
    expect(staticHtml).not.toContain('tac-spotlight__glow');
    expect(staticHtml).toContain('静态卡片');
  });

  it('renders TopoBeamsBackground as hidden decorative contours and beams', () => {
    const html = renderToStaticMarkup(<TopoBeamsBackground className="opacity-80" />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('tac-topo opacity-80');
    expect(html).toContain('tac-topo__beam--magenta');
    expect(html).toContain('tac-topo__beam--green');
    expect(html.match(/<ellipse/g)).toHaveLength(17);
    expect(html.match(/tac-topo__contour--soft/g)).toHaveLength(5);
  });

  it('renders MetricTile with label, value, unit, hint and tone', () => {
    const html = renderToStaticMarkup(
      <MetricTile label="已完赛" value="128" unit="人" hint="实时同步" tone="amber" />,
    );
    expect(html).toContain('tac-metric tac-metric--amber');
    expect(html).toContain('tac-metric__label');
    expect(html).toContain('已完赛');
    expect(html).toContain('128');
    expect(html).toContain('tac-metric__unit');
    expect(html).toContain('人');
    expect(html).toContain('实时同步');

    const defaultHtml = renderToStaticMarkup(<MetricTile label="点位数" value={12} />);
    expect(defaultHtml).toContain('tac-metric--magenta');
    expect(defaultHtml).not.toContain('tac-metric__unit');
  });

  it('renders StatusPulse with visible text and reduced-motion-safe pulse class', () => {
    const liveHtml = renderToStaticMarkup(<StatusPulse label="实时收集中" />);
    expect(liveHtml).toContain('tac-status tac-status--live tac-status--pulsing');
    expect(liveHtml).toContain('aria-hidden="true"');
    expect(liveHtml).toContain('tac-status__label');
    expect(liveHtml).toContain('实时收集中');

    const successHtml = renderToStaticMarkup(<StatusPulse label="已同步" tone="success" />);
    expect(successHtml).toContain('tac-status--success');
    expect(successHtml).not.toContain('tac-status--pulsing');

    const forcedPulse = renderToStaticMarkup(
      <StatusPulse label="待机" tone="idle" pulse />,
    );
    expect(forcedPulse).toContain('tac-status--idle tac-status--pulsing');
  });
});
