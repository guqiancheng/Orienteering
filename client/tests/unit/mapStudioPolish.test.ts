import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const MAP_STUDIO_DIR = path.resolve(__dirname, '../../src/web/map-studio');
const pageSource = fs.readFileSync(path.join(MAP_STUDIO_DIR, 'MapStudioPage.tsx'), 'utf8');
const studioCss = fs.readFileSync(path.join(MAP_STUDIO_DIR, 'studio.css'), 'utf8');

describe('UI-WEB-MAPSTUDIO-POLISH invariants', () => {
  it('keeps MapStudioPage canvas silent without TacticalCanvasField or TopoBeamsBackground', () => {
    expect(pageSource).not.toMatch(/TacticalCanvasField|TopoBeamsBackground/);
  });

  it('marks every inline decorative <svg> with aria-hidden="true" and labels interactive canvas', () => {
    const svgOpenTags = pageSource.match(/<svg\b[^>]*>/g) ?? [];
    expect(svgOpenTags.length).toBeGreaterThanOrEqual(18);
    for (const tag of svgOpenTags) {
      expect(tag).toContain('aria-hidden="true"');
    }
    expect(pageSource).toContain('<canvas id="gridCanvas" ref={gridRef} aria-hidden="true" />');
    expect(pageSource).toContain('<canvas id="paperCanvas" ref={paperRef} aria-label="制图画布" />');
    expect(pageSource).toContain('<canvas id="hudCanvas" ref={hudRef} aria-hidden="true" />');
  });

  it('cleans transition: all, legacy purple focus shadow, and hardcoded #e879f9 from studio.css', () => {
    expect(studioCss).not.toMatch(/transition\s*:\s*all/i);
    expect(studioCss).not.toMatch(/#e879f9/i);
    expect(studioCss).not.toMatch(/rgba\(\s*217\s*,\s*70\s*,\s*239/i);
    expect(studioCss).toContain('--bg: var(--tactical-bg);');
    expect(studioCss).toContain('--accent: var(--tactical-accent);');
    expect(studioCss).toContain('--purple: var(--tactical-accent-iof);');
    expect(studioCss).toContain('--focus: var(--tactical-focus);');
  });
});
