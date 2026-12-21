import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  cn,
  MetricTile,
  MotionGrid,
  MotionGridItem,
  SpotlightCard,
  StatusPulse,
  TopoBeamsBackground,
} from '../../../src/web/ui';
import { IconSwap } from '../../../src/shared/ui';

const INDEX_CSS = readFileSync(new URL('../../../src/index.css', import.meta.url), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);
const SHARED_UI_CSS = readFileSync(
  new URL('../../../src/shared/ui/ui.css', import.meta.url),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');
const WEB_UI_CSS = readFileSync(
  new URL('../../../src/web/ui/web-ui.css', import.meta.url),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');
const TAILWIND_CONFIG = readFileSync(
  new URL('../../../tailwind.config.ts', import.meta.url),
  'utf8',
);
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

function parseRgb(color: string): [number, number, number, number] {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    const value = trimmed.replace('#', '');
    const full = value.length === 3 ? value.split('').map((ch) => ch + ch).join('') : value;
    return [0, 2, 4].map((offset) => parseInt(full.slice(offset, offset + 2), 16)).concat(1) as [
      number,
      number,
      number,
      number,
    ];
  }
  const rgba = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  expect(rgba, `unsupported color format: ${color}`).not.toBeNull();
  return [Number(rgba![1]), Number(rgba![2]), Number(rgba![3]), rgba![4] === undefined ? 1 : Number(rgba![4])];
}

function compositeOver(foreground: string, background: string): string {
  const [fr, fg, fb, fa] = parseRgb(foreground);
  const [br, bg, bb] = parseRgb(background);
  const mix = (f: number, b: number) => Math.round(f * fa + b * (1 - fa)).toString(16).padStart(2, '0');
  return `#${mix(fr, br)}${mix(fg, bg)}${mix(fb, bb)}`;
}

function resolveToken(name: string, ...blocks: string[]): string {
  let value = '';
  for (const block of blocks) {
    const match = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
    if (match) {
      value = match[1].trim();
      break;
    }
  }
  expect(value, `missing token --${name}`).not.toBe('');
  const ref = value.match(/^var\(--([a-z0-9-]+)\)$/i);
  return ref ? resolveToken(ref[1], ...blocks) : value;
}

function luminance(hex: string): number {
  const [r, g, b] = parseRgb(hex);
  const channels = [r / 255, g / 255, b / 255];
  return channels
    .map((channel) =>
      channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    )
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
}

function contrast(foreground: string, background: string): number {
  const fg = parseRgb(foreground)[3] < 1 ? compositeOver(foreground, background) : foreground;
  const lighter = Math.max(luminance(fg), luminance(background));
  const darker = Math.min(luminance(fg), luminance(background));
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

describe('Web and App design tokens', () => {
  it('locks the required client dependencies without heavy UI frameworks', () => {
    const deps = PACKAGE_JSON.dependencies ?? {};
    expect(deps['framer-motion']).toBeTruthy();
    expect(deps['clsx']).toBeTruthy();
    expect(deps['tailwind-merge']).toBeTruthy();
    expect(Object.keys(deps).some((name) => /antd|@mui|@chakra-ui|@mantine/.test(name))).toBe(false);
  });

  it('defines the Web tactical obsidian palette and keeps it isolated from App themes', () => {
    const web = blockFor(INDEX_CSS, '.web-tactical');
    expect(token(web, 'tactical-bg')).toBe('#05090c');
    expect(token(web, 'tactical-bg-end')).toBe('#0a1318');
    expect(token(web, 'tactical-surface')).toBe('#0b1419');
    expect(token(web, 'tactical-surface-2')).toBe('rgba(16, 29, 36, 0.88)');
    expect(token(web, 'tactical-glass')).toBe('rgba(11, 20, 25, 0.30)');
    expect(token(web, 'tactical-glass-blur')).toBe('3px');
    expect(token(web, 'tactical-border-strong')).toBe('rgba(16, 185, 129, 0.48)');
    expect(token(web, 'tactical-ink')).toBe('#f3f7f8');
    expect(token(web, 'tactical-ink-muted')).toBe('#8ea7ad');
    expect(token(web, 'tactical-accent')).toBe('#10b981');
    expect(token(web, 'tactical-accent-hover')).toBe('#34d399');
    expect(token(web, 'tactical-north')).toBe('#ff5a1f');
    expect(token(web, 'tactical-accent-iof')).toBe('#c026d3');
    expect(token(web, 'tactical-accent-iof-xray')).toBe('#a626a4');
    expect(token(web, 'tactical-xray-bg')).toBe('#f4f1ea');
    expect(token(web, 'tactical-green')).toBe('#10b981');
    expect(token(web, 'tactical-amber')).toBe('#f59e0b');
    expect(web).not.toContain('--mobile-');

    const xray = blockFor(WEB_UI_CSS, '.web-tactical[data-bg-variant="xray"]');
    expect(token(xray, 'tactical-glass')).toBe('rgba(11, 20, 25, 0.60)');
    expect(token(xray, 'tactical-glass-blur')).toBe('5px');
    const metric = blockFor(WEB_UI_CSS, '.tac-metric');
    expect(metric).toContain('var(--tactical-glass, rgba(11, 20, 25, 0.30))');
    expect(metric).not.toContain('#0b1419');

    expect(blockFor(INDEX_CSS, '.mobile-outdoor')).not.toContain('--tactical-');
    expect(blockFor(INDEX_CSS, '.mobile-night')).not.toContain('--tactical-');
    expect(TAILWIND_CONFIG).toContain('glass: \'var(--tactical-glass, rgba(11, 20, 25, 0.30))\'');
    expect(TAILWIND_CONFIG).toContain('north: \'var(--tactical-north, #FF5A1F)\'');
    expect(TAILWIND_CONFIG).toContain('\'xray-bg\': \'var(--tactical-xray-bg, #F4F1EA)\'');
    expect(TAILWIND_CONFIG).toContain('\'iof-xray\': \'var(--tactical-accent-iof-xray, #A626A4)\'');
    expect(TAILWIND_CONFIG).toContain('north: \'var(--mobile-north, #FF5A1F)\'');
  });

  it('defines distinct outdoor and night optical variables with shared north token', () => {
    const outdoor = blockFor(INDEX_CSS, '.mobile-outdoor');
    const night = blockFor(INDEX_CSS, '.mobile-night');
    expect(token(outdoor, 'mobile-bg')).toBe('#f8faf7');
    expect(token(outdoor, 'mobile-ink')).toBe('#0b1f1a');
    expect(token(outdoor, 'mobile-north')).toBe('#ff5a1f');
    expect(token(night, 'mobile-bg')).toBe('#000000');
    expect(token(night, 'mobile-ink')).toBe('#f8fafc');
    expect(token(night, 'mobile-north')).toBe('#ff5a1f');
    expect(token(outdoor, 'mobile-bg')).not.toBe(token(night, 'mobile-bg'));
    expect(token(outdoor, 'mobile-telemetry-bg')).not.toBe(token(outdoor, 'mobile-bg'));
  });

  it('meets WCAG contrast for text and key control boundaries', () => {
    const web = blockFor(INDEX_CSS, '.web-tactical');
    const webBg = token(web, 'tactical-bg');
    const webBgEnd = token(web, 'tactical-bg-end');
    const webSurface = token(web, 'tactical-surface');
    const webGlass = compositeOver(token(web, 'tactical-glass'), webBgEnd);
    const webSurface2 = compositeOver(token(web, 'tactical-surface-2'), webBgEnd);
    expect(contrast(token(web, 'tactical-ink'), webBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-ink-muted'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-ink-muted'), webGlass)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-ink-muted'), webSurface2)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-accent'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-accent'), webSurface2)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-north'), webSurface2)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-green'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-amber'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-danger'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-focus'), webSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-on-accent'), token(web, 'tactical-accent'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(web, 'tactical-control-border'), webBgEnd)).toBeGreaterThanOrEqual(3);
    // IOF 原色仅作线条/图形，要求达到非文本 3:1 边界；透视镜内用 #a626a4 压纸白底
    expect(contrast(token(web, 'tactical-accent-iof'), token(web, 'tactical-iof-ground'))).toBeGreaterThanOrEqual(3);
    expect(contrast(token(web, 'tactical-accent-iof-xray'), token(web, 'tactical-xray-bg'))).toBeGreaterThanOrEqual(4.5);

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

  it('maps shared UI controls into theme containers and removes legacy fallbacks', () => {
    const base = blockFor(SHARED_UI_CSS, ':root');
    expect(token(base, 'ui-ink')).toBe('#172e2a');
    expect(token(base, 'ui-primary')).toBe('#185b48');
    expect(token(base, 'ui-danger')).toBe('#a22d25');

    const webTokens = blockFor(INDEX_CSS, '.web-tactical');
    const web = blockFor(SHARED_UI_CSS, '.web-tactical');
    expect(web).toContain('--ui-ink: var(--tactical-ink)');
    expect(web).toContain('--ui-primary-hover: var(--tactical-accent-hover)');
    expect(web).toContain('--ui-surface: var(--tactical-surface)');
    expect(web).toContain('--ui-input-surface: var(--tactical-surface)');
    expect(web).toContain('--ui-border: var(--tactical-control-border)');
    expect(web).toContain('--ui-secondary-hover: var(--tactical-surface-2)');
    expect(web).toContain('--ui-focus: var(--tactical-focus)');
    expect(SHARED_UI_CSS).not.toMatch(/#e879f9|#71717a|#1f2530|#0f1217/i);
    expect(contrast(resolveToken('ui-border', web, webTokens), resolveToken('ui-input-surface', web, webTokens))).toBeGreaterThanOrEqual(3);
    expect(contrast(token(web, 'ui-on-danger'), token(web, 'ui-danger-surface'))).toBeGreaterThanOrEqual(4.5);

    const outdoor = blockFor(SHARED_UI_CSS, '.mobile-outdoor');
    expect(outdoor).toContain('--ui-primary: var(--mobile-primary)');
    expect(outdoor).toContain('--ui-ink: var(--mobile-ink)');

    const night = blockFor(SHARED_UI_CSS, '.mobile-night');
    expect(night).toContain('--ui-surface: var(--mobile-surface)');
    expect(night).toContain('--ui-primary: var(--mobile-primary)');
    expect(night).toContain('--ui-focus: var(--mobile-focus)');
  });

  it('implements zero-jitter invalid state, 0.96 press scale, dialog timing, and icon cross-fade', () => {
    const invalidRule = blockFor(SHARED_UI_CSS, 'input:where(.ui-input[aria-invalid=true])');
    expect(invalidRule).toContain('box-shadow: inset 0 0 0 1px var(--ui-danger)');
    expect(invalidRule).not.toMatch(/border(?:-width)?:\s*2px/);

    expect(blockFor(SHARED_UI_CSS, 'button:where(.ui-button:not(:disabled):active)')).toContain(
      'transform: scale(0.96)',
    );
    expect(SHARED_UI_CSS).toContain('@media (hover: hover)');
    expect(SHARED_UI_CSS).toContain('overscroll-behavior: contain');
    expect(SHARED_UI_CSS).toContain('animation: ui-dialog-enter 250ms ease-out both');
    expect(SHARED_UI_CSS).toContain('animation: ui-dialog-exit 150ms ease-out both');
    expect(SHARED_UI_CSS).toContain('300ms cubic-bezier(0.2, 0, 0, 1)');
    expect(SHARED_UI_CSS).toContain('transform: scale(0.25)');
    expect(SHARED_UI_CSS).toContain('filter: blur(4px)');
    expect(blockFor(WEB_UI_CSS, '.tac-metric__label')).not.toContain('text-transform: uppercase');

    const html = renderToStaticMarkup(
      <IconSwap active={false} idle={<span>A</span>} activeIcon={<span>B</span>} />,
    );
    expect(html).toContain('ui-icon-swap');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-visible="true"');
    expect(html).toContain('data-visible="false"');
  });

  it('disables primitive animations and transitions under prefers-reduced-motion', () => {
    const reduceBlock = WEB_UI_CSS.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*)\}\s*$/);
    expect(reduceBlock, 'missing reduced-motion media block').not.toBeNull();
    expect(reduceBlock![1]).toContain('.tac-status--pulsing');
    expect(reduceBlock![1]).toContain('animation: none');
    expect(reduceBlock![1]).toContain('transition: none');
    expect(INDEX_CSS).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(SHARED_UI_CSS).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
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

  it('renders the contour canvas as a hidden decoration', () => {
    const html = renderToStaticMarkup(<TopoBeamsBackground className="opacity-80" />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('tac-topo opacity-80');
    expect(html).toMatch(/^<canvas /);
    expect(blockFor(WEB_UI_CSS, '.tac-topo')).toContain('pointer-events: none');
  });

  it('preserves native list semantics for staggered entries', () => {
    const html = renderToStaticMarkup(
      <MotionGrid as="ul"><MotionGridItem as="li">赛事</MotionGridItem></MotionGrid>,
    );
    expect(html).toMatch(/<ul[^>]*><li[^>]*>赛事<\/li><\/ul>/);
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
